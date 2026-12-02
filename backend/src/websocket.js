const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const config = require('./config/config');
const logger = require('./utils/logger');
const User = require('./models/User');

/**
 * Attach the WebSocket server at /ws.
 *
 * Clients must send {type:'auth', token} (their access token) first; everything else is
 * ignored until then. Channels are private to the authenticated user, and
 * app.broadcastToChannel(channel, data, userId) only reaches that user's own sockets.
 */
function attachWebSocket(server, app, { authTimeoutMs = 10000 } = {}) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  app.wss = wss;

  // Key is `${userId}|${channel}`
  const subscriptions = new Map();

  const authenticateSocket = async (token) => {
    const decoded = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] });
    if (decoded.type !== 'access') throw new Error('Invalid token type');
    const user = await User.findById(decoded.userId).select('isActive tokenVersion');
    if (!user || !user.isActive || (decoded.tokenVersion || 0) !== (user.tokenVersion || 0)) {
      throw new Error('Token revoked');
    }
    return user._id.toString();
  };

  wss.on('connection', (ws) => {
    logger.info('WebSocket client connected');
    ws.isAlive = true;
    ws.userId = null;
    ws.keys = new Set();
    ws.queue = Promise.resolve();

    const authTimer = setTimeout(() => {
      if (!ws.userId) ws.close(4401, 'Authentication required');
    }, authTimeoutMs);

    ws.send(JSON.stringify({
      type: 'connected',
      status: 'connected',
      message: 'Connected to Secure RAG WebSocket server',
      timestamp: new Date().toISOString()
    }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (message) => {
      let parsed;
      try {
        parsed = JSON.parse(message.toString());
      } catch (e) {
        return; // ignore non-json
      }

      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
        return;
      }

      // Handle messages strictly in order, so a subscribe never overtakes the auth before it
      ws.queue = ws.queue.then(async () => {
        if (parsed.type === 'auth') {
          try {
            ws.userId = await authenticateSocket(String(parsed.token || ''));
            clearTimeout(authTimer);
            ws.send(JSON.stringify({ type: 'authenticated' }));
          } catch (err) {
            ws.close(4401, 'Invalid token');
          }
          return;
        }

        if (!ws.userId || typeof parsed.channel !== 'string' || parsed.channel.length > 200) return;
        const key = `${ws.userId}|${parsed.channel}`;

        if (parsed.type === 'subscribe') {
          if (!subscriptions.has(key)) subscriptions.set(key, new Set());
          subscriptions.get(key).add(ws);
          ws.keys.add(key);
          ws.send(JSON.stringify({ type: 'subscribed', channel: parsed.channel }));
        } else if (parsed.type === 'unsubscribe') {
          subscriptions.get(key)?.delete(ws);
          ws.keys.delete(key);
        }
      }).catch((err) => logger.warn('WebSocket message error:', err.message));
    });

    ws.on('close', () => {
      logger.info('WebSocket client disconnected');
      clearTimeout(authTimer);
      for (const key of ws.keys) {
        const clients = subscriptions.get(key);
        if (clients) {
          clients.delete(ws);
          if (clients.size === 0) subscriptions.delete(key);
        }
      }
    });

    ws.on('error', (err) => {
      logger.warn('WebSocket client error:', err.message);
    });
  });

  // Only the given user's own sockets receive the message
  app.broadcastToChannel = (channel, data, userId) => {
    if (!userId) return;
    const clients = subscriptions.get(`${userId}|${channel}`);
    if (clients) {
      const payload = JSON.stringify({ ...data, channel });
      for (const client of clients) {
        if (client.readyState === 1) { // 1 = OPEN
          client.send(payload);
        }
      }
    }
  };

  return wss;
}

module.exports = { attachWebSocket };
