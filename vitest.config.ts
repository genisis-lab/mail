import { defineConfig } from 'vitest/config';
import { readFileSync } from 'node:fs';

// The app runs on Cloudflare Workers; tests run its code in Node with an
// in-process platform (tests/test-platform.ts) and Node's built-in SQLite
// standing in for Durable Object SQLite, with the Durable Object limits enforced.
export default defineConfig({
  plugins: [
    {
      // A .wasm import is a compiled WebAssembly.Module, as Wrangler bundles it for the Worker.
      name: 'wren-wasm-module',
      enforce: 'pre',
      load(id) {
        const file = id.split('?')[0];
        if (!file.endsWith('.wasm')) return null;
        const bytes = readFileSync(file).toString('base64');
        return `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(bytes)}, 'base64'));`;
      },
    },
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    environment: 'node',
    pool: 'forks',
    // node:sqlite prints an "experimental" warning on load.
    execArgv: ['--no-warnings=ExperimentalWarning'],
    env: { WREN_SILENT: '1' },
  },
});
