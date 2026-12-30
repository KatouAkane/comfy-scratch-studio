import { normalizeDanbooruTags } from '../../compiler/presets.js';
import { buildPresetWorkspaceAst } from '../../shared/index.js';
import { companionPrompt } from './CompanionPrompt.js';

export const NOVICE_PROMPT_STARTERS: readonly { readonly label: string; readonly tagsPrompt: string; readonly naturalPrompt: string }[] = [
  {
    label: '日系海边少女',
    tagsPrompt: 'masterpiece, best quality, 1girl, seaside boardwalk, golden hour sunset, summer wind, white dress, soft watercolor lighting',
    naturalPrompt: '海边夕阳下的少女，微风吹动白色连衣裙与发丝，柔和的金色逆光与清澈海面，电影级浅景深',
  },
  {
    label: '电影质感夜景',
    tagsPrompt: 'masterpiece, best quality, cinematic rain night street, warm lantern glow, wet pavement reflection, atmospheric depth',
    naturalPrompt: '雨后夜晚的温暖街角，橱窗与路灯在湿润路面上映出柔和倒影，自然胶片质感与空气纵深',
  },
  {
    label: '柔光水彩插画',
    tagsPrompt: 'masterpiece, best quality, delicate watercolor illustration, quiet sunlit library, floating dust motes, warm pastel palette',
    naturalPrompt: '午后阳光斜照进安静的木质书房，柔和水彩笔触与空气中的微尘光斑，轻小说插画氛围',
  },
];

// Preserve the exact model prompt and the recipe until the user edits the scene.
export const sceneText = new Map<string, string>([
  [companionPrompt(buildPresetWorkspaceAst('break_dimension_cinema_lighting'))!.value,
    '暮色里，一位年轻人站在挂满雨痕的玻璃窗旁。侧逆光勾出发丝，远处的街灯化作柔和光斑，像一帧胶片电影。'],
  [companionPrompt(buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'))!.value,
    '少女独自站在天台上，晚风吹动长发。落日把云层染成橙粉色，用细腻的笔触画出明亮的天空。'],
  ...NOVICE_PROMPT_STARTERS.map(s => [normalizeDanbooruTags([], s.tagsPrompt).join(', '), s.naturalPrompt] as const),
]);
