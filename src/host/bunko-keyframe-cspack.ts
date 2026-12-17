import { findBunkoDualKeyframeMotion } from '../compiler/bunko-dual-keyframes.js';
import { importCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { encodeCspackRecipes, sealCspackEditorRecipe } from './cspack-encoder.js';

/** Direct offline adapter: callers pass recipe text, never paths or asset bytes. */
export function encodeBunkoKeyframeCspack(recipeJson: string) {
  const { workspace } = importCsrecipeJson(recipeJson);
  if (!findBunkoDualKeyframeMotion(workspace)) throw new Error('缺少 Bunko K1/K2 配方绑定');
  return encodeCspackRecipes([sealCspackEditorRecipe(workspace)]);
}
