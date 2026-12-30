import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { collectActiveWorkflowTopology } from '../compiler/guardrails.js';
import type { ScratchWorkspaceAst } from '../shared/index.js';
import { extractGalleryAssetFilenameFromUrl, GalleryLibrary, GalleryLibraryError } from './gallery-library.js';
import { readFileWithinRealRoot } from './network-security.js';
import { renderParallaxWebP } from './webp-motion-synthesizer.js';

export async function renderMotionRequest(body: Record<string, unknown>, inputDir: string,
  gallery: GalleryLibrary, workspace: ScratchWorkspaceAst) {
  let source: Buffer | undefined;
  if (typeof body.entryId === 'string' && body.entryId) {
    const entry = await gallery.findEntry(body.entryId);
    const filename = extractGalleryAssetFilenameFromUrl(entry?.imageUrls[0]);
    if (filename && entry) {
      source = (await gallery.readGalleryAsset(filename))?.bytes;
      workspace = entry.workspaceSnapshot;
    }
  } else {
    const name = body.sourceImagePath ?? body.filename ?? body.inputFilename;
    if (typeof name !== 'string' || !name || /[\\/:\x00]/.test(name) || name.includes('..'))
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '请指定 input 目录内的文件名。', 400);
    source = (await readFileWithinRealRoot(inputDir, path.resolve(inputDir,name)))?.bytes;
  }
  if (!source) throw new GalleryLibraryError('E_GALLERY_NOT_FOUND','找不到动效参考图。',404);
  let bytes: Buffer;
  try { bytes = renderParallaxWebP(source,body); }
  catch (err) {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', err instanceof Error ? err.message : '无法合成动效。',422);
  }
  if (body.archive !== true && body.archiveToGallery !== true) return { bytes };
  const { arch, tier } = collectActiveWorkflowTopology(workspace);
  const archived = await gallery.recordCompletedJob({
    workspaceSnapshot: workspace, outputImages: [{ bytes }], titleZh: '循环视差运镜',
    job: { jobId: randomUUID(), workspaceId: workspace.workspaceId, arch, tier, seed: 0,
      status: 'succeeded', progressStep: 0, totalSteps: 0, outputImageUrls: [],
      retryForbiddenSameSeed: false, createdAt: new Date().toISOString() },
  });
  return { bytes, archived };
}
