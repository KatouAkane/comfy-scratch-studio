/**
 * Presentation-only copy helpers for the client UI.
 * Shared catalogs keep their emoji-prefixed labels (used by Agent tool output);
 * the studio surfaces render them with the monochrome `UiIcon` set instead.
 */
const LEADING_PICTOGRAPH_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?\s*/u;

export function stripLeadingEmoji(label: string): string {
  return label.replace(LEADING_PICTOGRAPH_RE, '').trim();
}

const ANY_PICTOGRAPH_RE = /\s*(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?/gu;

/** Removes every decorative emoji (e.g. a trailing lock) from catalog/compiler copy. */
export function stripEmoji(text: string): string {
  return text.replace(ANY_PICTOGRAPH_RE, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}

const AMD_GPU_RE = /rx\s*9070|radeon|\bamd\b|rocm|gfx12/i;

export interface FormattedUiDiagnostic {
  readonly badgeZh: string;
  readonly messageZh: string;
  readonly rawCode: string;
}

/**
 * Formats compiler guardrail diagnostics into novice-friendly Chinese copy.
 * Keeps underlying diagnostic codes intact in compiler outputs and unit tests,
 * while only mentioning RX 9070 XT / ROCm when the active GPU is actually AMD.
 */
export function formatDiagnosticForUi(
  diag: { readonly code: string; readonly severity: string; readonly messageZh: string },
  gpuLabel?: string | null,
): FormattedUiDiagnostic {
  const isAmdGpu = AMD_GPU_RE.test(gpuLabel ?? '');
  const code = diag.code;
  let badgeZh =
    diag.severity === 'BLOCK' ? '参数冲突' : diag.severity === 'WARN' ? '显存与速度提示' : '优化说明';
  if (code.includes('VAE')) badgeZh = 'VAE 防爆保护';
  else if (code.includes('SECOND_KSAMPLER') || code.includes('UPSCALE')) {
    badgeZh = diag.severity === 'BLOCK' ? '二遍采样拦截' : '多卡二遍采样提示';
  } else if (code.includes('KREA2')) badgeZh = 'Krea 2 极速参数护栏';
  else if (code.includes('VRAM') || code.includes('WAN')) badgeZh = '显存容量护栏';

  let msg = stripEmoji(diag.messageZh);
  if (!isAmdGpu) {
    msg = msg
      .replace(/RX\s*9070\s*XT\s*红线\s*\d+\s*标黄告警[：:]?/g, '多卡显存护栏提示：')
      .replace(/RX\s*9070\s*XT\s*红线\s*\d+\s*阻断[：:]?/g, '安全防爆护栏拦截：')
      .replace(/下调至\s*256\/48\s*或裸\s*VAEDecode\s*在\s*gfx1201\s*ROCm\s*下必发\s*HIP\s*静默死锁且\s*\/interrupt\s*无效。?/g, '降低分块或关闭分块解码在 8GB 小显存及多卡环境下极易爆显存或卡死。')
      .replace(/组件换出可能导致耗时延长并伴随偶发\s*ROCm\s*死锁风险。?/g, '二遍精修会增加显存占用与等待时间，小显存环境下可能触发模型换出变慢。')
      .replace(/RX\s*9070\s*XT\s*16G/g, '本机显卡与多卡兼容护栏')
      .replace(/RX\s*9070\s*XT/g, '当前显卡');
  }
  return { badgeZh, messageZh: msg, rawCode: code };
}
