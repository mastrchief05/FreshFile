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

// Known gaps found in phase 1 (2026-12-06). Each flips to a normal assertion
// once the fix lands - `it.fails` turns red the moment the gap is closed.
const KNOWN_SERVER_GAPS = new Set([
  "express-signed.pdf", // C2PA embedded file (/AF + EmbeddedFiles) + /C2PA page property survive -all= and qpdf
  "signed-TUSCANY.TIF", // ImageMagick cannot read the TIFF while tag 0xcd41 (C2PA) is present
  "signed-c.mov", // pre-existing: stream-copy fallback changes VFR frame count (not C2PA-specific)
  "signed-sample1.avif" // pre-existing: HandlerDescription "cavif - ..." treated as sensitive
]);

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
      expect(decodes(cleaned, file)).toBe(true);
    }, 120_000);
  }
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
      expect(decodes(target, file)).toBe(true);
    });
  }
});
