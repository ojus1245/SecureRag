const http = require('http');
const https = require('https');
const axios = require('axios');
const config = require('../config/config');
const logger = require('./logger');

/**
 * Shared HTTP client for the AI service with keep-alive connection pooling,
 * shared service API key, and single retry on transient 502/503 cold-start errors.
 */
if (!config.aiService.apiKey) {
  logger.warn('AI_SERVICE_API_KEY is not set: the AI service will reject requests once it enforces authentication');
}

const aiClient = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 20 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 20 }),
  headers: config.aiService.apiKey ? { 'X-API-Key': config.aiService.apiKey } : {}
});

aiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const reqConfig = error.config;
    const status = error.response?.status;
    const transient = status === 502 || status === 503 || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT';
    if (reqConfig && transient && !reqConfig._retried) {
      reqConfig._retried = true;
      await new Promise((r) => setTimeout(r, 500));
      return aiClient.request(reqConfig);
    }
    return Promise.reject(error);
  }
);

module.exports = aiClient;
