# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Privacy-aware RAG knowledge base made of three services: `frontend/` (React 18 + Vite + MUI + Redux Toolkit, :3000), `backend/` (Express 5 + Mongoose, CommonJS, :5000) and `ai-service/` (FastAPI, :8000). The browser only talks to the backend; the backend calls the AI service over HTTP. Generation uses Gemini, vectors go to Pinecone, everything else lives in MongoDB.

README.md is partly outdated (Ollama/FAISS/ChromaDB, PostgreSQL, `models/`, `POST /api/chat`). `Challenges faced.md` records why many deployment workarounds exist; check it before removing something that looks odd.

## Commands

```powershell
.\start-all.bat      # launch all three (expects ai-service\venv)

# backend
cd backend; npm install; npm run dev        # nodemon; `npm start` for plain node
npm run seed:roles                          # also: node src/scripts/seedAdmin.js, clearDocuments.js

# ai-service (run from this directory: persistence paths and .env are CWD-relative)
cd ai-service; python -m venv venv; .\venv\Scripts\activate; pip install -r requirement.txt   # singular filename
uvicorn app.main:app --reload --port 8000

# frontend
cd frontend; npm install; npm run dev       # build: npm run build
npm run lint                                # format: npm run format
```

- **Tests:** `cd backend; npm test` (Jest + supertest on an in-memory MongoDB; the first run downloads a `mongod` binary of about 75 MB). `cd ai-service; pip install -r requirements-dev.txt; pytest`. Add `-t "name"` / `-k name` to run one test. Frontend has none (its Jest config references a missing `src/test/setup.js`). Under Jest, `mongoose.connect` needs `{ runtimeAdapters: { os: require('os') } }` because the driver loads `os` with a dynamic import that Jest's sandbox rejects.
- **Lint:** the frontend has a large existing baseline of errors (~300), so compare against it. Backend ESLint 10 has no config file, so `npx eslint` fails.
- **Env:** each service reads its own gitignored `.env`; see the `.env.example` files at the root and in `ai-service/`. Minimum is `MONGODB_URI`, `JWT_SECRET`, `AI_SERVICE_URL` (backend) and `GEMINI_API_KEY`, `PINECONE_API_KEY`, `ENCRYPTION_KEY` (AI service).
- **Deployment:** `render.yaml` (Render free tier, 512 MB) is the real target. Keep embedding model loading lazy, CPU-only torch and one uvicorn worker.
- **Docker** does not currently work end to end: `docker/ai.Dockerfile` copies a `models/` directory that is not in the repo, and the backend rewrites `http://ai-service:8000` (see URL resolution below).

## Request flows

**Upload** (`document.controller.js` → `document.service.js` → `rag.service.js`): multer → text extraction (pdf-parse/mammoth) → clearance check → duplicate check by title or content hash (409 `DOCUMENT_ALREADY_EXISTS`) → encrypt and embed → save to Mongo → `POST /rag/documents`. Indexing failures are logged, not returned. If the AI service is down, `getEmbedding` substitutes a hash-derived 384-dim vector rather than failing.

**Chat** (`POST /api/chat/query`, `chat.controller.js`):
1. AI service `/safety/check`. The classifier itself fails closed, but the controller fails **open** if the service is unreachable.
2. `ragService.getAccessibleDocuments` computes what the user may read, up to 1000 documents.
3. `/rag/retrieve` receives those IDs plus each document's full content as `candidates`. The retriever tries Pinecone, then falls back to keyword scoring.
4. The backend reloads the matched documents from Mongo, so **whole documents, not the matched chunks**, go to the LLM.
5. `/generate` → `LLMRouter`, which truncates combined context to 6000 characters, builds citations and confidence, and uses an extractive fallback if the LLM is unavailable.
6. The exchange is saved to `Conversation`; progress is broadcast on WebSocket `/ws`, channel `conversation:<id>`.

`RAGOrchestrator` (`/rag/generate`) with its context/prompt/citation builders is a parallel path that chat does **not** use. Change prompts in `llm/router.py`.

`ROUTING_RULE` defaults to `external_only` (Gemini); Ollama is only used under other rules.

## Access control

