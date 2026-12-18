import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The HQ box serves desk/dist in production. In dev, Vite proxies the API to
// the box (or to dev/mock-server.mjs) on 127.0.0.1:7420.
const BOX = process.env.HQ_BOX ?? 'http://127.0.0.1:7420';

export default defineConfig({
  base: '/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BOX, changeOrigin: false },
      '/mcp': { target: BOX },
      '/health': { target: BOX },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: BOX },
      '/mcp': { target: BOX },
      '/health': { target: BOX },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true },
});
