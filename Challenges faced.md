# Challenges & Issues Faced in SecureRAG

A structured, comprehensive overview of the technical hurdles, architectural roadblocks, and production deployment challenges encountered throughout the entire lifecycle of the SecureRAG platform — from initial scratch development to full cloud production.

---

## 1. Early Development Phase (Building from Scratch)

### 1. Multi-Format File Ingestion & Parsing (PDF, DOCX, TXT, CSV)
* **Problem**: In early development, uploading non-plain-text files (such as PDFs, Word files, and rich documents) resulted in empty text, corrupted binary data in MongoDB, or runtime crashes during text processing.
* **Root Cause**: Browsers transmit uploaded files as binary buffers through `multipart/form-data`. Standard Node.js file handlers cannot parse complex file formats without specialized binary decoders.
* **Resolution**:
  - Integrated **`multer`** with disk/memory storage filters to safely capture binary uploads without file-corruption.
  - Installed and integrated **`pdf-parse`** to parse Adobe PDF binary streams and extract clean text.
  - Installed and integrated **`mammoth`** (`mammoth.extractRawText`) to extract clean text from Microsoft Word `.docx` documents without XML artifact pollution.
  - Implemented an ASCII/UTF-8 buffer recovery fallback for legacy `.doc` and plain-text files.

### 2. File Upload Validation & Content Synchronization
* **Problem**: Early Express validation threw `VALIDATION_ERROR: Content is required` whenever a user uploaded a PDF or Word document without typing text into the text area.
* **Root Cause**: Express-validator executed before `multer` processed the file buffer, or the validation rule strictly checked `req.body.content` without checking whether a file existed in `req.file`.
* **Resolution**:
  - Re-ordered Express middleware so `multer` runs before validation rules.
  - Configured custom conditional validation: if `req.file` exists, text extraction is permitted to run first and populate `content` before validation evaluates.

### 3. End-to-End Cryptographic Flow (AES-256-GCM & Vector Key Management)
* **Problem**: Encrypted payloads were failing authentication tag verification during decryption (`Error: Unsupported state or unable to authenticate data`).
* **Root Cause**: AES-GCM requires a unique Initialization Vector (IV) and Authentication Tag for each encryption operation. Early implementations stored only the ciphertext without bundling the corresponding IV, auth tag, and key ID.
* **Resolution**:
  - Standardized the cryptographic payload contract across backend and AI microservice:
    ```json
    {
      "ciphertext": "<hex>",
      "iv": "<hex>",
      "authTag": "<hex>",
      "keyId": "<uuid>"
    }
    ```
  - Added symmetric key derivation using PBKDF2 with SHA-256 and 32-byte keys for AES-256-GCM.

### 4. RBAC Authorization & Security Clearance Hierarchy
* **Problem**: Users with lower clearance levels could query documents they shouldn't see, or managers couldn't access documents from other departments.
* **Root Cause**: Early queries executed simple MongoDB lookups on `documentId` without filtering by user clearance and department access control lists (ACLs).
* **Resolution**:
  - Implemented a hierarchical clearance model: `public (1)` < `internal (2)` < `confidential (3)` < `restricted (4/5)`.
  - Added pre-query middleware (`checkDocumentAccess`, `checkDocumentPermission`) that compares user clearance level against document classification and checks explicit user/role ACL grants before returning data.

### 5. Vector Store Chunking & Metadata Loss
* **Problem**: Entire documents were being embedded as a single vector, causing poor semantic retrieval and hitting embedding model context limits (512 tokens).
* **Root Cause**: Absence of chunking logic before sending text to the embedding model.
* **Resolution**:
  - Implemented a chunking engine (~800 characters with 100-character overlap) in the AI service.
  - Attached RBAC metadata (`documentId`, `chunkIndex`, `department`, `classification`) to every chunk in ChromaDB to enable filtered similarity retrieval.

---

## 2. Local Microservice Integration Phase

### 6. MongoDB Duplicate Key Error on Content Hash (`E11000 duplicate key error`)
* **Problem**: Re-uploading documents or uploading files with matching content triggered an unhandled MongoDB 500 error due to a strict unique index constraint on `contentHash_1`.
* **Root Cause**: The schema in `backend/src/models/Document.js` enforced `{ unique: true }` directly on `contentHash`.
* **Resolution**:
  - Dropped the unique index in MongoDB, changing the schema to `{ index: true }`.
  - Added clean duplicate-detection logic in `document.controller.js` returning HTTP 409 (`DOCUMENT_ALREADY_EXISTS`) with descriptive error messaging.
  - Updated frontend to display an in-modal duplicate warning instead of a generic network failure.

### 7. Missing `datetime` Import in Python AI Service
* **Problem**: RAG orchestrator pipeline crashed during inference with: `NameError: name 'datetime' is not defined`.
* **Root Cause**: `ai-service/app/rag/orchestrator.py` called `datetime.utcnow()` without importing `from datetime import datetime`.
* **Resolution**:
  - Added `from datetime import datetime` to `orchestrator.py`.

### 8. Direct Google Gemini Routing (Silencing Ollama for Cloud/Demos)
* **Problem**: Local AI service defaulted to local Ollama LLMs, which requires 4GB–8GB of RAM — impossible to run on free cloud instances or during lightweight live demos.
* **Root Cause**: `LLMRouter` defaulted to local Ollama endpoints.
* **Resolution**:
  - Configured `ROUTING_RULE="external_only"` via environment variables.
  - Routed 100% of LLM inference directly to Google Gemini API (`gemini-3.5-flash-lite`).

---

## 3. Cloud Deployment Phase (Render, MongoDB Atlas & Networking)

