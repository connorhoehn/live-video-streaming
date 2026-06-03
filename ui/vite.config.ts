import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Vite dev-server proxies /api/* to the SFU pod. Local dev uses a kubectl
// port-forward at localhost:3901 (see Tiltfile sfu k8s_resource port_forwards);
// override via SFU_URL when you need to point at a remote cluster (e.g. a
// staging env). The application code is identical across environments — only
// this base URL changes, and only because Vite isn't behind the same edge as
// the prod-style /ui/ build is.
const SFU_URL = process.env.SFU_URL ?? 'http://localhost:3901';

export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    proxy: {
      '/api':   { target: SFU_URL, changeOrigin: true, secure: false, ws: true },
      '/admin': { target: SFU_URL, changeOrigin: true, secure: false },
    },
  },
  base: '/ui/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
  plugins: [react(), tailwindcss()],
});
