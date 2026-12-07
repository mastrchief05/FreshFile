import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildPdfC2paUpdate, findC2paFilespecs, stripPdfC2pa } from "@/formats/pdf-c2pa-stripper";
import { defaultQpdfRunner, MediaToolError, type ToolRunner } from "@/runtime/media-tool-runner";
import { findProvenanceResidue } from "@/validation/provenance-verifier";

// Object graph shaped like qpdf --json-output=2 for the Adobe Express sample:
// catalog /AF -> C2PA filespec, EmbeddedFiles, XMP, page property /MC1 /C2PA.
const objects = {
  "obj:1 0 R": { stream: { dict: { "/Length": 10, "/Subtype": "/application#2Fc2pa" } } },
  "obj:4 0 R": { value: { "/AFRelationship": "/C2PA_Manifest", "/EF": { "/F": "1 0 R" }, "/Type": "/Filespec" } },
  "obj:5 0 R": { stream: { dict: { "/Subtype": "/XML", "/Type": "/Metadata" } } },
  "obj:6 0 R": { value: { "/AFRelationship": "/Data", "/EF": { "/F": "7 0 R" }, "/F": "u:invoice.xml", "/Type": "/Filespec" } },
  "obj:8 0 R": { value: { "/AF": ["4 0 R", "6 0 R"], "/Metadata": "5 0 R", "/Pages": "2 0 R", "/Type": "/Catalog" } },
  "obj:11 0 R": {
    value: { "/Type": "/Page", "/AF": ["4 0 R"], "/Resources": { "/Properties": { "/MC0": "17 0 R", "/MC1": "19 0 R" } } }
  },
  "obj:17 0 R": { value: { "/Metadata": "16 0 R" } },
  "obj:19 0 R": { value: { "/C2PA": "18 0 R" } },
  "obj:20 0 R": { stream: { dict: { "/Subtype": "/Image", "/Metadata": "21 0 R", "/Width": 1 } } },
  "obj:30 0 R": { value: { "/Type": "/Filespec", "/UF": "u:manifest.c2pa" } },
  trailer: { value: { "/Root": "8 0 R" } }
};

describe("PDF C2PA stripper: update builder", () => {
  it("finds C2PA filespecs by relationship, embedded MIME type and file name", () => {
    expect([...findC2paFilespecs(objects)].sort()).toEqual(["30 0 R", "4 0 R"]);
  });

  it("drops C2PA /AF entries, /C2PA keys and /Metadata, and keeps other associated files", () => {
    const { updates } = buildPdfC2paUpdate(objects);
    expect(updates["obj:8 0 R"]).toEqual({ value: { "/AF": ["6 0 R"], "/Pages": "2 0 R", "/Type": "/Catalog" } });
    // Page-level /AF emptied -> removed; the C2PA property list /MC1 is dropped.
    expect(updates["obj:11 0 R"]).toEqual({
      value: { "/Type": "/Page", "/Resources": { "/Properties": { "/MC0": "17 0 R" } } }
    });
    expect(updates["obj:19 0 R"]).toEqual({ value: {} });
    expect(updates["obj:17 0 R"]).toEqual({ value: {} });
    // Stream dictionaries are updated without stream data (qpdf keeps the data).
    expect(updates["obj:20 0 R"]).toEqual({ stream: { dict: { "/Subtype": "/Image", "/Width": 1 } } });
    // Untouched objects are not part of the update.
    expect(updates["obj:6 0 R"]).toBeUndefined();
    expect(updates["obj:1 0 R"]).toBeUndefined();
  });

  it("filters an indirect /AF array object", () => {
    const { updates } = buildPdfC2paUpdate({
      "obj:4 0 R": { value: { "/AFRelationship": "/C2PA_Manifest" } },
      "obj:8 0 R": { value: { "/AF": "9 0 R", "/Type": "/Catalog" } },
      "obj:9 0 R": { value: ["4 0 R", "6 0 R"] }
    });
    expect(updates["obj:9 0 R"]).toEqual({ value: ["6 0 R"] });
  });
});

const hasQpdf = spawnSync("qpdf", ["--version"]).status === 0;
const runMedia = process.env.RUN_MEDIA_INTEGRATION === "1" || hasQpdf;

