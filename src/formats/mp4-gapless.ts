// Gapless playback for AAC in MP4/M4A without keeping metadata.
//
// iTunes stores the encoder delay ("priming"), the end padding and the real
// sample count in the iTunSMPB freeform tag. That tag lives in the metadata
// (ilst) that `exiftool -all=` removes, so a cleaned file would start with
// ~48 ms of encoder priming and end with padding. Its content is pure playback
// data (three numbers), but ExifTool cannot write it back.
//
// Instead the same information is expressed structurally, the standard way: an
// edit list (edts/elst) on the audio track with media_time = priming and
// segment_duration = real sample count. Players and FFmpeg honour it, and it
// carries no free text.
//
// Pure TypeScript over Uint8Array. Returns null (leave the file as is) for any
// layout this module does not handle with certainty.

export type GaplessInfo = { priming: number; padding: number; length: number };

// "00000000 00000840 00000398 0000000000522828 ..." (hex). ExifTool may print
// the fields without leading zeros.
export function parseItunSmpb(value: unknown): GaplessInfo | null {
  if (typeof value !== "string") return null;
  const fields = value.trim().split(/\s+/);
  if (fields.length < 4 || !fields.every((field) => /^[0-9A-Fa-f]{1,16}$/.test(field))) return null;
  const priming = Number.parseInt(fields[1], 16);
  const padding = Number.parseInt(fields[2], 16);
  const length = Number.parseInt(fields[3], 16);
  if (!Number.isSafeInteger(length) || length <= 0 || priming < 0 || priming > 0xffffff) return null;
  return { priming, padding, length };
}

type Box = { offset: number; size: number; header: number; type: string };

function u32(b: Uint8Array, o: number) {
  return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
}
function setU32(b: Uint8Array, o: number, v: number) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}
function u64(b: Uint8Array, o: number) {
  return u32(b, o) * 0x100000000 + u32(b, o + 4);
}
function setU64(b: Uint8Array, o: number, v: number) {
  setU32(b, o, Math.floor(v / 0x100000000));
  setU32(b, o + 4, v >>> 0);
}

