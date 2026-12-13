import type { DecodedRgbaImage } from './xy-grid-compositor.js';

// RFC 9649 §3.6.2.2.1, packed as 16*y + x + 7.
const plane = [
  23, 8, 24, 22, 39, 9, 40, 38, 25, 21, 41, 37, 55, 10, 56, 54, 26, 20, 57, 53,
  42, 36, 71, 11, 72, 70, 27, 19, 58, 52, 73, 69, 43, 35, 87, 74, 68, 59, 51, 12,
  88, 86, 28, 18, 89, 85, 44, 34, 75, 67, 90, 84, 60, 50, 103, 13, 104, 102, 29, 17,
  105, 101, 45, 33, 91, 83, 76, 66, 106, 100, 61, 49, 119, 14, 120, 118, 92, 82, 30, 16,
  107, 99, 77, 65, 121, 117, 46, 32, 122, 116, 62, 48, 108, 98, 93, 81, 15, 123, 115, 78,
  64, 31, 47, 109, 97, 63, 124, 114, 94, 80, 79, 125, 113, 110, 96, 95, 126, 112, 111, 127,
];
function invalid(): never { throw new Error('无损 WebP 位流损坏或超出解码限制。'); }
function firstFrame(data: Buffer, start: number): Buffer {
  for (let i = start; i+8 <= data.length;) {
    const tag = data.toString('ascii',i,i+4), size = data.readUInt32LE(i+4);
    if (i+8+size > data.length) invalid();
    if (tag === 'VP8L') return data.subarray(i+8,i+8+size);
    if (tag === 'ANMF' && start === 12) return firstFrame(data.subarray(i+8,i+8+size),16);
    i += 8 + size + (size&1);
  }
  throw new Error('仅支持 PNG 或无损 VP8L WebP，请将有损 WebP 转为 PNG。');
}

function plus(a: number, b: number) {
  return ((((a&0xff00ff)+(b&0xff00ff))&0xff00ff) |
    (((a&0xff00ff00)+(b&0xff00ff00))&0xff00ff00)) >>> 0;
}
const signed = (n: number) => (n<<24)>>24;
const clamp = (v: number) => Math.min(255,Math.max(0,v));
function predict(mode: number, left: number, top: number, tl: number, tr: number) {
  let result = 0, difference = 0;
  for (let shift = 0; shift < 32; shift+=8) {
    const l = (left>>>shift)&255, t = (top>>>shift)&255, a = (tl>>>shift)&255, b = (tr>>>shift)&255;
    const avg = (l+t)>>1;
    difference += Math.abs(t-a) - Math.abs(l-a);
    const value = [shift===24 ? 255 : 0,l,t,b,a,(((l+b)>>1)+t)>>1,(l+a)>>1,avg,(a+t)>>1,
      (t+b)>>1,(((l+a)>>1)+((t+b)>>1))>>1,0,clamp(l+t-a),clamp(avg+Math.trunc((avg-a)/2))][mode];
    if (value === undefined) invalid();
    result |= value<<shift;
  }
  return mode === 11 ? (difference < 0 ? left : top) : result;
}

