// C2PA / Content Credentials removal regression suite.
// Fixtures: real public samples from contentauth/c2pa-rs (pinned) plus formats
// signed with the c2pa-rs TEST certificate - see scripts/c2pa/fetch-fixtures.sh.
// Run: OUT=/tmp/ffc2pa scripts/c2pa/fetch-fixtures.sh && \
//      RUN_C2PA_INTEGRATION=1 C2PA_FIXTURES=/tmp/ffc2pa npx vitest run tests/integration/c2pa-removal.test.ts
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { cleanFile } from "@/pipeline/clean-file";
import { findProvenanceResidue } from "@/validation/provenance-verifier";
import { validateUploadedFile } from "@/validation/file-validation";
import { cleanImageInBrowser, detectBrowserImageKind } from "@/browser/client-image-cleaner";
import { cleanMediaInBrowser, detectBrowserMediaKind } from "@/browser/client-media-cleaner";

const run = process.env.RUN_C2PA_INTEGRATION === "1";
const root = process.env.C2PA_FIXTURES ?? "/tmp/ffc2pa";
const c2patool = process.env.C2PATOOL ?? path.join(root, "bin", "c2patool");

// Byte patterns that must never survive a clean (manifest store, JUMBF, C2PA
// box UUID, PNG chunk, remote-manifest XMP pointer, our test secrets).
const NEEDLES: Array<[string, Buffer]> = [
  ["jumb", Buffer.from("jumb")],
  ["jumd", Buffer.from("jumd")],
  ["c2pa", Buffer.from("c2pa")],
  ["caBX", Buffer.from("caBX")],
  ["c2pa-uuid", Buffer.from("d8fec3d61b0e483c92975828877ec481", "hex")],
  ["dcterms:provenance", Buffer.from("dcterms:provenance")],
  ["C2PA_Manifest", Buffer.from("C2PA_Manifest")],
  ["SECRET-", Buffer.from("SECRET-")]
];

// Known gaps: none. The phase-1 C2PA gaps (PDF, TIFF) and the legacy A5 media
// bugs (MOV variable frame rate, AVIF "cavif" handler name) are fixed. Add a
// file name here (it runs as `it.fails`) only for a documented, rejected gap.
const KNOWN_SERVER_GAPS = new Set<string>([]);

const exiftool = process.env.EXIFTOOL_PATH ?? "exiftool";

function iccDescription(file: string) {
  const r = spawnSync(exiftool, ["-q", "-q", "-s3", "-ICC_Profile:ProfileDescription", file], { encoding: "utf8" });
  return r.stdout.trim() || null;
}

// Pixel-exact comparison (ImageMagick absolute-error count must be 0).
function pixelsIdentical(a: string, b: string) {
  const r = spawnSync("compare", ["-metric", "AE", a, b, "null:"], { encoding: "utf8" });
  return r.status === 0 && r.stderr.trim().split(/\s/)[0] === "0";
}

function renderPdf(file: string, prefix: string) {
  execFileSync("pdftoppm", ["-r", "72", "-png", file, prefix]);
  const dir = path.dirname(prefix);
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(path.basename(prefix)) && name.endsWith(".png"))
    .sort()
    .map((name) => path.join(dir, name));
}

function residue(file: string) {
  const bytes = fs.readFileSync(file);
  return NEEDLES.filter(([, needle]) => bytes.includes(needle)).map(([name]) => name);
}

function c2paManifestPresent(file: string) {
  const r = spawnSync(c2patool, [file], { encoding: "utf8" });
  const out = `${r.stdout}${r.stderr}`;
  if (out.includes("No claim found")) return false;
  if (out.includes('"manifests"')) return true;
  throw new Error(`c2patool gave an unexpected answer for ${file}: ${out.slice(0, 200)}`);
}

function exifSize(file: string) {
  const r = spawnSync(process.env.EXIFTOOL_PATH ?? "exiftool", ["-s3", "-ImageSize", file], { encoding: "utf8" });
  return r.stdout.trim();
}

