import { spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');

async function main() {
  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  const tscResult = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (tscResult.status !== 0) {
    process.exit(tscResult.status ?? 1);
  }

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'host', 'index.ts')],
    outfile: path.join(distDir, 'host', 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    legalComments: 'none',
    external: ['@deepseek-ai/*'],
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'client', 'index.tsx')],
    outfile: path.join(distDir, 'client.js'),
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: ['chrome124', 'es2022'],
    jsx: 'automatic',
    sourcemap: true,
    legalComments: 'none',
    external: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      '@deepseek-ai/*',
    ],
    banner: {
      js: [
        'window.__ModuleLoader__.load({',
        '  id: "dsh-plugin-comfy-scratch",',
        '  factory: (require) => {',
        '    var module = { exports: {} };',
        '    var exports = module.exports;',
      ].join('\n'),
    },
    footer: {
      js: [
        '    return module.exports;',
        '  }',
        '});',
      ].join('\n'),
    },
  });

  console.log('[build] Dual-face single-file bundles complete: dist/host/index.js + dist/client.js');
}

main().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
