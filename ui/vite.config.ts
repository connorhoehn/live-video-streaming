import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies /api/* and /admin/* to the SFU via the Tilt-managed
// port-forward (pod/sfu-0 → localhost:3901). Build output lands in dist/ and
// gets copied into the Docker image under /app/public/ui.
export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    proxy: {
      '/api':   { target: 'http://localhost:3901', changeOrigin: true, ws: true },
      '/admin': { target: 'http://localhost:3901', changeOrigin: true }, // legacy vanilla-JS pages
    },
  },
  base: '/ui/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
  plugins: [react()],
});
