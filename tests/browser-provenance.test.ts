import { describe, expect, it } from "vitest";
import { cleanImageInBrowser } from "@/browser/client-image-cleaner";
import { cleanMediaInBrowser } from "@/browser/client-media-cleaner";
import { cleanDocumentInBrowser } from "@/browser/client-document-cleaner";
import { CleaningFailedError } from "@/core/errors";

// The browser cleaners keep entropy-coded / audio payload verbatim. A C2PA
// manifest store hidden there survives the segment surgery, so the verifier
// must stop the result from being offered as clean (freshfile.io then falls
// back to the server pipeline).

const enc = new TextEncoder();
const ascii = (text: string) => Array.from(enc.encode(text));
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const C2PA_SUFFIX = [0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
function jumbf() {
  const jumd = [...ascii("jumd"), ...ascii("c2pa"), ...C2PA_SUFFIX, 0x03, ...ascii("c2pa"), 0];
  const body = [...ascii("jumb"), ...u32be(jumd.length + 4), ...jumd, 1, 2, 3];
  return [...u32be(body.length + 4), ...body];
}

function expectProvenanceFailure(fn: () => unknown) {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(CleaningFailedError);
  expect((error as CleaningFailedError).category).toBe("provenance_residue");
}

const SOS = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00];
const APP11_C2PA = (() => {
  const body = [...ascii("JP"), 0, 1, ...u32be(1), ...jumbf()];
  return [0xff, 0xeb, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
})();

describe("browser cleaners: C2PA fail-closed", () => {
  it("removes an APP11 manifest and passes the verifier", () => {
    const input = new Uint8Array([0xff, 0xd8, ...APP11_C2PA, ...SOS, 0x12, 0x34, 0xff, 0xd9]);
    const result = cleanImageInBrowser(input);
    expect(result.removed).toContain("APP11");
  });

  it("rejects a JPEG whose scan data still carries a manifest store", () => {
    const input = new Uint8Array([0xff, 0xd8, ...SOS, ...jumbf(), 0xff, 0xd9]);
    expectProvenanceFailure(() => cleanImageInBrowser(input));
  });

  it("rejects an MP3 whose audio payload still carries a manifest store", () => {
    const frame = [0xff, 0xfb, 0x90, 0x00, ...jumbf(), ...Array(40).fill(0xaa)];
    expectProvenanceFailure(() => cleanMediaInBrowser(new Uint8Array(frame), "song.mp3"));
  });

  it("rejects an SVG that would still declare the c2pa namespace", () => {
    // svg-cleaner keeps unknown namespace declarations on the root element only
    // if it allows them; either way the output must never carry one.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:c2pa="http://c2pa.org/manifest" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`;
    let threw = false;
    let output = "";
    try {
      output = new TextDecoder().decode(cleanDocumentInBrowser(enc.encode(svg), "a.svg").bytes);
    } catch {
      threw = true;
    }
    if (!threw) expect(output).not.toMatch(/c2pa\.org/);
  });

  it("does not scan plain text (an unmodified copy cannot carry a manifest)", () => {
    const text = enc.encode('<x xmlns:c2pa="http://c2pa.org/">notes</x>');
    expect(cleanDocumentInBrowser(text, "notes.txt").strategy).toBe("copy-no-metadata");
  });
});
