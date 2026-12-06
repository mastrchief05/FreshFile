import fs from "node:fs/promises";
import type { ToolRunner } from "../runtime/media-tool-runner";
import { defaultQpdfRunner } from "../runtime/media-tool-runner";

// Removes C2PA / Content Credentials from a PDF using only the qpdf CLI (already
// a runtime dependency). ExifTool's `-all=` does not touch any of this:
//
// - catalog-, page- and object-level /AF entries pointing at a C2PA manifest
//   file specification (/AFRelationship /C2PA_Manifest, an application/c2pa
//   embedded file, or a *.c2pa file name), and the matching EmbeddedFiles
//   name-tree entries;
// - every /C2PA dictionary entry (e.g. the marked-content property list /MC1
//   that points at a manifest stream). The property list itself stays as an
//   empty dictionary so content streams referencing it keep rendering;
// - every /Metadata entry (XMP streams on the catalog, pages, XObjects and
//   property lists), which is where dcterms:provenance pointers live.
//
// The edit is applied with `qpdf --update-from-json` + `--remove-attachment`
// and written as a full rewrite, so the now-unreferenced manifest streams are
// dropped instead of surviving as dead bytes behind an incremental update.

export type PdfC2paStripOptions = {
  qpdfRunner?: ToolRunner;
  timeoutMs?: number;
};

export type PdfC2paStripResult = {
  removedFilespecs: string[];
  removedAttachments: string[];
  updatedObjects: string[];
};

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonDict = { [key: string]: JsonValue };
type QpdfObject = { value?: JsonValue; stream?: { dict: JsonDict } };

function isDict(value: JsonValue | undefined): value is JsonDict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refOf(objectKey: string) {
  // "obj:4 0 R" -> "4 0 R"
  return objectKey.startsWith("obj:") ? objectKey.slice(4) : null;
}

function nameIncludesC2pa(value: JsonValue | undefined) {
  // Names arrive as "/application#2Fc2pa"; strings as "u:..." or "b:<hex>".
  if (typeof value !== "string") return false;
  if (value.startsWith("b:")) {
    const hex = value.slice(2);
    let text = "";
    for (let i = 0; i + 1 < hex.length; i += 2) text += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
    return /c2pa/i.test(text);
  }
  return /c2pa/i.test(value);
}

function isC2paFileName(value: JsonValue | undefined) {
  if (typeof value !== "string") return false;
  const text = value.startsWith("u:") ? value.slice(2) : value;
  return /\.c2pa$/i.test(text);
}

export function findC2paFilespecs(objects: Record<string, QpdfObject>): Set<string> {
  const dictOf = (ref: JsonValue | undefined): JsonDict | undefined => {
    if (typeof ref !== "string") return undefined;
    const object = objects[`obj:${ref}`];
    if (!object) return undefined;
    if (object.stream) return object.stream.dict;
    return isDict(object.value) ? object.value : undefined;
  };
  const isC2paFilespec = (dict: JsonDict) => {
    if (dict["/AFRelationship"] === "/C2PA_Manifest") return true;
    if (isC2paFileName(dict["/F"]) || isC2paFileName(dict["/UF"])) return true;
    const ef = isDict(dict["/EF"]) ? dict["/EF"] : dictOf(dict["/EF"]);
    if (ef) {
      for (const stream of Object.values(ef)) {
        const streamDict = dictOf(stream);
        if (streamDict && nameIncludesC2pa(streamDict["/Subtype"])) return true;
      }
    }
    return false;
  };

  const found = new Set<string>();
  for (const [key, object] of Object.entries(objects)) {
    const ref = refOf(key);
    if (ref && isDict(object.value) && isC2paFilespec(object.value)) found.add(ref);
  }
  return found;
}

