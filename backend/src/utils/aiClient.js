const axios = require('axios');
const config = require('../config/config');
const logger = require('./logger');

/**
 * Shared HTTP client for the AI service. Every call carries the service API key, so the
 * AI service can reject anyone who is not this backend.
 */
if (!config.aiService.apiKey) {
  logger.warn('AI_SERVICE_API_KEY is not set: the AI service will reject requests once it enforces authentication');
}

module.exports = axios.create({
  headers: config.aiService.apiKey ? { 'X-API-Key': config.aiService.apiKey } : {}
});
