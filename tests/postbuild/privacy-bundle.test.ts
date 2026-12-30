import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_ROOT = path.join(REPO_ROOT, 'dist');

const ALLOWED_PLACEHOLDER_USERS = new Set([
  'user',
  'username',
  'yourname',
  'example',
  'alice',
  'bob',
  'testuser',
  'demo',
  'ci',
  'runner',
]);

const WIN_USER_RE = /\b[A-Za-z]:[\\/]Users[\\/]([^\\/<>\s"'`;,)\]]+)/gi;
const SECRET_RE = /(?:github_pat_[A-Za-z0-9_]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b|\bhf_[A-Za-z0-9]{20,}\b)/;

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe('Postbuild Bundle Privacy Audit', () => {
  it('ensures built dist/, agy-plugin/, and standalone/ bundles contain zero build-host user paths or secrets', () => {
    expect(existsSync(DIST_ROOT)).toBe(true);
    const files = walkFiles(DIST_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const full of files) {
      const ext = path.extname(full).toLowerCase();
      if (!['.js', '.mjs', '.cjs', '.html', '.json', '.md', '.ps1', '.ts', '.css'].includes(ext)) continue;
      if (statSync(full).size > 12 * 1024 * 1024) continue;
      const text = readFileSync(full, 'utf8');
      const rel = path.relative(REPO_ROOT, full);
      if (SECRET_RE.test(text)) {
        violations.push(`${rel}: secret pattern in bundle`);
      }
      for (const m of text.matchAll(WIN_USER_RE)) {
        const u = (m[1] ?? '').trim().toLowerCase();
        if (u && !ALLOWED_PLACEHOLDER_USERS.has(u) && !u.startsWith('<') && !u.startsWith('$') && !u.startsWith('%')) {
          violations.push(`${rel}: build-host Windows user path leaked`);
          break;
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
