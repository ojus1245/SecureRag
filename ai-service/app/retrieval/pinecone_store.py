"""
Pinecone Vector Store integration for SecureRAG.
Handles chunking, persistent cloud vector storage, and RBAC metadata pre-filtering.
"""

import asyncio
import os
import re
import base64
import hashlib
import logging
from typing import List, Dict, Any, Optional
import numpy as np

from app.env import is_production

logger = logging.getLogger(__name__)
INDEX_VERSION = "2"


class PineconeVectorStore:
    def __init__(
        self,
        index_name: Optional[str] = None,
        dimension: int = 384,
        embedder=None,
        namespace: Optional[str] = None,
    ):
        self.api_key = os.getenv("PINECONE_API_KEY", "").strip()
        self.index_name = index_name or os.getenv("PINECONE_INDEX_NAME", "securerag-index").strip()
        self.cloud = os.getenv("PINECONE_CLOUD", "aws").strip()
        self.region = os.getenv("PINECONE_REGION", "us-east-1").strip()
        default_ns = "prod" if is_production() else "dev"
        self.namespace = (namespace if namespace is not None else os.getenv("PINECONE_NAMESPACE", default_ns)).strip()
        self.dimension = dimension
        self.embedder = embedder
        self.pc = None
        self.index = None
        self.enabled = False
        # documentId -> hash of what is currently indexed (None = known to be missing)
        self._indexed: Dict[str, Optional[str]] = {}

        # Derive distance-preserving vector encryption & metadata encryption from ENCRYPTION_KEY
        raw_secret = os.getenv("ENCRYPTION_KEY", "").strip()
        if not raw_secret:
            if is_production():
                raise RuntimeError("ENCRYPTION_KEY must be set in production")
            logger.warning("ENCRYPTION_KEY is not set: using an insecure development key")
            raw_secret = "securerag-default-vector-key"
        enc_secret = raw_secret.encode("utf-8")
        key_digest = hashlib.sha256(enc_secret).digest()
        seed = int.from_bytes(key_digest[:8], "big")
        rng = np.random.default_rng(seed)
        self._perm = rng.permutation(self.dimension)
        self._signs = rng.choice([-1.0, 1.0], size=self.dimension)

        try:
            from cryptography.fernet import Fernet
            fernet_key = base64.urlsafe_b64encode(key_digest)
            self._fernet = Fernet(fernet_key)
        except Exception:
            self._fernet = None

        if not self.api_key:
            logger.warning(
                "PINECONE_API_KEY is not set. PineconeVectorStore is disabled; "
                "falling back to in-memory retrieval."
            )
            return

        try:
            from pinecone import Pinecone, ServerlessSpec

            self.pc = Pinecone(api_key=self.api_key)
            existing_indexes = [idx.name for idx in self.pc.list_indexes()]

            if self.index_name not in existing_indexes:
                logger.info(
                    f"Creating Pinecone serverless index '{self.index_name}' "
                    f"(dim={self.dimension}, metric='cosine', cloud={self.cloud}, region={self.region})..."
                )
                self.pc.create_index(
                    name=self.index_name,
                    dimension=self.dimension,
                    metric="cosine",
                    spec=ServerlessSpec(cloud=self.cloud, region=self.region),
                )

            self.index = self.pc.Index(self.index_name)
            self.enabled = True
            stats = self.index.describe_index_stats()
            logger.info(
                f"✅ Initialized PineconeVectorStore on index '{self.index_name}'. "
                f"Existing vectors: {stats.get('total_vector_count', 0)}"
            )
        except Exception as e:
            logger.error(f"Failed to initialize PineconeVectorStore: {e}")
            self.enabled = False

    def set_embedder(self, embedder):
        """Attach an embedding generator instance."""
        self.embedder = embedder

    def _get_embedder(self):
        if self.embedder is None:
            from app.embedder.embedder import Embedder
            self.embedder = Embedder()
        return self.embedder

    def _encrypt_vector(self, vec: List[float]) -> List[float]:
        """Distance-preserving orthogonal encryption (permutation + sign-flip) for cosine similarity."""
        arr = np.asarray(vec, dtype=np.float32)
        if arr.shape[0] != self.dimension:
            return arr.tolist()
        encrypted = arr[self._perm] * self._signs
        return encrypted.tolist()

    def _encrypt_text(self, text: str) -> str:
        """Encrypt chunk text before storing in Pinecone metadata."""
        if not self._fernet or not text:
            return text[:3500]
        token = self._fernet.encrypt(text[:2000].encode("utf-8")).decode("utf-8")
        return f"enc:{token}"

    def _decrypt_text(self, text: str) -> str:
        """Decrypt chunk text retrieved from Pinecone metadata."""
        if not text:
            return ""
        if text.startswith("enc:") and self._fernet:
            try:
                return self._fernet.decrypt(text[4:].encode("utf-8")).decode("utf-8")
            except Exception:
                return ""
        return text

    def _split_oversized_text(self, text: str, chunk_size: int = 800, overlap: int = 100) -> List[str]:
        """Hard-split a single oversized paragraph into <= chunk_size pieces with overlap."""
        words = text.split()
        pieces: List[str] = []
        current_words: List[str] = []
        curr_len = 0

        for w in words:
            # Handle a giant unbroken token (e.g. base64/URL/no spaces)
            if len(w) > chunk_size:
                if current_words:
                    pieces.append(" ".join(current_words))
                    current_words = []
                    curr_len = 0
                step = max(1, chunk_size - overlap)
                for start in range(0, len(w), step):
                    pieces.append(w[start : start + chunk_size])
                continue

            added = len(w) + (1 if current_words else 0)
            if curr_len + added > chunk_size and current_words:
                piece = " ".join(current_words)
                pieces.append(piece)
                # Build word overlap up to `overlap` chars
                overlap_words: List[str] = []
                overlap_len = 0
                for ow in reversed(current_words):
                    next_len = overlap_len + len(ow) + (1 if overlap_words else 0)
                    if next_len > overlap:
                        break
                    overlap_words.insert(0, ow)
                    overlap_len = next_len
                current_words = overlap_words + [w]
                curr_len = sum(len(x) for x in current_words) + max(0, len(current_words) - 1)
            else:
                current_words.append(w)
                curr_len += added

        if current_words:
            pieces.append(" ".join(current_words))
        return pieces

    def chunk_document(self, content: str, chunk_size: int = 800, overlap: int = 100) -> List[str]:
        """
        Split document text into clean, semantically coherent chunks <= chunk_size.
        Oversized paragraphs without blank lines are hard-split with overlap.
        """
        if not content:
            return []

        raw_paragraphs = [p.strip() for p in re.split(r'\n\s*\n', content) if p.strip()]
        normalized_units: List[str] = []
        for para in raw_paragraphs:
            if len(para) > chunk_size:
                normalized_units.extend(self._split_oversized_text(para, chunk_size=chunk_size, overlap=overlap))
            else:
                normalized_units.append(para)

        chunks: List[str] = []
        current_chunk: List[str] = []
        current_len = 0

        for unit in normalized_units:
            unit_len = len(unit)
            sep = 2 if current_chunk else 0
            if current_len + sep + unit_len > chunk_size and current_chunk:
                chunks.append("\n\n".join(current_chunk))
                if len(current_chunk[-1]) <= overlap and len(current_chunk[-1]) + 2 + unit_len <= chunk_size:
                    current_chunk = [current_chunk[-1], unit]
                    current_len = len(current_chunk[0]) + 2 + unit_len
                else:
                    current_chunk = [unit]
                    current_len = unit_len
            else:
                current_chunk.append(unit)
                current_len += sep + unit_len

        if current_chunk:
            chunks.append("\n\n".join(current_chunk))

        if not chunks and content.strip():
            chunks = self._split_oversized_text(content.strip(), chunk_size=chunk_size, overlap=overlap)

        return chunks

    @staticmethod
    def content_hash(content: str, metadata: Dict[str, Any]) -> str:
        """Fingerprint of everything embedded or stored as metadata for a document."""
        tags = metadata.get("tags") or []
        tags_str = ",".join(str(t) for t in tags) if isinstance(tags, list) else str(tags)
        parts = [f"v:{INDEX_VERSION}", content or ""]
        parts += [str(metadata.get(k) or "") for k in ("title", "department", "classification")]
        parts.append(tags_str)
        return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()

    def load_index_state(self, document_ids: List[str]):
        """
        Look up which documents are already in Pinecone. The hash lives on chunk 0, which is
        written last, so it survives restarts and partial upserts read as "not indexed".
        """
        unknown = [d for d in document_ids if d not in self._indexed]
        for start in range(0, len(unknown), 100):
            batch = unknown[start : start + 100]
            found = self.index.fetch(ids=[f"{d}_chunk_0" for d in batch], namespace=self.namespace).vectors
            for d in batch:
                vec = found.get(f"{d}_chunk_0")
                self._indexed[d] = ((vec.metadata or {}).get("contentHash") or "") if vec else None

    def is_indexed(self, document_id: str, content: str, metadata: Dict[str, Any]) -> bool:
        return self._indexed.get(document_id) == self.content_hash(content, metadata)

    def is_hash_indexed(self, document_id: str, index_hash: str) -> bool:
        return bool(index_hash) and self._indexed.get(str(document_id)) == index_hash

    async def add_document(self, document_id: str, content: str, metadata: Dict[str, Any]) -> int:
        """
        Chunks the document content, generates embeddings, encrypts vectors & text,
        and upserts all chunks into Pinecone with attached RBAC metadata.
        Returns the number of chunks added.
        """
        if not self.enabled or not self.index:
            return 0
        if not content:
            logger.warning(f"No content provided for document {document_id}")
            return 0

        document_id = str(document_id)
        chunks = self.chunk_document(content)
        if not chunks:
            return 0

        embedder = self._get_embedder()
        embeddings = await embedder.embed_batch(chunks)

        title = str(metadata.get("title", "Untitled"))
        department = str(metadata.get("department", "All"))
        classification = str(metadata.get("classification", "internal"))
        owner = str(metadata.get("owner", ""))
        tags = metadata.get("tags", [])
        tags_str = ",".join(str(t) for t in tags) if isinstance(tags, list) else str(tags)

        vectors = []
        for i, chunk_text in enumerate(chunks):
            vec = embeddings[i]
            if hasattr(vec, "tolist"):
                vec = vec.tolist()
            encrypted_vec = self._encrypt_vector(vec)
            vectors.append({
                "id": f"{document_id}_chunk_{i}",
                "values": encrypted_vec,
                "metadata": {
                    "documentId": str(document_id),
                    "chunkIndex": i,
                    "totalChunks": len(chunks),
                    "title": title,
                    "department": department,
                    "classification": classification,
                    "owner": owner,
                    "tags": tags_str,
                    "text": self._encrypt_text(chunk_text),
                },
            })

        doc_hash = self.content_hash(content, metadata)
        vectors[0]["metadata"]["contentHash"] = doc_hash

        # Only drop the old chunks once the new embeddings are ready
        # (best effort: a failed cleanup must not block indexing)
        await asyncio.to_thread(self.delete_document, document_id)

        # Chunk 0 carries the hash, so write it last: an interrupted upsert gets retried
        vectors = vectors[1:] + vectors[:1]

        # Upsert in batches of 100
        batch_size = 100
        for start in range(0, len(vectors), batch_size):
            await asyncio.to_thread(
                self.index.upsert,
                vectors=vectors[start : start + batch_size],
                namespace=self.namespace,
            )

        self._indexed[document_id] = doc_hash
        logger.info(f"✅ Added {len(chunks)} chunks to Pinecone for doc: {document_id} ('{title}')")
        return len(chunks)

    def _delete_chunks(self, document_id: str):
        # Delete by ID prefix: metadata-filter deletes are not supported on all serverless indexes
        for page in self.index.list(prefix=f"{document_id}_chunk_", namespace=self.namespace):
            # Older SDKs yield lists of IDs; newer ones yield a page with .vectors
            ids = [v if isinstance(v, str) else v.id for v in getattr(page, "vectors", page)]
            if ids:
                self.index.delete(ids=ids, namespace=self.namespace)

    def delete_document(self, document_id: str):
        """Remove all chunks associated with a document_id."""
        if not self.enabled or not self.index:
            return
        try:
            self._indexed.pop(str(document_id), None)
            self._delete_chunks(str(document_id))
            logger.info(f"Deleted chunks for doc {document_id} from Pinecone")
        except Exception as e:
            logger.warning(f"Could not delete chunks for {document_id} from Pinecone: {e}")

    async def query_chunks(
        self,
        query: str,
        n_results: int = 5,
        allowed_document_ids: Optional[List[str]] = None,
        department: Optional[str] = None,
        classification: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Vector search top matching chunks in Pinecone with encrypted query vector & metadata filtering.
        """
        if not self.enabled or not self.index:
            return []

        embedder = self._get_embedder()
        query_vec = await embedder.embed_text(query)
        if hasattr(query_vec, "tolist"):
            query_vec = query_vec.tolist()
        encrypted_query_vec = self._encrypt_vector(query_vec)

        filter_clauses = []
        if allowed_document_ids and len(allowed_document_ids) > 0:
            str_ids = [str(x) for x in allowed_document_ids]
            filter_clauses.append({"documentId": {"$in": str_ids}})

        if department and department != "All":
            filter_clauses.append({"department": {"$in": [department, "All", ""]}})

        if classification:
            filter_clauses.append({"classification": {"$eq": classification}})

        where_filter = None
        if len(filter_clauses) == 1:
            where_filter = filter_clauses[0]
        elif len(filter_clauses) > 1:
            where_filter = {"$and": filter_clauses}

        results = await asyncio.to_thread(
            self.index.query,
            vector=encrypted_query_vec,
            top_k=n_results,
            filter=where_filter,
            include_metadata=True,
            namespace=self.namespace,
        )

        matched_chunks = []
        for match in results.get("matches", []):
            meta = match.get("metadata", {})
            chunk_text = self._decrypt_text(meta.get("text", ""))
            score = round(max(0.0, min(1.0, float(match.get("score", 0.0)))), 3)

            matched_chunks.append({
                "chunkId": match.get("id", ""),
                "documentId": meta.get("documentId"),
                "title": meta.get("title", "Untitled"),
                "department": meta.get("department", ""),
                "classification": meta.get("classification", "internal"),
                "chunkIndex": meta.get("chunkIndex", 0),
                "totalChunks": meta.get("totalChunks", 1),
                "content": chunk_text,
                "snippet": chunk_text[:250],
                "score": score,
                "relevanceScore": score,
                "metadata": meta,
            })

        return matched_chunks

    def count(self) -> int:
        if not self.enabled or not self.index:
            return 0
        try:
            stats = self.index.describe_index_stats()
            namespaces = stats.get("namespaces") or {}
            if self.namespace in namespaces:
                return int(namespaces[self.namespace].get("vector_count", 0))
            return int(stats.get("total_vector_count", 0)) if not self.namespace else 0
        except Exception:
            return 0
