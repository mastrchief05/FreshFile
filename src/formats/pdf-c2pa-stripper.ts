import fs from "node:fs/promises";
import type { ToolRunner } from "../runtime/media-tool-runner";
import { defaultQpdfRunner } from "../runtime/media-tool-runner";
import { ContentStreamError, unwrapMarkedContent } from "./pdf-content-stream";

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
  // Content streams whose C2PA marked-content wrappers were removed.
  unwrappedStreams: string[];
  removedAttachments: string[];
  updatedObjects: string[];
};

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonDict = { [key: string]: JsonValue };
type QpdfObject = { value?: JsonValue; stream?: { dict: JsonDict; datafile?: string } };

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

type TransformContext = {
  c2paFilespecs: Set<string>;
  // Objects that are C2PA marked-content property lists (dicts with /C2PA).
  c2paProperties: Set<string>;
  // EmbeddedFiles name-tree roots that only hold C2PA manifests.
  c2paOnlyEmbeddedFiles: Set<string>;
  afArrays: Set<string>;
  propertyDicts: Set<string>;
  embeddedFilesDropped?: boolean;
};

// A name-tree root with a flat /Names array whose every target is a C2PA filespec.
function isC2paOnlyNameTree(root: JsonValue | undefined, c2paFilespecs: Set<string>) {
  if (!isDict(root) || "/Kids" in root || !Array.isArray(root["/Names"])) return false;
  const targets = root["/Names"].filter((_, index) => index % 2 === 1);
  return targets.length > 0 && targets.every((target) => typeof target === "string" && c2paFilespecs.has(target));
}

function isC2paPropertyValue(value: JsonValue, context: TransformContext) {
  return (typeof value === "string" && context.c2paProperties.has(value)) || (isDict(value) && "/C2PA" in value);
}

function filterProperties(dict: JsonDict, context: TransformContext): JsonDict | null {
  const kept = Object.entries(dict).filter(([, value]) => !isC2paPropertyValue(value, context));
  return kept.length === Object.keys(dict).length ? null : Object.fromEntries(kept);
}

// Returns a transformed copy of `value`, or the same reference when unchanged.
function transform(value: JsonValue, context: TransformContext): JsonValue {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const out = transform(item, context);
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
    if (
      key === "/EmbeddedFiles" &&
      ((typeof child === "string" && context.c2paOnlyEmbeddedFiles.has(child)) ||
        isC2paOnlyNameTree(child, context.c2paFilespecs))
    ) {
      context.embeddedFilesDropped = true;
      changed = true;
      continue;
    }
    if (key === "/Properties") {
      if (typeof child === "string") {
        context.propertyDicts.add(child);
      } else if (isDict(child)) {
        // The C2PA property list (e.g. /MC1) goes away with its marked content.
        const filtered = filterProperties(child, context);
        if (filtered) {
          changed = true;
          if (Object.keys(filtered).length > 0) next[key] = transform(filtered, context);
          continue;
        }
      }
    }
    if (key === "/AF") {
      if (typeof child === "string") {
        // Indirect /AF array: filtered when its own object is visited.
        context.afArrays.add(child);
      } else if (Array.isArray(child)) {
        const kept = child.filter(
          (entry) =>
            !(typeof entry === "string" && context.c2paFilespecs.has(entry)) &&
            !(isDict(entry) && entry["/AFRelationship"] === "/C2PA_Manifest")
        );
        if (kept.length !== child.length) {
          changed = true;
          if (kept.length > 0) next[key] = kept;
          continue;
        }
      }
    }
    const out = transform(child, context);
    if (out !== child) changed = true;
    // An inline /Names dictionary emptied by dropping /EmbeddedFiles goes too.
    if (key === "/Names" && out !== child && isDict(out) && Object.keys(out).length === 0) continue;
    next[key] = out;
  }
  return changed ? next : value;
}

function findC2paProperties(objects: Record<string, QpdfObject>) {
  const found = new Set<string>();
  for (const [key, object] of Object.entries(objects)) {
    const ref = refOf(key);
    if (ref && isDict(object.value) && "/C2PA" in object.value) found.add(ref);
  }
  return found;
}

// EmbeddedFiles roots with a flat /Names array whose every entry is a C2PA
// filespec: the whole tree can go (no empty /Names [] left behind).
function findC2paOnlyEmbeddedFiles(objects: Record<string, QpdfObject>, c2paFilespecs: Set<string>) {
  const found = new Set<string>();
  for (const object of Object.values(objects)) {
    const value = object.value;
    if (!isDict(value) || typeof value["/EmbeddedFiles"] !== "string") continue;
    const ref = value["/EmbeddedFiles"] as string;
    if (isC2paOnlyNameTree(objects[`obj:${ref}`]?.value, c2paFilespecs)) found.add(ref);
  }
  return found;
}

