# G20 · Offline PSD review roundtrip and 24fps X-sheet

Use the verified Comfy checkout with its locked dependencies. Commands write only into a **new directory outside the checkout** under an existing caller-owned parent. No operation modifies the source project, submits a recipe, or contacts a provider.

```text
node scripts/g20-offline-export.mjs roundtrip puppet /your/evidence/character_puppet_pack.json /your/evidence/base.psd /your/evidence/edited.psd /your/evidence/new-review
node scripts/g20-offline-export.mjs roundtrip k1k2 /your/evidence/paired.csrecipe.json /your/evidence/base.psd /your/evidence/edited.psd /your/evidence/new-keyframes
node scripts/g20-offline-export.mjs timesheet /your/evidence/frames.json /your/evidence/new-sheet
```

- Puppet: give the original Bunko/Comfy frozen `character_puppet_pack.json`, with its seven PNGs under the same directory, and the original and edited PSD. `Char_Body_RGBA`, `Eye_{open,half,closed}` and `Mouth_{closed,half_a_e,open_a_o}` are the only imported puppet roles. A PSD may add a missing role only if its existing manifest slot is an approved transparent placeholder. Eye/mouth use the exact half-open ROI. Body stays whole canvas.
- Keyframes: use an existing Bunko review-first K1/K2 `.csrecipe.json` bound to `K1_Original_RGBA` and `K2_Original_RGBA`. The output updates only the edited `sourceImagePath` and/or `endImagePath`. Both unchanged guides (`stageDepthGuidePath`, `stageLineartGuidePath`), original metadata, visibility gate and normal compiler/VRAM behavior stay in place.
- Only changes to placement-aware RGBA re-encode PNG. Unchanged selected artwork and guides are copied byte-for-byte so the new review directory is self-contained. Unknown PSD art layers are not interpreted; visibility edits are reported separately, not flattened into original pixels. Styles that the B/K1K2 wire cannot represent fail explicitly.
- PSD inputs are standard 8-bit RGB v1 with the existing supported raw/PackBits RGBA raster subset. Groups, masks, ZIP coding, unsupported effects/modes and ambiguous roles fail without publishing. Synthetic fixtures do not establish native Krita compatibility. Preserve the original PSD and practically verify one actual Krita hand edit with supported export settings.
- The manifest and changed art sit alongside final `g20-evidence.json`. It records exact source and result hashes, changed refs and review status. A partial directory without the report is invalid. Exit `0` succeeds; `1` means validation or file I/O failure; `2` means bad invocation.

## X-sheet input

```json
{
  "fps": 24,
  "total_frames": 4,
  "cuts": [
    {
      "cut_id": "cut_001",
      "start_frame": 0,
      "end_frame_exclusive": 4,
      "exposures": [
        {
          "column": "A",
          "start_frame": 0,
          "end_frame_exclusive": 4,
          "drawing": "A01"
        }
      ],
      "cues": [
        {
          "frame_index": 0,
          "camera": "hold on blackboard"
        }
      ]
    }
  ]
}
```

All cut ranges are zero-based global half-open; exposure ranges and cue frame indices are zero-based local half-open. The exporter writes one canonical row per global frame; outside cuts are blank. `cut_frame_index` is zero-based; `sheet_row` is the local one-based human ordinal. The drawing columns are `BG/A/B/C`; numbers in `HH:MM:SS:FF` use exact 24/1 non-drop. Both the JSON and UTF-8 BOM CSV are exported; CSV quotes descriptions and treats leading spreadsheet formula characters as literal text. The optional sheet does not replace frozen timing/mix Wire C or D.
