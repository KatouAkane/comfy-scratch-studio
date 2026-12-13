import { decodePngToRgba, type DecodedRgbaImage } from './xy-grid-compositor.js';
import { sniffSafeRasterImage } from './network-security.js';
import { decodeLosslessWebP } from './webp-lossless.js';

function chunk(name: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.write(name);
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
}

const reversed = Uint8Array.from({ length: 256 }, (_, i) => {
  let v = 0;
  for (let k = 0; k < 8; k++) v = (v << 1) | ((i >>> k) & 1);
  return v;
});

// RFC 9649 §3.7. One prefix group, literal channels, no transforms or color cache.
// All 256 literals have length 8. Unused green length symbols have length zero.
function vp8l({ width, height, rgba }: DecodedRgbaImage, alpha: boolean) {
  const buffer = Buffer.alloc(256 + width * height * (alpha ? 4 : 3));
  let bit = 0;
  const put = (n: number, count: number) => {
    for (let i = 0; i < count; i++, bit++) {
      const offset = bit >> 3;
      buffer[offset] = buffer[offset]! | (((n >> i) & 1) << (bit & 7));
    }
  };
  put(47,8); put(width-1,14); put(height-1,14); put(+alpha,1); put(0,6);
  for (let channel = 0; channel < (alpha ? 4 : 3); channel++) {
    put(0,1); put(8,4);
    for (const symbol of [17,18,0,1,2,3,4,5,16,6,7,8]) put(+(symbol === 0 || symbol === 8),3);
    put(0,1);
    for (let i = 0; i < 256; i++) put(1,1);
    if (!channel) put(0,24);
  }
  if (!alpha) { put(5,3); put(255,8); }
  put(1,4); // distance tree, single symbol zero
  let index = bit >> 3;
  const shift = bit & 7;
  const literal = (value: number) => {
    const symbol = reversed[value]!;
    buffer[index] = buffer[index]! | (symbol << shift);
    buffer[++index] = symbol >>> (8-shift);
  };
  for (let i = 0; i < rgba.length; i += 4) {
    literal(rgba[i+1]!); literal(rgba[i]!); literal(rgba[i+2]!);
    if (alpha) literal(rgba[i+3]!);
  }
  return chunk('VP8L', buffer.subarray(0,index + Number(shift !== 0)));
}

export function decodeMotionSource(bytes: Buffer) {
  const type = sniffSafeRasterImage(bytes)?.mime;
  if (type === 'image/png') return decodePngToRgba(bytes);
  if (type === 'image/webp') return decodeLosslessWebP(bytes);
  throw new Error('请使用完整的 PNG 或无损 WebP 参考图。');
}

function depthMap({width: w, height: h, rgba}: DecodedRgbaImage) {
  const depth = new Float32Array(w*h);
  const light = (i: number) => (rgba[i*4]! * .299 + rgba[i*4+1]! * .587 + rgba[i*4+2]! * .114) / 255;
  for (let i = 0; i < depth.length; i++) {
    const v = light(i);
    depth[i] = .35 + .5*v + .15*Math.min(1, Math.abs(v-light(i%w ? i-1 : i)) + Math.abs(v-light(i>=w ? i-w : i)));
  }
  return depth;
}

function sampleFrame(src: DecodedRgbaImage, depth: Float32Array, phase: number, preset: string, amplitude: number) {
  const { width, height, rgba } = src;
  const pixels = new Uint8Array(rgba.length);
  const travel = (1 - Math.cos(phase)) * .5;
  const drift = preset === 'cinematic_drift';
  const pan = preset === 'pan_horizontal';
  const zoom = amplitude * travel * (pan ? 0 : preset === 'slow_push_in' ? 1.8 : 1);
  const dx = pan || drift ? width * amplitude * Math.sin(phase) * .5 : 0;
  const dy = drift ? height * amplitude * travel : preset === 'gentle_breath' ? -height * zoom * .17 : 0;
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
    const z = depth[i]!;
    const u = Math.min(width-1, Math.max(0, x + z*(dx + (width*.5-x)*zoom)));
    const v = Math.min(height-1, Math.max(0, y + z*(dy + (height*.5-y)*zoom)));
    const left = Math.floor(u), top = Math.floor(v);
    const fx = u-left, fy = v-top;
    const a = (top*width+left)*4, b = left+1 < width ? a+4 : a;
    const stride = top+1 < height ? width*4 : 0;
    for (let c = 0; c < 4; c++) {
      const row = rgba[a+c]!*(1-fx)+rgba[b+c]!*fx;
      const next = rgba[a+stride+c]!*(1-fx)+rgba[b+stride+c]!*fx;
      pixels[i*4+c] = Math.round(row*(1-fy)+next*fy);
    }
  }
  return { width, height, rgba: pixels };
}

export function renderParallaxWebP(bytes: Buffer, params: Readonly<Record<string, unknown>> = {}): Buffer {
  const count = Number(params.frameCount ?? 33), fps = Number(params.fps ?? 16);
  const amplitude = Number(params.motionAmplitude ?? .045);
  const preset = String(params.motionPreset ?? 'gentle_breath');
  if (!Number.isInteger(count) || count < 9 || count > 65 || count%4 !== 1 ||
      !(fps >= 1 && fps <= 60 && amplitude >= 0 && amplitude <= .25) ||
      !['gentle_breath','pan_horizontal','slow_push_in','cinematic_drift'].includes(preset))
    throw new Error('动效参数超出范围，请检查帧数、帧率、幅度和运镜方式。');
  const original = decodeMotionSource(bytes);
  // Bound retained animation data and CPU work independently of the source canvas.
  const ratio = Math.min(1, Math.sqrt(12_000_000 / (count * original.width * original.height)));
  const width = Math.max(1,Math.floor(original.width*ratio)), height = Math.max(1,Math.floor(original.height*ratio));
  const rgba = ratio === 1 ? original.rgba : new Uint8Array(width*height*4);
  if (ratio < 1) for (let i = 0; i < width*height; i++) {
    const offset = 4*(Math.floor(Math.floor(i/width)/ratio)*original.width + Math.floor((i%width)/ratio));
    rgba.set(original.rgba.subarray(offset,offset+4),i*4);
  }
  const src = { width, height, rgba };
  const alpha = rgba.some((v,i) => i%4 === 3 && v !== 255);
  const depth = depthMap(src);
  const ext = Buffer.alloc(10);
  ext[0] = alpha ? 18 : 2;
  ext.writeUIntLE(width-1,4,3);
  ext.writeUIntLE(height-1,7,3);
  const parts = [Buffer.from('WEBP'), chunk('VP8X',ext), chunk('ANIM',Buffer.alloc(6))];
  for (let i = 0; i < count; i++) {
    const header = Buffer.alloc(16);
    ext.copy(header,6,4);
    header.writeUIntLE(Math.round((i+1)*1000/fps)-Math.round(i*1000/fps),12,3);
    header[15] = 2;
    const phase = params.loopSeamless === false ? Math.PI*i/(count-1) : 2*Math.PI*i/(count-1);
    const frame = i === 0 || (params.loopSeamless !== false && i === count-1)
      ? src : sampleFrame(src, depth, phase, preset, amplitude);
    parts.push(chunk('ANMF', Buffer.concat([header,vp8l(frame,alpha)])));
  }
  return chunk('RIFF', Buffer.concat(parts));
}
