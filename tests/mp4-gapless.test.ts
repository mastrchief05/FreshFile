import { describe, expect, it } from "vitest";
import { addGaplessEditList, parseItunSmpb } from "@/formats/mp4-gapless";

const enc = new TextEncoder();
const ascii = (text: string) => Array.from(enc.encode(text));
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const box = (type: string, payload: number[]) => [...u32(payload.length + 8), ...ascii(type), ...payload];
const readU32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
const find = (b: Uint8Array, type: string, from = 0) => new TextDecoder("latin1").decode(b).indexOf(type, from) - 4;

// moov{mvhd, trak{tkhd, mdia{mdhd, hdlr soun, minf{stbl{stco}}}}} + mdat
function m4a(options: { moovFirst: boolean; handler?: string; withEdts?: boolean }) {
  const mvhd = box("mvhd", [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(44100), ...u32(5387264), ...Array(80).fill(0)]);
  const tkhd = box("tkhd", [0, 0, 0, 7, ...u32(0), ...u32(0), ...u32(1), ...u32(0), ...u32(5387264), ...Array(60).fill(0)]);
  const mdhd = box("mdhd", [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(44100), ...u32(5387264), 0, 0, 0, 0]);
  const hdlr = box("hdlr", [0, 0, 0, 0, 0, 0, 0, 0, ...ascii(options.handler ?? "soun"), ...Array(12).fill(0), 0]);
  const chunkOffset = (moovSize: number) => (options.moovFirst ? 20 + moovSize + 8 : 20 + 8);
  const build = (offset: number) => {
    const stco = box("stco", [0, 0, 0, 0, ...u32(1), ...u32(offset)]);
    const edts = options.withEdts ? box("edts", box("elst", [0, 0, 0, 0, ...u32(0)])) : [];
    const trak = box("trak", [...tkhd, ...edts, ...box("mdia", [...mdhd, ...hdlr, ...box("minf", box("stbl", stco))])]);
    return box("moov", [...mvhd, ...trak]);
  };
  const size = build(0).length;
  const moov = build(chunkOffset(size));
  const ftyp = box("ftyp", [...ascii("M4A "), 0, 0, 0, 0, ...ascii("isom")]);
  const mdat = box("mdat", [0xde, 0xad, 0xbe, 0xef]);
  return new Uint8Array(options.moovFirst ? [...ftyp, ...moov, ...mdat] : [...ftyp, ...mdat, ...moov]);
}

describe("iTunSMPB parsing", () => {
  it("parses the hex fields ExifTool prints", () => {
    expect(parseItunSmpb("0 840 398 522828 0 0 0 0 0 0 0 0")).toEqual({ priming: 2112, padding: 920, length: 5384232 });
    expect(parseItunSmpb(" 00000000 00000840 00000398 0000000000522828 00000000")).toEqual({
      priming: 2112,
      padding: 920,
      length: 5384232
    });
  });

  it("rejects anything that is not purely numeric gapless data", () => {
    expect(parseItunSmpb("0 840 398 hello")).toBeNull();
    expect(parseItunSmpb(undefined)).toBeNull();
    expect(parseItunSmpb("0 0 0 0")).toBeNull();
  });
});

describe("gapless edit list", () => {
  const info = { priming: 2112, padding: 920, length: 5384232 };

  it("inserts edts/elst after tkhd and shifts chunk offsets when moov precedes mdat", () => {
    const input = m4a({ moovFirst: true });
    const out = addGaplessEditList(input, info)!;
    expect(out).not.toBeNull();
    expect(out.length).toBe(input.length + 36);
    const elst = find(out, "elst");
    expect(readU32(out, elst + 12)).toBe(1); // entry count
    expect(readU32(out, elst + 16)).toBe(5384232); // segment duration (movie timescale 44100)
    expect(readU32(out, elst + 20)).toBe(2112); // media time = priming
    const stco = find(out, "stco");
    const chunk = readU32(out, stco + 16);
    expect(String.fromCharCode(...out.subarray(chunk - 4, chunk))).toBe("mdat");
    expect([...out.subarray(chunk, chunk + 4)]).toEqual([0xde, 0xad, 0xbe, 0xef]);
    // Box sizes stay consistent.
    const moov = find(out, "moov");
    expect(moov + readU32(out, moov)).toBe(find(out, "mdat"));
  });

  it("does not shift offsets that point before the insertion (mdat first)", () => {
    const input = m4a({ moovFirst: false });
    const out = addGaplessEditList(input, info)!;
    const stco = find(out, "stco");
    expect(readU32(out, stco + 16)).toBe(readU32(input, find(input, "stco") + 16));
  });

  it("leaves files it does not handle untouched (existing edts, non-audio track)", () => {
    expect(addGaplessEditList(m4a({ moovFirst: true, withEdts: true }), info)).toBeNull();
    expect(addGaplessEditList(m4a({ moovFirst: true, handler: "vide" }), info)).toBeNull();
    expect(addGaplessEditList(m4a({ moovFirst: true }), { ...info, length: 99_999_999 })).toBeNull();
  });
});