// The runtime image's FFmpeg (bookworm, 5.1) has no HEIF/AVIF still decoder, so
// for that family the check is: ExifTool still parses the container and reports
// the same image size as the source file.
const HEIF_FAMILY = /\.(heic|heif|avif)$/i;

function decodes(file: string, source: string) {
  if (file.endsWith(".pdf")) return spawnSync("qpdf", ["--check", file]).status === 0;
  if (file.endsWith(".svg")) return true;
  if (HEIF_FAMILY.test(file)) {
    const size = exifSize(file);
    return size !== "" && size === exifSize(source);
  }
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  return r.status === 0;
}


// Every packet's stream, pts, dts and duration (ffprobe), for timing identity.
function packetTimeline(file: string) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "packet=stream_index,pts,dts,duration", "-of", "csv=p=0", file],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  );
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim().split("\n");
}

function streamSummary(file: string) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,nb_frames,avg_frame_rate,time_base,start_time,duration", "-of", "json", file],
    { encoding: "utf8" }
  );
  return JSON.parse(r.stdout).streams;
}

// MD5 of the decoded audio (FFmpeg applies edit lists and iTunSMPB alike).
function decodedAudioMd5(file: string) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a", "-f", "md5", "-"], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

function exifTag(file: string, tag: string) {
  return spawnSync(exiftool, ["-q", "-q", "-s3", `-${tag}`, file], { encoding: "utf8" }).stdout.trim();
}

const magickReadsAvif = spawnSync("convert", ["-list", "format"], { encoding: "utf8" }).stdout.match(/^\s*AVIF\*?\s+\S+\s+r/m) !== null;

const fixtures = run
  ? ["real", "signed"].flatMap((dir) =>
      fs.existsSync(path.join(root, dir))
        ? fs.readdirSync(path.join(root, dir)).map((name) => path.join(root, dir, name))
        : []
    )
  : [];

