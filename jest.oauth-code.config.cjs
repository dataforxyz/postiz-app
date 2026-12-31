const base = require('./jest.codex.config.cjs');

module.exports = {
  ...base,
  testMatch: ['<rootDir>/apps/backend/test/oauth-code-exchange.spec.ts'],
  testTimeout: 30000,
  maxWorkers: 1,
};
