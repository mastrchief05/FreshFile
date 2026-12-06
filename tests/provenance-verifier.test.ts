import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { CleaningFailedError } from "@/core/errors";
import {
  assertNoProvenanceResidue,
  C2PA_BMFF_UUID,
  findProvenanceResidue,
  hasProvenanceResidue
} from "@/validation/provenance-verifier";

// Synthetic, minimal containers. Each positive case has a negative twin that
// differs only in the structural marker, so the verifier is shown to key on
// structure rather than on the text "c2pa".

const enc = new TextEncoder();
const ascii = (text: string) => Array.from(enc.encode(text));
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u16be = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
const u32le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const u16le = (n: number) => [n & 0xff, (n >>> 8) & 0xff];
const bytes = (...parts: Array<number[] | Uint8Array>) => {
  const flat: number[] = [];
  for (const part of parts) flat.push(...Array.from(part));
  return new Uint8Array(flat);
};
const kinds = (data: Uint8Array) => findProvenanceResidue(data).map((finding) => finding.kind);

const C2PA_SUFFIX = [0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

// JUMBF superbox: LBox 'jumb' [LBox 'jumd' TYPE(16) toggles label\0] payload
function jumbf(type = "c2pa", label = "c2pa", payload: number[] = ascii("manifest-bytes")) {
  const jumd = [...ascii("jumd"), ...ascii(type), ...C2PA_SUFFIX, 0x03, ...ascii(label), 0];
  const jumdBox = [...u32be(jumd.length + 4), ...jumd];
  const body = [...ascii("jumb"), ...jumdBox, ...payload];
  return [...u32be(body.length + 4), ...body];
}

// --- JPEG -------------------------------------------------------------------

const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];
const SOS = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56];
function segment(marker: number, body: number[]) {
  return [0xff, marker, ...u16be(body.length + 2), ...body];
}
// APP11 JPEG-XT: 'JP' En(2) Z(4) then the (repeated) box header + data
function app11(instance: number, sequence: number, boxBytes: number[]) {
  return segment(0xeb, [...ascii("JP"), ...u16be(instance), ...u32be(sequence), ...boxBytes]);
}
function jpeg(...segments: number[][]) {
  return bytes(SOI, ...segments, SOS, EOI);
}

describe("provenance verifier: JPEG", () => {
  it("flags an APP11 segment carrying a C2PA JUMBF manifest store", () => {
    expect(kinds(jpeg(app11(1, 1, jumbf())))).toContain("jpeg-app11-c2pa");
  });

  it("flags multi-segment manifests, including orphaned continuation segments", () => {
    const box = jumbf("c2pa", "c2pa", Array(64).fill(0x41));
    const continuation = [...box.slice(0, 8), ...Array(32).fill(0x42)];
    const multi = kinds(jpeg(app11(7, 1, box), app11(7, 2, continuation)));
    expect(multi).toContain("jpeg-app11-c2pa");
    expect(multi).toContain("jpeg-app11-jumbf-fragment");
    // First segment removed, continuation left behind: still residue.
    expect(kinds(jpeg(app11(7, 2, continuation)))).toEqual(["jpeg-app11-jumbf-fragment"]);
  });

  it("flags C2PA JUMBF appended after EOI", () => {
    expect(kinds(bytes(jpeg(), jumbf()))).toEqual(["jumbf-c2pa"]);
  });

  it("does not flag non-C2PA JUMBF (other type UUID) or text that mentions c2pa", () => {
    const otherJumbf = jumbf("xyzw", "other");
    expect(kinds(jpeg(app11(1, 1, otherJumbf), app11(1, 2, [...otherJumbf.slice(0, 8), 1, 2])))).toEqual([]);
    const comment = segment(0xfe, ascii("made with c2pa jumb jumd caBX C2PA_Manifest dcterms:provenance"));
    expect(kinds(jpeg(comment))).toEqual([]);
  });
});

// --- PNG --------------------------------------------------------------------

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function chunk(type: string, data: number[] | Uint8Array) {
  return [...u32be(data.length), ...ascii(type), ...Array.from(data), 0, 0, 0, 0];
}
const IHDR = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
const IEND = chunk("IEND", []);
const png = (...chunks: number[][]) => bytes(PNG_SIG, IHDR, ...chunks, IEND);

