"""
Phase 4 TDD tests for P13 (Gemini SSE streaming in ExternalLLMClient).
"""

import asyncio


def test_p13_external_llm_client_streams_sse_chunks(monkeypatch):
    import app.llm.external_client as ec

    seen = {}

    class FakeStreamResponse:
        def raise_for_status(self):
            pass

        async def aiter_lines(self):
            yield 'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}'
            yield ""
            yield 'data: {"candidates":[{"content":{"parts":[{"text":"world!"}]}}]}'

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

    class FakeClient:
        def __init__(self, *a, **k):
            seen["timeout"] = k.get("timeout")

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        def stream(self, method, url, json=None, headers=None):
            seen["url"] = url
            seen["headers"] = headers
            return FakeStreamResponse()

    monkeypatch.setattr(ec.httpx, "AsyncClient", FakeClient)

    async def collect():
        client = ec.ExternalLLMClient(api_key="SECRET-KEY")
        return [c async for c in client.stream_generate("Say hello")]

    chunks = asyncio.run(collect())
    assert chunks == ["Hello ", "world!"]
    assert "streamGenerateContent" in seen["url"]
    assert "SECRET-KEY" not in seen["url"]
    assert seen["headers"]["x-goog-api-key"] == "SECRET-KEY"
