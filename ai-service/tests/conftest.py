"""Test setup: configure the environment before the app is imported, and never touch real data."""
import os
import pathlib
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

os.environ["AI_SERVICE_API_KEY"] = "test-key"
os.environ["PINECONE_API_KEY"] = ""   # empty: the Pinecone store stays disabled, nothing is contacted
os.environ["GEMINI_API_KEY"] = ""
os.environ["ENCRYPTION_KEY"] = "test-encryption-key"
os.environ["APP_ENV"] = "development"
os.environ.pop("RENDER", None)

# The retriever reads/writes vector_store.json in the working directory: use a scratch one
os.chdir(tempfile.mkdtemp())
