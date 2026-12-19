/// <reference types="vitest/config" />
import { configDefaults } from 'vitest/config';
import { defineConfig } from 'vite';

// During development the competition API runs in `wrangler dev` on port 8787.
export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/src/engine/')) return 'simulation';
          if (id.endsWith('/src/client/i18n.ts')) return 'translations';
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', ws: true },
    },
  },
  // e2e/*.spec.ts are browser tests for Playwright (npm run e2e), not unit tests.
  test: {
    exclude: [...configDefaults.exclude, 'e2e/**'],
  },
});
