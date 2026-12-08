import path from 'path';
import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  plugins: [tsconfigPaths()],
  resolve: {
    alias: [
      {
        find: '@earendil-works/pi-schema/formats',
        replacement: path.resolve(__dirname, 'src/pi-mono/schema/formats/index.ts'),
      },
      {
        find: '@earendil-works/pi-schema',
        replacement: path.resolve(__dirname, 'src/pi-mono/schema/index.ts'),
      },
      {
        find: '@earendil-works/pi-ai/compat',
        replacement: path.resolve(__dirname, 'src/pi-mono/ai/compat.ts'),
      },
      {
        find: '@earendil-works/pi-ai',
        replacement: path.resolve(__dirname, 'src/pi-mono/ai/compat.ts'),
      },
      {
        find: '@earendil-works/pi-agent-core',
        replacement: path.resolve(__dirname, 'src/pi-mono/agent/index.ts'),
      },
      {
        find: '@earendil-works/pi-mcp/config-schema',
        replacement: path.resolve(__dirname, 'src/pi-mono/mcp/config-schema.ts'),
      },
      {
        find: '@earendil-works/pi-mcp/oauth',
        replacement: path.resolve(__dirname, 'src/pi-mono/mcp/oauth/index.ts'),
      },
      {
        find: '@earendil-works/pi-mcp/testing',
        replacement: path.resolve(__dirname, 'src/pi-mono/mcp/testing/index.ts'),
      },
      {
        find: '@earendil-works/pi-mcp',
        replacement: path.resolve(__dirname, 'src/pi-mono/mcp/index.ts'),
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 10000,
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json', 'html'],
      reportsDirectory: './coverage',
      // Measure our own code only. pi-mono is an embedded upstream fork;
      // CLI/eval are operational scripts, not unit-tested logic.
      include: ['src/**/*.ts', 'extensions/**/*.ts'],
      exclude: ['src/pi-mono/**', 'src/cli/**', 'src/memory/eval/**', '**/*.d.ts', '**/types.ts'],
      // Baseline measured 2026-12-08 (`pnpm test:coverage`, 389 files / 5,527
      // tests): stmt 71.74% / branch 78.66% / func 80.03% / lines 71.74%.
      // Ratchet upward over time, never down. CI fails if coverage regresses
      // below these. The numbers are set a couple of points under the measured
      // values so ordinary fluctuation does not redden the build, but far above
      // the previous baseline (56/72/67), which sat below what the suite
      // already achieved and therefore gated nothing.
      //
      // The glob keys are enforced per group on top of the global ones. The
      // global average alone is satisfiable while one area sits at zero —
      // that is exactly how src/app/webui reached 2.5% statement coverage.
      thresholds: {
        statements: 69,
        branches: 76,
        functions: 78,
        lines: 69,
        // Measured 58.8 / 73.6 (was 18 / 65 when the route harness landed).
        'src/app/webui/**': { statements: 56, branches: 71 },
        // Measured 94.6 / 88.0. This is approval gating — a coverage
        // regression in it is a security boundary going untested.
        'src/policy/**': { statements: 92, branches: 86 },
        // Measured 81.4 / 78.2 / 86.4.
        'src/agent/**': { statements: 79, branches: 76 },
        // Measured 84.8 / 81.4 / 93.2.
        'src/memory/**': { statements: 82, branches: 79 },
        // Measured 35.3 / 69.9 / 44.8 — the channel adapters. Previously
        // ungated, so nothing stopped it from sliding further.
        'extensions/**': { statements: 33, branches: 67 },
      },
    },
  },
});