// Hand-written PDF with every C2PA structure, uncompressed so the byte checks
// are meaningful, plus an image XObject whose stream data must survive.
function buildC2paPdf() {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R /AF [4 0 R] /Names << /EmbeddedFiles << /Names [(manifest.c2pa) 4 0 R] >> >> /Metadata 5 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents 8 0 R /Resources << /XObject << /Im0 7 0 R >> /Properties << /MC1 9 0 R >> >> >>",
    "<< /Type /Filespec /F (manifest.c2pa) /UF (manifest.c2pa) /AFRelationship /C2PA_Manifest /EF << /F 6 0 R >> >>",
    null, // 5: XMP
    null, // 6: embedded manifest
    null, // 7: image
    null, // 8: content
    "<< /C2PA 10 0 R >>",
    null // 10: manifest data stream
  ];
  const streams: Record<number, [string, string]> = {
    5: ["/Type /Metadata /Subtype /XML", '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description dcterms:provenance="x"/></rdf:RDF></x:xmpmeta>'],
    6: ["/Type /EmbeddedFile /Subtype /application#2Fc2pa", "SECRET-MANIFEST-STORE"],
    7: ["/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Metadata 5 0 R", "\xff\x00\x00"],
    8: ["", "q 10 0 0 10 0 0 cm /C2PA /MC1 BDC /Im0 Do EMC Q"],
    10: ["", "SECRET-C2PA-PROPERTY"]
  };
  let out = "%PDF-1.7\n";
  const offsets: number[] = [];
  objs.forEach((dict, index) => {
    const num = index + 1;
    offsets.push(out.length);
    if (dict) out += `${num} 0 obj\n${dict}\nendobj\n`;
    else {
      const [d, data] = streams[num];
      out += `${num} 0 obj\n<< ${d} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    }
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// Surfaces qpdf's arguments, exit code/signal and stderr when a call fails, so a
// CI-only failure (e.g. the 1.3.1 release Docker build) is diagnosable from the log.
const loggingQpdf: ToolRunner = async (args, options) => {
  try {
    return await defaultQpdfRunner(args, options);
  } catch (error) {
    if (error instanceof MediaToolError) {
      console.error(
        `qpdf ${args.join(" ")}\n  reason=${error.reason} exitCode=${error.exitCode} signal=${error.signal}\n  stderr=${error.stderr ?? ""}`
      );
    }
    throw error;
  }
};

describe.skipIf(!runMedia)("PDF C2PA stripper with qpdf", () => {
  it("removes every C2PA structure, keeps image data, and leaves no dead bytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "freshfile-pdfc2pa-"));
    const input = path.join(dir, "in.pdf");
    const output = path.join(dir, "out.pdf");
    await fs.writeFile(input, buildC2paPdf());
    expect(findProvenanceResidue(new Uint8Array(await fs.readFile(input))).length).toBeGreaterThan(0);

    const result = await stripPdfC2pa(input, output, { qpdfRunner: loggingQpdf });
    expect(result.removedFilespecs).toEqual(["4 0 R"]);
    // The EmbeddedFiles tree held only the manifest: dropped by the update itself.
    expect(result.removedAttachments).toEqual([]);
    expect(result.unwrappedStreams).toEqual(["8 0 R"]);

    expect(spawnSync("qpdf", ["--check", output]).status).toBe(0);
    const qdf = spawnSync("qpdf", ["--qdf", "--object-streams=disable", output, "-"], { encoding: "latin1" }).stdout;
    expect(qdf).not.toMatch(/C2PA|SECRET-|dcterms:provenance|\/Metadata|\/AF\b|\/EmbeddedFiles|\/MC1|BDC|EMC/);
    expect(qdf).toContain("/Im0 Do");
    // Image stream data kept although its dictionary lost /Metadata.
    expect(qdf).toContain("\xff\x00\x00");
    expect(findProvenanceResidue(new Uint8Array(await fs.readFile(output)))).toEqual([]);
    // Temp JSON files are cleaned up.
    expect((await fs.readdir(dir)).sort()).toEqual(["in.pdf", "out.pdf"]);
  });

  it("keeps a non-C2PA attachment and its EmbeddedFiles tree", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "freshfile-pdfc2pa-"));
    const input = path.join(dir, "in.pdf");
    const output = path.join(dir, "out.pdf");
    const pdf = buildC2paPdf()
      .toString("latin1")
      .replace("/Names [(manifest.c2pa) 4 0 R]", "/Names [(invoice.xml) 11 0 R (manifest.c2pa) 4 0 R]")
      .replace("trailer", "11 0 obj\n<< /Type /Filespec /F (invoice.xml) /AFRelationship /Data >>\nendobj\ntrailer");
    await fs.writeFile(input, Buffer.from(pdf, "latin1"));
    const result = await stripPdfC2pa(input, output, { qpdfRunner: loggingQpdf });
    expect(result.removedAttachments).toEqual(["manifest.c2pa"]);
    const qdf = spawnSync("qpdf", ["--qdf", "--object-streams=disable", output, "-"], { encoding: "latin1" }).stdout;
    expect(qdf).toContain("invoice.xml");
    expect(qdf).not.toContain("manifest.c2pa");
  });
});
