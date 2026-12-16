import { describe, expect, it } from 'vitest';
import { CURATED_CUSTOM_NODE_PACK_MAP } from '../src/shared/model-packs.js';

describe('curated custom-node release metadata', () => {
  it('labels pinned IPAdapter Plus GPL v3 external and preserves its archive binding', () => {
    const spec = CURATED_CUSTOM_NODE_PACK_MAP.comfyui_ipadapter_plus;
    // LICENSE and pyproject.toml at the pinned upstream commit specify GPL v3.
    // This preserves the existing digest pin; it does not re-verify archive bytes.
    expect(spec.licenseSpdx).toBe('GPL-3.0 (External)');
    expect(spec.pinnedTag).toBe('commit-a0f451a5');
    expect(spec.pinnedCommit).toBe('a0f451a5113cf9becb0847b92884cb10cbdec0ef');
    expect(spec.trustedArchiveSha256).toBe('c6c49c82aa65cb96b93bdf9f9b547f9c95310a2668a7a9aaa0285cccf4590347');
    expect(spec.fallbackZipUrl).toBe(
      'https://github.com/cubiq/ComfyUI_IPAdapter_plus/archive/' + spec.pinnedCommit + '.zip',
    );
  });
});
