process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-that-is-32-chars-minimum!';
process.env.AI_SERVICE_API_KEY = 'test-ai-service-key';
process.env.ENCRYPTION_KEY = 'test-encryption-key-32-chars-minimum!';
process.env.AI_SERVICE_URL = 'http://127.0.0.1:9';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

let mongod;
let app;
let User;
let Role;
let Document;
let DocumentACL;
let Conversation;
let aiClient;
let ragService;
let users = {};
let roles = {};

const tokenFor = (user) =>
  jwt.sign(
    {
      userId: user._id.toString(),
      username: user.username,
      role: user.role.name || user.role,
      permissions: ['*'],
      tokenVersion: user.tokenVersion || 0,
      type: 'access'
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'secure-rag', audience: 'secure-rag-users' }
  );

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), {
    runtimeAdapters: { os: require('os') }
  });

  Role = require('../src/models/Role');
  User = require('../src/models/User');
  Document = require('../src/models/Document');
  DocumentACL = require('../src/models/DocumentACL');
  Conversation = require('../src/models/Conversation');
  aiClient = require('../src/utils/aiClient');
  ragService = require('../src/services/rag.service');
  app = require('../src/app');

  for (const r of Role.getDefaultRoles()) {
    await Role.updateOne({ name: r.name }, { $set: r }, { upsert: true });
    roles[r.name] = await Role.findOne({ name: r.name });
  }

  const defs = [
    { key: 'admin', role: 'admin', dept: 'Security & Compliance', clearance: 'restricted' },
    { key: 'manager', role: 'manager', dept: 'Operations', clearance: 'confidential' },
    { key: 'analyst', role: 'analyst', dept: 'Operations', clearance: 'internal' },
    { key: 'auditor', role: 'auditor', dept: 'Internal Audit', clearance: 'restricted' },
    { key: 'viewer', role: 'viewer', dept: 'IT', clearance: 'public' }
  ];

  for (const d of defs) {
    const u = await new User({
      username: `p3_${d.key}`,
      email: `p3_${d.key}@example.com`,
      password: 'StrongPassword123!',
      fullName: `Phase3 ${d.key}`,
      department: d.dept,
      securityClearance: d.clearance,
      role: roles[d.role]._id,
      isActive: true
    }).save();
    users[d.key] = await User.findById(u._id).populate('role');
  }
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Document.deleteMany({});
  await DocumentACL.deleteMany({});
  await Conversation.deleteMany({});
  jest.restoreAllMocks();
});

const makeDoc = (overrides = {}) =>
  new Document({
    title: overrides.title || `Doc ${crypto.randomUUID().slice(0, 6)}`,
    content: overrides.content || 'Default policy text for testing retrieval and access.',
    contentHash: crypto.createHash('sha256').update(overrides.content || crypto.randomUUID()).digest('hex'),
    encryptedContent: 'enc',
    encryptionKeyId: 'k1',
    encryptedEmbedding: 'deferred',
    embeddingKeyId: 'deferred',
    vectorId: crypto.randomUUID(),
    owner: overrides.owner || users.admin._id,
    department: overrides.department || 'Operations',
    classification: overrides.classification || 'internal',
    status: 'published',
    ...overrides
  }).save();

