/** Bounded, local-only drawing canvas. No network or HTML injection. */
export const SKETCH_WIDTH = 512;
export const SKETCH_HEIGHT = 384;
export const SKETCH_UNDO_LIMIT = 12;
export const SKETCH_REFERENCE_MAX_BYTES = 2 * 1024 * 1024;
export const SKETCH_REFERENCE_MAX_EDGE = 2048;
export const SKETCH_REFERENCE_MAX_PIXELS = SKETCH_REFERENCE_MAX_EDGE ** 2;

export type SketchPoint = Readonly<{ x: number; y: number }>;
export type SketchTool = 'pen' | 'fill' | 'eraser' | 'picker';
type PaintingTool = Exclude<SketchTool, 'picker'>;
type SketchImageHeader = Readonly<{ mime: 'image/png' | 'image/jpeg'; width: number; height: number }>;
type Stroke = { tool: PaintingTool; from: SketchPoint; to: SketchPoint; color: string; width: number; before: ImageData };

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
function safeDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= SKETCH_REFERENCE_MAX_EDGE && height <= SKETCH_REFERENCE_MAX_EDGE
    && width * height <= SKETCH_REFERENCE_MAX_PIXELS;
}

/** Check actual file signatures and decode dimensions before allocating browser image surfaces. */
export function inspectSketchReference(bytes: Uint8Array): SketchImageHeader | null {
  if (bytes.length < 12 || bytes.length > SKETCH_REFERENCE_MAX_BYTES) return null;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function image(mime: SketchImageHeader['mime'], width: number, height: number): SketchImageHeader | null {
    return safeDimensions(width, height) ? { mime, width, height } : null;
  }
  if (PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    if (bytes.length < 33 || data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return null;
    const header = image('image/png', data.getUint32(16), data.getUint32(20));
    if (!header) return null;
    // APNG advertises animation before IDAT. Only a static decode is needed for tracing.
    for (let at = 33; at + 12 <= bytes.length;) {
      const length = data.getUint32(at), kind = data.getUint32(at + 4);
      if (length > bytes.length - at - 12 || kind === 0x6163544c /* acTL */
          || kind === 0x6663544c /* fcTL */) return null;
      if (kind === 0x49444154 /* IDAT */) return header;
      at += 12 + length;
    }
    return null;
  }
  if (data.getUint16(0) !== 0xffd8) return null;
  let at = 2;
  while (at + 3 < bytes.length) {
    if (bytes[at++] !== 0xff) return null;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === 0xd9 || marker === 0xda || marker === undefined || marker === 0x00) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (at + 2 > bytes.length) return null;
    const count = data.getUint16(at);
    if (count < 2 || at + count > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (count < 8 || bytes[at + 2] !== 8) return null;
      const channels = bytes[at + 7];
      if ((channels !== 1 && channels !== 3 && channels !== 4) || count !== 8 + 3 * channels) return null;
      return image('image/jpeg', data.getUint16(at + 5), data.getUint16(at + 3));
    }
    at += count;
  }
  return null;
}

export async function readSketchReference(file: File): Promise<ImageBitmap> {
  if (file.size > SKETCH_REFERENCE_MAX_BYTES) throw new Error('参考图不能超过 2 MiB');
  const bytes = await file.arrayBuffer();
  const header = inspectSketchReference(new Uint8Array(bytes));
  if (!header) throw new Error('请选择不超过 2048 × 2048 的本地静态 PNG 或 JPEG');
  const bitmap = await createImageBitmap(new Blob([bytes], { type: header.mime }));
  if (!safeDimensions(bitmap.width, bitmap.height)) {
    bitmap.close();
    throw new Error('参考图解码尺寸超出限制');
  }
  return bitmap;
}

function context(canvas: HTMLCanvasElement, alpha: boolean): CanvasRenderingContext2D {
  const value = canvas.getContext('2d', { alpha, willReadFrequently: true });
  if (!value) throw new Error('此浏览器无法使用 2D 画板');
  return value;
}

function hex(color: string): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? color : '#111827';
}
export function sketchPoint(x: number, y: number): SketchPoint {
  return { x: Number.isFinite(x) ? Math.max(0, Math.min(SKETCH_WIDTH - 1, x)) : 0,
    y: Number.isFinite(y) ? Math.max(0, Math.min(SKETCH_HEIGHT - 1, y)) : 0 };
}

export class SketchCanvas {
  private readonly baseCtx: CanvasRenderingContext2D;
  private readonly inkCtx: CanvasRenderingContext2D;
  private readonly undoFrames: ImageData[] = [];
  private active: Stroke | null = null;
  private reference: ImageBitmap | null = null;
  private baseColor = '#ffffff';
  private opacity = 0.65;

