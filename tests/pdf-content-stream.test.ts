import { describe, expect, it } from "vitest";
import { ContentStreamError, tokenizeOperations, unwrapMarkedContent } from "@/formats/pdf-content-stream";

const enc = new TextEncoder();
const dec = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const isC2pa = (tag: string) => tag === "C2PA";
const unwrap = (...streams: string[]) => unwrapMarkedContent(streams.map((s) => enc.encode(s)), isC2pa)?.map(dec) ?? null;

describe("PDF content-stream tokenizer", () => {
  it("does not mistake operators inside strings, hex strings, comments or inline images", () => {
    const stream = [
      "BT (fake /C2PA /MC1 BDC \\) EMC (nested) EMC) Tj ET",
      "<2F43325041204243> Tj",
      "% /C2PA /MC1 BDC in a comment",
      "BI /W 2 /H 1 /BPC 8 /CS /G ID \x00EMC\xff EI",
      "/Span << /ActualText (EMC) /Nested << /A [1 (BDC) <00>] >> >> BDC 1 0 0 1 0 0 cm EMC"
    ].join("\n");
    const ops = tokenizeOperations(enc.encode(stream)).map((op) => op.operator);
    expect(ops).toEqual(["BT", "Tj", "ET", "Tj", "BI", "BDC", "cm", "EMC"]);
  });

  it("rejects malformed streams instead of guessing", () => {
    expect(() => tokenizeOperations(enc.encode("(unterminated Tj"))).toThrow(ContentStreamError);
    expect(() => tokenizeOperations(enc.encode("BI /W 1 ID \x00\x00"))).toThrow(ContentStreamError);
  });
});

describe("unwrapping C2PA marked content", () => {
  it("drops only the BDC/EMC pair and keeps every operator inside", () => {
    const out = unwrap("q /C2PA /MC1 BDC Q q 1 0 0 1 0 0 cm /Im1 Do Q EMC Q")!;
    expect(out[0]).not.toMatch(/C2PA|BDC|EMC/);
    expect(out[0].replace(/\s+/g, " ").trim()).toBe("q Q q 1 0 0 1 0 0 cm /Im1 Do Q Q");
  });

  it("handles nesting: inner and outer non-C2PA sequences keep their EMC", () => {
    const out = unwrap("/Span <</MCID 0>> BDC /C2PA /MC1 BDC /P BMC (x) Tj EMC EMC EMC")!;
    expect(out[0].replace(/\s+/g, " ").trim()).toBe("/Span <</MCID 0>> BDC /P BMC (x) Tj EMC EMC");
  });

  it("unwraps BMC /C2PA and sequences spanning two content streams of a page", () => {
    expect(unwrap("/C2PA BMC 0 0 m EMC")![0].trim()).toBe("0 0 m");
    const out = unwrap("q /C2PA /MC1 BDC 0 0 m", "1 1 l S EMC Q")!;
    const norm = (text: string) => text.replace(/\s+/g, " ").trim();
    expect(norm(out[0])).toBe("q 0 0 m");
    expect(norm(out[1])).toBe("1 1 l S Q");
  });

  it("returns null when there is nothing to unwrap and throws on unbalanced C2PA content", () => {
    expect(unwrap("/Span BMC (C2PA) Tj EMC")).toBeNull();
    expect(() => unwrap("/C2PA /MC1 BDC 0 0 m")).toThrow(ContentStreamError);
    expect(() => unwrap("EMC")).toThrow(ContentStreamError);
  });
});
