import { BLOCK_CATALOG, SCRATCH_SVG_GEOMETRY, type BlockKind } from '../../shared/index.js';

export type BlockShapeVariant = 'hat' | 'stack' | 'terminal';

export interface BlockPathParams {
  readonly width: number;
  readonly height: number;
  readonly variant: BlockShapeVariant;
}

/**
 * Resolves the SVG interlocking shape variant for any of the 14 catalog block kinds.
 */
export function getBlockShapeVariant(kind: BlockKind): BlockShapeVariant {
  const spec = BLOCK_CATALOG[kind];
  if (!spec.hasTopNotch) return 'hat';
  if (!spec.hasBottomTab) return 'terminal';
  return 'stack';
}

/**
 * Generates an industrial-precision SVG outline path following `docs/DESIGN_TOKENS.md §3.1`:
 * - Outer radius R = 8px
 * - Top/bottom 45° beveled trapezoidal notch/tab at X = 20px (28px top / 18px bottom / 5px chamfer / 6px depth)
 * - Asymmetric crowned hat arch (+10px left crown tapering smoothly to flat right top) for workflow entry
 * - Flat sealed bottom for terminal output block
 */
export function buildScratchBlockPath({ width, height, variant }: BlockPathParams): string {
  const w = Math.max(180, Math.round(width));
  const h = Math.max(54, Math.round(height));
  const r = SCRATCH_SVG_GEOMETRY.borderRadius;
  const nx = SCRATCH_SVG_GEOMETRY.notchStartX;
  const nw = SCRATCH_SVG_GEOMETRY.notchWidth;
  const nbw = SCRATCH_SVG_GEOMETRY.notchBottomWidth;
  const ch = SCRATCH_SVG_GEOMETRY.notchChamfer;
  const nd = SCRATCH_SVG_GEOMETRY.notchDepth;
  const hatH = SCRATCH_SVG_GEOMETRY.hatArchHeight;

  const left = 1;
  const right = w - 1;
  const topY = variant === 'hat' ? hatH + 1 : 1;
  const bottomY = variant === 'terminal' ? h - 1 : h - 1 - nd;
  const crownEndX = Math.min(right - r - 12, 148);
  const crownPeakX = Math.min(crownEndX - 48, 26);

  const parts: string[] = [];

  if (variant === 'hat') {
    // Smooth asymmetric top crown with zero-kink left vertical tangency and horizontal peak
    parts.push(`M ${left} ${topY + r}`);
    parts.push(`Q ${left} 1.5 ${crownPeakX} 1.5`);
    parts.push(`C ${crownPeakX + 46} 1.5 ${crownEndX - 42} ${topY} ${crownEndX} ${topY}`);
    parts.push(`L ${right - r} ${topY}`);
    parts.push(`Q ${right} ${topY} ${right} ${topY + r}`);
  } else {
    // Crisp flat top with 45-degree beveled interlocking concave notch
    parts.push(`M ${left} ${topY + r}`);
    parts.push(`Q ${left} ${topY} ${left + r} ${topY}`);
    parts.push(`L ${nx} ${topY}`);
    parts.push(`L ${nx + ch} ${topY + nd}`);
    parts.push(`L ${nx + ch + nbw} ${topY + nd}`);
    parts.push(`L ${nx + nw} ${topY}`);
    parts.push(`L ${right - r} ${topY}`);
    parts.push(`Q ${right} ${topY} ${right} ${topY + r}`);
  }

  // Right vertical edge + bottom-right corner
  parts.push(`L ${right} ${bottomY - r}`);
  parts.push(`Q ${right} ${bottomY} ${right - r} ${bottomY}`);

  if (variant === 'terminal') {
    // Sealed flat bottom edge
    parts.push(`L ${left + r} ${bottomY}`);
  } else {
    // Protruding 45-degree beveled interlocking bottom tab (exact match to concave top notch)
    parts.push(`L ${nx + nw} ${bottomY}`);
    parts.push(`L ${nx + ch + nbw} ${bottomY + nd}`);
    parts.push(`L ${nx + ch} ${bottomY + nd}`);
    parts.push(`L ${nx} ${bottomY}`);
    parts.push(`L ${left + r} ${bottomY}`);
  }

  // Bottom-left corner + close
  parts.push(`Q ${left} ${bottomY} ${left} ${bottomY - r}`);
  parts.push('Z');

  return parts.join(' ');
}

/**
 * Generates the subtle 1px inner specular highlight along the top bevel/crown.
 */
export function buildTopSpecularPath(width: number, variant: BlockShapeVariant): string {
  const w = Math.max(180, Math.round(width));
  const r = SCRATCH_SVG_GEOMETRY.borderRadius;
  const nx = SCRATCH_SVG_GEOMETRY.notchStartX;
  const nw = SCRATCH_SVG_GEOMETRY.notchWidth;
  const nbw = SCRATCH_SVG_GEOMETRY.notchBottomWidth;
  const ch = SCRATCH_SVG_GEOMETRY.notchChamfer;
  const nd = SCRATCH_SVG_GEOMETRY.notchDepth;
  const hatH = SCRATCH_SVG_GEOMETRY.hatArchHeight;

  const right = w - 2;
  if (variant === 'hat') {
    const topY = hatH + 2;
    const crownEndX = Math.min(right - r - 12, 148);
    const crownPeakX = Math.min(crownEndX - 48, 26);
    return [
      `M 4 ${topY + 2}`,
      `Q 6 2.5 ${crownPeakX} 2.5`,
      `C ${crownPeakX + 46} 2.5 ${crownEndX - 42} ${topY} ${crownEndX} ${topY}`,
      `L ${right - r} ${topY}`,
    ].join(' ');
  }

  const topY = 2;
  return [
    `M ${2 + r} ${topY}`,
    `L ${nx} ${topY}`,
    `L ${nx + ch} ${topY + nd}`,
    `L ${nx + ch + nbw} ${topY + nd}`,
    `L ${nx + nw} ${topY}`,
    `L ${right - r} ${topY}`,
  ].join(' ');
}

/**
 * Computes interior content vertical padding so HTML controls stay clear of top arch/notch & bottom tab.
 */
export function getBlockInteriorInsets(variant: BlockShapeVariant): {
  readonly paddingTop: number;
  readonly paddingBottom: number;
} {
  if (variant === 'hat') {
    return {
      paddingTop: SCRATCH_SVG_GEOMETRY.hatArchHeight + 10,
      paddingBottom: SCRATCH_SVG_GEOMETRY.notchDepth + 10,
    };
  }
  if (variant === 'terminal') {
    return {
      paddingTop: SCRATCH_SVG_GEOMETRY.notchDepth + 9,
      paddingBottom: 11,
    };
  }
  return {
    paddingTop: SCRATCH_SVG_GEOMETRY.notchDepth + 9,
    paddingBottom: SCRATCH_SVG_GEOMETRY.notchDepth + 10,
  };
}
