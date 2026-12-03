import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_PORT_RE = new RegExp(`\\b${'30'}${'80'}\\b`);

async function assertExists(relPath) {
  const fullPath = path.join(rootDir, relPath);
  try {
    await access(fullPath);
  } catch {
    throw new Error(`Missing required artifact: ${relPath}`);
  }
}

async function collectFiles(dir) {
  const results = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(full)));
    } else if (entry.isFile() && /\.(ts|tsx|js|mjs|cjs|json|css)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

async function main() {
  const requiredFiles = [
    'dist/host/index.js',
    'dist/host/index.d.ts',
    'dist/client.js',
    'dist/client/index.d.ts',
    'cordis.patch.yml',
    'locale/zh.json',
    'locale/en.json',
  ];
  for (const rel of requiredFiles) {
    await assertExists(rel);
  }

  const patchYml = await readFile(path.join(rootDir, 'cordis.patch.yml'), 'utf8');
  if (!patchYml.includes("name: 'dsh-plugin-comfy-scratch'") && !patchYml.includes('name: "dsh-plugin-comfy-scratch"')) {
    throw new Error('cordis.patch.yml must declare bare package name dsh-plugin-comfy-scratch');
  }

  const clientBundle = await readFile(path.join(rootDir, 'dist', 'client.js'), 'utf8');
  if (!clientBundle.startsWith('window.__ModuleLoader__.load({')) {
    throw new Error('dist/client.js must start with window.__ModuleLoader__.load({');
  }
  if (!clientBundle.includes('id: "dsh-plugin-comfy-scratch"')) {
    throw new Error('dist/client.js must register id: "dsh-plugin-comfy-scratch"');
  }
  if (!clientBundle.includes('factory: (require) =>')) {
    throw new Error('dist/client.js must expose lazy CJS factory: (require) =>');
  }
  if (/\brequire\(["']node:|\bfrom\s+["']node:/.test(clientBundle)) {
    throw new Error('dist/client.js leaked a node:* module import');
  }
  if (
    clientBundle.includes('SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED') ||
    clientBundle.includes('react.production.min') ||
    clientBundle.includes('react-dom.production.min')
  ) {
    throw new Error('dist/client.js must not bundle React internals; require("react") from host platform');
  }

  // Verify lazy CJS materialization: zero DOM access at script eval time
  let registration = null;
  let domTouchedAtLoad = false;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg) {
          registration = reg;
        },
      },
    },
    document: new Proxy(
      {},
      {
        get() {
          domTouchedAtLoad = true;
          throw new Error('DOM must not be accessed before factory materialization');
        },
      },
    ),
  };
  vm.runInNewContext(clientBundle, sandbox, { filename: 'dist/client.js' });

  if (!registration || registration.id !== 'dsh-plugin-comfy-scratch' || typeof registration.factory !== 'function') {
    throw new Error('dist/client.js did not register a valid ModuleLoader entry');
  }
  if (domTouchedAtLoad) {
    throw new Error('dist/client.js touched document during script evaluation instead of inside factory/apply');
  }

  const requiredModules = new Set();
  const mockRequire = (specifier) => {
    requiredModules.add(specifier);
    if (specifier === 'react') {
      return {
        default: {},
        createElement: (...args) => ({ $$mockEl: args }),
        Fragment: Symbol.for('react.fragment'),
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
      };
    }
    if (specifier === 'react/jsx-runtime' || specifier === 'react/jsx-dev-runtime') {
      return {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props }),
        Fragment: Symbol.for('react.fragment'),
      };
    }
    return {};
  };

  const materialized = registration.factory(mockRequire);
  if (materialized.name !== 'dsh-plugin-comfy-scratch') {
    throw new Error(`Expected materialized client export name "dsh-plugin-comfy-scratch", got ${String(materialized.name)}`);
  }
  if (!Array.isArray(materialized.inject) || materialized.inject.length === 0) {
    throw new Error('Expected materialized client export inject array');
  }
  if (typeof materialized.apply !== 'function') {
    throw new Error('Expected materialized client export apply function');
  }

  // Enforce zero hardcoded forbidden port across src/ and dist/
  for (const scanRoot of ['src', 'dist']) {
    const files = await collectFiles(path.join(rootDir, scanRoot));
    for (const file of files) {
      const content = await readFile(file, 'utf8');
      if (FORBIDDEN_PORT_RE.test(content)) {
        throw new Error(`Forbidden hardcoded port literal detected in ${path.relative(rootDir, file)}`);
      }
    }
  }

  console.log(
    `[verify:bundle] OK — lazy CJS verified (externals: ${[...requiredModules].join(', ') || 'none'}), zero node:* leaks, zero hardcoded ports.`,
  );
}

main().catch((err) => {
  console.error('[verify:bundle] FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
