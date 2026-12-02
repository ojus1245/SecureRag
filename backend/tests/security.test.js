/**
 * Regression tests for the access-control fixes (registration, privilege escalation,
 * token revocation, per-document authorization, uploads, WebSocket channels).
 * Runs against an in-memory MongoDB; the AI service is never reached.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-1234';
process.env.ENABLE_RATE_LIMITING = 'false';
process.env.ENABLE_AUDIT_LOGGING = 'false';
process.env.AI_SERVICE_URL = 'http://127.0.0.1:9'; // closed port: calls fail fast
process.env.LOG_LEVEL = 'error';

const http = require('http');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const WebSocket = require('ws');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const config = require('../src/config/config');
const Role = require('../src/models/Role');
const User = require('../src/models/User');
const Document = require('../src/models/Document');
const DocumentACL = require('../src/models/DocumentACL');
const { attachWebSocket } = require('../src/websocket');

let mongod;
const roles = {};
const users = {};

const PASSWORD = 'Str0ngPass1';

const tokenFor = (user, overrides = {}) =>
  jwt.sign(
    { userId: user._id, type: 'access', tokenVersion: user.tokenVersion || 0, ...overrides },
    config.jwt.secret,
    { expiresIn: '1h', algorithm: 'HS256' }
  );

const makeUser = async (username, roleName, extra = {}) => {
  const user = await new User({
    username,
    email: `${username}@example.com`,
    password: PASSWORD,
    fullName: `${username} Test`,
    department: 'Operations',
    securityClearance: 'internal',
    role: roles[roleName]._id,
    ...extra
  }).save();
  users[username] = user;
  return user;
};

let docCounter = 0;
const makeDoc = (owner, extra = {}) => {
  docCounter += 1;
  return new Document({
    title: `Doc ${docCounter}`,
    content: 'text',
    contentHash: `hash-${docCounter}`,
    encryptedContent: 'x',
    encryptionKeyId: 'k',
    encryptedEmbedding: 'x',
    embeddingKeyId: 'k',
    vectorId: `vec-${docCounter}`,
    owner: owner._id,
    department: 'Security',
    classification: 'internal',
    ...extra
  }).save();
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  // Jest's sandbox cannot load 'os' dynamically, which the driver does for its handshake: pass it in
  await mongoose.connect(mongod.getUri(), { runtimeAdapters: { os: require('os') } });
  for (const def of Role.getDefaultRoles()) {
    roles[def.name] = await new Role(def).save();
  }
  await makeUser('admin', 'admin', { securityClearance: 'restricted' });
  await makeUser('manager', 'manager', { securityClearance: 'confidential' });
  await makeUser('analyst', 'analyst', { securityClearance: 'confidential' });
  await makeUser('viewer', 'viewer');
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('registration', () => {
  test('ignores client-supplied clearance and department', async () => {
    const res = await request(app).post('/api/auth/register').send({
      username: 'mallory',
      email: 'mallory@example.com',
      password: PASSWORD,
      fullName: 'Mallory Test',
      department: 'Security',
      securityClearance: 'restricted'
    });
    expect(res.status).toBe(201);

    const stored = await User.findOne({ username: 'mallory' }).populate('role');
    expect(stored.securityClearance).toBe('public');
    expect(stored.department).toBe('Unassigned');
    expect(stored.role.name).toBe('viewer');
  });
});

describe('privilege escalation', () => {
  const auth = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

  test('a manager cannot create an admin', async () => {
    const res = await request(app).post('/api/users').set(auth(users.manager)).send({
      username: 'rootkit',
      email: 'rootkit@example.com',
      password: 'Str0ng@Pass1', // this route also requires a special character
      fullName: 'Root Kit',
      department: 'Operations',
      roleId: roles.admin._id.toString()
    });
    expect(res.status).toBe(403);
    expect(await User.exists({ username: 'rootkit' })).toBeNull();
  });

  test('a manager cannot grant a clearance above their own', async () => {
    const res = await request(app)
      .put(`/api/users/${users.viewer._id}`)
      .set(auth(users.manager))
      .send({ securityClearance: 'restricted' });
    expect(res.status).toBe(403);
    expect((await User.findById(users.viewer._id)).securityClearance).toBe('internal');
  });

  test('a manager can grant up to their own clearance', async () => {
    const res = await request(app)
      .put(`/api/users/${users.viewer._id}`)
      .set(auth(users.manager))
      .send({ securityClearance: 'confidential' });
    expect(res.status).toBe(200);
    await User.updateOne({ _id: users.viewer._id }, { securityClearance: 'internal' });
  });

  test('a manager cannot raise their own clearance', async () => {
    const res = await request(app)
      .put(`/api/users/${users.manager._id}`)
      .set(auth(users.manager))
      .send({ securityClearance: 'restricted' });
    expect(res.status).toBe(403);
  });

  test('a manager cannot deactivate an admin, alone or in a batch', async () => {
    const single = await request(app).delete(`/api/users/${users.admin._id}`).set(auth(users.manager));
    expect(single.status).toBe(403);

    await request(app)
      .post('/api/users/batch/deactivate')
      .set(auth(users.manager))
      .send({ userIds: [users.admin._id.toString()] });
    expect((await User.findById(users.admin._id)).isActive).toBe(true);
  });

  test('only admins can batch-change departments', async () => {
    const res = await request(app)
      .post('/api/users/batch/update-department')
      .set(auth(users.manager))
      .send({ userIds: [users.viewer._id.toString()], department: 'Security' });
    expect(res.status).toBe(403);
    expect((await User.findById(users.viewer._id)).department).toBe('Operations');
  });
});

describe('tokens', () => {
  test('a refresh token cannot be used as an access token, nor an access token to refresh', async () => {
    const refresh = jwt.sign({ userId: users.viewer._id, type: 'refresh', tokenVersion: 0 }, config.jwt.secret);
    const asAccess = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${refresh}`);
    expect(asAccess.status).toBe(401);

    const asRefresh = await request(app)
      .post('/api/auth/refresh-token')
      .send({ refreshToken: tokenFor(users.viewer) });
    expect(asRefresh.status).toBe(401);
  });

  test('tokens without a type, such as password-reset tokens, are rejected', async () => {
    const reset = jwt.sign({ userId: users.viewer._id, purpose: 'password-reset' }, config.jwt.secret);
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${reset}`);
    expect(res.status).toBe(401);
  });

  test('a token with the wrong version is rejected, including version 0 users', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${tokenFor(users.viewer, { tokenVersion: 5 })}`);
    expect(res.status).toBe(401);
  });

  test('changing the password revokes old tokens and returns fresh ones', async () => {
    await makeUser('pwuser', 'viewer');
    const login = await request(app).post('/api/auth/login').send({ email: 'pwuser@example.com', password: PASSWORD });
    expect(login.status).toBe(200);
    const oldToken = login.body.data.token;

    const changed = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${oldToken}`)
      .send({ currentPassword: PASSWORD, newPassword: 'N3wStrongPass' });
    expect(changed.status).toBe(200);
    expect(changed.body.data.token).toBeTruthy();

    const old = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${oldToken}`);
    expect(old.status).toBe(401);
    const fresh = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${changed.body.data.token}`);
    expect(fresh.status).toBe(200);
  });

  test('logout revokes the token', async () => {
    await makeUser('leaver', 'viewer');
    const token = tokenFor(users.leaver);
    const out = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${token}`);
    expect(out.status).toBe(200);
    const after = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(after.status).toBe(401);
  });
});

describe('documents', () => {
  const auth = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

  test('uploaded files are not served', async () => {
    const res = await request(app).get('/uploads/anything.pdf');
    expect(res.status).toBe(404);
  });

  test('upload works from memory', async () => {
    const res = await request(app)
      .post('/api/documents')
      .set(auth(users.analyst))
      .field('title', 'Upload from memory')
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from('Visitors must sign in at reception.'), 'note.txt');
    expect(res.status).toBe(201);
    const stored = await Document.findById(res.body.data.id);
    expect(stored.content).toContain('Visitors must sign in');
  });

  test('batch reclassification only touches documents the user may edit', async () => {
    const theirs = await makeDoc(users.analyst, { classification: 'internal' });
    const secret = await makeDoc(users.admin, { classification: 'restricted' });

    const res = await request(app)
      .post('/api/documents/batch/update-classification')
      .set(auth(users.analyst))
      .send({ documentIds: [theirs._id.toString(), secret._id.toString()], classification: 'public' });
    expect(res.status).toBe(200);
    expect(res.body.modifiedCount).toBe(1);
    expect((await Document.findById(theirs._id)).classification).toBe('public');
    expect((await Document.findById(secret._id)).classification).toBe('restricted');
  });

  test('reading through a share requires the read permission', async () => {
    const doc = await makeDoc(users.admin, { classification: 'public' });
    await new DocumentACL({ document: doc._id, user: users.viewer._id, permissions: ['download'] }).save();

    const res = await request(app).get(`/api/documents/${doc._id}`).set(auth(users.viewer));
    expect(res.status).toBe(403);
  });

  test('archiving needs write access, not just read access', async () => {
    const doc = await makeDoc(users.admin, { classification: 'public' });
    const res = await request(app).post(`/api/documents/${doc._id}/archive`).set(auth(users.analyst));
    expect(res.status).toBe(403);
    expect((await Document.findById(doc._id)).status).not.toBe('archived');
  });
});

describe('websocket', () => {
  let server;
  let port;

  beforeAll((done) => {
    server = http.createServer(app);
    attachWebSocket(server, app, { authTimeoutMs: 400 });
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      done();
    });
  });

  afterAll((done) => {
    app.wss.clients.forEach((c) => c.terminate());
    server.close(done);
  });

  const connect = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.received = [];
    ws.on('message', (m) => ws.received.push(JSON.parse(m.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });

  const waitFor = async (cond, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  test('closes connections that never authenticate', async () => {
    const ws = await connect();
    const code = await new Promise((resolve) => ws.on('close', resolve));
    expect(code).toBe(4401);
  });

  test('rejects an invalid token', async () => {
    const ws = await connect();
    ws.send(JSON.stringify({ type: 'auth', token: 'nope' }));
    const code = await new Promise((resolve) => ws.on('close', resolve));
    expect(code).toBe(4401);
  });

  test('a user only receives messages sent to their own channels', async () => {
    const a = await connect();
    const b = await connect();
    a.send(JSON.stringify({ type: 'auth', token: tokenFor(users.analyst) }));
    a.send(JSON.stringify({ type: 'subscribe', channel: 'conversation:c1' }));
    b.send(JSON.stringify({ type: 'auth', token: tokenFor(users.viewer) }));
    b.send(JSON.stringify({ type: 'subscribe', channel: 'conversation:c1' }));

    expect(await waitFor(() => a.received.some((m) => m.type === 'subscribed'))).toBe(true);
    expect(await waitFor(() => b.received.some((m) => m.type === 'subscribed'))).toBe(true);

    app.broadcastToChannel('conversation:c1', { type: 'retrieval_status' }, users.analyst._id.toString());
    expect(await waitFor(() => a.received.some((m) => m.type === 'retrieval_status' && m.channel === 'conversation:c1'))).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(b.received.some((m) => m.type === 'retrieval_status')).toBe(false);

    a.close();
    b.close();
  });
});

describe('phase 1 hardening', () => {
  const databaseManager = require('../src/config/database');
  const { runLocalSafetyCheck } = require('../src/utils/safetyFallback');

  test('admin takeover creates real admin, deactivates demo admin in prod, and never leaves zero admins', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEmail = process.env.ADMIN_EMAIL;
    const prevPass = process.env.ADMIN_PASSWORD;
    const prevUser = process.env.ADMIN_USERNAME;
    const prevAdminActive = users.admin.isActive;
    try {
      // Temporarily mark the fixture admin inactive so we can test demo-admin takeover in isolation
      await User.updateOne({ _id: users.admin._id }, { $set: { isActive: false } });

      // Seed demo admin
      const demoAdmin = await new User({
        username: 'demo_admin_seed',
        email: 'admin@securerag.com',
        password: 'Admin@123456',
        fullName: 'Demo Admin',
        department: 'Security & Compliance',
        securityClearance: 'restricted',
        role: roles.admin._id,
        isActive: true
      }).save();

      // Without another active admin in production, demo admin must NOT be deactivated ("never leaves zero admins")
      process.env.NODE_ENV = 'production';
      delete process.env.ADMIN_EMAIL;
      delete process.env.ADMIN_PASSWORD;
      await databaseManager.seedAdminFromEnv(User, Role);
      expect((await User.findById(demoAdmin._id)).isActive).toBe(true);

      // Now configure real admin -> must be created even though demo admin exists, and demo admin deactivated
      process.env.ADMIN_EMAIL = 'owner@company.com';
      process.env.ADMIN_PASSWORD = 'StrongOwnerPassword!123';
      process.env.ADMIN_USERNAME = 'owner_admin';
      await databaseManager.seedAdminFromEnv(User, Role);

      const realAdmin = await User.findOne({ email: 'owner@company.com' });
      expect(realAdmin).toBeTruthy();
      expect(realAdmin.isActive).toBe(true);

      const updatedDemo = await User.findById(demoAdmin._id);
      expect(updatedDemo.isActive).toBe(false);
      expect(updatedDemo.tokenVersion).toBe(demoAdmin.tokenVersion + 1);

      // Cleanup extra users so other suites stay isolated
      await User.deleteMany({ _id: { $in: [demoAdmin._id, realAdmin._id] } });
    } finally {
      await User.updateOne({ _id: users.admin._id }, { $set: { isActive: prevAdminActive } });
      process.env.NODE_ENV = prevNodeEnv;
      if (prevEmail === undefined) delete process.env.ADMIN_EMAIL; else process.env.ADMIN_EMAIL = prevEmail;
      if (prevPass === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prevPass;
      if (prevUser === undefined) delete process.env.ADMIN_USERNAME; else process.env.ADMIN_USERNAME = prevUser;
    }
  });

  test('CORS allows configured origins with credentials: false and denies unknown origins', async () => {
    const prevCors = process.env.CORS_ORIGIN;
    try {
      process.env.CORS_ORIGIN = 'http://localhost:3000, https://app.example.com';

      const allowed = await request(app)
        .get('/health')
        .set('Origin', 'https://app.example.com');
      expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
      expect(allowed.headers['access-control-allow-credentials']).toBeUndefined();

      const denied = await request(app)
        .get('/health')
        .set('Origin', 'https://example.com');
      expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      if (prevCors === undefined) delete process.env.CORS_ORIGIN; else process.env.CORS_ORIGIN = prevCors;
    }
  });

  test('safety fallback blocks unsafe patterns when AI service is unreachable', async () => {
    expect(runLocalSafetyCheck('password=mysecret123').safe).toBe(false);
    expect(runLocalSafetyCheck('What is our leave policy?').safe).toBe(true);

    const res = await request(app)
      .post('/api/chat/query')
      .set('Authorization', `Bearer ${tokenFor(users.analyst)}`)
      .send({ query: 'Here is my password=SuperSecret123' });
    expect(res.status).toBe(400);
  });

  test('soft-deleted documents do not block re-uploading with the same title or content', async () => {
    const content = 'Unique handbook policy text for soft delete reupload test.';
    const title = 'Soft Deleted Handbook';

    const first = await request(app)
      .post('/api/documents')
      .set('Authorization', `Bearer ${tokenFor(users.analyst)}`)
      .field('title', title)
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from(content), 'handbook.txt');
    expect(first.status).toBe(201);

    const docId = first.body.data.id;
    const del = await request(app)
      .delete(`/api/documents/${docId}?soft=true`)
      .set('Authorization', `Bearer ${tokenFor(users.admin)}`);
    expect(del.status).toBe(200);

    const second = await request(app)
      .post('/api/documents')
      .set('Authorization', `Bearer ${tokenFor(users.analyst)}`)
      .field('title', title)
      .field('department', 'Operations')
      .field('classification', 'internal')
      .attach('file', Buffer.from(content), 'handbook.txt');
    expect(second.status).toBe(201);
  });
});
