import asyncio
import logging

import pytest
from fastapi.testclient import TestClient

from app.main import app

KEY = {"X-API-Key": "test-key"}


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def test_health_is_public(client):
    assert client.get("/health").status_code == 200


@pytest.mark.parametrize("method,path", [
    ("get", "/rag/documents"),
    ("delete", "/rag/documents/abc"),
    ("post", "/embeddings"),
    ("post", "/rag/retrieve"),
    ("post", "/rag/generate"),
    ("post", "/generate"),
    ("post", "/safety/check"),
    ("post", "/encrypt/content"),
])
def test_protected_routes_reject_missing_and_wrong_key(client, method, path):
    assert getattr(client, method)(path).status_code == 401
    assert getattr(client, method)(path, headers={"X-API-Key": "wrong"}).status_code == 401


def test_correct_key_is_accepted(client):
    res = client.get("/rag/documents", headers=KEY)
    assert res.status_code == 200
    assert res.json()["success"] is True


def test_no_cross_origin_access_by_default(client):
    res = client.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in res.headers


def test_production_refuses_to_start_without_api_key(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("AI_SERVICE_API_KEY", "")
    with pytest.raises(RuntimeError, match="AI_SERVICE_API_KEY"):
        with TestClient(app):
            pass


def test_production_requires_an_encryption_key(monkeypatch):
    from app.retrieval.pinecone_store import PineconeVectorStore

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("ENCRYPTION_KEY", "")
    with pytest.raises(RuntimeError, match="ENCRYPTION_KEY"):
        PineconeVectorStore()


def test_gemini_key_goes_in_a_header_not_the_url(monkeypatch):
    import app.llm.external_client as ec

    seen = {}

    class FakeResponse:
        def raise_for_status(self):
            pass

        def json(self):
            return {"candidates": [{"content": {"parts": [{"text": "hi"}]}}]}

    class FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, json=None, headers=None):
            seen["url"], seen["headers"] = url, headers
            return FakeResponse()

    monkeypatch.setattr(ec.httpx, "AsyncClient", FakeClient)
    result = asyncio.run(ec.ExternalLLMClient(api_key="SECRET-KEY").generate("prompt"))

    assert result["text"] == "hi"
    assert "SECRET-KEY" not in seen["url"]
    assert seen["headers"]["x-goog-api-key"] == "SECRET-KEY"


def test_httpx_request_urls_are_not_logged_at_info():
    import app.main  # noqa: F401  (configures logging on import)

    assert logging.getLogger("httpx").getEffectiveLevel() >= logging.WARNING


def test_pinecone_namespace_isolation(monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from app.retrieval.pinecone_store import PineconeVectorStore

    calls = []

    class FakeIndex:
        def fetch(self, ids, namespace=None):
            calls.append(("fetch", namespace))
            return SimpleNamespace(vectors={})

        def list(self, prefix=None, namespace=None):
            calls.append(("list", namespace))
            return [["doc1_chunk_0"]]

        def delete(self, ids, namespace=None):
            calls.append(("delete", namespace))

        def upsert(self, vectors, namespace=None):
            calls.append(("upsert", namespace))

        def query(self, vector, top_k, filter=None, include_metadata=True, namespace=None):
            calls.append(("query", namespace))
            return {"matches": []}

    class FakeEmbedder:
        async def embed_batch(self, texts):
            return [[0.1] * 384 for _ in texts]

        async def embed_text(self, text):
            return [0.1] * 384

    store = PineconeVectorStore(embedder=FakeEmbedder(), namespace="prod")
    store.enabled = True
    store.index = FakeIndex()

    store.load_index_state(["doc1"])
    asyncio.run(store.add_document("doc1", "hello world", {"title": "T"}))
    asyncio.run(store.query_chunks("hello", n_results=3))

    assert calls, "Expected Pinecone index methods to be called"
    assert all(ns == "prod" for _, ns in calls)
    assert {op for op, _ in calls} == {"fetch", "list", "delete", "upsert", "query"}
