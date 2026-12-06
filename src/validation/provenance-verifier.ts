// Fail-closed verifier for C2PA / Content Credentials residue.
//
// Runs after every clean, on the server (cleanFile) and in the browser
// cleaners, so it is pure TypeScript over Uint8Array: no Node APIs, no Buffer.
//
// It parses container structure instead of grepping for the string "c2pa", so
// a file whose text merely mentions C2PA (a caption, a PDF page about Content
// Credentials) is not a false positive. What counts as residue:
//
// - a JUMBF superbox whose description box ('jumd') carries a C2PA type UUID
//   ("c2pa"/"c2ma"/... + 0011-0010-8000-00AA00389B71), anywhere in the bytes.
//   This binary signature is the manifest store itself and is checked in every
//   format as a backstop (it also catches JUMBF appended after a JPEG EOI);
// - JPEG: APP11 JPEG-XT segments carrying JUMBF (incl. continuation segments);
// - PNG: the caBX chunk (and C2PA XMP inside compressed iTXt);
// - ISO-BMFF (MP4/MOV/HEIC/AVIF/M4A): the C2PA uuid box
//   d8fec3d6-1b0e-483c-9297-5828877ec481 or a 'jumb' box, top-level or nested;
// - RIFF (WebP/WAV/AVI): a 'C2PA' chunk;
// - TIFF: tag 0xcd41 (52545) in any IFD;
// - GIF: the "C2PA_GIF" application extension;
// - ID3v2 (MP3/FLAC/WAV): a GEOB frame with a C2PA MIME type;
// - XMP packets (and SVG/XML documents) declaring a c2pa.org namespace or
//   carrying dcterms:provenance (the remote-manifest pointer);
// - PDF: /AFRelationship /C2PA_Manifest, a C2PA embedded file, a /C2PA
//   dictionary entry or marked-content tag, or any of the above inside
//   (Flate-decoded) streams.
//
// Invisible watermarks and soft bindings live in the pixels/samples
// themselves and are out of scope by design: they cannot be detected or
// removed without re-encoding the content.

import { Unzlib } from "fflate";
import { CleaningFailedError } from "../core/errors";

export type ProvenanceFinding = {
  // Machine-readable kind, e.g. "jumbf-c2pa", "png-caBX", "pdf-c2pa-key".
  kind: string;
  offset?: number;
};

export const C2PA_BMFF_UUID = new Uint8Array([
  0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81
]);

// ISO/IEC 19566-5 type UUID suffix shared by every C2PA JUMBF box type
// (c2pa manifest store, c2ma manifest, c2as assertion store, c2cl claim, ...).
const JUMBF_C2PA_UUID_SUFFIX = new Uint8Array([
  0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71
]);

// Bounds that keep the verifier cheap and safe on hostile input.
const MAX_XMP_PACKET_BYTES = 16 * 1024 * 1024;
const MAX_INFLATE_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_BMFF_DEPTH = 16;
const MAX_TIFF_IFDS = 256;

const textEncoder = new TextEncoder();
const ascii = (text: string) => textEncoder.encode(text);

const JUMB = ascii("jumb");
const JUMD = ascii("jumd");
const XMP_STARTS = [ascii("<x:xmpmeta"), ascii("<rdf:RDF")];
const XMP_ENDS = [ascii("</x:xmpmeta>"), ascii("</rdf:RDF>")];
const GIF_C2PA_APP = new Uint8Array([0x21, 0xff, 0x0b, ...ascii("C2PA_GIF")]);

// --- byte helpers (isomorphic) -----------------------------------------------

function matchesAt(bytes: Uint8Array, needle: Uint8Array, offset: number) {
  if (offset < 0 || offset + needle.length > bytes.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    if (bytes[offset + i] !== needle[i]) return false;
  }
  return true;
}

export function indexOfBytes(bytes: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return from;
  const first = needle[0];
  let i = bytes.indexOf(first, from);
  while (i !== -1 && i + needle.length <= bytes.length) {
    if (matchesAt(bytes, needle, i)) return i;
    i = bytes.indexOf(first, i + 1);
  }
  return -1;
}

function fourcc(bytes: Uint8Array, offset: number) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function u16be(b: Uint8Array, o: number) {
  return (b[o] << 8) | b[o + 1];
}
function u32be(b: Uint8Array, o: number) {
  return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
}
function u16le(b: Uint8Array, o: number) {
  return b[o] | (b[o + 1] << 8);
}
function u32le(b: Uint8Array, o: number) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + ((b[o + 3] << 24) >>> 0);
}

function latin1(bytes: Uint8Array) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

// --- format-independent checks -------------------------------------------------

