import { buildAnimaticManifest } from '../../shared/animatic-manifest.js';
import type { HardwareTierId } from '../../shared/types.js';

export const animaticStageSize = { width: 480, height: 270 } as const;
const maxPreviewMs = 2000;

export interface AnimaticStageShot {
  readonly tabId: string;
  readonly shotCode: string;
  readonly titleZh: string;
  readonly tier: HardwareTierId;
}

export interface AnimaticStageTiming {
  readonly bpm: number;
  readonly signature: string;
  readonly fps: number;
  readonly counts: string;
  readonly grid: string;
}

export function planAnimaticStage(projectId: string, shots: readonly AnimaticStageShot[], timing: AnimaticStageTiming) {
  const { bpm, signature, fps, counts, grid } = timing;
  if (fps !== 8 && fps !== 12 && fps !== 16 && fps !== 24) throw new Error('无效的线框帧率。');
  if (counts.length > 256 || !shots.length || shots.length > 24) throw new Error('线框分镜或拍数超限。');
  const values = counts.split(/[,，\n]/).map(value => value.trim()).filter(Boolean).map(Number);
  const selected = shots.map((shot, index) => ({
    tabId: shot.tabId, shotCode: shot.shotCode, titleZh: shot.titleZh,
    tier: shot.tier, frameId: 'wireframe-' + (index + 1),
  }));
  // Use the same clock and bounded timing projection as text export. These internal
  // frame ordinals never refer to gallery assets.
  const { manifest } = buildAnimaticManifest({ projectId, shots: selected }, {
    projectId, tabIds: selected.map(shot => shot.tabId), fps,
    ...(grid ? { beatGridJson: grid } : { bpm, timeSignature: signature }),
    ...(values.length > 1 ? { shotBeats: values } : values.length === 1 ? { beatsPerShot: values[0] } : {}),
  });
  const durationMs = Math.min(maxPreviewMs, manifest.clock.durationMs);
  const frameCount = Math.ceil(durationMs * fps / 1000);
  if (frameCount < 2) throw new Error('当前时间轴过短，不能生成线框短片。');
  return { manifest, durationMs, frameCount, fps: fps as 8 | 12 | 16 | 24 };
}

export type AnimaticStagePlan = ReturnType<typeof planAnimaticStage>;

const clean = (text: string, limit: number) => {
  const glyphs = Array.from(text.replace(/\s+/g, ' ').trim());
  return glyphs.length <= limit ? glyphs.join('') : glyphs.slice(0, limit - 1).join('') + '…';
};

export function paintAnimaticStage(ctx: CanvasRenderingContext2D, plan: AnimaticStagePlan, index: number) {
  const { manifest, fps, frameCount, durationMs } = plan;
  if (!Number.isInteger(index) || index < 0 || index >= frameCount) throw new Error('无效的线框画面位置。');
  const { width, height } = animaticStageSize;
  const { clock, events, shots } = manifest;
  const time = index * 1000 / fps;
  const previous = index === 0 ? -1 : (index - 1) * 1000 / fps;
  const shot = shots.find(item => item.startMs <= time && time < item.endMs);
  if (!shot) throw new Error('当前时刻没有可显示的镜头。');
  const shotNumber = shots.indexOf(shot) + 1;
  const beatIndex = Math.floor(time / clock.beatUnitMs);
  const head = events.beatHeads.reduce<typeof events.beatHeads[number] | undefined>(
    (last, item) => item.atMs <= time && (!last || item.atMs > last.atMs) ? item : last, undefined);
  const beat = head?.beat ?? (beatIndex % clock.beatsPerBar + 1);
  const bar = head?.bar ?? (Math.floor(beatIndex / clock.beatsPerBar) + 1);
  const impact = events.impactPeaksMs.some(at => previous < at && at <= time);
  const word = events.words.find(item => item.startMs <= time && time < item.endMs);
  const section = events.sectionCuts.find(item => item.startMs <= time && time < item.endMs);
  const caption = word ? clean(word.text + (word.reading ? ' · ' + word.reading : ''), 50) : clean(shot.titleZh, 50);
  const label = clean(shot.shotCode, 20);
  const progress = Math.max(0, Math.min(1, (time - shot.startMs) / Math.max(1, shot.endMs - shot.startMs)));

  ctx.fillStyle = '#131b2b';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = shotNumber % 2 === 1 ? '#213852' : '#353054';
  ctx.fillRect(24, 45, width - 48, 148);
  ctx.strokeStyle = impact ? '#ffd05e' : '#aac4e7';
  ctx.lineWidth = impact ? 3 : 1;
  ctx.strokeRect(24, 45, width - 48, 148);
  ctx.beginPath();
  ctx.moveTo(30, 119);
  ctx.lineTo(width - 30, 119);
  ctx.moveTo(width / 2, 50);
  ctx.lineTo(width / 2, 188);
  ctx.stroke();
  ctx.fillStyle = impact ? '#ffd05e' : '#70e0cb';
  ctx.fillRect(26, 183, Math.max(2, (width - 52) * progress), 7);
  ctx.fillRect(24, height - 16, Math.max(2, (width - 48) * time / durationMs), 3);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = '14px sans-serif';
  ctx.fillStyle = '#e5efff';
  ctx.fillText(clock.timeSignature + ' · 第 ' + bar + ' 小节 · 第 ' + beat + ' 拍', 24, 27, 280);
  ctx.fillText(String(Math.floor(time)) + ' ms', 375, 27, 80);
  if (section?.label || section?.motion) {
    ctx.fillText(clean([section.label, section.motion].filter(Boolean).join(' · '), 45), 33, 177, width - 66);
  }
  ctx.font = '18px sans-serif';
  ctx.fillText(label ? '镜头 ' + shotNumber + ' · ' + label : '镜头 ' + shotNumber, 34, 75, width - 68);
  if (impact) ctx.fillText('重拍峰', 372, 75, 80);
  ctx.font = '20px sans-serif';
  ctx.fillText(caption, 24, 224, width - 48);
}
