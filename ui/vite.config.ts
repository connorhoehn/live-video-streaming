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
  // file:-linked packages bring their own copy of React under their
  // own node_modules/, so the host app and the linked package each end
  // up loading a separate React module identity. Hooks then read from
  // a NULL ReactCurrentDispatcher and throw "Invalid hook call" /
  // "Cannot read properties of null (reading 'useMemo')". `dedupe`
  // tells Vite to collapse every resolution of these packages to the
  // host app's copy.
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime'],
  },
  // realtime-modules ships a CJS dist with no separate ESM build, and its
  // package.json `exports` map points `./client/video` straight at the
  // CJS file. Without explicit pre-bundling, Vite tries to load the CJS
  // module via native ESM and fails on the `exports.useLVSHangout =`
  // pattern. Listing the subpath in optimizeDeps.include forces esbuild
  // to wrap it as ESM at dev-server startup.
  optimizeDeps: {
    include: [
      '@connorhoehn/realtime-modules/client/video',
    ],
  },
  plugins: [react(), tailwindcss()],
});
