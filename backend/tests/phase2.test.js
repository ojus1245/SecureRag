process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-that-is-32-chars-minimum!';
process.env.AI_SERVICE_API_KEY = 'test-ai-service-key';
process.env.ENCRYPTION_KEY = 'test-encryption-key-32-chars-minimum!';
process.env.AI_SERVICE_URL = 'http://127.0.0.1:9';
process.env.ENABLE_AUDIT_LOGGING = 'true';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jwt = require('jsonwebtoken');

let mongod;
let app;
let User;
let Role;
let Document;
let AuditLog;
let adminUser;
let adminToken;
let aiClient;
let ragService;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), {
    runtimeAdapters: { os: require('os') }
  });

  Role = require('../src/models/Role');
  User = require('../src/models/User');
  Document = require('../src/models/Document');
  AuditLog = require('../src/models/AuditLog');
  aiClient = require('../src/utils/aiClient');
  ragService = require('../src/services/rag.service');
  app = require('../src/app');

  for (const r of Role.getDefaultRoles()) {
    await Role.updateOne({ name: r.name }, { $set: r }, { upsert: true });
  }
  const adminRole = await Role.findOne({ name: 'admin' });
  adminUser = await new User({
    username: 'phase2_admin',
    email: 'phase2_admin@example.com',
    password: 'StrongPassword123!',
    fullName: 'Phase 2 Admin',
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

beforeEach(async () => {
  await Document.deleteMany({});
  await AuditLog.deleteMany({});
  jest.restoreAllMocks();
});

describe('Phase 2: P4 background upload indexing & P10 audit logging', () => {
  test('P4: upload does not call /embeddings, replies immediately with indexStatus, and indexes in background', async () => {
    const aiPostSpy = jest.spyOn(aiClient, 'post');
    const addDocSpy = jest.spyOn(ragService, 'addDocument').mockResolvedValue({ success: true });

    const res = await request(app)
      .post('/api/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', 'Fast Upload Doc')
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from('Background indexing content here.'), 'fast.txt');

    expect(res.status).toBe(201);
    expect(res.body.data.indexStatus).toBe('pending');

    // Must NOT call /embeddings during upload
    const embeddingCalls = aiPostSpy.mock.calls.filter(([url]) => String(url).includes('/embeddings'));
    expect(embeddingCalls.length).toBe(0);

    // Wait briefly for background indexing promise to settle
    await new Promise((r) => setTimeout(r, 100));
    expect(addDocSpy).toHaveBeenCalledTimes(1);

    const stored = await Document.findById(res.body.data.id);
    expect(stored.indexStatus).toBe('indexed');
  });

  test('P4: failed background indexing marks indexStatus as failed without failing upload', async () => {
    jest.spyOn(ragService, 'addDocument').mockRejectedValue(new Error('Pinecone down'));

    const res = await request(app)
      .post('/api/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', 'Fail Index Doc')
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from('Some content that fails indexing.'), 'fail.txt');

    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 100));

    const stored = await Document.findById(res.body.data.id);
    expect(stored.indexStatus).toBe('failed');
    expect(stored.indexError).toContain('Pinecone down');
  });

  test('P10: auditLogger writes 1 row on finish without req/res bodies, no duplicate auth row, and AuditLog has TTL index', async () => {
    const res = await request(app)
      .post('/api/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', 'Audit Check Doc')
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from('Sensitive secret body text'), 'audit.txt');

    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 150));

    const logs = await AuditLog.find({}).lean();
    // Must be exactly 1 middleware audit log (no double res.json+res.send, no duplicate authenticate.js row)
    const requestLogs = logs.filter((l) => l.requestId);
    expect(requestLogs.length).toBe(1);
    expect(requestLogs[0].details.body).toBeUndefined();
    expect(requestLogs[0].details.response).toBeUndefined();

    // No duplicate authenticate.js row with details.method & timestamp only
    const authLogs = logs.filter((l) => l.details && l.details.event === undefined && !l.requestId && l.action === 'DOCUMENT_CREATE');
    expect(authLogs.length).toBe(0);

    // AuditLog schema must have a TTL index
    const ttlIndexes = AuditLog.schema.indexes().filter(([, opts]) => typeof opts.expireAfterSeconds === 'number');
    expect(ttlIndexes.length).toBeGreaterThan(0);
  });
});