// Returns a transformed copy of `value`, or the same reference when unchanged.
function transform(value: JsonValue, c2paFilespecs: Set<string>, afArrays: Set<string>): JsonValue {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const out = transform(item, c2paFilespecs, afArrays);
      if (out !== item) changed = true;
      return out;
    });
    return changed ? next : value;
  }
  if (!isDict(value)) return value;

  let changed = false;
  const next: JsonDict = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "/C2PA" || key === "/Metadata") {
      changed = true;
      continue;
    }
    if (key === "/AF") {
      if (typeof child === "string") {
        // Indirect /AF array: filtered when its own object is visited.
        afArrays.add(child);
      } else if (Array.isArray(child)) {
        const kept = child.filter(
          (entry) =>
            !(typeof entry === "string" && c2paFilespecs.has(entry)) &&
            !(isDict(entry) && entry["/AFRelationship"] === "/C2PA_Manifest")
        );
        if (kept.length !== child.length) {
          changed = true;
          if (kept.length > 0) next[key] = kept;
          continue;
        }
      }
    }
    const out = transform(child, c2paFilespecs, afArrays);
    if (out !== child) changed = true;
    next[key] = out;
  }
  return changed ? next : value;
}

export function buildPdfC2paUpdate(objects: Record<string, QpdfObject>) {
  const c2paFilespecs = findC2paFilespecs(objects);
  const afArrays = new Set<string>();
  const updates: Record<string, QpdfObject> = {};

  for (const [key, object] of Object.entries(objects)) {
    if (!refOf(key)) continue;
    if (object.stream) {
      const dict = transform(object.stream.dict, c2paFilespecs, afArrays);
      // Stream data is omitted on purpose: in update mode qpdf keeps it.
      if (dict !== object.stream.dict) updates[key] = { stream: { dict: dict as JsonDict } };
    } else if (object.value !== undefined) {
      const value = transform(object.value, c2paFilespecs, afArrays);
      if (value !== object.value) updates[key] = { value };
    }
  }
  // Indirect /AF arrays (an /AF value that is itself a reference).
  for (const ref of afArrays) {
    const key = `obj:${ref}`;
    const current = updates[key]?.value ?? objects[key]?.value;
    if (Array.isArray(current)) {
      const kept = current.filter((entry) => !(typeof entry === "string" && c2paFilespecs.has(entry)));
      if (kept.length !== current.length) updates[key] = { value: kept };
    }
  }
  return { c2paFilespecs, updates };
}

export async function stripPdfC2pa(
  inputPath: string,
  outputPath: string,
  options: PdfC2paStripOptions = {}
): Promise<PdfC2paStripResult> {
  const qpdf = options.qpdfRunner ?? defaultQpdfRunner;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const jsonPath = `${outputPath}.c2pa-in.json`;
  const updatePath = `${outputPath}.c2pa-update.json`;
  try {
    // Object graph without stream data, written to a file (not stdout) so
    // large PDFs are not bounded by the tool-output cap.
    await qpdf(["--warning-exit-0", inputPath, "--json-output=2", "--json-stream-data=none", jsonPath], { timeoutMs });
    const parsed = JSON.parse(await fs.readFile(jsonPath, "utf8")) as { qpdf: [{ maxobjectid: number }, Record<string, QpdfObject>] };
    const [header, objects] = parsed.qpdf;
    const { c2paFilespecs, updates } = buildPdfC2paUpdate(objects);

    let attachmentKeys: string[] = [];
    if (c2paFilespecs.size > 0) {
      const { stdout } = await qpdf(["--warning-exit-0", "--json=2", "--json-key=attachments", inputPath], { timeoutMs });
      const attachments = (JSON.parse(stdout) as { attachments?: Record<string, { filespec?: string }> }).attachments ?? {};
      attachmentKeys = Object.entries(attachments)
        .filter(([, attachment]) => attachment.filespec !== undefined && c2paFilespecs.has(attachment.filespec))
        .map(([name]) => name);
    }

    await fs.writeFile(
      updatePath,
      JSON.stringify({
        qpdf: [
          {
            jsonversion: 2,
            pushedinheritedpageresources: false,
            calledgetallpages: false,
            maxobjectid: header.maxobjectid
          },
          updates
        ]
      }),
      { mode: 0o600 }
    );
    await qpdf(
      [
        "--warning-exit-0",
        "--deterministic-id",
        inputPath,
        `--update-from-json=${updatePath}`,
        ...attachmentKeys.map((name) => `--remove-attachment=${name}`),
        outputPath
      ],
      { timeoutMs }
    );
    return {
      removedFilespecs: [...c2paFilespecs].sort(),
      removedAttachments: attachmentKeys,
      updatedObjects: Object.keys(updates).sort()
    };
  } finally {
    await Promise.all([fs.rm(jsonPath, { force: true }), fs.rm(updatePath, { force: true })]);
  }
}
