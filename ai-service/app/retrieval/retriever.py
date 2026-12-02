"""
Document retrieval service for RAG system
"""

import logging
import hashlib
import os
import json
import time
from typing import Dict, Any, List, Optional, Tuple
import numpy as np
from datetime import datetime
import asyncio

from app.retrieval.scorer import RelevanceScorer
from app.retrieval.reranker import DocumentReranker
from app.retrieval.pinecone_store import PineconeVectorStore

logger = logging.getLogger(__name__)


class DocumentRetriever:
    """Retrieve relevant documents based on query using Pinecone and fallback search"""

    def __init__(self, vector_store=None, persist_path="vector_store.json", chroma_path="./chroma_db"):
        self.persist_path = persist_path
        self.chroma_store = PineconeVectorStore()

        # Load legacy document metadata store
        if vector_store is not None:
            self.vector_store = vector_store
        elif os.path.exists(persist_path):
            try:
                with open(persist_path, 'r', encoding='utf-8') as f:
                    self.vector_store = json.load(f)
                logger.info(f"✅ Loaded {len(self.vector_store)} documents from {persist_path}")
            except Exception as e:
                logger.warning(f"Failed to load vector store from disk: {e}")
                self.vector_store = {}
        else:
            self.vector_store = {}
            logger.info(f"No existing vector store found at {persist_path}, starting fresh")

        self.embedder = None
        self.scorer = RelevanceScorer()
        self.reranker = DocumentReranker()
        self.cache = {}
        self.cache_size = 100
        self.index_budget_seconds = 20
        self.default_top_k = 5
        self.similarity_threshold = 0.0

    def _persist_vector_store(self):
        """Save vector store to disk"""
        try:
            with open(self.persist_path, 'w', encoding='utf-8') as f:
                json.dump(self.vector_store, f, ensure_ascii=False, indent=2)
            logger.info(f"Persisted {len(self.vector_store)} documents to {self.persist_path}")
        except Exception as e:
            logger.error(f"Failed to persist vector store: {e}")

    def set_embedder(self, embedder):
        """Set embedder for query processing"""
        self.embedder = embedder
        if hasattr(self, 'chroma_store') and self.chroma_store:
            self.chroma_store.set_embedder(embedder)

    async def _index_candidates(self, candidates: List[Dict[str, Any]]) -> Tuple[bool, bool]:
        """
        Index candidates that are missing from Pinecone or have changed, within a time budget
        so the request stays inside the backend's 60s timeout; the rest continue next query.
        Returns (every candidate is indexed, anything was written).
        """
        store = self.chroma_store
        if not candidates or not store or not store.enabled:
            return True, False

        changed = False
        try:
            docs = {}
            for c in candidates:
                cid = str(c.get("id") or c.get("documentId") or "")
                if cid and (c.get("content") or "").strip():
                    docs[cid] = self.vector_store[cid]
            store.load_index_state(list(docs))

            deadline = time.monotonic() + self.index_budget_seconds
            for cid, doc in docs.items():
                content, metadata = doc["content"], doc["metadata"]
                if store.is_indexed(cid, content, metadata):
                    continue
                if time.monotonic() >= deadline:
                    logger.info("Indexing budget used up; remaining documents continue on the next query")
                    return False, changed
                await store.add_document(cid, content, metadata)
                changed = True
                await asyncio.sleep(0)  # let health checks through
            return True, changed
        except Exception as e:
            logger.error(f"Pinecone indexing failed: {e}", exc_info=True)
            return False, changed

    async def retrieve(self,
                       query: str,
                       document_ids: Optional[List[str]] = None,
                       top_k: int = 5,
                       filters: Optional[Dict[str, Any]] = None,
                       use_reranking: bool = False,
                       candidates_override: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
        """
        Retrieve relevant document chunks using ChromaDB vector search
        with fallback to keyword scoring.
        """
        try:
            start_time = datetime.now()

            # Compute which candidates still need background indexing without blocking chat
            needs_indexing: List[str] = []
            store = getattr(self, "chroma_store", None)
            if candidates_override and store and getattr(store, "enabled", False):
                cand_ids = [
                    str(c.get("id") or c.get("documentId") or "")
                    for c in candidates_override
                    if (c.get("id") or c.get("documentId"))
                ]
                if cand_ids:
                    store.load_index_state(cand_ids)
                for c in candidates_override:
                    cid = str(c.get("id") or c.get("documentId") or "")
                    if not cid:
                        continue
                    idx_hash = c.get("indexHash")
                    if idx_hash:
                        if not store.is_hash_indexed(cid, idx_hash):
                            needs_indexing.append(cid)
                    else:
                        # Legacy candidate payload with content
                        meta = {
                            "title": c.get("title", ""),
                            "department": c.get("department", ""),
                            "classification": c.get("classification", ""),
                            "tags": c.get("tags", []),
                        }
                        if (c.get("content") or "").strip():
                            self.vector_store[cid] = {
                                "documentId": cid,
                                "content": c.get("content", ""),
                                "metadata": meta,
                            }
                            if not store.is_indexed(cid, c.get("content", ""), meta):
                                needs_indexing.append(cid)

            # Check cache
            cache_key = self._get_cache_key(query, document_ids, top_k)
            cached_result = self._get_from_cache(cache_key)
            if cached_result:
                cached_result["needsIndexing"] = needs_indexing
                return cached_result

            # 1. Try high-precision Pinecone vector search across chunks (multiple chunks per doc allowed)
            chroma_chunks = []
            try:
                dept_filter = filters.get("department") if filters else None
                class_filter = filters.get("classification") if filters else None
                if store and getattr(store, "enabled", False):
                    chroma_chunks = await store.query_chunks(
                        query=query,
                        n_results=max(top_k * 2, 10),
                        allowed_document_ids=document_ids,
                        department=dept_filter,
                        classification=class_filter,
                    )
            except Exception as ce:
                logger.warning(f"Pinecone search failed, will use fallback: {ce}")

            if chroma_chunks:
                top_documents = []
                for chunk in chroma_chunks[:top_k]:
                    doc_id = chunk.get("documentId")
                    if doc_id:
                        top_documents.append({
                            "documentId": doc_id,
                            "document_id": doc_id,
                            "title": chunk.get("title", "Untitled"),
                            "classification": chunk.get("classification", "internal"),
                            "department": chunk.get("department", ""),
                            "score": chunk.get("score", 0.8),
                            "relevanceScore": chunk.get("score", 0.8),
                            "snippet": chunk.get("snippet", ""),
                            "content": chunk.get("content", ""),
                            "chunkIndex": chunk.get("chunkIndex", 0),
                            "metadata": chunk.get("metadata", {}),
                        })

                result = {
                    "success": True,
                    "query": query,
                    "documents": top_documents,
                    "needsIndexing": needs_indexing,
                    "total_candidates": len(chroma_chunks),
                    "total_retrieved": len(top_documents),
                    "retrieval_time": (datetime.now() - start_time).total_seconds(),
                    "method": "chromadb_vector",
                    "reranking": None,
                    "timestamp": datetime.now().isoformat(),
                    "error": None,
                    "message": None,
                }
                if not needs_indexing:
                    self._add_to_cache(cache_key, result)
                return result

            # 2. Fallback to keyword matching if Pinecone returned no chunks
            candidates = await self._get_candidates(document_ids, filters)
            if not candidates:
                empty = self._empty_result(query, "No candidate documents found")
                empty["needsIndexing"] = needs_indexing
                return empty

            scored_documents = self._keyword_score_documents(query, candidates)
            scored_documents.sort(key=lambda d: d.get("score", 0), reverse=True)
            top_documents = scored_documents[:top_k]

            result = {
                "success": True,
                "query": query,
                "documents": top_documents,
                "total_candidates": len(candidates),
                "total_retrieved": len(top_documents),
                "retrieval_time": (datetime.now() - start_time).total_seconds(),
                "method": "keyword_fallback",
                "reranking": None,
                "timestamp": datetime.now().isoformat(),
                "error": None,
                "message": None
            }

            # Not cached: a fallback result must not mask Pinecone once it is available
            return result

        except Exception as e:
            logger.error(f"Document retrieval failed: {str(e)}", exc_info=True)
            return self._empty_result(query, f"Retrieval failed: {str(e)}")

    def _keyword_score_documents(self, query: str, candidates: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """
        Score documents across all documents using weighted BM25/TF-IDF principles.
        Calculates title weight (x3), tag weight (x2), and full content keyword density.
        Also extracts best matching excerpt snippet for citations.
        """
        import re
        import math
        query_lower = query.lower()

        stopwords = {
            'what', 'when', 'where', 'which', 'who', 'why', 'how',
            'the', 'and', 'for', 'are', 'was', 'were', 'this', 'that',
            'with', 'from', 'have', 'has', 'had', 'you', 'your',
            'used', 'use', 'does', 'did', 'can', 'could', 'should', 'would',
            'say', 'says', 'said', 'tell', 'about', 'into', 'over', 'under',
            'also', 'than', 'then', 'them', 'they', 'their', 'there',
            'here', 'been', 'being', 'will', 'shall', 'may', 'might',
            'must', 'not', 'but', 'all', 'any', 'some', 'one', 'two', 'does'
        }

        # Normalize query terms
        raw_words = re.findall(r'[a-zA-Z0-9_]{3,}', query_lower)
        query_words = [w for w in raw_words if w not in stopwords]
        if not query_words:
            query_words = raw_words or [query_lower]

        scored = []
        for doc in candidates:
            metadata = doc.get("metadata", {}) or {}
            title = str(metadata.get("title", "") or "").lower()
            tags = metadata.get("tags", [])
            if isinstance(tags, str):
                tags_text = tags.lower()
            elif isinstance(tags, list):
                tags_text = " ".join(str(t) for t in tags).lower()
            else:
                tags_text = ""

            raw_content = str(doc.get("content", "") or metadata.get("content", "") or "")
            content_lower = raw_content.lower()

            # Word boundary matching
            title_matches = 0
            tag_matches = 0
            content_matches = 0

            best_snippet = ""
            best_snippet_score = 0

            for word in query_words:
                # Stem check
                stem = word[:-1] if word.endswith('s') and len(word) > 3 else word
                pattern = re.compile(r'\b' + re.escape(stem), re.IGNORECASE)

                if pattern.search(title):
                    title_matches += 1
                if pattern.search(tags_text):
                    tag_matches += 1
                c_hits = len(pattern.findall(content_lower))
                if c_hits > 0:
                    content_matches += 1

            # Exact phrase bonus
            phrase_bonus = 0.0
            if len(query_words) >= 2 and query_lower in content_lower:
                phrase_bonus = 0.25

            # Calculate score
            matched_terms = sum(1 for w in query_words if (w in title or w in tags_text or w in content_lower))
            term_ratio = matched_terms / len(query_words) if query_words else 0.0

            if matched_terms == 0 and len(candidates) > 1:
                final_score = 0.0
            else:
                weighted_signal = (title_matches * 0.35) + (tag_matches * 0.25) + (term_ratio * 0.40) + phrase_bonus
                final_score = round(min(0.98, max(0.40, min(1.0, 0.35 + weighted_signal))), 3)

            # Find best sentence snippet for citation redirect
            if raw_content:
                sentences = re.split(r'(?<=[.!?\n])\s+', raw_content)
                for s in sentences:
                    s_clean = s.strip()
                    if 15 < len(s_clean) < 300:
                        s_lower = s_clean.lower()
                        s_score = sum(1 for w in query_words if w in s_lower)
                        if s_score > best_snippet_score:
                            best_snippet_score = s_score
                            best_snippet = s_clean
                if not best_snippet and sentences:
                    best_snippet = sentences[0][:200]

            scored.append({
                "documentId": doc.get("documentId") or doc.get("document_id"),
                "document_id": doc.get("documentId") or doc.get("document_id"),
                "vectorId": doc.get("vectorId"),
                "title": metadata.get("title", "Untitled"),
                "classification": metadata.get("classification", "internal"),
                "department": metadata.get("department", ""),
                "tags": metadata.get("tags", []),
                "score": final_score,
                "relevanceScore": final_score,
                "effective_score": final_score,
                "snippet": best_snippet,
                "metadata": metadata
            })

        return scored

    async def retrieve_batch(self,
                             queries: List[str],
                             document_ids: Optional[List[str]] = None,
                             top_k: int = 5) -> List[Dict[str, Any]]:
        """Retrieve documents for multiple queries"""
        tasks = [
            self.retrieve(query, document_ids, top_k)
            for query in queries
        ]
        return await asyncio.gather(*tasks)

    async def _get_query_embedding(self, query: str) -> Optional[List[float]]:
        """Get embedding for query (kept for compatibility)"""
        if self.embedder is None:
            return self._generate_dummy_embedding(query)

        try:
            return await self.embedder.embed_text(query)
        except Exception as e:
            logger.error(f"Query embedding failed: {str(e)}")
            return None

    async def _get_candidates(self,
                              document_ids: Optional[List[str]] = None,
                              filters: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
        """Get candidate documents"""
        candidates = []

        if document_ids:
            for doc_id in document_ids:
                doc = await self._get_document(doc_id)
                if doc:
                    candidates.append(doc)
        else:
            candidates = list(self.vector_store.values())

        if filters:
            candidates = self._apply_filters(candidates, filters)

        return candidates

    async def _get_document(self, document_id: str) -> Optional[Dict[str, Any]]:
        """Get document from vector store"""
        return self.vector_store.get(document_id)

    def _apply_filters(self,
                       documents: List[Dict[str, Any]],
                       filters: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Apply filters to candidate documents"""
        filtered = documents

        for key, value in filters.items():
            if key == "classification":
                filtered = [
                    doc for doc in filtered
                    if doc.get("metadata", {}).get("classification") == value
                ]
            elif key == "department":
                filtered = [
                    doc for doc in filtered
                    if doc.get("metadata", {}).get("department") == value
                ]

        return filtered

    def _generate_dummy_embedding(self, text: str) -> List[float]:
        """Generate deterministic dummy embedding for testing"""
        hash_obj = hashlib.sha256(text.encode())
        hash_bytes = hash_obj.digest()

        embedding = []
        for i in range(0, len(hash_bytes), 4):
            chunk = hash_bytes[i:i+4]
            value = int.from_bytes(chunk, 'big') / (2**32)
            embedding.append(value - 0.5)

        norm = np.linalg.norm(embedding)
        if norm > 0:
            embedding = (embedding / norm).tolist()

        return embedding

    def _get_cache_key(self, query: str, document_ids: Optional[List[str]], top_k: int) -> str:
        """Generate cache key"""
        key_parts = [query, str(top_k)]
        if document_ids:
            key_parts.extend(sorted(document_ids))

        key_string = "|".join(key_parts)
        return hashlib.sha256(key_string.encode()).hexdigest()

    def _get_from_cache(self, key: str) -> Optional[Dict[str, Any]]:
        """Get result from cache"""
        return self.cache.get(key)

    def _add_to_cache(self, key: str, result: Dict[str, Any]):
        """Add result to cache"""
        self.cache[key] = result

        if len(self.cache) > self.cache_size:
            oldest_key = next(iter(self.cache))
            del self.cache[oldest_key]

    def _empty_result(self, query: str, message: str) -> Dict[str, Any]:
        """Create empty result"""
        return {
            "success": True,
            "query": query,
            "documents": [],
            "total_candidates": 0,
            "total_retrieved": 0,
            "retrieval_time": 0,
            "method": None,
            "reranking": None,
            "timestamp": datetime.now().isoformat(),
            "error": None,
            "message": message
        }

    def add_document(self, document_id: str, embedding: List[float], metadata: Dict[str, Any],
                     content: str = ""):
        """Add document to vector store (legacy method)"""
        self.vector_store[document_id] = {
            "document_id": document_id,
            "embedding": embedding,
            "content": content,
            "metadata": metadata,
            "added_at": datetime.now().isoformat()
        }
        self._persist_vector_store()

    def remove_document(self, document_id: str):
        """Remove document from vector store"""
        if document_id in self.vector_store:
            del self.vector_store[document_id]
            self._persist_vector_store()

    def update_document(self, document_id: str, embedding: List[float], metadata: Dict[str, Any],
                        content: str = ""):
        """Update document in vector store"""
        if document_id in self.vector_store:
            self.vector_store[document_id].update({
                "embedding": embedding,
                "content": content,
                "metadata": metadata,
                "updated_at": datetime.now().isoformat()
            })
            self._persist_vector_store()

    def get_statistics(self) -> Dict[str, Any]:
        """Get retrieval statistics"""
        return {
            "total_documents": len(self.vector_store),
            "cache_size": len(self.cache),
            "cache_limit": self.cache_size,
            "similarity_threshold": self.similarity_threshold,
            "default_top_k": self.default_top_k,
            "persist_path": self.persist_path
        }