const XMP_C2PA = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dcterms="http://purl.org/dc/terms/" dcterms:provenance="https://example.com/manifest.c2pa"/></rdf:RDF></x:xmpmeta>`;
const XMP_NS = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="r"><rdf:Description xmlns:c2pa="http://c2pa.org/manifest"/></rdf:RDF></x:xmpmeta>`;
const XMP_MENTION = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="r"><rdf:Description><dc:description>About c2pa and dcterms provenance</dc:description></rdf:Description></rdf:RDF></x:xmpmeta>`;

describe("provenance verifier: PNG", () => {
  it("flags the caBX chunk", () => {
    expect(kinds(png(chunk("caBX", jumbf())))).toContain("png-caBX");
    expect(kinds(png(chunk("caBX", [1, 2, 3])))).toEqual(["png-caBX"]);
  });

  it("flags C2PA XMP in a compressed iTXt chunk", () => {
    const itxt = [...ascii("XML:com.adobe.xmp"), 0, 1, 0, 0, 0, ...Array.from(zlibSync(enc.encode(XMP_C2PA)))];
    expect(kinds(png(chunk("iTXt", itxt)))).toEqual(["png-itxt-xmp-provenance"]);
  });

  it("does not flag text chunks that only mention c2pa", () => {
    expect(kinds(png(chunk("tEXt", ascii("Comment\0this file talks about c2pa caBX and dcterms:provenance"))))).toEqual([]);
    const itxt = [...ascii("XML:com.adobe.xmp"), 0, 1, 0, 0, 0, ...Array.from(zlibSync(enc.encode(XMP_MENTION)))];
    expect(kinds(png(chunk("iTXt", itxt)))).toEqual([]);
  });
});

// --- ISO-BMFF ---------------------------------------------------------------

function box(type: string, payload: number[]) {
  return [...u32be(payload.length + 8), ...ascii(type), ...payload];
}
const ftyp = box("ftyp", [...ascii("isom"), 0, 0, 2, 0, ...ascii("isomiso2")]);

describe("provenance verifier: ISO-BMFF", () => {
  it("flags a top-level C2PA uuid box", () => {
    const uuid = box("uuid", [...Array.from(C2PA_BMFF_UUID), 0, 0, 0, 0, ...ascii("manifest\0"), ...u32be(0), ...u32be(0)]);
    expect(kinds(bytes(ftyp, uuid, box("mdat", [1, 2, 3])))).toContain("bmff-c2pa-uuid");
  });

  it("flags nested uuid and jumb boxes (moov/udta, meta)", () => {
    const uuid = box("uuid", [...Array.from(C2PA_BMFF_UUID), 1, 2, 3]);
    expect(kinds(bytes(ftyp, box("moov", box("udta", uuid))))).toEqual(["bmff-c2pa-uuid"]);
    const meta = box("meta", [0, 0, 0, 0, ...box("hdlr", Array(24).fill(0)), ...box("jumb", [1, 2, 3])]);
    expect(kinds(bytes(ftyp, meta))).toEqual(["bmff-jumb"]);
  });

  it("does not flag other uuid boxes or mdat payload that mentions c2pa", () => {
    const xmpUuid = box("uuid", [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac, 1]);
    expect(kinds(bytes(ftyp, xmpUuid, box("mdat", ascii("c2pa jumb uuid caBX"))))).toEqual([]);
  });
});

// --- RIFF / TIFF / GIF / ID3 ---------------------------------------------------

function riff(form: string, ...chunks: number[][]) {
  const body = [...ascii(form), ...chunks.flat()];
  return bytes(ascii("RIFF"), u32le(body.length), body);
}
const riffChunk = (id: string, data: number[]) => [...ascii(id), ...u32le(data.length), ...data, ...(data.length & 1 ? [0] : [])];

describe("provenance verifier: RIFF, TIFF, GIF, ID3", () => {
  it("flags a WebP/WAV 'C2PA' chunk but not a chunk that merely contains the text", () => {
    expect(kinds(riff("WEBP", riffChunk("VP8L", [1, 2, 3, 4]), riffChunk("C2PA", [9, 9])))).toEqual(["riff-c2pa-chunk"]);
    expect(kinds(riff("WAVE", riffChunk("fmt ", Array(16).fill(0)), riffChunk("data", ascii("C2PA c2pa"))))).toEqual([]);
  });

  function tiff(littleEndian: boolean, tags: number[]) {
    const w16 = littleEndian ? u16le : u16be;
    const w32 = littleEndian ? u32le : u32be;
    const entries = tags.flatMap((tag) => [...w16(tag), ...w16(7), ...w32(4), 1, 2, 3, 4]);
    return bytes(littleEndian ? ascii("II") : ascii("MM"), w16(42), w32(8), w16(tags.length), entries, w32(0));
  }

  it("flags TIFF tag 0xcd41 in either byte order", () => {
    expect(kinds(tiff(true, [0x0100, 0xcd41]))).toEqual(["tiff-c2pa-tag"]);
    expect(kinds(tiff(false, [0xcd41]))).toEqual(["tiff-c2pa-tag"]);
    expect(kinds(tiff(true, [0x0100, 0x0101, 0x010f]))).toEqual([]);
  });

  it("flags the GIF C2PA_GIF application extension only", () => {
    const head = [...ascii("GIF89a"), 1, 0, 1, 0, 0, 0, 0];
    expect(kinds(bytes(head, [0x21, 0xff, 0x0b], ascii("C2PA_GIF"), [1, 0, 0, 0, 0x3b]))).toEqual(["gif-c2pa-extension"]);
    expect(kinds(bytes(head, [0x21, 0xfe, 9], ascii("C2PA_GIF!"), [0, 0x3b]))).toEqual([]);
  });

  function id3(frames: number[]) {
    const size = frames.length;
    const syncsafe = [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
    return [...ascii("ID3"), 4, 0, 0, ...syncsafe, ...frames];
  }
  function frame(id: string, body: number[]) {
    const s = body.length;
    return [...ascii(id), (s >> 21) & 0x7f, (s >> 14) & 0x7f, (s >> 7) & 0x7f, s & 0x7f, 0, 0, ...body];
  }

  it("flags an ID3 GEOB frame with a C2PA MIME type, not a comment about it", () => {
    const geob = frame("GEOB", [0, ...ascii("application/c2pa"), 0, ...ascii("c2pa"), 0, 0, 1, 2, 3]);
    expect(kinds(bytes(id3(geob), [0xff, 0xfb, 0x90, 0]))).toEqual(["id3-geob-c2pa"]);
    const comment = frame("COMM", [0, ...ascii("eng"), 0, ...ascii("application/c2pa GEOB")]);
    expect(kinds(bytes(id3(comment), [0xff, 0xfb, 0x90, 0]))).toEqual([]);
  });
});

// --- XMP / SVG ----------------------------------------------------------------

describe("provenance verifier: XMP and SVG", () => {
  it("flags XMP with dcterms:provenance or a c2pa.org namespace", () => {
    expect(kinds(jpeg(segment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${XMP_C2PA}`))))).toEqual(["xmp-provenance"]);
    expect(kinds(jpeg(segment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${XMP_NS}`))))).toEqual(["xmp-provenance"]);
  });

  it("does not flag XMP whose text merely mentions c2pa", () => {
    expect(kinds(jpeg(segment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${XMP_MENTION}`))))).toEqual([]);
  });

  it("flags SVG declaring the c2pa namespace, not SVG text about C2PA", () => {
    const signed = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:c2pa="http://c2pa.org/manifest"><c2pa:manifest>AAAA</c2pa:manifest></svg>`;
    const plain = `<svg xmlns="http://www.w3.org/2000/svg"><text>Learn about C2PA and c2pa:manifest at c2pa.org</text></svg>`;
    expect(kinds(enc.encode(signed))).toEqual(["xml-c2pa-namespace"]);
    expect(kinds(enc.encode(plain))).toEqual([]);
  });

  it("does not flag plain text that mentions c2pa", () => {
    expect(kinds(enc.encode("Notes: c2pa, jumb, jumd, caBX, /C2PA_Manifest, dcterms:provenance\n"))).toEqual([]);
  });
});

// --- PDF ----------------------------------------------------------------------

function pdf(objects: string[]) {
  return enc.encode(`%PDF-1.7\n${objects.join("\n")}\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
}
function flateStream(num: number, dict: string, content: string | Uint8Array) {
  const data = zlibSync(typeof content === "string" ? enc.encode(content) : content);
  const head = enc.encode(`${num} 0 obj << ${dict} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`);
  const tail = enc.encode("\nendstream\nendobj");
  return { head, data, tail };
}
function pdfWithStream(objects: string[], stream: ReturnType<typeof flateStream>) {
  const start = enc.encode(`%PDF-1.7\n${objects.join("\n")}\n`);
  const end = enc.encode("\ntrailer << /Root 1 0 R >>\n%%EOF\n");
  return bytes(start, stream.head, stream.data, stream.tail, end);
}

describe("provenance verifier: PDF", () => {
  it("flags an associated file with /AFRelationship /C2PA_Manifest", () => {
    const data = pdf([
      "1 0 obj << /Type /Catalog /AF [4 0 R] >> endobj",
      "4 0 obj << /Type /Filespec /AFRelationship /C2PA_Manifest /F (a) >> endobj"
    ]);
    expect(kinds(data)).toContain("pdf-af-c2pa");
  });

  it("flags a /C2PA dictionary entry, also inside a compressed object stream", () => {
    expect(kinds(pdf(["1 0 obj << /Type /Catalog >> endobj", "19 0 obj << /C2PA 18 0 R >> endobj"]))).toEqual([
      "pdf-c2pa-key"
    ]);
    const objStm = flateStream(20, "/Type /ObjStm /N 1 /First 5", "19 0 << /C2PA 18 0 R >>");
    expect(kinds(pdfWithStream(["1 0 obj << /Type /Catalog >> endobj"], objStm))).toEqual(["pdf-c2pa-key-in-stream"]);
  });

  it("flags a compressed embedded C2PA manifest store and application/c2pa subtype", () => {
    const embedded = flateStream(1, "/Type /EmbeddedFile /Subtype /application#2Fc2pa", new Uint8Array(jumbf()));
    const found = kinds(pdfWithStream([], embedded));
    expect(found).toContain("pdf-embedded-c2pa");
    expect(found).toContain("jumbf-c2pa");
  });

  it("flags XMP with dcterms:provenance inside a compressed metadata stream", () => {
    const xmp = flateStream(5, "/Type /Metadata /Subtype /XML", XMP_C2PA);
    expect(kinds(pdfWithStream(["1 0 obj << /Type /Catalog /Metadata 5 0 R >> endobj"], xmp))).toEqual(["xmp-provenance"]);
  });

  it("does not flag a PDF whose page text is about C2PA", () => {
    const content = flateStream(13, "", "BT /F1 12 Tf (About C2PA, /C2PA_Manifest and Content Credentials) Tj ET\n/Span <</MCID 0>> BDC q Q EMC");
    const data = pdfWithStream(["1 0 obj << /Type /Catalog >> endobj"], content);
    expect(kinds(data)).toEqual([]);
  });

  it("flags a leftover /C2PA marked-content tag (BDC or BMC)", () => {
    const bdc = flateStream(13, "", "q /C2PA /MC1 BDC /Im0 Do EMC Q");
    expect(kinds(pdfWithStream(["1 0 obj << /Type /Catalog >> endobj"], bdc))).toEqual([
      "pdf-c2pa-marked-content-in-stream"
    ]);
    const bmc = flateStream(13, "", "/C2PA BMC 0 0 m EMC");
    expect(kinds(pdfWithStream(["1 0 obj << /Type /Catalog >> endobj"], bmc))).toEqual([
      "pdf-c2pa-marked-content-in-stream"
    ]);
  });
});

describe("provenance verifier: fail-closed API", () => {
  it("throws CleaningFailedError(provenance_residue) on residue", () => {
    const dirty = jpeg(app11(1, 1, jumbf()));
    expect(hasProvenanceResidue(dirty)).toBe(true);
    let error: unknown;
    try {
      assertNoProvenanceResidue(dirty);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CleaningFailedError);
    expect((error as CleaningFailedError).category).toBe("provenance_residue");
  });

  it("accepts clean files", () => {
    expect(() => assertNoProvenanceResidue(jpeg())).not.toThrow();
    expect(() => assertNoProvenanceResidue(png())).not.toThrow();
    expect(() => assertNoProvenanceResidue(new Uint8Array())).not.toThrow();
  });

  it("survives truncated and hostile input without throwing anything but residue", () => {
    const samples = [
      jpeg(app11(1, 1, jumbf())).subarray(0, 12),
      png(chunk("caBX", [1])).subarray(0, 20),
      bytes(ftyp, [0xff, 0xff, 0xff, 0xff], ascii("moov")),
      bytes(ascii("II"), u16le(42), u32le(0xfffffff0)),
      bytes(ascii("RIFF"), u32le(0xffffffff), ascii("WEBP"))
    ];
    for (const sample of samples) expect(() => findProvenanceResidue(sample)).not.toThrow();
  });
});
