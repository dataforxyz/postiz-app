const baseConfig = require('./jest.codex.config.cjs');

module.exports = {
  ...baseConfig,
  testMatch: ['<rootDir>/apps/backend/test/juston-http-server.spec.ts'],
  // Nest cold compilation (including the real provider registry) can exceed
  // two minutes on shared CI machines. The Python subprocess and each HTTP
  // interaction retain their separate short timeouts.
  testTimeout: 360000,
  maxWorkers: 1,
  cacheDirectory: '<rootDir>/runtime/juston-http-jest-cache',
  transform: Object.fromEntries(
    Object.entries(baseConfig.transform).map(
      ([pattern, [compiler, options]]) => [
        pattern,
        [
          compiler,
          {
            ...options,
            tsconfig: { ...options.tsconfig, isolatedModules: true },
          },
        ],
      ]
    )
  ),
};