### 9. Static Site Region Validation Error in Render Blueprint
* **Problem**: Deploying the Blueprint failed with: `services[2]: static sites cannot have a region`.
* **Root Cause**: In `render.yaml`, `securerag-frontend` was declared with `runtime: static` while also specifying `region: oregon` and `plan: free`. Render Static Sites are globally distributed CDN assets and do not accept region or plan parameters.
* **Resolution**:
  - Removed `region` and `plan` lines from the static frontend service in `render.yaml`.

### 10. MongoDB Atlas TLS Negotiation Error (`SSL alert number 80`)
* **Problem**: Backend failed to connect to Atlas with: `MongoNetworkError: SSL routines:ssl3_read_bytes:tlsv1 alert internal error (SSL alert number 80)`.
* **Root Cause**: Connection string copied into the environment had literal `<` and `>` brackets around the password (`<password>`), breaking URL parsing and TLS negotiation.
* **Resolution**:
  - Removed the angle brackets from the connection string in the environment variables.

### 11. AI Microservice Out of Memory (OOM) Crash on Startup
* **Problem**: Python AI service crashed continuously immediately after build with: `Out of memory (used over 512Mi)`.
* **Root Cause**: 
  - Standard `pip install torch` downloads full CUDA/GPU binaries (~1.5GB) that allocate shared GPU runtime memory even on CPU machines.
  - `SentenceTransformer` model weights were loaded synchronously on boot inside `app/main.py`, exceeding Render's 512MB RAM free tier limit before port 10000 could open.
* **Resolution**:
  - **CPU-Only PyTorch**: Updated `render.yaml` build command to `pip install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu && pip install --no-cache-dir -r requirement.txt`.
  - **Single Uvicorn Worker**: Added `--workers 1` to prevent process duplication.
  - **Lazy-Loaded Embeddings**: Refactored `embedder.py` so model weights load lazily on first document query, keeping boot RAM at ~80MB.

### 12. Frontend Husky Git Hook Build Failure
* **Problem**: Render frontend build failed with: `husky - .git can't be found (npm error command sh -c husky install)`.
* **Root Cause**: Frontend `package.json` had `"prepare": "husky install"`. Render builds from the subfolder `rootDir: frontend`, where the repository root `.git` folder does not exist.
* **Resolution**:
  - Removed the `"prepare"` script hook from `frontend/package.json`.
  - Updated `render.yaml` build command to `npm install --ignore-scripts && npm run build`.

### 13. Client-Side Private Hostname Resolution Failure (`ERR_NAME_NOT_RESOLVED`)
* **Problem**: Browser showed: `Failed to load resource: net::ERR_NAME_NOT_RESOLVED` and `WebSocket connection to 'wss://securerag-backend-o2e3/ws' failed`.
* **Root Cause**: `render.yaml` injected `property: host` into `VITE_API_URL`, returning the internal private network name (`securerag-backend-o2e3`). Because frontend code runs inside the user's browser, the browser cannot resolve Render's internal hostnames.
* **Resolution**:
  - Updated `frontend/src/constants/api.js` to automatically detect private Render hostnames and append `.onrender.com` (e.g. `https://securerag-backend-o2e3.onrender.com`).
  - Added protocol auto-detection for `https://` (HTTP) and `wss://` (WebSockets).

### 14. Frontend Blank Screen (`ReferenceError: API_BASE_URL is not defined`)
* **Problem**: React app rendered a completely blank screen with: `ReferenceError: API_BASE_URL is not defined` in `App.jsx`.
* **Root Cause**: `API_BASE_URL` was referenced in `App.jsx` for WebSocket resolution, but the import statement was missing from the file header.
* **Resolution**:
  - Added `import { API_BASE_URL } from './constants/api'` to `App.jsx`.

### 15. Admin Dashboard Rendering Failure (`TypeError: t.map is not a function`)
* **Problem**: Opening the Admin Dashboard resulted in a blank page with: `TypeError: t.map is not a function`.
* **Root Cause**: 
  - Several sub-services (`admin.service.js`, `role.service.js`, `userService.js`, `settingsService.js`) had hardcoded fallback `http://localhost:5000`. In the cloud build, they failed silently and returned undefined.
  - Components called `.map()` directly without validating whether the payload was an array.
* **Resolution**:
  - Pointed all admin, role, user, and settings services to the centralized `API_BASE_URL`.
  - Added `Array.isArray()` safety guards around all table and activity mappings in `AdminDashboard.jsx` and `RoleManagement.jsx`.

### 16. Fresh Database 401 Unauthorized for Admin & Personas
* **Problem**: Default admin and team accounts could not log in after fresh deployment (`401 Invalid credentials`).
* **Root Cause**: Seeder scripts had only been run on local MongoDB, leaving the fresh MongoDB Atlas cluster empty.
* **Resolution**:
  - Added automated seeding inside `DatabaseManager.connect()` in `backend/src/config/database.js`.
  - Automatically seeds default roles and specific named personas (`admin`, `manager_sarah`, `analyst_david`, `auditor_elena`, `viewer_kevin`) with their respective clearances and passwords on initial startup.

### 17. Document Upload HTTP 500 Due to Render Free Tier Private Networking
* **Problem**: Uploading documents failed with HTTP 500 (`Failed to upload document`).
* **Root Cause**: 
  - On **Render's Free Tier**, internal private network routing between free web services is blocked (free services can send outbound requests, but cannot receive inbound internal requests).
  - The backend attempted to call `http://securerag-ai-service/embeddings`, which failed to resolve internally.
* **Resolution**:
  - Updated `aiService.url` resolver in `backend/src/config/config.js` to automatically append `.onrender.com`, routing inter-service calls over public HTTPS.
  - Added an in-memory deterministic fallback vector generator in `backend/src/services/document.service.js` so document encryption and MongoDB storage never crash if the AI microservice is cold-starting.