  constructor(private readonly base: HTMLCanvasElement, private readonly ink: HTMLCanvasElement) {
    for (const layer of [base, ink]) {
      layer.width = SKETCH_WIDTH;
      layer.height = SKETCH_HEIGHT;
    }
    this.baseCtx = context(base, false);
    this.inkCtx = context(ink, true);
    this.redrawBase();
  }

  canUndo(): boolean { return this.undoFrames.length > 0; }
  hasActiveStroke(): boolean { return this.active !== null; }

  private remember(before: ImageData): void {
    this.undoFrames.push(before);
    if (this.undoFrames.length > SKETCH_UNDO_LIMIT) this.undoFrames.shift();
  }

  private snapshotInk(): ImageData {
    return this.inkCtx.getImageData(0, 0, SKETCH_WIDTH, SKETCH_HEIGHT);
  }

  setReference(value: ImageBitmap | null): void {
    this.reference?.close();
    this.reference = value;
    this.redrawBase();
  }

  setBackground(color: string, opacity: number): void {
    this.baseColor = hex(color);
    this.opacity = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : this.opacity;
    this.redrawBase();
  }

  private redrawBase(): void {
    const ctx = this.baseCtx;
    ctx.save();
    ctx.fillStyle = this.baseColor;
    ctx.fillRect(0, 0, SKETCH_WIDTH, SKETCH_HEIGHT);
    if (this.reference) {
      const fit = Math.min(SKETCH_WIDTH / this.reference.width, SKETCH_HEIGHT / this.reference.height);
      const w = this.reference.width * fit, h = this.reference.height * fit;
      ctx.globalAlpha = this.opacity;
      ctx.drawImage(this.reference, (SKETCH_WIDTH - w) / 2, (SKETCH_HEIGHT - h) / 2, w, h);
    }
    ctx.restore();
  }

  begin(tool: PaintingTool, at: SketchPoint, color: string, width: number): void {
    if (this.active) this.cancel();
    this.active = { tool, from: at, to: at, color: hex(color), width: Math.max(1, Math.min(width, 48)),
      before: this.snapshotInk() };
    if (tool !== 'fill') this.line(at);
  }

  private line(to: SketchPoint): void {
    const stroke = this.active;
    if (!stroke) return;
    const ctx = this.inkCtx;
    ctx.save();
    ctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    if (to.x === stroke.to.x && to.y === stroke.to.y) {
      ctx.arc(to.x, to.y, stroke.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(stroke.to.x, stroke.to.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  move(to: SketchPoint): void {
    const stroke = this.active;
    if (!stroke) return;
    if (stroke.tool !== 'fill') this.line(to);
    stroke.to = to;
  }

  finish(at: SketchPoint): boolean {
    const stroke = this.active;
    if (!stroke) return false;
    this.move(at);
    if (stroke.tool === 'fill') {
      this.inkCtx.fillStyle = stroke.color;
      this.inkCtx.fillRect(Math.min(at.x, stroke.from.x), Math.min(at.y, stroke.from.y),
        Math.max(stroke.width, Math.abs(at.x - stroke.from.x)),
        Math.max(stroke.width, Math.abs(at.y - stroke.from.y)));
    }
    this.remember(stroke.before);
    this.active = null;
    return true;
  }

  cancel(): void {
    if (!this.active) return;
    this.inkCtx.putImageData(this.active.before, 0, 0);
    this.active = null;
  }

  undo(): boolean {
    this.cancel();
    const before = this.undoFrames.pop();
    if (!before) return false;
    this.inkCtx.putImageData(before, 0, 0);
    return true;
  }

  pick(at: SketchPoint): string {
    const x = Math.floor(at.x), y = Math.floor(at.y);
    const base = this.baseCtx.getImageData(x, y, 1, 1).data;
    const ink = this.inkCtx.getImageData(x, y, 1, 1).data;
    const blend = (component: number) => Math.round((base[component]! * (255 - ink[3]!)
      + ink[component]! * ink[3]!) / 255).toString(16).padStart(2, '0');
    return '#' + [0, 1, 2].map(blend).join('');
  }

  capture(): () => Promise<Blob> {
    const composed = this.ink.ownerDocument.createElement('canvas');
    composed.width = SKETCH_WIDTH;
    composed.height = SKETCH_HEIGHT;
    const ctx = context(composed, false);
    ctx.drawImage(this.base, 0, 0);
    ctx.drawImage(this.ink, 0, 0);
    return () => new Promise((resolve, reject) => composed.toBlob(
      blob => blob ? resolve(blob) : reject(new Error('无法编码草图 PNG')), 'image/png'));
  }

  dispose(): void {
    this.active = null;
    this.undoFrames.length = 0;
    this.reference?.close();
    this.reference = null;
  }
}