- Authorization is enforced in the backend. The AI service trusts the document IDs it is given, and only checks a shared key: every route except `/health` needs `X-API-Key` = `AI_SERVICE_API_KEY` (the backend sends it through `backend/src/utils/aiClient.js`; use that client, not bare axios, for AI calls). Production (Render, or `APP_ENV=production`) refuses to start without that key, `ENCRYPTION_KEY`, and a strong `JWT_SECRET`.
- Registration ignores any department or clearance the client sends: new users are `viewer`, `public`, `Unassigned`. Non-admins can only assign roles ranking below their own and clearances up to their own, cannot change departments, and cannot manage users ranking at or above them (`checkCanGrant` / `canManageTarget` in `user.controller.js`).
- Tokens carry `type` (`access` / `refresh`) and `tokenVersion`; both are checked strictly. Logout, password change and reset bump `tokenVersion`, which revokes every session of that user.
- Batch document operations check each document (`selectModifiableDocuments` in `document.controller.js`); uploads are held in memory and never written to disk or served.
- WebSocket (`backend/src/websocket.js`): the first message must be `{type:'auth', token}`; channels are private per user, and `app.broadcastToChannel(channel, data, userId)` only reaches that user.
- Route chain: `authenticate` → `authorize('resource:action')` (any listed permission suffices; `admin` bypasses) → `checkDocumentAccess` → `checkDocumentPermission`.
- Classification order is `public < internal < confidential < restricted`, compared with `user.securityClearance`. This array is duplicated across files.
- Document access rules exist **twice** and must be kept in sync: `middleware/documentACL.js` (REST) and `getAccessibleDocuments` in `rag.service.js` (chat). They already differ: chat has no admin bypass.
- Role permissions are defined in `models/Role.js`. `config/database.js` seeds roles on every startup. The first admin is created from `ADMIN_EMAIL` / `ADMIN_PASSWORD` only when no admin exists. Demo personas (well-known passwords) are created only when `SEED_DEMO_USERS=true`, and existing accounts are never modified. Note `UserManagement.jsx` still gives every admin-created user the password `Temp@123456`.

## Encryption: what is real

- Mongo stores plaintext `content` next to `encryptedContent`, and RAG depends on the plaintext.
- `document.service.js` key storage is a mock: each random key is discarded, and IV and auth tag are not saved, so `encryptedContent` and `encryptedEmbedding` cannot be decrypted.
- Pinecone encryption (`pinecone_store.py`) is real: vectors get a permutation and sign flip, chunk text gets Fernet, both derived from `ENCRYPTION_KEY`. Changing that key invalidates the index. Other metadata, including titles, is plaintext.
- `ai-service/vector_store.json` (gitignored) is the legacy local store holding document plaintext.

## Known traps

- Pinecone failures are caught and retrieval silently becomes keyword-only. Check `method` in the `/rag/retrieve` response (`chromadb_vector` means Pinecone).
- Documents are indexed on upload and, if missing or changed, on the next chat query (`retriever._index_candidates`, 20s budget). Change detection uses `contentHash` on chunk 0 in Pinecone, so chunk 0 must be written last. Nothing is indexed at startup, to keep model loading lazy.
- `retriever.chroma_store` is actually a `PineconeVectorStore`, and "chroma" names and logs refer to Pinecone. `chroma_store.py` is unused.
- The retriever's result cache has no TTL; it is cleared whenever the index changes, and fallback results are not cached.
- The backend calls AI endpoints that do not exist: `PUT /rag/documents/:id`, `/suggestions`, `/classify`, `/entities`, `/summarize`, `/models`.
- `rag/Citation_generator.py` has a capital C; imports try both spellings for Linux.
- URL resolution: `backend/src/config/config.js` and `frontend/src/constants/api.js` append `.onrender.com` to dotless non-localhost hosts and force https on non-local ones.
- Express sanitization HTML-escapes `<` and `>` in every body, param and query string.
- Rate limiting and audit middleware default to on in production and off elsewhere; `ENABLE_RATE_LIMITING` / `ENABLE_AUDIT_LOGGING` override either way, and the production rate limit defaults to 600 per 15 minutes. Explicit `auditService.logEvent` calls in controllers are not gated by the latter.
- PostgreSQL (`database/`) is not used by any service; Redis is optional.

## Frontend notes

- State is Redux (`src/store`) accessed through `src/hooks`. `context/ChatContext.jsx`, `components/chat/WelcomeScreen.jsx` and `components/ui/Sidebar.jsx` are dead code (they depend on a nonexistent `services/api`).
- `adminService.js` re-exports `admin.service.js`; `role.service.js` and `roleService.js` also both exist. Check which one is imported before editing.
- Take URLs from `src/constants/api.js`; never hardcode localhost. Some endpoints listed there have no backend route. Guard API payloads with `Array.isArray()` before mapping.