export function buildPdfC2paUpdate(objects: Record<string, QpdfObject>) {
  const c2paFilespecs = findC2paFilespecs(objects);
  const context: TransformContext = {
    c2paFilespecs,
    c2paProperties: findC2paProperties(objects),
    c2paOnlyEmbeddedFiles: findC2paOnlyEmbeddedFiles(objects, c2paFilespecs),
    afArrays: new Set<string>(),
    propertyDicts: new Set<string>()
  };
  const updates: Record<string, QpdfObject> = {};

  for (const [key, object] of Object.entries(objects)) {
    if (!refOf(key)) continue;
    if (object.stream) {
      const dict = transform(object.stream.dict, context);
      // Stream data is omitted on purpose: in update mode qpdf keeps it.
      if (dict !== object.stream.dict) updates[key] = { stream: { dict: dict as JsonDict } };
    } else if (object.value !== undefined) {
      const value = transform(object.value, context);
      if (value !== object.value) updates[key] = { value };
    }
  }
  // Indirect /AF arrays (an /AF value that is itself a reference).
  for (const ref of context.afArrays) {
    const key = `obj:${ref}`;
    const current = updates[key]?.value ?? objects[key]?.value;
    if (Array.isArray(current)) {
      const kept = current.filter((entry) => !(typeof entry === "string" && c2paFilespecs.has(entry)));
      if (kept.length !== current.length) updates[key] = { value: kept };
    }
  }
  // Indirect /Properties dictionaries.
  for (const ref of context.propertyDicts) {
    const key = `obj:${ref}`;
    const current = updates[key]?.value ?? objects[key]?.value;
    if (isDict(current)) {
      const filtered = filterProperties(current, context);
      if (filtered) updates[key] = { value: filtered };
    }
  }
  // A /Names dictionary emptied by dropping /EmbeddedFiles: drop it as well.
  for (const [key, object] of Object.entries(objects)) {
    const value = updates[key]?.value ?? object.value;
    if (!isDict(value) || typeof value["/Names"] !== "string") continue;
    const namesKey = `obj:${value["/Names"]}`;
    const names = updates[namesKey]?.value;
    if (isDict(names) && Object.keys(names).length === 0) {
      const { ["/Names"]: _dropped, ...rest } = value;
      updates[key] = { value: rest };
    }
  }
  return {
    c2paFilespecs,
    c2paProperties: context.c2paProperties,
    embeddedFilesDropped: context.embeddedFilesDropped === true,
    updates
  };
}

// --- C2PA marked content in content streams ---------------------------------

type ContentUnit = { streams: string[]; c2paPropertyNames: Set<string> };

// Pages (with inherited resources) and Form XObjects, each with the content
// stream(s) to scan and the resource names that point at C2PA property lists.
export function findContentUnits(objects: Record<string, QpdfObject>, c2paProperties: Set<string>): ContentUnit[] {
  const resolve = (value: JsonValue | undefined): JsonValue | undefined => {
    if (typeof value === "string" && / \d+ R$/.test(value)) {
      const object = objects[`obj:${value}`];
      return object?.stream ? object.stream.dict : object?.value;
    }
    return value;
  };
  const c2paNames = (resources: JsonValue | undefined) => {
    const names = new Set<string>();
    const resolved = resolve(resources);
    const properties = isDict(resolved) ? resolve(resolved["/Properties"]) : undefined;
    if (isDict(properties)) {
      for (const [name, value] of Object.entries(properties)) {
        const target = typeof value === "string" ? value : null;
        if ((target && c2paProperties.has(target)) || (isDict(value) && "/C2PA" in value)) names.add(name.slice(1));
      }
    }
    return names;
  };
  const units: ContentUnit[] = [];
  for (const [key, object] of Object.entries(objects)) {
    const ref = refOf(key);
    if (!ref) continue;
    if (isDict(object.value) && object.value["/Type"] === "/Page") {
      const contents = object.value["/Contents"];
      const streams = (Array.isArray(contents) ? contents : [contents]).filter(
        (entry): entry is string => typeof entry === "string"
      );
      // Inherited /Resources: walk up the /Parent chain.
      let node: JsonDict | undefined = object.value;
      let resources: JsonValue | undefined;
      for (let depth = 0; node && depth < 64; depth += 1) {
        if (node["/Resources"] !== undefined) {
          resources = node["/Resources"];
          break;
        }
        const parent = resolve(node["/Parent"]);
        node = isDict(parent) ? parent : undefined;
      }
      if (streams.length > 0) units.push({ streams, c2paPropertyNames: c2paNames(resources) });
    } else if (object.stream && object.stream.dict["/Subtype"] === "/Form") {
      units.push({ streams: [ref], c2paPropertyNames: c2paNames(object.stream.dict["/Resources"]) });
    }
  }
  return units;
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
  const streamDir = `${outputPath}.c2pa-streams`;
  try {
    // Object graph without stream data, written to a file (not stdout) so
    // large PDFs are not bounded by the tool-output cap.
    await qpdf(["--warning-exit-0", inputPath, "--json-output=2", "--json-stream-data=none", jsonPath], { timeoutMs });
    const parsed = JSON.parse(await fs.readFile(jsonPath, "utf8")) as { qpdf: [{ maxobjectid: number }, Record<string, QpdfObject>] };
    const [header, objects] = parsed.qpdf;
    const { c2paFilespecs, c2paProperties, embeddedFilesDropped, updates } = buildPdfC2paUpdate(objects);
    const unwrappedStreams = await unwrapC2paMarkedContent(inputPath, objects, c2paProperties, updates, streamDir, {
      qpdf,
      timeoutMs
    });

    let attachmentKeys: string[] = [];
    // When the whole EmbeddedFiles tree held only C2PA manifests it is dropped
    // by the JSON update itself (no empty /Names [] left behind).
    if (c2paFilespecs.size > 0 && !embeddedFilesDropped) {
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
      unwrappedStreams,
      removedAttachments: attachmentKeys,
      updatedObjects: Object.keys(updates).sort()
    };
  } finally {
    await Promise.all([
      fs.rm(jsonPath, { force: true }),
      fs.rm(updatePath, { force: true }),
      fs.rm(streamDir, { recursive: true, force: true })
    ]);
  }
}