describe.skipIf(!run)("C2PA removal (server pipeline = CLI + /api/clean)", () => {
  let out: string;
  beforeAll(() => {
    execFileSync(c2patool, ["--version"]);
    out = fs.mkdtempSync(path.join(os.tmpdir(), "freshfile-c2pa-"));
  });

  it("has fixtures that really carry a manifest", () => {
    expect(fixtures.length).toBeGreaterThan(15);
    for (const file of fixtures) expect(c2paManifestPresent(file), file).toBe(true);
  });

  for (const file of fixtures) {
    const name = path.basename(file);
    const test = KNOWN_SERVER_GAPS.has(name) ? it.fails : it;
    test(`removes C2PA from ${name}`, async () => {
      const upload = await validateUploadedFile(fs.readFileSync(file), name);
      const cleaned = path.join(out, name);
      await cleanFile(upload, file, cleaned);
      expect(c2paManifestPresent(cleaned)).toBe(false);
      expect(residue(cleaned)).toEqual([]);
      expect(findProvenanceResidue(new Uint8Array(fs.readFileSync(cleaned)))).toEqual([]);
      expect(decodes(cleaned, file)).toBe(true);
      // Colour fidelity: an ICC profile in the original survives the clean.
      const icc = iccDescription(file);
      if (icc) expect(iccDescription(cleaned)).toBe(icc);
    }, 120_000);
  }

  it("unwraps C2PA marked content and drops the property list and EmbeddedFiles (PDF)", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("express-signed.pdf"));
    expect(file).toBeDefined();
    const cleaned = path.join(out, "mc-express-signed.pdf");
    await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "express-signed.pdf"), file!, cleaned);
    const qdf = spawnSync("qpdf", ["--qdf", "--object-streams=disable", cleaned, "-"], { encoding: "latin1" }).stdout;
    expect(qdf).not.toMatch(/\/C2PA\b/);
    expect(qdf).not.toMatch(/\/EmbeddedFiles|\/MC1\b/);
    // Everything inside the wrapper is kept: both images are still drawn.
    expect(qdf).toMatch(/\/Im0 Do/);
    expect(qdf).toMatch(/\/Im1 Do/);
    // Unrelated marked content (/Metadata /MC0 BDC) is untouched.
    expect(qdf).toMatch(/\/MC0 BDC/);
  }, 120_000);

  it("keeps every MOV packet's timing (variable frame rate, edit list)", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("signed-c.mov"));
    expect(file).toBeDefined();
    const cleaned = path.join(out, "timing-signed-c.mov");
    const result = await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "signed-c.mov"), file!, cleaned);
    expect(result.strategy).toBe("exiftool-metadata");
    expect(packetTimeline(cleaned)).toEqual(packetTimeline(file!));
    expect(streamSummary(cleaned)).toEqual(streamSummary(file!));
  }, 120_000);

  it("allows AVIF: neutralizes the encoder handler name, image unchanged", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("signed-sample1.avif"));
    expect(file).toBeDefined();
    expect(exifTag(file!, "HandlerDescription")).toMatch(/cavif/);
    const cleaned = path.join(out, "handler-sample1.avif");
    await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "signed-sample1.avif"), file!, cleaned);
    expect(exifTag(cleaned, "HandlerDescription")).toBe("");
    expect(fs.readFileSync(cleaned).includes("cavif")).toBe(false);
    expect(exifTag(cleaned, "ImageSize")).toBe(exifTag(file!, "ImageSize"));
    if (magickReadsAvif) expect(pixelsIdentical(path.join(root, "src", "sample1.avif"), cleaned)).toBe(true);
  }, 120_000);

  it("keeps M4A gapless playback (encoder delay as an edit list)", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("signed-sample1.m4a"));
    expect(file).toBeDefined();
    expect(exifTag(file!, "iTunSMPB")).not.toBe("");
    const cleaned = path.join(out, "gapless-sample1.m4a");
    await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "signed-sample1.m4a"), file!, cleaned);
    // The metadata tag is gone, the playback information is not.
    expect(exifTag(cleaned, "iTunSMPB")).toBe("");
    expect(fs.readFileSync(cleaned).includes("elst")).toBe(true);
    // Same audible samples: priming skipped, padding trimmed, nothing else changed.
    expect(decodedAudioMd5(cleaned)).toBe(decodedAudioMd5(file!));
  }, 120_000);

  it("fails closed with provenance_residue when residue survives the server clean", async () => {
    // A manifest store hidden in the entropy-coded data survives ExifTool
    // (which never touches scan data); the verifier must reject the output.
    const source = fs.readFileSync(path.join(root, "src", "IMG_0003.jpg"));
    const jumd = Buffer.concat([
      Buffer.from("jumdc2pa"),
      Buffer.from("00110010800000aa00389b71", "hex"),
      Buffer.from([0x03]),
      Buffer.from("c2pa\0")
    ]);
    const jumdBox = Buffer.concat([Buffer.alloc(4), jumd]);
    jumdBox.writeUInt32BE(jumdBox.length);
    const superbox = Buffer.concat([Buffer.alloc(4), Buffer.from("jumb"), jumdBox]);
    superbox.writeUInt32BE(superbox.length);
    const eoi = source.lastIndexOf(Buffer.from([0xff, 0xd9]));
    const tampered = Buffer.concat([source.subarray(0, eoi), superbox, source.subarray(eoi)]);
    const file = path.join(out, "scan-residue.jpg");
    fs.writeFileSync(file, tampered);
    const upload = await validateUploadedFile(tampered, "scan-residue.jpg");
    await expect(cleanFile(upload, file, path.join(out, "scan-residue.clean.jpg"))).rejects.toMatchObject({
      name: "CleaningFailedError",
      category: "provenance_residue"
    });
  }, 120_000);

  it("flags every signed original in the structural verifier", () => {
    for (const file of fixtures) {
      expect(findProvenanceResidue(new Uint8Array(fs.readFileSync(file))).length, file).toBeGreaterThan(0);
    }
  });

  it("keeps the PDF rendering pixel-identical", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("express-signed.pdf"));
    expect(file).toBeDefined();
    const cleaned = path.join(out, "render-express-signed.pdf");
    await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "express-signed.pdf"), file!, cleaned);
    const renderDir = fs.mkdtempSync(path.join(os.tmpdir(), "freshfile-c2pa-render-"));
    const before = renderPdf(file!, path.join(renderDir, "before"));
    const after = renderPdf(cleaned, path.join(renderDir, "after"));
    expect(after.length).toBe(before.length);
    expect(before.length).toBeGreaterThan(0);
    before.forEach((page, index) => expect(pixelsIdentical(page, after[index]), page).toBe(true));
    // Full rewrite: no incremental-update section, no dead manifest stream.
    const bytes = fs.readFileSync(cleaned);
    expect(bytes.includes("%BeginExifToolUpdate")).toBe(false);
    expect(bytes.toString("latin1").match(/%%EOF/g)?.length).toBe(1);
  }, 120_000);

  it("keeps the TIFF pixels identical", async () => {
    const file = fixtures.find((candidate) => candidate.endsWith("signed-TUSCANY.TIF"));
    const unsigned = path.join(root, "src", "TUSCANY.TIF");
    expect(file).toBeDefined();
    const cleaned = path.join(out, "pixels-TUSCANY.TIF");
    await cleanFile(await validateUploadedFile(fs.readFileSync(file!), "signed-TUSCANY.TIF"), file!, cleaned);
    expect(pixelsIdentical(unsigned, cleaned)).toBe(true);
  }, 120_000);

  it("keeps the ICC profile and pixels of a signed TIFF that carries one", async () => {
    // Built at runtime: TUSCANY + the sRGB profile from the PDF fixture, signed
    // with the c2pa-rs TEST certificate like the other signed fixtures.
    const pdf = fixtures.find((candidate) => candidate.endsWith("express-signed.pdf"));
    const unsigned = path.join(root, "src", "TUSCANY.TIF");
    const manifest = path.join(root, "manifest.json");
    expect(pdf).toBeDefined();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "freshfile-c2pa-icc-"));
    const icc = path.join(work, "srgb.icc");
    fs.writeFileSync(icc, execFileSync(exiftool, ["-b", "-ICC_Profile", pdf!]));
    const withIcc = path.join(work, "tuscany-icc.tif");
    execFileSync("convert", [unsigned, "-profile", icc, withIcc]);
    const signed = path.join(work, "signed-tuscany-icc.tif");
    execFileSync(c2patool, [withIcc, "-m", manifest, "-o", signed, "-f"]);
    expect(c2paManifestPresent(signed)).toBe(true);
    expect(iccDescription(signed)).toBe("sRGB IEC61966-2.1");

    const cleaned = path.join(work, "cleaned.tif");
    await cleanFile(await validateUploadedFile(fs.readFileSync(signed), "signed-tuscany-icc.tif"), signed, cleaned);
    expect(c2paManifestPresent(cleaned)).toBe(false);
    expect(findProvenanceResidue(new Uint8Array(fs.readFileSync(cleaned)))).toEqual([]);
    expect(iccDescription(cleaned)).toBe("sRGB IEC61966-2.1");
    expect(pixelsIdentical(withIcc, cleaned)).toBe(true);
  }, 120_000);
});

describe.skipIf(!run)("C2PA removal (browser cleaners = freshfile.io on-device path)", () => {
  for (const file of fixtures) {
    const name = path.basename(file);
    const bytes = new Uint8Array(fs.readFileSync(file));
    const kind = detectBrowserImageKind(bytes) ? "image" : detectBrowserMediaKind(bytes, name) ? "media" : null;
    if (!kind) continue;
    it(`removes C2PA from ${name} in the browser cleaner`, () => {
      const cleaned = kind === "image" ? cleanImageInBrowser(bytes).cleaned : cleanMediaInBrowser(bytes, name).bytes;
      const target = path.join(os.tmpdir(), `browser-${name}`);
      fs.writeFileSync(target, cleaned);
      expect(c2paManifestPresent(target)).toBe(false);
      expect(residue(target)).toEqual([]);
      expect(findProvenanceResidue(cleaned)).toEqual([]);
      expect(decodes(target, file)).toBe(true);
    });
  }
});
