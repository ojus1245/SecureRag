"""
Phase 3 TDD tests for P2/P3 (ID+hash candidate retrieval returning needsIndexing without blocking)
and P8 (returning multiple matching chunks per document).
"""

import asyncio
from types import SimpleNamespace


def test_p2_p3_p8_retrieve_accepts_hash_candidates_returns_needs_indexing_and_multi_chunks():
    from app.retrieval.retriever import DocumentRetriever

    retriever = DocumentRetriever(persist_path="nonexistent_p3_store.json")

    class FakeStore:
        enabled = True

        def load_index_state(self, doc_ids):
            pass

        def is_indexed(self, doc_id, content, metadata):
            return False

        def is_hash_indexed(self, doc_id, index_hash):
            return doc_id == "doc_indexed"

        async def add_document(self, *a, **k):
            raise AssertionError("P3: /rag/retrieve must NOT index synchronously during chat")

        async def query_chunks(self, query, n_results=5, allowed_document_ids=None, **kwargs):
            return [
                {
                    "chunkId": "doc_indexed_chunk_0",
                    "documentId": "doc_indexed",
                    "title": "Handbook",
                    "department": "Operations",
                    "classification": "internal",
                    "chunkIndex": 0,
                    "content": "First relevant chunk",
                    "snippet": "First relevant chunk",
                    "score": 0.92,
                    "relevanceScore": 0.92,
                    "metadata": {},
                },
                {
                    "chunkId": "doc_indexed_chunk_2",
                    "documentId": "doc_indexed",
                    "title": "Handbook",
                    "department": "Operations",
                    "classification": "internal",
                    "chunkIndex": 2,
                    "content": "Second relevant chunk from same doc",
                    "snippet": "Second relevant chunk from same doc",
                    "score": 0.88,
                    "relevanceScore": 0.88,
                    "metadata": {},
                },
            ]

    retriever.chroma_store = FakeStore()

    result = asyncio.run(
        retriever.retrieve(
            query="handbook policy",
            document_ids=["doc_indexed", "doc_stale"],
            top_k=5,
            candidates_override=[
                {"id": "doc_indexed", "indexHash": "h1"},
                {"id": "doc_stale", "indexHash": "h2"},
            ],
        )
    )

    assert result["needsIndexing"] == ["doc_stale"]
    # P8: both chunks from doc_indexed are returned (not deduplicated to 1 per document)
    assert len(result["documents"]) == 2
    assert result["documents"][0]["content"] == "First relevant chunk"
    assert result["documents"][1]["content"] == "Second relevant chunk from same doc"
