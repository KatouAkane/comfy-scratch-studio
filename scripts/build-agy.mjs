import { access, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(rootDir, 'dist', 'agy-plugin');
const MAX_APP_HTML_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_PORT_RE = new RegExp(`\\b${'30'}${'80'}\\b`);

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

function escapeInlineScript(jsCode) {
  return jsCode.replace(/<\/script/gi, '<\\/script');
}

function buildLogoSvg() {
  // 128x128 square SVG with ~10% transparent margin and high-contrast rim for both light & dark themes
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" fill="none">',
    '  <rect x="13" y="13" width="102" height="102" rx="24" fill="#0F172A" stroke="#94A3B8" stroke-opacity="0.35" stroke-width="2"/>',
    '  <rect x="27" y="30" width="74" height="26" rx="8" fill="#EA580C"/>',
    '  <path d="M45 56h16l-3.2 6.4h-9.6L45 56Z" fill="#EA580C"/>',
    '  <rect x="27" y="64" width="45" height="32" rx="8" fill="#3B5BDB"/>',
    '  <polygon points="89,64 102,72 102,88 89,96 76,88 76,72" fill="#059669"/>',
    '  <circle cx="89" cy="80" r="5" fill="#ECFDF5"/>',
    '</svg>',
    '',
  ].join('\n');
}

function buildPluginManifest(pkg) {
  const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.4.0';
  const manifest = {
    name: 'comfy-scratch',
    displayName: 'Comfy 积木工坊',
    version,
    description:
      '用积木编排 Krea 2 Turbo、Illustrious SDXL 和 Flux 工作流，导入通用配方，制作分镜、动效与角色设定卡。支持本机、云端与零显存仿真。',
    logo: 'assets/logo.svg',
    author: typeof pkg.author === 'string' && pkg.author.trim() ? pkg.author.trim() : 'KatouAkane',
    homepage:
      typeof pkg.homepage === 'string' && pkg.homepage.startsWith('https://')
        ? pkg.homepage
        : 'https://github.com/KatouAkane/comfy-scratch-studio#readme',
    repository: {
      type: 'git',
      url: 'https://github.com/KatouAkane/comfy-scratch-studio.git',
    },
    suggestedPrompts: [
      '打开 Comfy 积木工坊，在右侧栏查看当前积木画布与实时预览舞台',
      '帮我切到 Illustrious 细腻笔触壁纸预设，拼好二次元光影提示词，等我审完积木再生成',
      '把刚生成的 通用 .csrecipe.json 载入 Comfy 积木工坊并打开画廊/涂抹重绘工作台',
    ],
  };

  for (const key of Object.keys(manifest)) {
    if (!PLUGIN_JSON_WHITELIST.has(key)) {
      throw new Error(`Disallowed top-level field in AGY plugin.json: ${key}`);
    }
  }
  return manifest;
}

function buildMcpConfig() {
  return {
    mcpServers: {
      studio: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/server/index.mjs', '--data-dir=${PLUGIN_DATA}'],
      },
    },
  };
}

function buildAgentsRuleMarkdown() {
  // Plain markdown with ZERO YAML frontmatter (required by Antigravity plugin rules spec)
  return [
    '# Comfy 积木工坊（comfy-scratch）Antigravity 插件工作规则',
    '',
    '当本插件启用并涉及 ComfyUI 积木工作流编排、生图、局部重绘、LoRA 搜索下载、云端炼丹或画廊管理时，必须严格遵守以下准则：',
    '',
    '1. **双入口工作台优先（`open_comfy_scratch`）**：',
    '   - 需要可视化拼积木、实时看去噪帧、涂抹局部重绘、查看画廊或配置运行参数/密钥时，调用 `open_comfy_scratch` 唤起侧栏（`aux_pane`）或全屏（`global`）工作台。',
    '   - 导入通用配方或 PNG 原图时，直接向 `open_comfy_scratch` 传入 `recipePath`（例如 `*_scratch_recipe.json`），自动执行红线体检并载入画布，始终保持 `review_first`（先审积木再跑）。',
    '2. **多卡防爆与 RX 9070 XT 16G 四条兼容红线不可绕过（本机 RTX 5070 Laptop 8GB + 云端主力 Colab L4/A100，保留 32 卡物理矩阵护栏）**：',
    '   - `VAEDecodeTiled` 锁死 `tile_size = 512, overlap = 64`；',
    '   - 保底档/中档禁止隐式插入第二个 KSampler（高清放大默认走纯像素放大）；',
    '   - Krea 2 Turbo 默认锁死 `cfg = 1.0`，禁止 `cfg > 1.0` 叠加超过 25% 的大面积遮罩重绘。',
    '   - Wan 动效按档限制帧数与画幅，保持时空分块解码 512/64/64/8。',
    '3. **严禁静默下载、严禁静默出图与静默炼丹**：',
    '   - `comfy_lora_search` 联网下载 `.safetensors` 与 `comfy_train_prepare` 启动云端 `ai-toolkit` 训练永远需要人工在界面确认，不受 `auto_run` 豁免。',
    '   - 严禁下载 `.ckpt` / `.pt` / `.pickle` 非安全权重。',
    '4. **图像缓存隔离（TTFT Hygiene）**：',
    '   - 界面「发给当前对话」按钮仅发送纯文本本地路径、Seed 与配方摘要；在长编码或写作主会话中，严禁直接把成图二进制加载进主对话上下文，如需视觉质检请派发只读 `research` 子代理。',
    '5. **单任务串行与按需冷启**：',
    '   - 后端严格串行 `concurrency = 1`，平时不占显存；无本地 GPU 或未装 ComfyUI 时自动运行于内置多卡零显存仿真沙盒（以 RX 9070 XT 16G 与 32 卡矩阵为仿真基线），并在「环境与设置」抽屉支持一键探测/附着已有 `:8188` 实例。',
    '',
  ].join('\n');
}

