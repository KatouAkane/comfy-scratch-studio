import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvSnapshotManifest } from '../../shared/types.js';

const fixturesDir = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ENV_SNAPSHOT_PATH = path.join(fixturesDir, 'rx9070xt-env-snapshot.json');

export const DEFAULT_RX9070XT_ENV_SNAPSHOT: EnvSnapshotManifest = {
  schemaVersion: 1,
  capturedAt: '2026-12-03T00:00:00.000Z',
  comfyuiVersion: '0.42.1',
  pythonVersion: '3.13.12 (main, win-amd64)',
  pytorchVersion: '2.12.0+rocm7.14.0',
  launchArgs: ['--disable-dynamic-vram', '--disable-smart-memory'],
  gpuDeviceName: 'AMD Radeon RX 9070 XT (gfx1201)',
  vramTotalBytes: 17_093_969_920,
  ramTotalBytes: 34_359_738_368,
  pagefileTotalBytes: 9_341_553_664,
  comfyRoot: 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
  sharedRoot: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
  unetModels: ['krea2_turbo_fp8_scaled.safetensors', 'flux1-dev-fp8.safetensors',
    'qwen_image_edit_2509_fp8_e4m3fn.safetensors', 'wan2.1_i2v_480p_14B_fp8_scaled.safetensors'],
  clipModels: ['qwen3vl_4b_fp8_scaled.safetensors', 'clip_l.safetensors',
    't5xxl_fp8_e4m3fn.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'],
  vaeModels: ['qwen_image_vae.safetensors', 'sdxl_vae_fp16_fix.safetensors', 'ae.safetensors', 'wan_2.1_vae.safetensors'],
  checkpoints: ['illustrious_xl_v11.safetensors'],
  loras: [
    'krea2/cinema_kodak_500t_v1.safetensors',
    'illustrious/delicate_brush_v2.safetensors',
  ],
  upscaleModels: ['4x-UltraSharp.safetensors', '4x-AnimeSharp.safetensors'],
};

export async function readEnvSnapshotFile(filePath: string): Promise<EnvSnapshotManifest> {
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<EnvSnapshotManifest>;
  if (parsed.schemaVersion !== 1 || typeof parsed.gpuDeviceName !== 'string') {
    throw new Error(`Invalid env_snapshot.json at ${filePath}`);
  }
  return {
    ...DEFAULT_RX9070XT_ENV_SNAPSHOT,
    ...parsed,
    schemaVersion: 1,
    launchArgs: Array.isArray(parsed.launchArgs)
      ? parsed.launchArgs.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.launchArgs,
    unetModels: Array.isArray(parsed.unetModels)
      ? parsed.unetModels.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.unetModels,
    clipModels: Array.isArray(parsed.clipModels)
      ? parsed.clipModels.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.clipModels,
    vaeModels: Array.isArray(parsed.vaeModels)
      ? parsed.vaeModels.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.vaeModels,
    checkpoints: Array.isArray(parsed.checkpoints)
      ? parsed.checkpoints.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.checkpoints,
    loras: Array.isArray(parsed.loras)
      ? parsed.loras.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.loras,
    upscaleModels: Array.isArray(parsed.upscaleModels)
      ? parsed.upscaleModels.map(String)
      : DEFAULT_RX9070XT_ENV_SNAPSHOT.upscaleModels,
  };
}
