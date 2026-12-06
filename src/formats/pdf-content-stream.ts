// Minimal PDF content-stream tokenizer, used to unwrap C2PA marked content.
//
// It understands every lexical construct that can hide an operator-looking
// byte sequence: literal strings (nested parentheses, escapes), hex strings,
// dictionaries, arrays, names, comments and inline images (BI ... ID <binary>
// EI). It never rewrites anything it did not fully parse.

export class ContentStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentStreamError";
  }
}

export type Operand =
  | { kind: "name"; value: string }
  | { kind: "dict"; raw: string }
  | { kind: "other" };

export type Operation = {
  operator: string;
  operands: Operand[];
  // Byte range covering the operands and the operator.
  start: number;
  end: number;
};

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

const isWhite = (c: number) => WHITESPACE.has(c);
const isRegular = (c: number) => !WHITESPACE.has(c) && !DELIMITERS.has(c);

function decodeName(raw: string) {
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function latin1(bytes: Uint8Array, start: number, end: number) {
  let out = "";
  for (let i = start; i < end; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

export function tokenizeOperations(bytes: Uint8Array): Operation[] {
  const ops: Operation[] = [];
  let operands: Operand[] = [];
  let operandStart = -1;
  let i = 0;
  const n = bytes.length;

  const skipLiteralString = (from: number) => {
    // from points at "("
    let depth = 0;
    let j = from;
    while (j < n) {
      const c = bytes[j];
      if (c === 0x5c) {
        j += 2;
        continue;
      }
      if (c === 0x28) depth += 1;
      else if (c === 0x29) {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
      j += 1;
    }
    throw new ContentStreamError("Unterminated string.");
  };

  const skipHexString = (from: number) => {
    const close = bytes.indexOf(0x3e, from + 1);
    if (close === -1) throw new ContentStreamError("Unterminated hex string.");
    return close + 1;
  };

  // Skips one object (used inside dictionaries/arrays). Returns the end index.
  const skipObject = (from: number): number => {
    let j = from;
    while (j < n && isWhite(bytes[j])) j += 1;
    if (j >= n) throw new ContentStreamError("Unexpected end of stream.");
    const c = bytes[j];
    if (c === 0x28) return skipLiteralString(j);
    if (c === 0x3c && bytes[j + 1] === 0x3c) return skipContainer(j + 2, 0x3e, true);
    if (c === 0x3c) return skipHexString(j);
    if (c === 0x5b) return skipContainer(j + 1, 0x5d, false);
    if (c === 0x2f) {
      j += 1;
      while (j < n && isRegular(bytes[j])) j += 1;
      return j;
    }
    if (c === 0x25) {
      while (j < n && bytes[j] !== 0x0a && bytes[j] !== 0x0d) j += 1;
      return j;
    }
    if (!isRegular(c)) throw new ContentStreamError("Unexpected delimiter.");
    while (j < n && isRegular(bytes[j])) j += 1;
    return j;
  };

  function skipContainer(from: number, close: number, isDict: boolean): number {
    let j = from;
    for (;;) {
      while (j < n && isWhite(bytes[j])) j += 1;
      if (j >= n) throw new ContentStreamError("Unterminated container.");
      if (isDict && bytes[j] === 0x3e && bytes[j + 1] === 0x3e) return j + 2;
      if (!isDict && bytes[j] === close) return j + 1;
      if (bytes[j] === 0x25) {
        while (j < n && bytes[j] !== 0x0a && bytes[j] !== 0x0d) j += 1;
        continue;
      }
      j = skipObject(j);
    }
  }

  const pushOperand = (start: number, operand: Operand) => {
    if (operandStart === -1) operandStart = start;
    operands.push(operand);
  };

  while (i < n) {
    const c = bytes[i];
    if (isWhite(c)) {
      i += 1;
      continue;
    }
    if (c === 0x25) {
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
      continue;
    }
    if (c === 0x28) {
      const end = skipLiteralString(i);
      pushOperand(i, { kind: "other" });
      i = end;
      continue;
    }
    if (c === 0x3c && bytes[i + 1] === 0x3c) {
      const end = skipContainer(i + 2, 0x3e, true);
      pushOperand(i, { kind: "dict", raw: latin1(bytes, i, end) });
      i = end;
      continue;
    }
    if (c === 0x3c) {
      const end = skipHexString(i);
      pushOperand(i, { kind: "other" });
      i = end;
      continue;
    }
    if (c === 0x5b) {
      const end = skipContainer(i + 1, 0x5d, false);
      pushOperand(i, { kind: "other" });
      i = end;
      continue;
    }
    if (c === 0x2f) {
      let j = i + 1;
      while (j < n && isRegular(bytes[j])) j += 1;
      pushOperand(i, { kind: "name", value: decodeName(latin1(bytes, i + 1, j)) });
      i = j;
      continue;
    }
    if (!isRegular(c)) throw new ContentStreamError("Unexpected delimiter in content stream.");
    let j = i;
    while (j < n && isRegular(bytes[j])) j += 1;
    const token = latin1(bytes, i, j);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token) || token === "true" || token === "false" || token === "null") {
      pushOperand(i, { kind: "other" });
      i = j;
      continue;
    }
    // Operator.
    const start = operandStart === -1 ? i : operandStart;
    if (token === "BI") {
      // Inline image: key/value pairs, then ID, one whitespace byte, binary
      // data, then EI (whitespace-delimited).
      let k = j;
      for (;;) {
        while (k < n && isWhite(bytes[k])) k += 1;
        if (k >= n) throw new ContentStreamError("Unterminated inline image.");
        if (bytes[k] === 0x49 && bytes[k + 1] === 0x44 && (k + 2 >= n || !isRegular(bytes[k + 2]))) break;
        k = skipObject(k);
      }
      let data = k + 3; // "ID" + single whitespace
      let end = -1;
      while (data + 1 < n) {
        if (
          bytes[data] === 0x45 &&
          bytes[data + 1] === 0x49 &&
          isWhite(bytes[data - 1]) &&
          (data + 2 >= n || isWhite(bytes[data + 2]) || DELIMITERS.has(bytes[data + 2]))
        ) {
          end = data + 2;
          break;
        }
        data += 1;
      }
      if (end === -1) throw new ContentStreamError("Inline image without EI.");
      ops.push({ operator: "BI", operands, start, end });
      i = end;
    } else {
      ops.push({ operator: token, operands, start, end: j });
      i = j;
    }
    operands = [];
    operandStart = -1;
  }
  if (operands.length > 0) throw new ContentStreamError("Trailing operands without operator.");
  return ops;
}

export type MarkedContentPredicate = (tag: string, properties: Operand | undefined) => boolean;

// Removes BMC/BDC ... EMC wrappers selected by `shouldUnwrap`, keeping every
// operator inside. Works across the content streams of one page (a marked
// sequence may start in one stream and end in the next). Returns null when
// nothing matched; throws ContentStreamError on unbalanced nesting.
export function unwrapMarkedContent(streams: Uint8Array[], shouldUnwrap: MarkedContentPredicate): Uint8Array[] | null {
  type Range = { stream: number; start: number; end: number };
  const remove: Range[] = [];
  const stack: Array<{ unwrap: boolean; range: Range }> = [];
  streams.forEach((bytes, stream) => {
    for (const op of tokenizeOperations(bytes)) {
      if (op.operator === "BMC" || op.operator === "BDC") {
        const tag = op.operands[0]?.kind === "name" ? op.operands[0].value : "";
        const properties = op.operator === "BDC" ? op.operands[1] : undefined;
        stack.push({ unwrap: shouldUnwrap(tag, properties), range: { stream, start: op.start, end: op.end } });
      } else if (op.operator === "EMC") {
        const open = stack.pop();
        if (!open) throw new ContentStreamError("EMC without matching BMC/BDC.");
        if (open.unwrap) remove.push(open.range, { stream, start: op.start, end: op.end });
      }
    }
  });
  if (stack.some((entry) => entry.unwrap)) throw new ContentStreamError("Unterminated C2PA marked content.");
  if (remove.length === 0) return null;

  return streams.map((bytes, stream) => {
    const ranges = remove.filter((range) => range.stream === stream).sort((a, b) => a.start - b.start);
    if (ranges.length === 0) return bytes;
    const parts: Uint8Array[] = [];
    let cursor = 0;
    for (const range of ranges) {
      parts.push(bytes.subarray(cursor, range.start));
      parts.push(new Uint8Array([0x20])); // keep tokens separated
      cursor = range.end;
    }
    parts.push(bytes.subarray(cursor));
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  });
}
