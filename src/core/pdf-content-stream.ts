import {
  PDFArray,
  PDFName,
  PDFRawStream,
  decodePDFRawStream,
  type PDFDocument,
  type PDFPage,
} from "pdf-lib";

export interface PdfBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

type Matrix6 = [number, number, number, number, number, number];

const IDENTITY: Matrix6 = [1, 0, 0, 1, 0, 0];

function mulMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyPoint(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function pointInBox(x: number, y: number, b: PdfBox, pad = 2.5): boolean {
  return (
    x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad
  );
}

interface StreamToken {
  kind: "op" | "num" | "str" | "arr" | "other";
  raw: string;
  start: number;
  end: number;
  num?: number;
}

/**
 * Tokenizes a decoded PDF content stream while preserving exact byte offsets
 * so only matched `Tj`/`TJ`/`'`/`"` text-drawing calls are blanked out,
 * leaving every vector path, shading, image, font, and positioning op intact.
 */
function tokenizeContentStream(src: string): StreamToken[] {
  const tokens: StreamToken[] = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src[i];
    // Skip whitespace
    if (ch <= " ") {
      i++;
      continue;
    }
    // Skip comment to EOL
    if (ch === "%") {
      while (i < len && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    const start = i;
    // Literal string (...)
    if (ch === "(") {
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "(") depth++;
        else if (src[i] === ")") depth--;
        i++;
      }
      tokens.push({ kind: "str", raw: src.slice(start, i), start, end: i });
      continue;
    }
    // Hex string <...> or dict <<...>>
    if (ch === "<") {
      if (src[i + 1] === "<") {
        let depth = 1;
        i += 2;
        while (i < len && depth > 0) {
          if (src[i] === "<" && src[i + 1] === "<") {
            depth++;
            i += 2;
          } else if (src[i] === ">" && src[i + 1] === ">") {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        tokens.push({ kind: "other", raw: src.slice(start, i), start, end: i });
      } else {
        i++;
        while (i < len && src[i] !== ">") i++;
        if (i < len) i++;
        tokens.push({ kind: "str", raw: src.slice(start, i), start, end: i });
      }
      continue;
    }
    // Array [...] (used by TJ)
    if (ch === "[") {
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        if (src[i] === "(") {
          let sDepth = 1;
          i++;
          while (i < len && sDepth > 0) {
            if (src[i] === "\\") {
              i += 2;
              continue;
            }
            if (src[i] === "(") sDepth++;
            else if (src[i] === ")") sDepth--;
            i++;
          }
          continue;
        }
        if (src[i] === "[") depth++;
        else if (src[i] === "]") depth--;
        i++;
      }
      tokens.push({ kind: "arr", raw: src.slice(start, i), start, end: i });
      continue;
    }
    // Name /Foo
    if (ch === "/") {
      i++;
      while (i < len && src[i] > " " && !"()<>[]{}/%".includes(src[i])) i++;
      tokens.push({ kind: "other", raw: src.slice(start, i), start, end: i });
      continue;
    }
    // Number or operator
    while (i < len && src[i] > " " && !"()<>[]{}/%".includes(src[i])) i++;
    const raw = src.slice(start, i);
    // Inline image BI ... ID ... EI: bail safely out of stripping this stream.
    if (raw === "BI") {
      return [];
    }
    const num = Number(raw);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw) && Number.isFinite(num)) {
      tokens.push({ kind: "num", raw, start, end: i, num });
    } else {
      tokens.push({ kind: "op", raw, start, end: i });
    }
  }
  return tokens;
}

/**
 * Removes text-drawing operators (`Tj`, `TJ`, `'`, `"`) whose transformed
 * baseline coordinates fall inside `eraseBoxes` (and outside `protectedBoxes`),
 * returning the modified stream and the set of `eraseBoxes` indices that had
 * at least one text operator stripped.
 */
