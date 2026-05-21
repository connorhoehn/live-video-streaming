import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const SFU_PORT = process.env.SFU_PORT ?? '3010';

export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    proxy: {
      '/api':   { target: `http://localhost:${SFU_PORT}`, changeOrigin: true, ws: true },
      '/admin': { target: `http://localhost:${SFU_PORT}`, changeOrigin: true },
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
