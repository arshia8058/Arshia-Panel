import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  base: './', // relative asset urls so the panel works at any mount point (BASE_PATH)
  plugins: [react()],
  css: { postcss: path.join(root, 'postcss.config.cjs') },
  build: {
    outDir: path.join(root, '..', 'dist', 'web'),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // stable vendor chunks: cached across panel updates and never re-downloaded with page code
        manualChunks(id) {
          if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
          if (/node_modules[\\/](recharts|d3-|victory-vendor|lodash|react-smooth|recharts-scale|decimal\.js-light|eventemitter3|tiny-invariant|clsx|fast-equals|react-is|prop-types)/.test(id)) return 'charts';
          return undefined;
        }
      }
    }
  },
  server: {
    proxy: { '/api': 'http://127.0.0.1:3000', '/v1': 'http://127.0.0.1:3000' }
  }
});