function buildSingleFileHtml(bundledJs) {
  const safeJs = escapeInlineScript(bundledJs);
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta name="referrer" content="no-referrer" />',
    `  <link rel="icon" href="data:image/svg+xml;base64,${Buffer.from(buildLogoSvg()).toString('base64')}" />`,
    '  <title>Comfy 积木工坊 · Comfy Scratch Studio</title>',
    '</head>',
    '<body>',
    '  <div id="comfy-agy-root"></div>',
    `  <script>${safeJs}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export async function buildAgyPluginBundle() {
  const pkgRaw = await readFile(path.join(rootDir, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'server'), { recursive: true });
  await mkdir(path.join(outDir, 'ui'), { recursive: true });
  await mkdir(path.join(outDir, 'assets'), { recursive: true });
  await mkdir(path.join(outDir, 'rules'), { recursive: true });

  // 1. Single-file Node 22 ESM MCP Server bundle (zero external node_modules required in plugin dir)
  const serverOutPath = path.join(outDir, 'server', 'index.mjs');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'adapters', 'agy', 'index.ts')],
    outfile: serverOutPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    legalComments: 'none',
    banner: {
      js: "import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);",
    },
  });

  const appHtml = await buildAppHtml();
  const appHtmlBytes = Buffer.byteLength(appHtml);
  const htmlOutPath = path.join(outDir, 'ui', 'app.html');
  await writeFile(htmlOutPath, appHtml, 'utf8');
  return finishPlugin(pkg, serverOutPath, appHtml, appHtmlBytes);
}

export async function buildAppHtml() {
  const clientBuild = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'adapters', 'agy', 'client-entry.tsx')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: ['chrome124', 'es2022'],
    jsx: 'automatic',
    minify: true, charset: 'utf8',
    legalComments: 'none',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  const jsOutput = clientBuild.outputFiles?.[0];
  if (!jsOutput || !jsOutput.text) {
    throw new Error('Failed to generate inlined AGY UI client script bundle');
  }

  const appHtml = buildSingleFileHtml(jsOutput.text);
  const appHtmlBytes = Buffer.byteLength(appHtml, 'utf8');
  if (appHtmlBytes > MAX_APP_HTML_BYTES) {
    throw new Error(
      `dist/agy-plugin/ui/app.html (${appHtmlBytes} bytes) exceeds 10 MiB MCP App limit`,
    );
  }
  return appHtml;
}

async function finishPlugin(pkg, serverOutPath, appHtml, appHtmlBytes) {
  // 3. Manifest, MCP config, square 128x128 logo, and frontmatter-free rules/AGENTS.md
  const manifest = buildPluginManifest(pkg);
  await writeFile(
    path.join(outDir, 'plugin.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(outDir, 'mcp_config.json'),
    `${JSON.stringify(buildMcpConfig(), null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(outDir, 'assets', 'logo.svg'), buildLogoSvg(), 'utf8');
  await writeFile(path.join(outDir, 'rules', 'AGENTS.md'), buildAgentsRuleMarkdown(), 'utf8');

  // 4. Post-build static hygiene verification
  const expectedFiles = [
    'plugin.json',
    'mcp_config.json',
    'assets/logo.svg',
    'rules/AGENTS.md',
    'server/index.mjs',
    'ui/app.html',
  ];
  for (const rel of expectedFiles) {
    await access(path.join(outDir, rel));
  }

  if (/<script\s+[^>]*src=/i.test(appHtml) || /<link\s+[^>]*rel=["']stylesheet/i.test(appHtml)) {
    throw new Error('dist/agy-plugin/ui/app.html must be 100% self-contained with zero external script/stylesheet links');
  }

  const rulesMd = await readFile(path.join(outDir, 'rules', 'AGENTS.md'), 'utf8');
  if (rulesMd.trimStart().startsWith('---')) {
    throw new Error('dist/agy-plugin/rules/AGENTS.md must not include YAML frontmatter');
  }

  const serverStats = await stat(serverOutPath);
  for (const rel of expectedFiles) {
    const content = await readFile(path.join(outDir, rel), 'utf8');
    if (FORBIDDEN_PORT_RE.test(content)) {
      throw new Error(`Forbidden port literal detected in dist/agy-plugin/${rel}`);
    }
  }

  const serverKb = (serverStats.size / 1024).toFixed(1);
  const htmlKb = (appHtmlBytes / 1024).toFixed(1);
  console.log(
    `[build:agy] OK — dist/agy-plugin/ ready (server/index.mjs ${serverKb} KiB, ui/app.html ${htmlKb} KiB < 10 MiB, 6/6 files verified).`,
  );

  return {
    outDir,
    serverBytes: serverStats.size,
    htmlBytes: appHtmlBytes,
    files: expectedFiles,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  buildAgyPluginBundle().catch((err) => {
    console.error('[build:agy] FAILED:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