// True when `offset` points at a JUMBF description box ('jumd') whose type UUID
// is one of the C2PA box types. Layout: LBox(4) 'jumd' TYPE(16) toggles label.
function isC2paJumd(bytes: Uint8Array, jumdTypeOffset: number) {
  const t = jumdTypeOffset;
  if (t + 16 > bytes.length) return false;
  // C2PA types are four lowercase ASCII letters/digits starting with "c2".
  if (bytes[t] !== 0x63 || bytes[t + 1] !== 0x32) return false;
  for (let i = 2; i < 4; i += 1) {
    const c = bytes[t + i];
    const isAlnum = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
    if (!isAlnum) return false;
  }
  return matchesAt(bytes, JUMBF_C2PA_UUID_SUFFIX, t + 4);
}

// Backstop: a C2PA JUMBF superbox header (jumb + C2PA jumd) anywhere.
function findC2paJumbf(bytes: Uint8Array, findings: ProvenanceFinding[], base = 0) {
  let i = indexOfBytes(bytes, JUMB, 4);
  while (i !== -1) {
    // LBox 'jumb' | LBox 'jumd' TYPE ...
    if (matchesAt(bytes, JUMD, i + 8) && isC2paJumd(bytes, i + 12)) {
      findings.push({ kind: "jumbf-c2pa", offset: base + i - 4 });
      return;
    }
    i = indexOfBytes(bytes, JUMB, i + 4);
  }
}

const C2PA_NAMESPACE = /xmlns:[A-Za-z_][\w.-]*\s*=\s*["']https?:\/\/(?:[\w-]+\.)*c2pa\.org\b/i;
// Element (<dcterms:provenance>) or attribute (dcterms:provenance="...") form.
const PROVENANCE_PROPERTY = /<dcterms:provenance\b|\bdcterms:provenance\s*=/;

export function xmpTextHasProvenance(text: string) {
  return C2PA_NAMESPACE.test(text) || PROVENANCE_PROPERTY.test(text);
}

// XMP packets anywhere in the bytes (JPEG APP1, PNG iTXt, TIFF tag 700, BMFF
// XMP uuid, PDF metadata streams, ...). Only the packet text is inspected.
function findXmpProvenance(bytes: Uint8Array, findings: ProvenanceFinding[], base = 0) {
  for (let s = 0; s < XMP_STARTS.length; s += 1) {
    let start = indexOfBytes(bytes, XMP_STARTS[s]);
    while (start !== -1) {
      const endTag = XMP_ENDS[s];
      let end = indexOfBytes(bytes, endTag, start);
      if (end === -1 || end - start > MAX_XMP_PACKET_BYTES) {
        end = Math.min(bytes.length, start + MAX_XMP_PACKET_BYTES);
      } else {
        end += endTag.length;
      }
      if (xmpTextHasProvenance(latin1(bytes.subarray(start, end)))) {
        findings.push({ kind: "xmp-provenance", offset: base + start });
        return;
      }
      start = indexOfBytes(bytes, XMP_STARTS[s], end);
    }
  }
}

// Inflates a zlib stream with a shared output budget. Returns null when the
// data is not a valid zlib stream.
type InflateBudget = { remaining: number; exceeded: boolean };

function inflateBounded(data: Uint8Array, budget: InflateBudget): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const inflator = new Unzlib((chunk) => {
      total += chunk.byteLength;
      if (total > budget.remaining) {
        budget.exceeded = true;
        throw new Error("inflate budget exceeded");
      }
      chunks.push(chunk);
    });
    inflator.push(data, true);
  } catch {
    if (budget.exceeded) return null;
    // A truncated stream still yields whatever decoded cleanly.
    if (chunks.length === 0) return null;
  }
  budget.remaining -= total;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

// --- JPEG ------------------------------------------------------------------------

function scanJpeg(bytes: Uint8Array, findings: ProvenanceFinding[]) {
  let offset = 2;
  const c2paInstances = new Set<number>();
  const firstSegmentInstances = new Set<number>();
  const orphanInstances: Array<[number, number]> = [];
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS: entropy data follows
    const length = u16be(bytes, offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return;
    if (marker === 0xeb) {
      // APP11 JPEG-XT box: 'JP' En(2) Z(4) LBox(4) TBox(4) payload
      const body = offset + 4;
      if (bytes[body] === 0x4a && bytes[body + 1] === 0x50 && matchesAt(bytes, JUMB, body + 12)) {
        const instance = u16be(bytes, body + 2);
        const hasDescription = matchesAt(bytes, JUMD, body + 20);
        if (hasDescription) firstSegmentInstances.add(instance);
        if (matchesAt(bytes, JUMD, body + 20) && isC2paJumd(bytes, body + 24)) {
          c2paInstances.add(instance);
          findings.push({ kind: "jpeg-app11-c2pa", offset });
        } else {
          orphanInstances.push([instance, offset]);
        }
      }
    }
    offset += 2 + length;
  }
  for (const [instance, at] of orphanInstances) {
    // Continuation segment of a C2PA box, or a JUMBF fragment whose first
    // segment (with the description box) is gone: residue either way.
    if (c2paInstances.has(instance) || !firstSegmentInstances.has(instance)) {
      findings.push({ kind: "jpeg-app11-jumbf-fragment", offset: at });
    }
  }
}

