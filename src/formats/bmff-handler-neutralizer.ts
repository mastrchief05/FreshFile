// Neutralizes ISO-BMFF / QuickTime handler names ('hdlr' box "name" field).
//
// The handler name is free text chosen by the muxer or encoder ("cavif -
// https://github.com/link-u/cavif", "Lavf...", "Core Media Video"), i.e. an
// encoder fingerprint. ExifTool cannot write it, and players never use it, so
// it is blanked in place: every byte of the name is set to 0. The box keeps its
// size, so no other offset in the file moves and the media data is untouched.
//
// Pure TypeScript over Uint8Array; the Node wrapper lives in the cleaners.

const CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "udta", "dinf", "edts", "mvex", "moof", "traf", "mfra",
  "meco", "iprp", "ipco", "grpl", "sinf", "schi", "tref", "wave", "clip", "matt"
]);
const MAX_DEPTH = 16;

function u32(b: Uint8Array, o: number) {
  return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
}

function type(b: Uint8Array, o: number) {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

export function isIsoBmff(bytes: Uint8Array) {
  if (bytes.length < 12) return false;
  const first = type(bytes, 4);
  return first === "ftyp" || first === "moov" || first === "mdat" || first === "wide" || first === "free";
}

// Blanks handler names in place. Returns how many non-empty names were cleared.
export function neutralizeHandlerNames(bytes: Uint8Array): number {
  let cleared = 0;
  const walk = (start: number, end: number, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let offset = start;
    while (offset + 8 <= end) {
      let size = u32(bytes, offset);
      const boxType = type(bytes, offset + 4);
      let header = 8;
      if (size === 1) {
        if (offset + 16 > end) return;
        size = u32(bytes, offset + 8) * 0x100000000 + u32(bytes, offset + 12);
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || offset + size > end) return;
      const body = offset + header;
      const boxEnd = offset + size;
      if (boxType === "hdlr") {
        // version/flags(4) pre_defined|component type(4) handler_type(4) reserved(12) name...
        const nameStart = body + 24;
        let hadName = false;
        for (let i = nameStart; i < boxEnd; i += 1) {
          if (bytes[i] !== 0) hadName = true;
          bytes[i] = 0;
        }
        if (hadName) cleared += 1;
      } else if (CONTAINERS.has(boxType)) {
        walk(body, boxEnd, depth + 1);
      } else if (boxType === "meta") {
        // ISO 'meta' is a full box; QuickTime 'meta' may omit version/flags.
        const childStart = type(bytes, body + 4) === "hdlr" ? body : body + 4;
        walk(childStart, boxEnd, depth + 1);
      }
      offset = boxEnd;
    }
  };
  walk(0, bytes.length, 0);
  return cleared;
}
