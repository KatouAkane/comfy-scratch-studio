import { realpathSync } from 'node:fs';
import os from 'node:os';
import { defineConfig } from 'vitest/config';

if (process.platform === 'win32') {
  try {
    const canonicalTemp = realpathSync.native(os.tmpdir());
    process.env.TEMP = canonicalTemp;
    process.env.TMP = canonicalTemp;
  } catch {
    // Keep default TEMP/TMP if unresolvable
  }
}

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    maxConcurrency: 4,
    poolOptions: {
      forks: {
        maxForks: 4,
      },
      threads: {
        maxThreads: 4,
      },
    },
  },
});
