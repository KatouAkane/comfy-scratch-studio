import { SHELL_CSS } from './styles/shell.js';
import { BLOCKS_CSS } from './styles/blocks.js';
import { STAGE_CSS } from './styles/stage.js';
import { DRAWERS_CSS } from './styles/drawers.js';
import { INTERACTION_CSS } from './styles/interaction.js';
import { ASSETS_CSS } from './styles/assets.js';
import { COMFY_SCRATCH_WAVE2B_CSS } from './styles/learning.js';
import { W4_CSS, W6_CSS, W7_CSS, W5_CSS, COMPACT_CSS } from './styles/creative.js';
import { WAVE1_DESKTOP_CSS } from './styles/wave1-desktop.js';

// Concatenation order is the cascade. No async CSS, DOM writes or extra bundle here.
export const COMFY_SCRATCH_BASE_CSS = [
  SHELL_CSS,
  BLOCKS_CSS,
  STAGE_CSS,
  DRAWERS_CSS,
  INTERACTION_CSS,
  ASSETS_CSS,
  COMFY_SCRATCH_WAVE2B_CSS,
  W4_CSS,
  W6_CSS,
  W7_CSS,
  W5_CSS,
  COMPACT_CSS,
  WAVE1_DESKTOP_CSS
].join('').replace(/\n+/g, '');
