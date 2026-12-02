process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-that-is-32-chars-minimum!';
process.env.AI_SERVICE_API_KEY = 'test-ai-service-key';
process.env.ENCRYPTION_KEY = 'test-master-encryption-key-32bytes!!';
process.env.AI_SERVICE_URL = 'http://127.0.0.1:9';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jwt = require('jsonwebtoken');
const { Readable } = require('stream');

let mongod;
let app;
let User;
let Role;
let adminUser;
let adminToken;
let documentService;
let aiService;
let aiClient;
let ragService;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), {
    runtimeAdapters: { os: require('os') }
  });

  Role = require('../src/models/Role');
  User = require('../src/models/User');
  documentService = require('../src/services/document.service');
  aiService = require('../src/services/ai.service');
  aiClient = require('../src/utils/aiClient');
  ragService = require('../src/services/rag.service');
  app = require('../src/app');

  for (const r of Role.getDefaultRoles()) {
    await Role.updateOne({ name: r.name }, { $set: r }, { upsert: true });
  }
  const adminRole = await Role.findOne({ name: 'admin' });
  adminUser = await new User({
    username: 'phase4_admin',
    email: 'phase4_admin@example.com',
    password: 'StrongPassword123!',
    fullName: 'Phase 4 Admin',
    department: 'Security & Compliance',
    securityClearance: 'restricted',
    role: adminRole._id,
    isActive: true
  }).save();

  adminToken = jwt.sign(
    {
      userId: adminUser._id.toString(),
      username: adminUser.username,
      role: 'admin',
      permissions: ['*'],
      tokenVersion: 0,
      type: 'access'
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'secure-rag', audience: 'secure-rag-users' }
  );
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(() => {
  jest.restoreAllMocks();
});

describe('Phase 4: real encryption, 60s timeout & WebSocket streaming', () => {
  test('real AES-256-GCM encryption round-trips and detects tampering', async () => {
    const plaintext = 'Confidential HR policy: 18 days annual leave.';
    const enc = await documentService.encryptContent(plaintext);
    expect(enc.ciphertext).toContain(':'); // iv:authTag:ciphertext format
    expect(enc.keyId).toBe('master-v1');

    const dec = await documentService.decryptContent(enc.ciphertext);
    expect(dec).toBe(plaintext);

    // Tampering with ciphertext must fail GCM auth tag verification
    const parts = enc.ciphertext.split(':');
    parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith('00') ? 'ff' : '00');
    await expect(documentService.decryptContent(parts.join(':'))).rejects.toThrow();
  });

  test('P13: aiService.generateResponse enforces 60s timeout', async () => {
    const postSpy = jest.spyOn(aiClient, 'post').mockResolvedValue({
      data: { text: 'ok', citations: [] },
      headers: {}
    });

    await aiService.generateResponse('test', []);
    const [, , axiosOpts] = postSpy.mock.calls[0];
    expect(axiosOpts.timeout).toBe(60000);
  });

  test('P13: chat query with stream=true broadcasts stream_chunk and stream_end over WebSocket', async () => {
    const broadcasts = [];
    app.broadcastToChannel = (channel, data, userId) => {
      broadcasts.push({ channel, data, userId });
    };

    jest.spyOn(ragService, 'retrieveRelevantDocuments').mockResolvedValue({ documents: [] });
    jest.spyOn(aiClient, 'post').mockImplementation(async (url) => {
      if (String(url).includes('/safety/check')) {
        return { data: { safe: true, score: 1 } };
      }
      if (String(url).includes('/generate/stream')) {
        const stream = Readable.from([
          'data: {"chunk":"Hello "}\n\n',
          'data: {"chunk":"world!"}\n\n',
          'data: {"done":true,"citations":[]}\n\n'
        ]);
        return { data: stream, headers: {} };
      }
      return { data: { text: 'fallback', citations: [] }, headers: {} };
    });

    const res = await request(app)
      .post('/api/chat/query')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Say hello', conversationId: 'conv-stream-1', stream: true });

    expect(res.status).toBe(200);
    expect(res.body.data.response).toBe('Hello world!');
    const chunkEvents = broadcasts.filter((b) => b.data.type === 'stream_chunk');
    expect(chunkEvents.map((b) => b.data.chunk)).toEqual(['Hello ', 'world!']);
    expect(broadcasts.some((b) => b.data.type === 'stream_end')).toBe(true);
  });
});