function children(b: Uint8Array, start: number, end: number): Box[] | null {
  const out: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = u32(b, offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return null;
      size = u64(b, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return null;
    out.push({ offset, size, header, type: String.fromCharCode(b[offset + 4], b[offset + 5], b[offset + 6], b[offset + 7]) });
    offset += size;
  }
  return offset === end ? out : null;
}

function one(boxes: Box[], type: string) {
  const found = boxes.filter((box) => box.type === type);
  return found.length === 1 ? found[0] : null;
}

// Timescale and the offset of the duration field of an mvhd/mdhd/tkhd box.
function fullBoxVersion(b: Uint8Array, box: Box) {
  return b[box.offset + box.header];
}

export function addGaplessEditList(input: Uint8Array, info: GaplessInfo): Uint8Array | null {
  const top = children(input, 0, input.length);
  if (!top) return null;
  const moov = one(top, "moov");
  if (!moov || top.some((box) => box.type === "moof")) return null; // fragmented: not handled
  const mdats = top.filter((box) => box.type === "mdat");
  const moovKids = children(input, moov.offset + moov.header, moov.offset + moov.size);
  if (!moovKids) return null;
  const mvhd = one(moovKids, "mvhd");
  const traks = moovKids.filter((box) => box.type === "trak");
  if (!mvhd || traks.length !== 1) return null;
  const trak = traks[0];
  const trakKids = children(input, trak.offset + trak.header, trak.offset + trak.size);
  if (!trakKids || trakKids.some((box) => box.type === "edts")) return null; // keep an existing edit list
  const tkhd = one(trakKids, "tkhd");
  const mdia = one(trakKids, "mdia");
  if (!tkhd || !mdia) return null;
  const mdiaKids = children(input, mdia.offset + mdia.header, mdia.offset + mdia.size);
  if (!mdiaKids) return null;
  const mdhd = one(mdiaKids, "mdhd");
  const hdlr = one(mdiaKids, "hdlr");
  if (!mdhd || !hdlr) return null;
  const handlerType = String.fromCharCode(...input.subarray(hdlr.offset + hdlr.header + 8, hdlr.offset + hdlr.header + 12));
  if (handlerType !== "soun") return null;

  const mvhdV = fullBoxVersion(input, mvhd);
  const mdhdV = fullBoxVersion(input, mdhd);
  const tkhdV = fullBoxVersion(input, tkhd);
  const mvhdBody = mvhd.offset + mvhd.header + 4;
  const mdhdBody = mdhd.offset + mdhd.header + 4;
  const tkhdBody = tkhd.offset + tkhd.header + 4;
  const movieTimescale = u32(input, mvhdBody + (mvhdV === 1 ? 16 : 8));
  const mediaTimescale = u32(input, mdhdBody + (mdhdV === 1 ? 16 : 8));
  const mediaDuration = mdhdV === 1 ? u64(input, mdhdBody + 20) : u32(input, mdhdBody + 12);
  if (!movieTimescale || !mediaTimescale) return null;
  // The edit must lie inside the media.
  if (info.priming + info.length > mediaDuration) return null;
  const segmentDuration = Math.round((info.length * movieTimescale) / mediaTimescale);
  if (segmentDuration > 0xffffffff || info.priming > 0x7fffffff) return null;

  // edts { elst v0: entry_count=1, segment_duration, media_time, rate=1.0 }
  const edts = new Uint8Array(36);
  setU32(edts, 0, 36);
  edts.set([0x65, 0x64, 0x74, 0x73], 4); // "edts"
  setU32(edts, 8, 28);
  edts.set([0x65, 0x6c, 0x73, 0x74], 12); // "elst"
  setU32(edts, 16, 0); // version 0, flags 0
  setU32(edts, 20, 1);
  setU32(edts, 24, segmentDuration);
  setU32(edts, 28, info.priming);
  setU32(edts, 32, 0x00010000);
  const grow = edts.length;

  const out = new Uint8Array(input.length + grow);
  const insertAt = tkhd.offset + tkhd.size; // edts conventionally follows tkhd
  out.set(input.subarray(0, insertAt), 0);
  out.set(edts, insertAt);
  out.set(input.subarray(insertAt), insertAt + grow);

  const bump = (box: Box) => {
    if (box.header === 16) setU64(out, box.offset + 8, box.size + grow);
    else setU32(out, box.offset, box.size + grow);
  };
  bump(moov);
  bump(trak);

  // Track and movie duration = the edit (movie timescale).
  if (tkhdV === 1) setU64(out, tkhdBody + 24, segmentDuration);
  else setU32(out, tkhdBody + 16, segmentDuration);
  if (mvhdV === 1) setU64(out, mvhdBody + 20, segmentDuration);
  else setU32(out, mvhdBody + 12, segmentDuration);

  // Bytes after the insertion point moved by `grow`: shift the chunk offsets
  // that point there (mdat after moov); offsets before it stay valid.
  if (mdats.some((mdat) => mdat.offset > insertAt)) {
    const shift = (start: number, end: number): boolean => {
      const kids = children(out, start, end);
      if (!kids) return false;
      for (const box of kids) {
        const body = box.offset + box.header;
        if (box.type === "trak" || box.type === "mdia" || box.type === "minf" || box.type === "stbl") {
          if (!shift(body, box.offset + box.size)) return false;
        } else if (box.type === "stco") {
          const count = u32(out, body + 4);
          if (body + 8 + count * 4 > box.offset + box.size) return false;
          for (let i = 0; i < count; i += 1) {
            const at = body + 8 + i * 4;
            const current = u32(out, at);
            if (current < insertAt) continue;
            const value = current + grow;
            if (value > 0xffffffff) return false;
            setU32(out, at, value);
          }
        } else if (box.type === "co64") {
          const count = u32(out, body + 4);
          if (body + 8 + count * 8 > box.offset + box.size) return false;
          for (let i = 0; i < count; i += 1) {
            const at = body + 8 + i * 8;
            const current = u64(out, at);
            if (current >= insertAt) setU64(out, at, current + grow);
          }
        }
      }
      return true;
    };
    const newMoovSize = moov.size + grow;
    if (!shift(moov.offset + moov.header, moov.offset + newMoovSize)) return null;
  }
  return out;
}
