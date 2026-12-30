import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
} from '../../src/shared/index.js';

const execFileAsync = promisify(execFile);

const PLUGIN_JSON_WHITELIST = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

describe('T021-B Post-Build AGY MCP App Bundle & Stdio E2E Verification', () => {
  const projectRoot = path.resolve(import.meta.dirname, '..', '..');
  const agyDistDir = path.join(projectRoot, 'dist', 'agy-plugin');
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates all 6 dist/agy-plugin/ artifacts, whitelist plugin.json, < 10 MiB self-contained ui/app.html, and frontmatter-free rules/AGENTS.md', async () => {
    const required = [
      'plugin.json',
      'mcp_config.json',
      'assets/logo.svg',
      'rules/AGENTS.md',
      'server/index.mjs',
      'ui/app.html',
    ];
    for (const rel of required) {
      expect(existsSync(path.join(agyDistDir, rel)), `Missing dist/agy-plugin/${rel}`).toBe(true);
    }

    const pluginJson = JSON.parse(
      await readFile(path.join(agyDistDir, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(pluginJson.name).toBe('comfy-scratch');
    expect(pluginJson.logo).toBe('assets/logo.svg');
    expect(Array.isArray(pluginJson.suggestedPrompts)).toBe(true);
    expect((pluginJson.suggestedPrompts as unknown[]).length).toBe(3);
    for (const key of Object.keys(pluginJson)) {
      expect(PLUGIN_JSON_WHITELIST.has(key), `Unexpected plugin.json key: ${key}`).toBe(true);
    }

    const mcpConfig = JSON.parse(
      await readFile(path.join(agyDistDir, 'mcp_config.json'), 'utf8'),
    ) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>;
    };
    const studioEntry = mcpConfig.mcpServers?.studio;
    expect(studioEntry?.command).toBe('node');
    expect(studioEntry?.args).toContain('${PLUGIN_ROOT}/server/index.mjs');
    expect(studioEntry?.args).toContain('--data-dir=${PLUGIN_DATA}');

    const logoSvg = await readFile(path.join(agyDistDir, 'assets', 'logo.svg'), 'utf8');
    expect(logoSvg).toContain('width="128"');
    expect(logoSvg).toContain('height="128"');

    const rulesMd = await readFile(path.join(agyDistDir, 'rules', 'AGENTS.md'), 'utf8');
    expect(rulesMd.trimStart().startsWith('---')).toBe(false);
    expect(rulesMd).toContain('open_comfy_scratch');

    const htmlPath = path.join(agyDistDir, 'ui', 'app.html');
    const htmlStat = await stat(htmlPath);
    expect(htmlStat.size).toBeGreaterThan(20_000);
    expect(htmlStat.size).toBeLessThan(10 * 1024 * 1024);

    const htmlContent = await readFile(htmlPath, 'utf8');
    expect(htmlContent).toContain('id="comfy-agy-root"');
    expect(htmlContent).not.toMatch(/<script\s+[^>]*src=/i);
    expect(htmlContent).not.toMatch(/<link\s+[^>]*rel=["']stylesheet/i);
  });

  it('launches built dist/agy-plugin/server/index.mjs over stdio MCP transport, serves ui:// resource, authenticates live loopback bridge, and exits cleanly', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-stdio-'));
    tempDirs.push(tmpData);

    const serverEntry = path.join(agyDistDir, 'server', 'index.mjs');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry, `--data-dir=${tmpData}`, '--no-auto-discover', '--no-open-window'],
      stderr: 'pipe',
    });
    const client = new Client({ name: 'antigravity-postbuild-smoke-client', version: '1.0.0' }, { capabilities: {} });

    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.length).toBe(13);
      expect(tools.tools.map((t) => t.name)).toContain('open_comfy_scratch');

      const opened = await client.callTool({ name: 'open_comfy_scratch', arguments: {} });
      const payload = opened.structuredContent as {
        apiBaseUrl: string;
        authToken: string;
        initialView: string;
      };
      expect(payload.apiBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/comfy-scratch$/);
      expect(payload.authToken).toMatch(/^[a-f0-9]{64}$/);
      expect(payload.initialView).toBe('studio');

      // Live HTTP checks against the spawned child process's LocalStudioServer
      const unauth = await fetch(`${payload.apiBaseUrl}/api/health`);
      expect(unauth.status).toBe(401);

      const authed = await fetch(`${payload.apiBaseUrl}/api/health`, {
        headers: { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: payload.authToken },
      });
      expect(authed.status).toBe(200);
      const health = (await authed.json()) as { ok: boolean; hostCapabilities: { platform: string } };
      expect(health.ok).toBe(true);
      expect(health.hostCapabilities.platform).toBe('agy_mcp');

      const uiRead = await client.readResource({ uri: 'ui://comfy-scratch/app.html' });
      const htmlBlock = uiRead.contents[0] as { text?: string; mimeType?: string };
      expect(htmlBlock.mimeType).toBe('text/html;profile=mcp-app');
      expect(htmlBlock.text).toContain('id="comfy-agy-root"');
    } finally {
      await client.close();
    }
  }, 30_000);

  it('syncs dist/agy-plugin/ cleanly via scripts/sync-agy-plugin.ps1 and prunes obsolete files', async () => {
    if (process.platform !== 'win32') return;
    const tmpTarget = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-sync-'));
    tempDirs.push(tmpTarget);

    // Plant an obsolete file to ensure sync-agy-plugin.ps1 prunes stale artifacts cleanly
    const staleFile = path.join(tmpTarget, 'stale-obsolete.txt');
    await writeFile(staleFile, 'stale', 'utf8');

    const syncScript = path.join(projectRoot, 'scripts', 'sync-agy-plugin.ps1');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        syncScript,
        '-SkipBuild',
        '-TargetDir',
        tmpTarget,
      ],
      { cwd: projectRoot },
    );
    expect(stdout).toContain('Synced 6 files successfully');
    expect(existsSync(path.join(tmpTarget, 'plugin.json'))).toBe(true);
    expect(existsSync(path.join(tmpTarget, 'mcp_config.json'))).toBe(true);
    expect(existsSync(path.join(tmpTarget, 'server', 'index.mjs'))).toBe(true);
    expect(existsSync(path.join(tmpTarget, 'ui', 'app.html'))).toBe(true);
    expect(existsSync(staleFile)).toBe(false);
  }, 30_000);
});