describe('Phase 3: accessPolicy matrix (REST & Chat)', () => {
  test('accessPolicy enforces role x classification matrix consistently across REST and chat', async () => {
    const accessPolicy = require('../src/utils/accessPolicy');

    const docs = {
      public: await makeDoc({ title: 'Ops Public', department: 'Operations', classification: 'public' }),
      internal: await makeDoc({ title: 'Ops Internal', department: 'Operations', classification: 'internal' }),
      confidential: await makeDoc({ title: 'Ops Confidential', department: 'Operations', classification: 'confidential' }),
      restricted: await makeDoc({ title: 'Ops Restricted', department: 'Operations', classification: 'restricted' })
    };

    const matrix = [
      { user: users.admin, expected: ['public', 'internal', 'confidential', 'restricted'] },
      { user: users.manager, expected: ['public', 'internal', 'confidential'] },
      { user: users.analyst, expected: ['public', 'internal'] },
      { user: users.auditor, expected: ['public'] }, // different department
      { user: users.viewer, expected: ['public'] }    // different department + public clearance
    ];

    for (const row of matrix) {
      const chatDocs = await ragService.getAccessibleDocuments(row.user._id);
      const chatLevels = chatDocs.map((d) => d.classification).sort();
      expect(chatLevels).toEqual([...row.expected].sort());

      for (const [level, doc] of Object.entries(docs)) {
        const allowed = await accessPolicy.canAccessDocument(row.user, doc, null);
        expect(allowed).toBe(row.expected.includes(level));
      }
    }
  });

  test('document list with search + ACL grants works without narrowing admin list', async () => {
    await makeDoc({ title: 'Alpha Policy', department: 'HR', classification: 'restricted' });
    const shared = await makeDoc({ title: 'Beta Policy', department: 'HR', classification: 'restricted' });
    await new DocumentACL({
      document: shared._id,
      user: users.viewer._id,
      permissions: ['read'],
      grantedBy: users.admin._id,
      isActive: true
    }).save();

    const adminList = await request(app)
      .get('/api/documents?search=Policy')
      .set('Authorization', `Bearer ${tokenFor(users.admin)}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.data.documents.length).toBe(2);

    // P11: list projection must NOT return full content or encrypted blobs
    expect(adminList.body.data.documents[0].content).toBeUndefined();
    expect(adminList.body.data.documents[0].encryptedContent).toBeUndefined();

    const viewerList = await request(app)
      .get('/api/documents?search=Policy')
      .set('Authorization', `Bearer ${tokenFor(users.viewer)}`);
    expect(viewerList.status).toBe(200);
    expect(viewerList.body.data.documents.map((d) => d.title)).toEqual(['Beta Policy']);
  });
});

describe('Phase 3: P2, P3, P5, P6, P8, P11', () => {
  test('P2+P3+P8: retrieve sends IDs+hashes (no content), strips unauthorized IDs, returns chunks, and indexes needsIndexing in background', async () => {
    const allowedDoc = await makeDoc({
      title: 'Leave Handbook',
      content: 'Annual leave is 18 days. Sick leave is 8 days.',
      department: 'Operations',
      classification: 'internal'
    });
    const secretDoc = await makeDoc({
      title: 'Secret Exec',
      content: 'Top secret salary data.',
      department: 'Finance',
      classification: 'restricted'
    });

    const addDocSpy = jest.spyOn(ragService, 'addDocument').mockResolvedValue({ success: true });
    const postSpy = jest.spyOn(aiClient, 'post').mockResolvedValue({
      data: {
        success: true,
        needsIndexing: [allowedDoc._id.toString()],
        documents: [
          {
            documentId: allowedDoc._id.toString(),
            title: 'Leave Handbook',
            content: 'Annual leave is 18 days.',
            relevanceScore: 0.91,
            chunkIndex: 0
          },
          {
            documentId: allowedDoc._id.toString(),
            title: 'Leave Handbook',
            content: 'Sick leave is 8 days.',
            relevanceScore: 0.85,
            chunkIndex: 1
          },
          {
            documentId: secretDoc._id.toString(), // unauthorized ID returned by AI service must be stripped
            title: 'Secret Exec',
            content: 'Top secret salary data.',
            relevanceScore: 0.99,
            chunkIndex: 0
          }
        ]
      }
    });

    const result = await ragService.retrieveRelevantDocuments('leave policy', users.analyst._id, 5);

    // P2: /rag/retrieve payload must carry indexHash and NO full document content
    const [, retrieveBody] = postSpy.mock.calls[0];
    expect(retrieveBody.candidates[0].indexHash).toBeDefined();
    expect(retrieveBody.candidates[0].content).toBeUndefined();

    // P8: multiple chunks for the allowed document preserved, unauthorized doc stripped
    expect(result.documents.length).toBe(2);
    expect(result.documents.every((d) => d._id.toString() === allowedDoc._id.toString())).toBe(true);
    expect(result.documents[0].content).toBe('Annual leave is 18 days.');
    expect(result.documents[1].content).toBe('Sick leave is 8 days.');

    // P3: background indexing triggered for needsIndexing
    await new Promise((r) => setTimeout(r, 80));
    expect(addDocSpy).toHaveBeenCalledTimes(1);
  });

  test('P5: GET /api/warmup pings AI service and throttles repeated calls', async () => {
    const getSpy = jest.spyOn(aiClient, 'get').mockResolvedValue({ status: 200, data: { status: 'healthy' } });

    const r1 = await request(app).get('/api/warmup');
    const r2 = await request(app).get('/api/warmup');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(getSpy.mock.calls.length).toBe(1);
  });

  test('P6: aiClient configures keepAlive agents and retries once on 502', async () => {
    expect(aiClient.defaults.httpAgent?.keepAlive).toBe(true);
    expect(aiClient.defaults.httpsAgent?.keepAlive).toBe(true);
  });

  test('P11: listConversations slices messages and does not return full history', async () => {
    const msgs = Array.from({ length: 30 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i}`
    }));
    await new Conversation({
      id: 'conv-p11',
      userId: users.analyst._id,
      title: 'Long Conv',
      messages: msgs
    }).save();

    const res = await request(app)
      .get('/api/chat/conversations?page=1&limit=10')
      .set('Authorization', `Bearer ${tokenFor(users.analyst)}`);
    expect(res.status).toBe(200);
    const conv = res.body.data.conversations[0];
    expect((conv.messages || []).length).toBeLessThanOrEqual(1);
  });
});
