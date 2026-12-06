import fs from "node:fs/promises";
import { isIsoBmff, neutralizeHandlerNames } from "../formats/bmff-handler-neutralizer";
import { addGaplessEditList, type GaplessInfo } from "../formats/mp4-gapless";

function view(buffer: Buffer) {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

// Blanks ISO-BMFF/QuickTime handler names (encoder fingerprints such as
// "cavif - https://..." or "Lavf") in place. Non-BMFF files are left alone.
export async function neutralizeHandlerNamesInFile(filePath: string) {
  const bytes = view(await fs.readFile(filePath));
  if (!isIsoBmff(bytes)) return 0;
  const cleared = neutralizeHandlerNames(bytes);
  if (cleared > 0) await fs.writeFile(filePath, bytes);
  return cleared;
}

// Re-expresses the iTunSMPB gapless data as an edit list. Returns whether the
// file was changed (false: layout not handled, file untouched).
export async function addGaplessEditListToFile(filePath: string, info: GaplessInfo) {
  const updated = addGaplessEditList(view(await fs.readFile(filePath)), info);
  if (!updated) return false;
  await fs.writeFile(filePath, updated);
  return true;
}
