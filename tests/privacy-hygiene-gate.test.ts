import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_COMFY_SCRATCH_SETTINGS } from '../src/core/host-adapter.js';
import { QUICK_STYLE_PRESETS } from '../src/shared/catalog.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_PLACEHOLDER_USERS = new Set([
  'user',
  'username',
  'yourname',
  'your_name',
  'example',
  'alice',
  'bob',
  'testuser',
  'demo',
  'ci',
  'runner',
  'runneradmin',
]);

const WIN_USER_RE = /\b[A-Za-z]:[\\/]Users[\\/]([^\\/<>\s"'`;,)\]]+)/gi;
const MAC_USER_RE = /(?<![A-Za-z0-9_])\/Users\/([A-Za-z0-9._-]+)(?:\/|$)/g;
const SECRET_PATTERNS: readonly RegExp[] = [
  /github_pat_[A-Za-z0-9_]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}\b/,
  /\bhf_[A-Za-z0-9]{20,}\b/,
  new RegExp('-----BEGIN (?:RSA |EC |DSA |OPENSSH )?' + 'PRIVATE KEY-----'),
];

const TEXT_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.toml',
  '.md', '.txt', '.py', '.ps1', '.sh', '.bat', '.cmd', '.css', '.html', '.svg',
]);

function scanPngForPromptChunks(buf: Buffer): string[] {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return [];
  }
  const hits: string[] = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const nul = data.indexOf(0);
      const key = (nul >= 0 ? data.subarray(0, nul) : data).toString('latin1').trim().toLowerCase();
      if (key === 'prompt' || key === 'workflow' || key === 'parameters') {
        hits.push(`PNG chunk '${key}'`);
      }
    }
    if (type === 'IEND') break;
  }
  return hits;
}

describe('Structural Privacy & Portability Hygiene Gate', () => {
  it('ships empty default local paths and only generic built-in templates', () => {
    expect(DEFAULT_COMFY_SCRATCH_SETTINGS.comfyInstallDir).toBe('');
    expect(DEFAULT_COMFY_SCRATCH_SETTINGS.comfySharedDir).toBe('');
    expect(Object.keys(QUICK_STYLE_PRESETS)).toEqual([
      'break_dimension_cinema_lighting',
      'delicate_brush_anime_wallpaper',
      'style_wash_low_denoise',
      'minimax_h3_anime_slider_high',
      'minimax_h3_anime_slider_low',
    ]);
  });

  it('contains zero real OS user paths, zero secrets, and zero ComfyUI PNG workflow chunks across tracked files', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const violations: string[] = [];
    for (const rel of tracked) {
      const full = path.join(REPO_ROOT, rel);
      if (!existsSync(full) || !statSync(full).isFile()) continue;
      const ext = path.extname(rel).toLowerCase();

      if (ext === '.png') {
        const chunks = scanPngForPromptChunks(readFileSync(full));
        for (const c of chunks) violations.push(`${rel}: ${c}`);
        continue;
      }

      if (!TEXT_EXTS.has(ext) && !path.basename(rel).startsWith('.')) continue;
      const text = readFileSync(full, 'utf8');
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        for (const pat of SECRET_PATTERNS) {
          if (pat.test(line)) {
            violations.push(`${rel}:${i + 1}: potential secret pattern`);
          }
        }
        for (const m of line.matchAll(WIN_USER_RE)) {
          const user = (m[1] ?? '').trim().toLowerCase();
          if (user && !ALLOWED_PLACEHOLDER_USERS.has(user) && !user.startsWith('<') && !user.startsWith('$') && !user.startsWith('%')) {
            violations.push(`${rel}:${i + 1}: hardcoded Windows user path`);
          }
        }
        for (const m of line.matchAll(MAC_USER_RE)) {
          const user = (m[1] ?? '').trim().toLowerCase();
          if (user && !ALLOWED_PLACEHOLDER_USERS.has(user)) {
            violations.push(`${rel}:${i + 1}: hardcoded macOS user path`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
