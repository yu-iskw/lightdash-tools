import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { GLOBAL_THRESHOLDS } from './coverage-thresholds.mjs';
import { partitionPackageTests } from './scripts/vitest-isolation.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname);
const { isolated, shared } = partitionPackageTests(rootDir);
const testExclude = ['node_modules', '.trunk'];

export default defineConfig({
  resolve: {
    alias: {
      '@lightdash-tools/client': path.resolve(rootDir, 'packages/client/src/index.ts'),
      '@lightdash-tools/common': path.resolve(rootDir, 'packages/common/src/index.ts'),
    },
  },
  test: {
    // Projects do not inherit root include. Coverage stays here, once for the process.
    // Shared workers reuse the module graph. Mock and env-writing files stay isolated.
    projects: [
      {
        extends: true,
        test: {
          name: 'isolated',
          isolate: true,
          include: isolated,
          exclude: testExclude,
        },
      },
      {
        extends: true,
        test: {
          name: 'shared',
          isolate: false,
          include: [...shared, 'scripts/vitest-isolation.test.mjs'],
          exclude: testExclude,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'json'],
      reportsDirectory: 'coverage',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        '**/*.spec.ts',
        '**/*.generated.ts',
        'packages/common/src/types/generated/**',
        'packages/common/src/types/v1/index.ts',
        'packages/common/src/types/v2/index.ts',
        // Process entrypoints and orchestration layers covered by integration tests / common pure logic.
        'packages/mcp/src/bin.ts',
        'packages/mcp/src/index.ts',
        'packages/mcp/src/http.ts',
        'packages/cli/src/index.ts',
        'packages/cli/src/commands/agentops/**',
      ],
      thresholds: GLOBAL_THRESHOLDS,
    },
  },
});
