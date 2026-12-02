"""
External LLM Client for Google Gemini API
"""

import json
import logging
import os
from typing import Dict, Any, Optional, AsyncGenerator
import httpx
from datetime import datetime
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger(__name__)

# httpx logs every request URL at INFO; keep it (and anything it may contain) out of the logs
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


class ExternalLLMClient:
    """Client for Google Gemini API"""

    def __init__(self, api_key: Optional[str] = None):
        # Prefer constructor arg, fall back to env
        self.api_key = api_key or os.getenv("GEMINI_API_KEY", "")
        self.model = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
        self.base_url = "https://generativelanguage.googleapis.com/v1beta"
        self.timeout = 25
        self.max_retries = 1

        self.stats = {
            "total_requests": 0,
            "successful_requests": 0,
            "failed_requests": 0,
        }

    async def generate(self,
                       prompt: str,
                       options: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Generate response using Gemini API"""
        options = options or {}
        start_time = datetime.now()
        self.stats["total_requests"] += 1

        if not self.api_key:
            return {
                "text": "",
                "error": "GEMINI_API_KEY not configured",
                "provider": "external",
                "response_time": 0,
                "timestamp": datetime.now().isoformat()
            }

        # Candidate models to try in order of preference
        models_to_try = [self.model]
        if "gemini-flash-lite-latest" not in models_to_try:
            models_to_try.append("gemini-flash-lite-latest")

        last_error = None

        for current_model in models_to_try:
            try:
                url = f"{self.base_url}/models/{current_model}:generateContent"
                headers = {"x-goog-api-key": self.api_key}

                payload = {
                    "contents": [{
                        "parts": [{"text": prompt}]
                    }],
                    "generationConfig": {
                        "temperature": options.get("temperature", 0.7),
                        "maxOutputTokens": options.get("max_tokens", 800)
                    }
                }

                async with httpx.AsyncClient(timeout=self.timeout) as client:
                    response = await client.post(url, json=payload, headers=headers)
                    response.raise_for_status()
                    data = response.json()

                # Extract text from Gemini response
                text = ""
                try:
                    text = data["candidates"][0]["content"]["parts"][0]["text"]
                except (KeyError, IndexError):
                    logger.warning(f"Unexpected Gemini response shape: {data}")

                elapsed = (datetime.now() - start_time).total_seconds()
                logger.info(f"Gemini generation ({current_model}): {len(text)} chars in {elapsed:.2f}s")

                self.stats["successful_requests"] += 1

                return {
                    "text": text.strip(),
                    "model": current_model,
                    "provider": "external",
                    "usage": data.get("usageMetadata", {}),
                    "confidence": 0.95,
                    "response_time": elapsed,
                    "timestamp": datetime.now().isoformat()
                }

            except Exception as e:
                logger.warn(f"Gemini generation failed with model {current_model}: {str(e)}")
                last_error = e

        logger.error(f"All Gemini models failed: {str(last_error)}", exc_info=True)
        self.stats["failed_requests"] += 1
        return {
            "text": "",
            "error": str(last_error),
            "provider": "external",
            "response_time": (datetime.now() - start_time).total_seconds(),
            "timestamp": datetime.now().isoformat()
        }

    async def stream_generate(
        self,
        prompt: str,
        options: Optional[Dict[str, Any]] = None,
    ) -> AsyncGenerator[str, None]:
        """Stream response chunks from Gemini SSE API."""
        options = options or {}
        if not self.api_key:
            return

        url = f"{self.base_url}/models/{self.model}:streamGenerateContent?alt=sse"
        headers = {"x-goog-api-key": self.api_key}
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": options.get("temperature", 0.7),
                "maxOutputTokens": options.get("max_tokens", 800),
            },
        }

        async with httpx.AsyncClient(timeout=60) as client:
            async with client.stream("POST", url, json=payload, headers=headers) as response:
                response.raise_for_status()
                async for line in response.aiter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    raw = line[5:].strip()
                    if not raw or raw == "[DONE]":
                        continue
                    try:
                        chunk_data = json.loads(raw)
                        text = chunk_data["candidates"][0]["content"]["parts"][0]["text"]
                        if text:
                            yield text
                    except Exception:
                        continue

    async def generate_stream(self,
                              prompt: str,
                              options: Optional[Dict[str, Any]] = None) -> AsyncGenerator[str, None]:
        """Stream response chunks from Gemini SSE API."""
        async for chunk in self.stream_generate(prompt, options):
            yield chunk

    def check_health(self) -> Dict[str, Any]:
        """Report configuration status"""
        return {
            "status": "configured" if self.api_key else "not_configured",
            "model": self.model
        }

    def get_statistics(self) -> Dict[str, Any]:
        return {
            **self.stats,
            "success_rate": (
                self.stats["successful_requests"] / self.stats["total_requests"]
                if self.stats["total_requests"] > 0 else 0
            ),
            "timestamp": datetime.now().isoformat()
        }
