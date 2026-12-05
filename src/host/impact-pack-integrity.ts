import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { CURATED_CUSTOM_NODE_PACK_MAP } from '../shared/index.js';
import { readFileWithinRealRoot } from './network-security.js';

// Sorted "<relative path>\\0<SHA-256 of file bytes>\\n" for the 132 executable
// files in the approved archive at commit 7185cc86. The archive SHA is in model-packs.ts.
const PINNED_CODE_TREE_SHA256 = '96b84bee16c4ed1516359fb68f2b4a37e12997baa31794ea1e5fc18d488099ab';
const LOADABLE_FILE = /\.(?:py|pyw|pyc|pyd|so|dll|pth|zip)$/i;

export async function matchesPinnedImpactImplementation(customNodesDir: string): Promise<boolean> {
  const pack = path.join(customNodesDir, CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack.dirName);
  const records: string[] = [];
  const directories = [pack];
  let visited = 0;
  try {
    for (const dir of [customNodesDir, pack]) {
      if (!(await lstat(dir)).isDirectory()) return false;
    }
    while (directories.length) {
      const current = directories.pop()!;
      for (const entry of await readdir(current, { withFileTypes: true })) {
        if (++visited > 4096 || entry.isSymbolicLink()) return false;
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) {
          // The verified child uses a fresh Python cache prefix and ignores these caches.
          if (entry.name !== '__pycache__') directories.push(file);
        } else if (LOADABLE_FILE.test(entry.name)) {
          if (!entry.isFile() || records.length >= 132) return false;
          const data = await readFileWithinRealRoot(customNodesDir, file, { maxBytes: 256 * 1024 });
          if (!data) return false;
          const relative = path.relative(pack, file).split(path.sep).join('/');
          records.push(relative + '\0' + createHash('sha256').update(data.bytes).digest('hex') + '\n');
        }
      }
    }
    return records.length === 132 &&
      createHash('sha256').update(records.sort().join('')).digest('hex') === PINNED_CODE_TREE_SHA256;
  } catch {
    return false;
  }
}
