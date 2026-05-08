import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    proxy: {
      '/api':   { target: 'http://localhost:3901', changeOrigin: true, ws: true },
      '/admin': { target: 'http://localhost:3901', changeOrigin: true },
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
