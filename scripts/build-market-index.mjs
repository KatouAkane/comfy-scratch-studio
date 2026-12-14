import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_INLINE_ICON_BYTES = 32 * 1024;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

function canonicalHttpsRepoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl
    .trim()
    .replace(/^git\+/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!trimmed) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Market repository URL must use https: (${rawUrl})`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Market repository URL must not contain credentials/query/fragment (${rawUrl})`);
  }
  return parsed.href;
}

/**
 * Builds an official `@deepseek-ai/dsh-plugin-market-index` `format: 1` market index object
 * supporting both `npm` (zero-Git registry installs & 1-click updates) and `git` (40-hex commit SHA) sources.
 */
export async function buildMarketIndexObject(options = {}) {
  const pkgRoot = path.resolve(options.pluginRoot ?? rootDir);
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  const iconSvgBytes = await readFile(path.join(pkgRoot, 'icon.svg'));
  if (iconSvgBytes.length === 0 || iconSvgBytes.length > MAX_INLINE_ICON_BYTES) {
    throw new Error(
      `icon.svg must be non-empty and <= ${MAX_INLINE_ICON_BYTES} bytes (got ${iconSvgBytes.length})`,
    );
  }
  const inlineIconDataUrl = `data:image/svg+xml;base64,${iconSvgBytes.toString('base64')}`;

  const version = String(options.version ?? pkg.version ?? '').trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid SemVer version in package.json: ${version}`);
  }

  const publishTimestamp =
    typeof options.publishTimestamp === 'number' && Number.isInteger(options.publishTimestamp)
      ? options.publishTimestamp
      : Math.floor(Date.now() / 1000);

  const sourceType = options.sourceType === 'git' ? 'git' : 'npm';
  const pkgRepoRaw =
    typeof pkg.repository === 'string'
      ? pkg.repository
      : typeof pkg.repository?.url === 'string'
        ? pkg.repository.url
        : undefined;
  const repoUrl = canonicalHttpsRepoUrl(
    options.repoUrl ??
      process.env.GITHUB_REPOSITORY_URL ??
      (process.env.GITHUB_REPOSITORY
        ? `https://github.com/${process.env.GITHUB_REPOSITORY}`
        : pkgRepoRaw),
  );

  let source;
  if (sourceType === 'git') {
    if (!repoUrl) {
      throw new Error('Market sourceType="git" requires repoUrl (e.g. https://github.com/<owner>/<repo>)');
    }
    const rawCommit = String(
      options.commit ??
        process.env.GITHUB_SHA ??
        execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pkgRoot, encoding: 'utf8' }),
    )
      .trim()
      .toLowerCase();
    if (!COMMIT_SHA_RE.test(rawCommit)) {
      throw new Error(`Market sourceType="git" requires a 40-hex-digit commit SHA (got "${rawCommit}")`);
    }
    source = {
      type: 'git',
      url: repoUrl,
      commit: rawCommit,
    };
  } else {
    const registryUrl = options.registry
      ? canonicalHttpsRepoUrl(options.registry)
      : undefined;
    source = {
      type: 'npm',
      ...(registryUrl ? { registry: registryUrl } : {}),
    };
  }

  const dshRange = String(pkg?.dsh?.compatibility?.dsh ?? pkg?.engines?.dsh ?? '>=0.2.1-rc.1 <0.3.0');
  const homepage =
    options.homepage ?? (repoUrl ? `${repoUrl}#readme` : undefined);
  const author = String(options.author ?? pkg.author ?? 'KatouAkane');

  const extraPriorVersions = Array.isArray(options.priorVersions) ? options.priorVersions : [];
  const versionEntries = [
    {
      version,
      publishTimestamp,
      source,
      engines: { dsh: dshRange },
    },
    ...extraPriorVersions,
  ];

  return {
    format: 1,
    title: {
      en: 'Comfy Scratch Studio Plugin Source',
      zh: 'Comfy 积木工坊插件源',
    },
    description: {
      en: 'Modular Scratch-style ComfyUI studio for DeepSeek Harness (0.x Early Access: Krea 2 Turbo, Illustrious SDXL & Flux, CUDA/ROCm guardrails & zero-VRAM GPU sandbox).',
      zh: '面向 DeepSeek Harness 的类 Scratch 模块化 ComfyUI 创作工坊（0.x 公开抢先体验源，支持 Krea 2 Turbo、Illustrious SDXL 与 Flux，内置显卡防崩护栏与零显存体验沙盒）。',
    },
    metadata: {
      categories: {
        'creative-media': {
          title: {
            en: 'Creative & Image Generation',
            zh: '创意与图像生成',
          },
        },
      },
      labels: {
        preview: {
          title: {
            en: 'Early Access',
            zh: '抢先体验',
          },
        },
        comfyui: {
          title: {
            en: 'ComfyUI',
            zh: 'ComfyUI',
          },
        },
        sandbox: {
          title: {
            en: 'Zero-VRAM Sandbox',
            zh: '零显存沙盒',
          },
        },
      },
      sortKeys: {
        updated: {
          title: {
            en: 'Recently Updated',
            zh: '最近更新',
          },
          order: 'desc',
        },
      },
    },
    plugins: [
      {
        name: String(pkg.name),
        title: {
          en: 'Comfy Scratch Studio',
          zh: 'Comfy 积木工坊',
        },
        description: {
          en: 'Scratch-style block canvas for Krea 2 Turbo, Illustrious SDXL & Flux with Director Board, storyboard tabs, live denoising stage, gallery, X/Y sweeps, and zero-VRAM GPU sandbox (0.x Early Access).',
          zh: '类 Scratch 模块化编排 Krea 2 Turbo、Illustrious SDXL 与 Flux，内置构图导演板、多分镜标签、实时去噪舞台、作品画廊与零显存体验沙盒（0.x 公开抢先体验版，升级保留资产）。',
        },
        icon: inlineIconDataUrl,
        author,
        ...(homepage ? { homepage } : {}),
        ...(repoUrl ? { repository: { url: repoUrl } } : {}),
        metadata: {
          category: 'creative-media',
          keywords: Array.isArray(pkg.keywords) ? pkg.keywords : ['dsh-plugin', 'comfyui', 'scratch'],
          labels: ['preview', 'comfyui', 'sandbox'],
          sortKeys: {
            updated: publishTimestamp,
          },
        },
        versions: versionEntries,
      },
    ],
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source' && argv[i + 1]) {
      opts.sourceType = argv[i + 1];
      i += 1;
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repoUrl = argv[i + 1];
      i += 1;
    } else if (arg === '--commit' && argv[i + 1]) {
      opts.commit = argv[i + 1];
      i += 1;
    } else if (arg === '--registry' && argv[i + 1]) {
      opts.registry = argv[i + 1];
      i += 1;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outFile = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const cliOpts = parseArgs(process.argv.slice(2));
  const outPath = path.resolve(
    cliOpts.outFile ?? path.join(rootDir, 'release-artifacts', 'dsh-index.json'),
  );
  const indexObj = await buildMarketIndexObject(cliOpts);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(indexObj, null, 2)}\n`, 'utf8');
  console.log(`[build:market] Generated format-1 market index: ${outPath}`);
}
