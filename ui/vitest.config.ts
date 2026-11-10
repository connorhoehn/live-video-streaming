import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Bound worker concurrency. happy-dom workers allocate heavy DOM heap;
// override with VITEST_MAX_WORKERS=N for CI machines with dedicated RAM.
const maxWorkers = process.env.VITEST_MAX_WORKERS ?? '25%';

export default defineConfig({
  plugins: [react()],
  // Same reason as vite.config.ts: the linked component library carries its
  // own React, and a test that renders a library component must load one copy.
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime'],
  },
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: './src/test-setup.ts',
    maxWorkers,
    minWorkers: 1,
  },
});
