import { defineConfig } from 'vitest/config';

// Served from https://<user>.github.io/<repo>/ on GitHub Pages; set BASE_PATH in the deploy workflow.
// In development, /api goes to the local proxy (cd server && uv run python -m bartmap.app).
export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  build: { target: 'es2022' },
  server: { proxy: { '/api': 'http://localhost:8080' } },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