export function stripTextOperatorsInBoxes(
  streamText: string,
  eraseBoxes: readonly PdfBox[],
  protectedBoxes: readonly PdfBox[],
): { text: string; strippedBoxes: Set<number>; removedOps: number } {
  const strippedBoxes = new Set<number>();
  if (!eraseBoxes.length || !streamText.includes("BT")) {
    return { text: streamText, strippedBoxes, removedOps: 0 };
  }
  const tokens = tokenizeContentStream(streamText);
  if (!tokens.length) {
    return { text: streamText, strippedBoxes, removedOps: 0 };
  }

  const ctmStack: Matrix6[] = [];
  let ctm: Matrix6 = [...IDENTITY];
  let inText = false;
  let tm: Matrix6 = [...IDENTITY];
  let tlm: Matrix6 = [...IDENTITY];
  let leading = 0;

  const operands: StreamToken[] = [];
  const cuts: Array<{ start: number; end: number; replacement: string }> = [];

  for (const tok of tokens) {
    if (tok.kind !== "op") {
      operands.push(tok);
      continue;
    }
    const op = tok.raw;
    if (op === "q") {
      ctmStack.push([...ctm]);
    } else if (op === "Q") {
      ctm = ctmStack.pop() ?? [...IDENTITY];
    } else if (op === "cm" && operands.length >= 6) {
      const m = operands.slice(-6).map((o) => o.num ?? 0) as Matrix6;
      ctm = mulMatrix(ctm, m);
    } else if (op === "BT") {
      inText = true;
      tm = [...IDENTITY];
      tlm = [...IDENTITY];
    } else if (op === "ET") {
      inText = false;
    } else if (inText && op === "Tm" && operands.length >= 6) {
      const m = operands.slice(-6).map((o) => o.num ?? 0) as Matrix6;
      tm = [...m];
      tlm = [...m];
    } else if (inText && (op === "Td" || op === "TD") && operands.length >= 2) {
      const tx = operands[operands.length - 2].num ?? 0;
      const ty = operands[operands.length - 1].num ?? 0;
      if (op === "TD") {
        leading = -ty;
      }
      tlm = mulMatrix(tlm, [1, 0, 0, 1, tx, ty]);
      tm = [...tlm];
    } else if (inText && op === "TL" && operands.length >= 1) {
      leading = operands[operands.length - 1].num ?? 0;
    } else if (inText && op === "T*") {
      tlm = mulMatrix(tlm, [1, 0, 0, 1, 0, -leading]);
      tm = [...tlm];
    } else if (
      inText &&
      (op === "Tj" || op === "TJ" || op === "'" || op === '"') &&
      operands.length >= 1
    ) {
      if (op === "'" || op === '"') {
        tlm = mulMatrix(tlm, [1, 0, 0, 1, 0, -leading]);
        tm = [...tlm];
      }
      const combined = mulMatrix(ctm, tm);
      const [px, py] = applyPoint(combined, 0, 0);
      const inProtected = protectedBoxes.some((pb) =>
        pointInBox(px, py, pb, 1.5),
      );
      if (!inProtected) {
        let hitIdx = -1;
        for (let bIdx = 0; bIdx < eraseBoxes.length; bIdx++) {
          if (pointInBox(px, py, eraseBoxes[bIdx], 2.5)) {
            hitIdx = bIdx;
            break;
          }
        }
        if (hitIdx >= 0) {
          strippedBoxes.add(hitIdx);
          const firstOpArg = operands[0];
          // For `'` and `"` keep the line-advance `T*` so subsequent text
          // outside the erased box stays at its exact baseline.
          const replacement = op === "'" || op === '"' ? " T* " : " ";
          cuts.push({
            start: firstOpArg.start,
            end: tok.end,
            replacement,
          });
        }
      }
    }
    operands.length = 0;
  }

  if (!cuts.length) {
    return { text: streamText, strippedBoxes, removedOps: 0 };
  }
  let out = "";
  let pos = 0;
  for (const cut of cuts) {
    if (cut.start < pos) continue;
    out += streamText.slice(pos, cut.start) + cut.replacement;
    pos = cut.end;
  }
  out += streamText.slice(pos);
  return { text: out, strippedBoxes, removedOps: cuts.length };
}

function bytesToLatin1(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function latin1ToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}

/**
 * Strips translated-paragraph source text directly from a `PDFPage`'s content
 * stream(s), preserving all underlying backgrounds, shaded boxes, vector rules,
 * equations, and figures without drawing opaque white cover rectangles.
 *
 * Returns the set of `eraseBoxes` indices cleanly stripped from the stream;
 * callers should fall back to drawing a cover rectangle only for any box index
 * NOT present in the returned set (e.g. text inside nested Form XObjects).
 */
export function stripTranslatedTextFromPageStream(
  doc: PDFDocument,
  page: PDFPage,
  eraseBoxes: readonly PdfBox[],
  protectedBoxes: readonly PdfBox[],
): Set<number> {
  const stripped = new Set<number>();
  if (!eraseBoxes.length) {
    return stripped;
  }
  try {
    const contents = page.node.Contents();
    if (!contents) {
      return stripped;
    }
    const streams: Array<{
      stream: PDFRawStream;
      replace: (newRef: ReturnType<PDFDocument["context"]["register"]>) => void;
    }> = [];

    if (contents instanceof PDFRawStream) {
      streams.push({
        stream: contents,
        replace: (ref) => page.node.set(PDFName.of("Contents"), ref),
      });
    } else if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const obj = contents.lookup(i);
        if (obj instanceof PDFRawStream) {
          const idx = i;
          streams.push({
            stream: obj,
            replace: (ref) => contents.set(idx, ref),
          });
        }
      }
    }

    for (const entry of streams) {
      const decoded = decodePDFRawStream(entry.stream).decode();
      const text = bytesToLatin1(decoded);
      const res = stripTextOperatorsInBoxes(text, eraseBoxes, protectedBoxes);
      if (res.removedOps > 0) {
        const newStream = doc.context.flateStream(latin1ToBytes(res.text));
        const newRef = doc.context.register(newStream);
        entry.replace(newRef);
        for (const idx of res.strippedBoxes) {
          stripped.add(idx);
        }
      }
    }
  } catch {
    // Graceful fallback: caller draws cover rectangles for any unstripped boxes.
  }
  return stripped;
}