// --- PNG -------------------------------------------------------------------------

function scanPng(bytes: Uint8Array, findings: ProvenanceFinding[], budget: InflateBudget) {
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = u32be(bytes, offset);
    const type = fourcc(bytes, offset + 4);
    const data = offset + 8;
    if (data + length > bytes.length) return;
    if (type === "caBX") findings.push({ kind: "png-caBX", offset });
    if (type === "iTXt") {
      // keyword\0 compressionFlag compressionMethod lang\0 translated\0 text
      const chunk = bytes.subarray(data, data + length);
      const k = chunk.indexOf(0);
      if (k > 0 && k + 2 < chunk.length && chunk[k + 1] === 1) {
        const lang = chunk.indexOf(0, k + 3);
        const translated = lang === -1 ? -1 : chunk.indexOf(0, lang + 1);
        if (translated !== -1) {
          const text = inflateBounded(chunk.subarray(translated + 1), budget);
          if (text && xmpTextHasProvenance(latin1(text))) findings.push({ kind: "png-itxt-xmp-provenance", offset });
        }
      }
    }
    if (type === "IEND") return;
    offset = data + length + 4;
  }
}

// --- ISO-BMFF --------------------------------------------------------------------

const BMFF_CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "udta", "dinf", "edts", "mvex", "moof", "traf", "mfra",
  "meco", "iprp", "ipco", "grpl", "sinf", "schi", "tref", "ilst", "wave", "clip", "matt"
]);
// Full boxes (version/flags header) that contain child boxes.
const BMFF_FULL_CONTAINERS = new Set(["meta"]);

