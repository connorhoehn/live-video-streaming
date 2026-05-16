import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Bound worker concurrency. happy-dom workers allocate heavy DOM heap;
// override with VITEST_MAX_WORKERS=N for CI machines with dedicated RAM.
const maxWorkers = process.env.VITEST_MAX_WORKERS ?? '25%';

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: './src/test-setup.ts',
    maxWorkers,
    minWorkers: 1,
  },
});
