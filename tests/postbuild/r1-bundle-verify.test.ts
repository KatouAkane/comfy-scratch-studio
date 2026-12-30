import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('R1 Post-Build Bundle Verification Suite (R1-21)', () => {
  it('R1-21: verify-bundle.mjs executes mock host apply/dispose with zero resource leaks and reports exact port scan scope after fresh build', async () => {
    const projectRoot = path.resolve(import.meta.dirname, '..', '..');
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [path.join(projectRoot, 'scripts', 'verify-bundle.mjs')],
        { cwd: projectRoot },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`${err.message}\n${stderr}\n${stdout}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
    expect(output).toContain('apply/dispose lifecycle zero-leak verified');
    expect(output).toContain('-> all 0 on dispose');
    expect(output).toContain('zero port-3080 literals (src/ & dist/)');
    expect(output).toContain('zero hardcoded loopback URLs (dist/client.js & stage-page.ts)');
  });
});