function scanBmff(bytes: Uint8Array, start: number, end: number, depth: number, findings: ProvenanceFinding[]) {
  if (depth > MAX_BMFF_DEPTH) return;
  let offset = start;
  while (offset + 8 <= end) {
    let size = u32be(bytes, offset);
    const type = fourcc(bytes, offset + 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      const high = u32be(bytes, offset + 8);
      const low = u32be(bytes, offset + 12);
      size = high * 0x100000000 + low;
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    if (type === "uuid" && matchesAt(bytes, C2PA_BMFF_UUID, offset + header)) {
      findings.push({ kind: "bmff-c2pa-uuid", offset });
    } else if (type === "jumb") {
      findings.push({ kind: "bmff-jumb", offset });
    } else if (BMFF_CONTAINERS.has(type)) {
      scanBmff(bytes, offset + header, offset + size, depth + 1, findings);
    } else if (BMFF_FULL_CONTAINERS.has(type)) {
      // QuickTime 'meta' may omit the full-box header; detect by a plausible child.
      const childStart = matchesAt(bytes, ascii("hdlr"), offset + header + 4) ? offset + header : offset + header + 4;
      scanBmff(bytes, childStart, offset + size, depth + 1, findings);
    }
    offset += size;
  }
}

// --- RIFF ------------------------------------------------------------------------

function scanRiff(bytes: Uint8Array, findings: ProvenanceFinding[]) {
  const end = Math.min(bytes.length, u32le(bytes, 4) + 8);
  let offset = 12;
  while (offset + 8 <= end) {
    const id = fourcc(bytes, offset);
    const size = u32le(bytes, offset + 4);
    if (offset + 8 + size > bytes.length) return;
    if (id === "C2PA" || id === "c2pa") findings.push({ kind: "riff-c2pa-chunk", offset });
    if (id === "id3 " || id === "ID3 ") scanId3(bytes.subarray(offset + 8, offset + 8 + size), findings, offset + 8);
    offset += 8 + size + (size & 1);
  }
}

// --- TIFF ------------------------------------------------------------------------

function scanTiff(bytes: Uint8Array, findings: ProvenanceFinding[]) {
  const le = bytes[0] === 0x49;
  const r16 = (o: number) => (le ? u16le(bytes, o) : u16be(bytes, o));
  const r32 = (o: number) => (le ? u32le(bytes, o) : u32be(bytes, o));
  if (r16(2) !== 42) return; // BigTIFF is covered by the JUMBF backstop
  const queue = [r32(4)];
  const seen = new Set<number>();
  while (queue.length > 0 && seen.size < MAX_TIFF_IFDS) {
    const ifd = queue.shift() as number;
    if (ifd === 0 || seen.has(ifd) || ifd + 2 > bytes.length) continue;
    seen.add(ifd);
    const count = r16(ifd);
    if (ifd + 2 + count * 12 + 4 > bytes.length) continue;
    for (let i = 0; i < count; i += 1) {
      const entry = ifd + 2 + i * 12;
      const tag = r16(entry);
      if (tag === 0xcd41) findings.push({ kind: "tiff-c2pa-tag", offset: entry });
      // ExifIFD, GPS IFD, SubIFDs (single offset form), InteropIFD
      if (tag === 0x8769 || tag === 0x8825 || tag === 0xa005 || (tag === 0x014a && r32(entry + 4) === 1)) {
        queue.push(r32(entry + 8));
      }
    }
    queue.push(r32(ifd + 2 + count * 12));
  }
}

// --- ID3v2 -----------------------------------------------------------------------

function syncsafe(b: Uint8Array, o: number) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function scanId3(bytes: Uint8Array, findings: ProvenanceFinding[], base = 0) {
  if (!(bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || bytes.length < 10) return;
  const version = bytes[3];
  if (version < 3) return; // ID3v2.2 has no GEOB frame
  const end = Math.min(bytes.length, 10 + syncsafe(bytes, 6));
  let offset = 10;
  while (offset + 10 <= end) {
    const id = fourcc(bytes, offset);
    if (!/^[A-Z0-9]{4}$/.test(id)) return;
    const size = version === 4 ? syncsafe(bytes, offset + 4) : u32be(bytes, offset + 4);
    const body = offset + 10;
    if (body + size > end) return;
    if (id === "GEOB" && size > 1) {
      // encoding(1) mime(latin1, \0-terminated)
      const nul = bytes.indexOf(0, body + 1);
      const mimeEnd = nul === -1 || nul > body + size ? body + size : nul;
      const mime = latin1(bytes.subarray(body + 1, mimeEnd)).toLowerCase();
      if (mime.includes("c2pa")) findings.push({ kind: "id3-geob-c2pa", offset: base + offset });
    }
    offset = body + size;
  }
}

// --- PDF -------------------------------------------------------------------------

const PDF_DELIMITERS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

// PDF token checks on one byte range (raw file or a decoded stream).
function scanPdfTokens(text: string, findings: ProvenanceFinding[], base: number, where: string) {
  const af = /\/AFRelationship\s*\/C2PA_Manifest\b/.exec(text);
  if (af) findings.push({ kind: `pdf-af-c2pa${where}`, offset: base + af.index });
  const mime = /\/Subtype\s*\/application#2[Ff]c2pa\b|\/application#2[Ff]x-c2pa/.exec(text);
  if (mime) findings.push({ kind: `pdf-embedded-c2pa${where}`, offset: base + mime.index });
  // "/C2PA" as a dictionary KEY (followed by a value: reference, dict, array,
  // string). "C2PA" in page text is not flagged.
  const key = /\/C2PA(?=[\s\x00]*(?:\d+\s+\d+\s+R\b|<<|\[|\())/.exec(text);
  if (key) findings.push({ kind: `pdf-c2pa-key${where}`, offset: base + key.index });
  // "/C2PA" as a marked-content tag in a content stream ("/C2PA /MC1 BDC",
  // "/C2PA BMC"): the cleaner unwraps these, so one left over is residue.
  const marked = /\/C2PA[\s\x00]*(?:\/[^\s\x00/<>[\]()%{}]+[\s\x00]*BDC\b|BMC\b)/.exec(text);
  if (marked) findings.push({ kind: `pdf-c2pa-marked-content${where}`, offset: base + marked.index });
}

function scanPdf(bytes: Uint8Array, findings: ProvenanceFinding[], budget: InflateBudget) {
  scanPdfTokens(latin1(bytes), findings, 0, "");
  // Walk "stream ... endstream" bodies and inspect Flate-decoded ones too:
  // object streams hide dictionaries, embedded files hide manifest stores.
  const STREAM = ascii("stream");
  const ENDSTREAM = ascii("endstream");
  let i = indexOfBytes(bytes, STREAM);
  while (i !== -1) {
    const isKeyword = i > 0 && !matchesAt(bytes, ENDSTREAM, i - 3) && PDF_DELIMITERS.has(bytes[i - 1]);
    let dataStart = i + STREAM.length;
    if (bytes[dataStart] === 0x0d) dataStart += 1;
    if (bytes[dataStart] === 0x0a) dataStart += 1;
    const end = indexOfBytes(bytes, ENDSTREAM, dataStart);
    if (end === -1) break;
    if (isKeyword) {
      const dictStart = Math.max(0, i - 4096);
      const dict = latin1(bytes.subarray(dictStart, i));
      const lastObj = dict.lastIndexOf(" obj");
      const header = lastObj === -1 ? dict : dict.slice(lastObj);
      const isImage = /\/Subtype\s*\/Image\b/.test(header);
      if (/\/FlateDecode\b/.test(header) && !isImage) {
        const decoded = inflateBounded(bytes.subarray(dataStart, end), budget);
        if (budget.exceeded) {
          findings.push({ kind: "pdf-inspection-budget-exceeded", offset: i });
          return;
        }
        if (decoded) {
          scanPdfTokens(latin1(decoded), findings, i, "-in-stream");
          findC2paJumbf(decoded, findings, i);
          findXmpProvenance(decoded, findings, i);
        }
      }
    }
    i = indexOfBytes(bytes, STREAM, end + ENDSTREAM.length);
  }
}

// --- dispatch --------------------------------------------------------------------

type DetectedKind = "jpeg" | "png" | "bmff" | "riff" | "tiff" | "gif" | "pdf" | "id3" | "xml" | "other";

function detectKind(bytes: Uint8Array): DetectedKind {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 8 && matchesAt(bytes, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 0)) {
    return "png";
  }
  if (bytes.length >= 12 && fourcc(bytes, 4) === "ftyp") return "bmff";
  if (bytes.length >= 12 && (fourcc(bytes, 0) === "RIFF" || fourcc(bytes, 0) === "RF64")) return "riff";
  if (bytes.length >= 8 && ((bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4d && bytes[1] === 0x4d))) {
    return "tiff";
  }
  if (bytes.length >= 6 && (fourcc(bytes, 0) === "GIF8")) return "gif";
  if (indexOfBytes(bytes.subarray(0, 1024), ascii("%PDF-")) !== -1) return "pdf";
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "id3";
  const head = latin1(bytes.subarray(0, 512)).replace(/^\uFEFF|^\xEF\xBB\xBF/, "").trimStart();
  if (head.startsWith("<")) return "xml";
  return "other";
}

export function findProvenanceResidue(bytes: Uint8Array): ProvenanceFinding[] {
  const findings: ProvenanceFinding[] = [];
  const budget: InflateBudget = { remaining: MAX_INFLATE_TOTAL_BYTES, exceeded: false };
  const kind = detectKind(bytes);

  if (kind === "jpeg") scanJpeg(bytes, findings);
  else if (kind === "png") scanPng(bytes, findings, budget);
  else if (kind === "bmff") scanBmff(bytes, 0, bytes.length, 0, findings);
  else if (kind === "riff") scanRiff(bytes, findings);
  else if (kind === "tiff") scanTiff(bytes, findings);
  else if (kind === "gif") {
    const at = indexOfBytes(bytes, GIF_C2PA_APP);
    if (at !== -1) findings.push({ kind: "gif-c2pa-extension", offset: at });
  } else if (kind === "pdf") scanPdf(bytes, findings, budget);
  else if (kind === "xml") {
    // SVG/XML: the whole document is markup, so a c2pa.org namespace
    // declaration or dcterms:provenance anywhere is structural.
    if (xmpTextHasProvenance(latin1(bytes.subarray(0, Math.min(bytes.length, 64 * 1024 * 1024))))) {
      findings.push({ kind: "xml-c2pa-namespace", offset: 0 });
    }
  }
  // ID3v2 at the start of MP3 and (non-standard but common) FLAC files.
  if (kind === "id3" || (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)) {
    scanId3(bytes, findings);
  }

  findC2paJumbf(bytes, findings);
  if (kind !== "xml") findXmpProvenance(bytes, findings);
  return findings;
}

export function hasProvenanceResidue(bytes: Uint8Array) {
  return findProvenanceResidue(bytes).length > 0;
}

export const PROVENANCE_RESIDUE_MESSAGE = "Content Credentials (C2PA) data could not be removed safely.";

// Fail closed: a file with any C2PA residue is never handed out as clean.
export function assertNoProvenanceResidue(bytes: Uint8Array) {
  const findings = findProvenanceResidue(bytes);
  if (findings.length > 0) {
    throw new CleaningFailedError("provenance_residue", PROVENANCE_RESIDUE_MESSAGE);
  }
}
