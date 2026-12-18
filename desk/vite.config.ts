import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The HQ box serves desk/dist in production. In dev, Vite proxies the API to
// the box (or to dev/mock-server.mjs) on 127.0.0.1:7420.
//
// `--mode demo` (npm run build:demo / npm run demo) builds a desk that runs a
// fake box in the page (src/demo, see .env.demo) into dist-demo/, with
// relative asset paths so it works from any static host or folder.
const BOX = process.env.HQ_BOX ?? 'http://127.0.0.1:7420';
const proxy = {
  '/api': { target: BOX, changeOrigin: false },
  '/mcp': { target: BOX },
  '/health': { target: BOX },
};

export default defineConfig(({ mode }) => {
  const demo = mode === 'demo';
  return {
    base: demo ? './' : '/',
    plugins: [react()],
    server: { port: 5173, proxy: demo ? undefined : proxy },
    preview: { port: demo ? 7421 : 4173, proxy: demo ? undefined : proxy },
    build: {
      outDir: demo ? 'dist-demo' : 'dist',
      emptyOutDir: true,
      sourcemap: !demo,
      // The demo is one script: nothing to lazy-load from a host that may not serve it.
      rolldownOptions: demo ? { output: { codeSplitting: false } } : undefined,
    },
  };
});