export function decodeLosslessWebP(bytes: Buffer): DecodedRgbaImage {
  const data = firstFrame(bytes,12);
  let bit = 0;
  function read(n: number) {
    const pos = bit>>3, shift = bit&7;
    bit += n;
    if (bit > data.length*8) invalid();
    return ((data[pos]! | data[pos+1]!<<8 | data[pos+2]!<<16 | data[pos+3]!<<24)>>>shift)&((1<<n)-1);
  }
  if (read(8)!==47) invalid();
  const width = read(14)+1, height = read(14)+1;
  read(1);
  if (read(3) || width*height>16_777_216) invalid();

  function tree(lengths: number[]) {
    const symbols = lengths.flatMap((len,i) => len ? [i] : []);
    if (!symbols.length) invalid();
    if (symbols.length===1) return () => symbols[0]!;
    const table = new Map<number,number>();
    let code = 0;
    for (let len=1; len<=15; len++) {
      code <<= 1;
      for (const i of symbols) if (lengths[i]===len) table.set((1<<len)+code++,i);
      if (code > (1<<len)) invalid();
    }
    return () => {
      let key = 1;
      for (let i=0; i<15; i++) {
        key = (key<<1) | read(1);
        const symbol = table.get(key);
        if (symbol !== undefined) return symbol;
      }
      return invalid();
    };
  }
  function prefix(size: number) {
    const lengths = Array<number>(size).fill(0);
    if (read(1)) {
      const pair = read(1);
      lengths[read(read(1) ? 8 : 1)] = 1;
      if (pair) lengths[read(8)] = 1;
      if (lengths.length > size) invalid();
    } else {
      const order = [17,18,0,1,2,3,4,5,16,6,7,8,9,10,11,12,13,14,15];
      const codes = Array<number>(19).fill(0);
      const n = read(4)+4;
      for (let i=0; i<n; i++) codes[order[i]!] = read(3);
      const next = tree(codes);
      let limit = read(1) ? read(2+2*read(3))+2 : size;
      if (limit > size) invalid();
      for (let i=0, prev=8; i<size && limit-->0;) {
        const v = next();
        if (v<16) {
          lengths[i++] = v;
          if (v) prev = v;
        } else {
          const count = v===16 ? 3+read(2) : v===17 ? 3+read(3) : 11+read(7);
          if (i+count>size) invalid();
          lengths.fill(v===16 ? prev : 0,i,i+count);
          i+=count;
        }
      }
    }
    return tree(lengths);
  }
  function expand(symbol: number) {
    if (symbol<4) return symbol+1;
    const bits = (symbol-2)>>1;
    return ((2+(symbol&1))<<bits)+read(bits)+1;
  }
  function image(w: number, h: number, main = false): Uint32Array {
    const cacheBits = read(1) ? read(4) : 0;
    if (cacheBits>11) invalid();
    const cache = new Uint32Array(cacheBits ? 1<<cacheBits : 0);
    const block = main && read(1) ? 1<<(read(3)+2) : 0;
    const cols = block ? Math.ceil(w/block) : 0;
    const meta = block ? image(cols,Math.ceil(h/block)) : null;
    let groups = 1;
    if (meta) for (const px of meta) groups = Math.max(groups,1+((px>>>8)&65535));
    if (groups>512) invalid();
    const tables = Array.from({length: groups},()=>[prefix(280+cache.length),prefix(256),prefix(256),prefix(256),prefix(40)] as const);
    const pixels = new Uint32Array(w*h);
    let i = 0;
    function push(px: number) {
      pixels[i++] = px;
      if (cacheBits) cache[Math.imul(px,0x1e35a7bd)>>>(32-cacheBits)] = px;
    }
    while (i<pixels.length) {
      const group = meta ? (meta[Math.floor(i/w/block)*cols + Math.floor((i%w)/block)]!>>>8)&65535 : 0;
      const [green,red,blue,alpha,distance] = tables[group]!;
      const g = green();
      if (g<256) push(g<<8 | red()<<16 | blue() | alpha()<<24);
      else if (g>=280) push(cache[g-280]!);
      else {
        const len = expand(g-256), code = expand(distance());
        const offset = plane[code-1];
        const back = offset === undefined ? code-120 : Math.max(1,(offset>>4)*w + (offset&15)-7);
        if (back>i || i+len>pixels.length) invalid();
        for (let j=0;j<len;j++) push(pixels[i-back]!);
      }
    }
    return pixels;
  }
  const transforms: Array<(p: Uint32Array)=>Uint32Array> = [];
  const seen = new Set<number>();
  let row = width;
  while (read(1)) {
    const kind = read(2), w = row;
    if (seen.has(kind)) invalid();
    seen.add(kind);
    if (kind===3) {
      const size = read(8)+1;
      const palette = image(size,1);
      for (let i=1;i<size;i++) palette[i] = plus(palette[i]!,palette[i-1]!);
      const bits = size<=2 ? 1 : size<=4 ? 2 : size<=16 ? 4 : 8;
      const packedWidth = Math.ceil(w*bits/8);
      row = packedWidth;
      transforms.unshift(p => Uint32Array.from({length:w*height},(_,i)=>{
        const x = (i%w)*bits;
        const packed = p[Math.floor(i/w)*packedWidth+(x>>3)]!;
        return palette[(packed>>>(8+x%8))&((1<<bits)-1)] ?? 0;
      }));
    } else {
      const tile = kind===2 ? 1 : 1<<(read(3)+2);
      const cols = Math.ceil(w/tile);
      const map = kind===2 ? null : image(cols,Math.ceil(height/tile));
      transforms.unshift(p=>{
        for (let i=0;i<p.length;i++) {
          const m = map?.[Math.floor(i/w/tile)*cols+Math.floor((i%w)/tile)] ?? 0;
          const px = p[i]!, green = (px>>>8)&255;
          if (kind===0) {
            const pred = !i ? 0xff000000 : i<w ? p[i-1]! : i%w===0 ? p[i-w]! :
              predict((m>>>8)&255,p[i-1]!,p[i-w]!,p[i-w-1]!,p[i-w+1]!);
            p[i] = plus(px,pred);
          } else if (kind===2) p[i] = plus(px,green*65537);
          else {
            const r = ((px>>>16)+(signed(m)*signed(green)>>5))&255;
            const b = (px+(signed(m>>8)*signed(green)>>5)+(signed(m>>16)*signed(r)>>5))&255;
            p[i] = (px&0xff00ff00) | r<<16 | b;
          }
        }
        return p;
      });
    }
  }
  let pixels = image(row,height,true);
  for (const undo of transforms) pixels = undo(pixels);
  const rgba = new Uint8Array(width*height*4);
  pixels.forEach((p,i) => { rgba[i*4]=p>>>16; rgba[i*4+1]=p>>>8; rgba[i*4+2]=p; rgba[i*4+3]=p>>>24; });
  return { width,height,rgba };
}
