// Runs the FreshFile server pipeline (cleanFile = CLI + /api/clean) and the
// browser cleaners (freshfile/browser = website on-device path) on each fixture.
import fs from "node:fs/promises";
import path from "node:path";
const engine = process.env.FRESHFILE_DIST ?? "/workspace/c2pa-work/FreshFile/dist";
const { cleanFile, validateUploadedFile } = await import(path.join(engine, "index.js"));
const browser = await import(path.join(engine, "browser.js"));
const outDir = process.argv[2];
await fs.mkdir(path.join(outDir, "server"), { recursive: true });
await fs.mkdir(path.join(outDir, "browser"), { recursive: true });
for (const file of process.argv.slice(3)) {
  const name = path.basename(file);
  const buf = await fs.readFile(file);
  // server pipeline
  try {
    const upload = await validateUploadedFile(buf, name);
    const out = path.join(outDir, "server", name);
    const r = await cleanFile(upload, file, out);
    console.log(`server\t${name}\tOK\t${r.strategy}`);
  } catch (e) {
    console.log(`server\t${name}\tFAIL\t${e.name}:${e.category ?? ""}:${e.message}`);
  }
  // browser pipeline
  try {
    const bytes = new Uint8Array(buf);
    let res = null;
    if (browser.detectBrowserImageKind(bytes)) res = browser.cleanImageInBrowser(bytes).cleaned;
    else if (browser.detectBrowserMediaKind?.(bytes, name)) res = browser.cleanMediaInBrowser(bytes, name).bytes;
    else if (browser.detectBrowserDocumentKind?.(bytes, name)) res = browser.cleanDocumentInBrowser(bytes, name).bytes;
    if (res) { await fs.writeFile(path.join(outDir, "browser", name), res); console.log(`browser\t${name}\tOK`); }
    else console.log(`browser\t${name}\tn/a (server only)`);
  } catch (e) {
    console.log(`browser\t${name}\tFAIL\t${e.name}:${e.message} (website falls back to server)`);
  }
}
