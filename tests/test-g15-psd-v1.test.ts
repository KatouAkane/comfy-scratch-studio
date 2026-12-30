import { describe, expect, it } from "vitest";
import { decodePsdV1, encodePsdV1 } from "../src/host/psd-v1.js";
import type { PsdDocument, PsdLayer } from "../src/host/psd-v1.js";

const modes = ["norm", "mul ", "scrn"] as const;
const names = [
  "BG_Art", "Char_Body_RGBA", "Eye_open", "Eye_half", "Eye_closed",
  "Mouth_closed", "Mouth_half_a_e", "Mouth_open_a_o", "FG_LightWrap",
] as const;

function layer(name: string, index: number): PsdLayer {
  const [width, height] = index < 2 ? [7, 5] : [2, 3];
  const rgba = Uint8Array.from({ length: width! * height! * 4 }, (_, p) =>
    p % 4 === 3 ? (p % 3) * 127 : (19 * p + index * 31) % 256);
  return {
    name, width: width!, height: height!, top: index < 2 ? 0 : 1,
    left: index < 2 ? 0 : 2, visible: index % 2 === 0, opacity: 255 - 14 * index,
    blendMode: modes[index % 3]!, rgba,
  };
}

function makeDocument(count: 8 | 9): PsdDocument {
  const listed = count === 8 ? names.filter(name => name !== "Mouth_half_a_e") : [...names];
  return { width: 7, height: 5, layers: listed.map(layer) };
}

function ascii(bytes: Uint8Array, at: number, n: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + n));
}

describe("G15 puppet raster PSD v1", () => {
  it.each([8, 9] as const)("%i independent editable layers round-trip every RGBA byte and metadata", count => {
    const doc = makeDocument(count), psd = encodePsdV1(doc);
    // Inspect file structure independently from the codec reader.
    const v = new DataView(psd.buffer, psd.byteOffset, psd.byteLength);
    expect(ascii(psd, 0, 4)).toBe("8BPS");
    expect(v.getUint16(4)).toBe(1);
    expect(v.getUint16(12)).toBe(3);
    expect(v.getUint32(14)).toBe(doc.height);
    expect(v.getUint32(18)).toBe(doc.width);
    expect(v.getUint16(22)).toBe(8);
    expect(v.getUint16(24)).toBe(3);
    expect(v.getInt16(42)).toBe(count);
    expect(v.getInt32(44)).toBe(doc.layers[count - 1]!.top);
    expect(v.getInt32(48)).toBe(doc.layers[count - 1]!.left);
    expect(v.getInt16(62)).toBe(-1);
    expect(ascii(psd, 86, 4)).toBe("8BIM");
    expect(ascii(psd, 111, 12)).toBe("FG_LightWrap");
    const mergedStart = 38 + v.getUint32(34);
    expect(v.getUint16(mergedStart)).toBe(0);
    expect(psd.length - mergedStart - 2).toBe(3 * doc.width * doc.height);
    const decoded = decodePsdV1(psd);
    expect(decoded.layers).toEqual(doc.layers);
    expect(decoded.compositeRgba).toHaveLength(4 * doc.width * doc.height);
    expect(encodePsdV1(decoded)).toEqual(psd);
  });

  it("independently verifies blend equations, visibility and compatibility preview plane order", () => {
    const one = (name: string, mode: PsdLayer["blendMode"], alpha: number, visible = true): PsdLayer => ({
      name, top: 0, left: 0, width: 1, height: 1, blendMode: mode,
      opacity: 255, visible, rgba: Uint8Array.of(64, 128, 192, alpha),
    });
    const doc = { width: 1, height: 1, layers: [
      one("BG_Art", "norm", 255), one("Eye_open", "mul ", 255),
      one("FG_LightWrap", "scrn", 128), one("hidden", "norm", 255, false),
    ] };
    const psd = encodePsdV1(doc);
    expect(Array.from(psd.subarray(-3))).toEqual([46, 112, 186]);
    expect(Array.from(decodePsdV1(psd).compositeRgba)).toEqual([46, 112, 186, 255]);
  });

  it("clipping compositing to the canvas does not clip stored layer pixels", () => {
    const rgba = Uint8Array.of(0, 0, 0, 255, 7, 11, 23, 255);
    const psd = encodePsdV1({ width: 1, height: 1, layers: [{
      name: "Eye_open", left: -1, top: 0, width: 2, height: 1,
      blendMode: "norm", opacity: 255, visible: true, rgba,
    }] });
    const decoded = decodePsdV1(psd);
    expect(decoded.layers[0]!.left).toBe(-1);
    expect(decoded.layers[0]!.rgba).toEqual(rgba);
    expect(decoded.compositeRgba).toEqual(Uint8Array.of(7, 11, 23, 255));
  });

  it("reads an independently specified PackBits flattened image", () => {
    const psd = encodePsdV1(makeDocument(8));
    const view = new DataView(psd.buffer, psd.byteOffset, psd.byteLength);
    const start = 38 + view.getUint32(34);
    // 3 x 5 rows; each PackBits row repeats 7 samples in two bytes.
    const rle = new Uint8Array(start + 2 + 30 + 30);
    rle.set(psd.subarray(0, start));
    const out = new DataView(rle.buffer);
    out.setUint16(start, 1);
    for (let row = 0; row < 15; ++row) {
      out.setUint16(start + 2 + 2 * row, 2);
      rle[start + 32 + 2 * row] = 250;
      rle[start + 33 + 2 * row] = 10 + 50 * Math.floor(row / 5);
    }
    const composite = decodePsdV1(rle).compositeRgba;
    expect(composite).toEqual(Uint8Array.from({ length: 7 * 5 * 4 }, (_, p) =>
      [10, 60, 110, 255][p % 4]!));
  });

  it("does not accept truncated input or invalid RGBA dimensions", () => {
    const doc = makeDocument(8), bytes = encodePsdV1(doc);
    for (const n of [0, 25, 39, bytes.length - 1]) {
      expect(() => decodePsdV1(bytes.subarray(0, n))).toThrow(/^PSD v1:/);
    }
    expect(() => encodePsdV1({ ...doc, width: 0 })).toThrow("dimensions");
    expect(() => encodePsdV1({ ...doc, layers: [{ ...doc.layers[0]!, rgba: new Uint8Array(1) }] })).toThrow("RGBA");
  });
});
