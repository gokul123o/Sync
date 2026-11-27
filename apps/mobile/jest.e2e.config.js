module.exports = {
  preset: 'jest-expo',
  testMatch: ['**/__tests__/e2e/**/*.e2e.test.ts'],
  moduleNameMapper: { '^@/(.*)$': '<rootDir>/src/$1' },
  setupFiles: ['<rootDir>/__tests__/setup.ts'],
  globalSetup: '<rootDir>/__tests__/e2e/globalSetup.js',
  globalTeardown: '<rootDir>/__tests__/e2e/globalTeardown.js',
  testTimeout: 60000,
  maxWorkers: 1,
};