// Unwraps /C2PA marked content (BMC/BDC ... EMC) in page and Form XObject
// content streams, keeping every operator inside, and adds the rewritten
// streams to `updates`. A unit whose stream cannot be decoded or parsed is left
// untouched; the provenance verifier then rejects the file (fail closed).
async function unwrapC2paMarkedContent(
  inputPath: string,
  objects: Record<string, QpdfObject>,
  c2paProperties: Set<string>,
  updates: Record<string, QpdfObject>,
  streamDir: string,
  tools: { qpdf: ToolRunner; timeoutMs: number }
): Promise<string[]> {
  const units = findContentUnits(objects, c2paProperties);
  const refs = [...new Set(units.flatMap((unit) => unit.streams))].filter((ref) => objects[`obj:${ref}`]?.stream);
  if (refs.length === 0) return [];

  await fs.mkdir(streamDir, { recursive: true, mode: 0o700 });
  // Decoded data of exactly these streams, one file each (binary-safe).
  const { stdout } = await tools.qpdf(
    [
      "--warning-exit-0",
      "--json=2",
      "--json-key=qpdf",
      ...refs.map((ref) => `--json-object=${ref.split(" ")[0]}`),
      "--json-stream-data=file",
      `--json-stream-prefix=${streamDir}/s`,
      "--decode-level=generalized",
      inputPath
    ],
    { timeoutMs: tools.timeoutMs }
  );
  const decoded = (JSON.parse(stdout) as { qpdf: [unknown, Record<string, QpdfObject & { stream?: { dict: JsonDict; datafile?: string } }>] })
    .qpdf[1];

  const current = new Map<string, Uint8Array>();
  const dicts = new Map<string, JsonDict>();
  for (const ref of refs) {
    const entry = decoded[`obj:${ref}`]?.stream as { dict: JsonDict; datafile?: string } | undefined;
    // Still filtered (e.g. an unsupported filter): cannot be parsed safely.
    if (!entry?.datafile || "/Filter" in entry.dict) continue;
    current.set(ref, new Uint8Array(await fs.readFile(entry.datafile)));
    dicts.set(ref, entry.dict);
  }

  const changed = new Set<string>();
  for (const unit of units) {
    if (!unit.streams.every((ref) => current.has(ref))) continue;
    try {
      const result = unwrapMarkedContent(
        unit.streams.map((ref) => current.get(ref) as Uint8Array),
        (tag, properties) =>
          tag === "C2PA" ||
          (properties?.kind === "name" && unit.c2paPropertyNames.has(properties.value)) ||
          (properties?.kind === "dict" && /\/C2PA(?![^\s<>\[\]()/%{}])/.test(properties.raw))
      );
      if (!result) continue;
      unit.streams.forEach((ref, index) => {
        if (result[index] !== current.get(ref)) {
          current.set(ref, result[index]);
          changed.add(ref);
        }
      });
    } catch (error) {
      if (!(error instanceof ContentStreamError)) throw error;
    }
  }

  let counter = 0;
  for (const ref of changed) {
    counter += 1;
    const file = `${streamDir}/rewritten-${counter}`;
    await fs.writeFile(file, current.get(ref) as Uint8Array, { mode: 0o600 });
    const key = `obj:${ref}`;
    const baseDict = dicts.get(ref) as JsonDict;
    const dict = transform(baseDict, {
      c2paFilespecs: new Set(),
      c2paProperties,
      c2paOnlyEmbeddedFiles: new Set(),
      afArrays: new Set(),
      propertyDicts: new Set()
    }) as JsonDict;
    // Data is supplied decoded (no /Filter); the final write recompresses it.
    updates[key] = { stream: { dict, datafile: file } };
  }
  return [...changed].sort();
}

