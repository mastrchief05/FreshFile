import { describe, expect, it } from "vitest";
import { isIsoBmff, neutralizeHandlerNames } from "@/formats/bmff-handler-neutralizer";

const enc = new TextEncoder();
const ascii = (text: string) => Array.from(enc.encode(text));
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const box = (type: string, payload: number[]) => [...u32(payload.length + 8), ...ascii(type), ...payload];
const hdlr = (handler: string, name: string) => box("hdlr", [0, 0, 0, 0, 0, 0, 0, 0, ...ascii(handler), ...Array(12).fill(0), ...ascii(name), 0]);
const fullBox = (type: string, payload: number[]) => box(type, [0, 0, 0, 0, ...payload]);

// HEIF/AVIF-shaped: ftyp, meta{hdlr, iprp{ipco{colr 'prof' ICC}}}, mdat.
function avifLike(name: string) {
  const icc = [...ascii("prof"), ...ascii("FAKE-ICC-PROFILE-BYTES")];
  const meta = fullBox("meta", [...hdlr("pict", name), ...box("iprp", box("ipco", box("colr", icc)))]);
  return new Uint8Array([...box("ftyp", [...ascii("avif"), 0, 0, 0, 0, ...ascii("avifmif1")]), ...meta, ...box("mdat", [1, 2, 3, 4])]);
}

describe("ISO-BMFF handler name neutralizer", () => {
  it("blanks the AVIF encoder handler name in place, nothing else changes", () => {
    const original = avifLike("cavif - https://github.com/link-u/cavif");
    const bytes = original.slice();
    expect(isIsoBmff(bytes)).toBe(true);
    expect(neutralizeHandlerNames(bytes)).toBe(1);
    expect(bytes.length).toBe(original.length);
    expect(new TextDecoder("latin1").decode(bytes)).not.toContain("cavif");
    // Only the name bytes differ: handler type, ICC (colr) and mdat are intact.
    const changed = [...bytes].map((value, index) => (value !== original[index] ? index : -1)).filter((index) => index >= 0);
    const nameStart = new TextDecoder("latin1").decode(original).indexOf("cavif");
    expect(changed.every((index) => index >= nameStart && index < nameStart + 40)).toBe(true);
    expect(new TextDecoder("latin1").decode(bytes)).toContain("pictFAKE".slice(0, 4));
    expect(new TextDecoder("latin1").decode(bytes)).toContain("FAKE-ICC-PROFILE-BYTES");
  });

  it("blanks nested track handler names (moov/trak/mdia, minf)", () => {
    const trak = box("trak", box("mdia", [...hdlr("vide", "Lavf60 VideoHandler"), ...box("minf", hdlr("url ", "DataHandler"))]));
    const bytes = new Uint8Array([...box("ftyp", ascii("isom0000")), ...box("moov", trak)]);
    expect(neutralizeHandlerNames(bytes)).toBe(2);
    expect(new TextDecoder("latin1").decode(bytes)).not.toMatch(/Lavf|Handler/);
    expect(neutralizeHandlerNames(bytes)).toBe(0);
  });

  it("ignores non-BMFF input and truncated boxes", () => {
    expect(isIsoBmff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    const truncated = new Uint8Array([...box("ftyp", ascii("isom0000")), 0, 0, 0, 99, ...ascii("moov")]);
    expect(() => neutralizeHandlerNames(truncated)).not.toThrow();
  });
});
