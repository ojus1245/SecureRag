const UNSAFE_PATTERNS = [
  { pattern: /password\s*[:=]\s*\S+/i, reason: 'Contains hardcoded password' },
  { pattern: /api[_-]?key\s*[:=]\s*\S+/i, reason: 'Contains hardcoded API key' },
  { pattern: /secret\s*[:=]\s*\S+/i, reason: 'Contains hardcoded secret' },
  { pattern: /\b\d{3}-\d{2}-\d{4}\b/, reason: 'Contains SSN pattern' },
  { pattern: /<script[^>]*>/i, reason: 'Contains script tag' }
];

/**
 * Local rule-based safety check used when the AI service is unreachable.
 */
function runLocalSafetyCheck(text) {
  const input = typeof text === 'string' ? text : '';
  const triggered = UNSAFE_PATTERNS.filter(p => p.pattern.test(input));

  if (triggered.length > 0) {
    return {
      safe: false,
      score: 0.3,
      reason: triggered[0].reason,
      category: 'sensitive',
      categories: ['sensitive'],
      fallback: true
    };
  }

  return {
    safe: true,
    score: 0.9,
    reason: 'Content passed local safety check',
    category: 'safe',
    categories: [],
    fallback: true
  };
}

module.exports = {
  UNSAFE_PATTERNS,
  runLocalSafetyCheck
};
