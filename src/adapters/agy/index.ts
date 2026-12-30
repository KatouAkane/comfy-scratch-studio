import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAgyMcpAppServer } from './mcp-server.js';

export * from './json-schema-to-zod.js';
export * from './local-studio-server.js';
export * from './mcp-server.js';

interface ParsedAgyCliArgs {
  readonly dataDir?: string;
  readonly sharedDir?: string;
  readonly appHtml?: string;
  readonly autoDiscoverSharedDir: boolean;
}

function parseAgyCliArgs(argv: readonly string[]): ParsedAgyCliArgs {
  let dataDir: string | undefined;
  let sharedDir: string | undefined;
  let appHtml: string | undefined;
  let autoDiscoverSharedDir = true;

  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length).trim();
    } else if (arg.startsWith('--shared-dir=')) {
      sharedDir = arg.slice('--shared-dir='.length).trim();
    } else if (arg.startsWith('--app-html=')) {
      appHtml = arg.slice('--app-html='.length).trim();
    } else if (arg === '--no-auto-discover') {
      autoDiscoverSharedDir = false;
    }
  }

  return {
    ...(dataDir ? { dataDir } : {}),
    ...(sharedDir ? { sharedDir } : {}),
    ...(appHtml ? { appHtml } : {}),
    autoDiscoverSharedDir,
  };
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry);
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const cli = parseAgyCliArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scriptDir, '..');
  const dataDir =
    cli.dataDir ||
    process.env.COMFY_SCRATCH_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'comfy-scratch');
  const appHtmlPath =
    cli.appHtml ||
    process.env.COMFY_SCRATCH_APP_HTML?.trim() ||
    path.join(pluginRoot, 'ui', 'app.html');

  const instance = await createAgyMcpAppServer({
    dataDir,
    appHtmlPath,
    ...(cli.sharedDir ? { fallbackSharedDir: cli.sharedDir } : {}),
    autoDiscoverSharedDir: cli.autoDiscoverSharedDir,
  });

  let shuttingDown = false;
  const shutdown = async (exitCode?: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await instance.close();
    } catch (err) {
      process.stderr.write(
        `[comfy-scratch-agy] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    if (typeof exitCode === 'number') {
      process.exit(exitCode);
    }
  };

  process.once('SIGINT', () => {
    void shutdown(0);
  });
  process.once('SIGTERM', () => {
    void shutdown(0);
  });
  process.stdin.once('close', () => {
    void shutdown(0);
  });
  process.stdin.once('end', () => {
    void shutdown(0);
  });

  const transport = new StdioServerTransport();
  await instance.mcpServer.connect(transport);
}

if (isDirectCliExecution()) {
  runCli().catch((err) => {
    process.stderr.write(
      `[comfy-scratch-agy] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
