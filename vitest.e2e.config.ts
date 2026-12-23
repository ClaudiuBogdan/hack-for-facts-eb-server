import { defineConfig } from 'vitest/config';

import base from './vitest.config.js';

export default defineConfig({
  // The main aliases, with the single-instance `graphql` pin (see vitest.config.ts).
  resolve: base.resolve,
  test: {
    globals: true,
    environment: 'node',
    // The module-identity test runs here too: it holds the `graphql` pin of this configuration.
    include: ['tests/e2e/**/*.test.ts', 'tests/unit/infra/graphql-single-instance.test.ts'],
    exclude: ['node_modules', 'dist', 'build'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    sequence: {
      concurrent: false,
    },
    setupFiles: ['./tests/e2e/setup.ts'],
  },
});
