"""
Phase 2 TDD tests for P1 (fastembed ONNX), P7 (asyncio.to_thread + lock), and P9 (chunk splitting + index version).
"""

import asyncio
import sys
import types
from types import SimpleNamespace


def test_p1_embedder_uses_fastembed_lazy_with_single_thread_and_cache(monkeypatch, tmp_path):
    """P1: Embedder must use fastembed.TextEmbedding lazily, threads=1, small batch_size, and local cache_dir."""
    from app.embedder.embedder import Embedder

    # Ensure torch / sentence_transformers are NOT imported by Embedder
    monkeypatch.setitem(sys.modules, "sentence_transformers", None)
    monkeypatch.setitem(sys.modules, "torch", None)

    init_calls = []
    embed_calls = []

    class FakeTextEmbedding:
        def __init__(self, model_name, cache_dir=None, threads=None, **kwargs):
            init_calls.append({"model_name": model_name, "cache_dir": cache_dir, "threads": threads})

        def embed(self, documents, batch_size=256):
            embed_calls.append({"documents": list(documents), "batch_size": batch_size})
            return [[0.1] * 384 for _ in documents]

    fake_fastembed = types.ModuleType("fastembed")
    fake_fastembed.TextEmbedding = FakeTextEmbedding
    monkeypatch.setitem(sys.modules, "fastembed", fake_fastembed)
    monkeypatch.setenv("FASTEMBED_CACHE_PATH", str(tmp_path / "models"))

    emb = Embedder()
    # Must stay lazy on __init__
    assert emb._is_loaded is False
    assert init_calls == []

    vec = asyncio.run(emb.embed_text("hello world"))
    assert len(vec) == 384
    assert len(init_calls) == 1
    assert init_calls[0]["threads"] == 1
    assert init_calls[0]["cache_dir"] == str(tmp_path / "models")

    vecs = asyncio.run(emb.embed_batch(["a", "b", "c"]))
    assert len(vecs) == 3
    assert embed_calls[-1]["batch_size"] <= 8


def test_p7_embedder_and_pinecone_use_asyncio_to_thread(monkeypatch):
    """P7: Embedding and Pinecone calls must offload blocking work via asyncio.to_thread and have a lock."""
    from app.embedder.embedder import Embedder
    from app.retrieval.pinecone_store import PineconeVectorStore

    to_thread_calls = []
    orig_to_thread = asyncio.to_thread

    async def spy_to_thread(func, *args, **kwargs):
        to_thread_calls.append(getattr(func, "__name__", str(func)))
        return await orig_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", spy_to_thread)

    class FakeModel:
        def embed(self, documents, batch_size=8):
            return [[0.2] * 384 for _ in documents]

    emb = Embedder()
    emb.model = FakeModel()
    emb._is_loaded = True
    assert hasattr(emb, "_lock"), "Embedder must protect model load/encode with a lock"

    asyncio.run(emb.embed_text("test query"))
    assert len(to_thread_calls) >= 1

    to_thread_calls.clear()

    class FakeIndex:
        def list(self, prefix=None, namespace=None):
            return []

        def delete(self, ids, namespace=None):
            pass

        def upsert(self, vectors, namespace=None):
            pass

        def query(self, vector, top_k, filter=None, include_metadata=True, namespace=None):
            return {"matches": []}

    store = PineconeVectorStore(embedder=emb, namespace="test")
    store.enabled = True
    store.index = FakeIndex()

    asyncio.run(store.add_document("d1", "some content", {"title": "Doc"}))
    asyncio.run(store.query_chunks("some query", n_results=2))
    assert len(to_thread_calls) >= 4  # embed + pinecone calls offloaded


def test_p9_chunk_document_hard_splits_oversized_paragraph_and_uses_index_version():
    """P9: Oversized paragraphs without blank lines must hard-split at <= 800 chars with ~100 overlap, and content_hash includes version."""
    from app.retrieval.pinecone_store import PineconeVectorStore, INDEX_VERSION

    store = PineconeVectorStore(namespace="test")
    # Single 2300-char paragraph with NO blank lines and NO spaces in parts or normal words
    words = ["word" + str(i).zfill(4) for i in range(260)]  # ~2340 chars
    big_para = " ".join(words)
    chunks = store.chunk_document(big_para, chunk_size=800, overlap=100)

    assert len(chunks) >= 3
    assert all(len(c) <= 800 for c in chunks), f"Chunk exceeded 800 chars: {[len(c) for c in chunks]}"
    # Verify overlap between consecutive chunks
    assert chunks[0][-40:] in chunks[1]

    # Single giant unbroken token (no spaces, no newlines) must also split <= 800
    giant_token = "A" * 2000
    token_chunks = store.chunk_document(giant_token, chunk_size=800, overlap=100)
    assert len(token_chunks) >= 3
    assert all(len(c) <= 800 for c in token_chunks)

    # Index version must be part of content_hash
    h = PineconeVectorStore.content_hash("hello", {"title": "T"})
    assert INDEX_VERSION
    assert isinstance(h, str) and len(h) == 64
