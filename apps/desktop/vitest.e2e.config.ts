import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default defineConfig((env) =>
  mergeConfig(viteConfig(env), {
    test: {
      globals: true,
      environment: 'node',
      include: ['tests/e2e/**/*.e2e.test.ts'],
      globalSetup: ['tests/e2e/globalSetup.ts'],
      setupFiles: ['tests/setup.ts'],
      testTimeout: 60_000,
      hookTimeout: 90_000,
      pool: 'forks',
      poolOptions: { forks: { singleFork: true } },
    },
  }),
);
