/**
 * Lightweight, zero-dependency sentence segmentation, cross-lingual sentence
 * index mapping, and DOM `Range.getClientRects()` exact text highlighter.
 */

export interface TextSpan {
  text: string;
  start: number;
  end: number;
}

const ABBREV_END =
  /\b(?:Fig|Figs|Eq|Eqs|Tab|Sec|Ref|Refs|No|Vol|al|etc|e\.g|i\.e|vs|Dr|Prof|Mr|Mrs|Ms|St|cf|approx|resp)\.\s*$/i;

/** Splits an English academic paragraph into sentences while respecting abbreviations. */
export function splitEnglishSentences(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const len = text.length;
  let start = 0;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (ch !== "." && ch !== "!" && ch !== "?") {
      continue;
    }
    // Skip decimals like 0.5 or 1.4
    if (
      ch === "." &&
      i > 0 &&
      i + 1 < len &&
      /\d/.test(text[i - 1]) &&
      /\d/.test(text[i + 1])
    ) {
      continue;
    }
    // Advance past closing quotes/parens or superscript citation markers `[^42]`
    let end = i + 1;
    while (end < len && /[)"'”’\]\d]/.test(text[end])) {
      end++;
    }
    if (text.slice(end).startsWith("[^")) {
      const close = text.indexOf("]", end);
      if (close > end && close - end <= 16) {
        end = close + 1;
      }
    }
    // Must be at end of text or followed by whitespace + sentence start
    if (end < len && !/\s/.test(text[end])) {
      continue;
    }
    const candidate = text.slice(start, end);
    if (ch === "." && ABBREV_END.test(candidate)) {
      continue;
    }
    if (candidate.trim().length >= 4) {
      spans.push({ text: candidate.trim(), start, end });
      while (end < len && /\s/.test(text[end])) end++;
      start = end;
      i = end - 1;
    }
  }
  if (start < len && text.slice(start).trim()) {
    spans.push({ text: text.slice(start).trim(), start, end: len });
  }
  return spans.length ? spans : [{ text: text.trim(), start: 0, end: len }];
}

/** Splits a Chinese academic paragraph into sentences. */
export function splitChineseSentences(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const len = text.length;
  let start = 0;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (ch !== "。" && ch !== "！" && ch !== "？") {
      continue;
    }
    let end = i + 1;
    while (end < len && /[）”’"'\]\d]/.test(text[end])) {
      end++;
    }
    if (text.slice(end).startsWith("[^")) {
      const close = text.indexOf("]", end);
      if (close > end && close - end <= 16) {
        end = close + 1;
      }
    }
    const candidate = text.slice(start, end).trim();
    if (candidate.length >= 2) {
      spans.push({ text: candidate, start, end });
      while (end < len && /\s/.test(text[end])) end++;
      start = end;
      i = end - 1;
    }
  }
  if (start < len && text.slice(start).trim()) {
    spans.push({ text: text.slice(start).trim(), start, end: len });
  }
  return spans.length ? spans : [{ text: text.trim(), start: 0, end: len }];
}

export interface SelectionOffsetRange {
  start: number;
  end: number;
  total?: number;
}

export interface ClientBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Computes the compacted `[start, end]` character offsets and full `total`
 * compacted length of `container` for a DOM `Range`, skipping `.katex-mathml`
 * subtrees and whitespace so it aligns with `compactForMatch`.
 *
 * Handles both `Text` and `Element` range endpoints and always walks the full
 * container so `total` reflects the entire paragraph rather than stopping at
 * `end`.
 */
export function getDomSelectionOffsets(
  container: Element,
  range: Range,
): SelectionOffsetRange | null {
  let count = 0;
  let start = -1;
  let end = -1;
  const startNode = range.startContainer;
  const endNode = range.endContainer;

  const walk = (node: Node): void => {
    if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
      const el = node as Element;
      if (el.classList?.contains("katex-mathml")) {
        return;
      }
      const isStartEl = node === startNode;
      const isEndEl = node === endNode;
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        if (isStartEl && i === range.startOffset && start < 0) {
          start = count;
        }
        if (isEndEl && i === range.endOffset && end < 0) {
          end = count;
        }
        walk(children[i]);
      }
      if (isStartEl && start < 0) {
        start = count;
      }
      if (isEndEl && end < 0) {
        end = count;
      }
      return;
    }

    if (node.nodeType === 3 /* Node.TEXT_NODE */) {
      const val = node.nodeValue ?? "";
      const isStart = node === startNode;
      const isEnd = node === endNode;
      for (let i = 0; i < val.length; i++) {
        if (isStart && i >= range.startOffset && start < 0) {
          start = count;
        }
        if (isEnd && i >= range.endOffset && end < 0) {
          end = count;
        }
        const ch = val[i];
        if (!/[\s\u00a0\u200b\u00ad]/.test(ch)) {
          count++;
        }
      }
      if (isStart && start < 0) {
        start = count;
      }
      if (isEnd && end < 0) {
        end = count;
      }
    }
  };

  walk(container);
  if (start < 0 || end < 0 || end < start) {
    return null;
  }
  return { start, end, total: Math.max(count, end, 1) };
}

/**
 * Merges raw `Range.getClientRects()` boxes into one smooth, non-overlapping
 * horizontal highlight bar per visual line, bridging small inline-formula gaps
 * so semi-transparent highlights never double-stack or break at formulas.
 */
export function mergeLineRects(
  rects: readonly DOMRect[],
): Array<{ left: number; top: number; width: number; height: number }> {
  const valid = rects
    .filter((r) => r.width > 1 && r.height > 1)
    .map((r) => ({
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      height: r.height,
    }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  if (!valid.length) {
    return [];
  }

  // Group onto visual lines by vertical center proximity or vertical overlap
  // so superscripts/subscripts stay on their parent line instead of splitting.
  const lines: Array<typeof valid> = [];
  for (const r of valid) {
    const rMid = (r.top + r.bottom) * 0.5;
    let placed = false;
    for (const line of lines) {
      const ref = line[0];
      const refMid = (ref.top + ref.bottom) * 0.5;
      const tol = Math.max(4, Math.max(r.height, ref.height) * 0.6);
      const overlapY =
        Math.min(r.bottom, ref.bottom) - Math.max(r.top, ref.top);
      if (Math.abs(rMid - refMid) <= tol || overlapY > 0) {
        line.push(r);
        placed = true;
        break;
      }
    }
    if (!placed) {
      lines.push([r]);
    }
  }

  // Within each line, sort left-to-right and merge overlapping or close boxes.
  const merged: Array<{
    left: number;
    top: number;
    width: number;
    height: number;
  }> = [];
  for (const line of lines) {
    line.sort((a, b) => a.left - b.left);
    let cur = { ...line[0] };
    for (let i = 1; i < line.length; i++) {
      const nxt = line[i];
      const gap = nxt.left - cur.right;
      const maxGap = Math.max(12, Math.max(cur.height, nxt.height) * 1.4);
      if (gap <= maxGap) {
        cur.right = Math.max(cur.right, nxt.right);
        cur.top = Math.min(cur.top, nxt.top);
        cur.bottom = Math.max(cur.bottom, nxt.bottom);
        cur.height = cur.bottom - cur.top;
      } else {
        merged.push({
          left: cur.left,
          top: cur.top,
          width: cur.right - cur.left,
          height: cur.bottom - cur.top,
        });
        cur = { ...nxt };
      }
    }
    merged.push({
      left: cur.left,
      top: cur.top,
      width: cur.right - cur.left,
      height: cur.bottom - cur.top,
    });
  }
  return merged;
}

/**
 * Given a selected substring inside `fromSentences`, maps the covered sentence
 * range `[startIdx, endIdx]` onto the corresponding sentence(s) in `toSentences`.
 * When `offsets` (from `getDomSelectionOffsets`) is provided, uses the exact
 * position inside the paragraph so repeated words like "智能体" or "the"
 * map to the exact sentence the user selected.
 * When `approxRatio` (0..1) is provided without DOM offsets (e.g. Left->Right
 * selection), disambiguates repeated words by choosing the occurrence nearest
 * to `approxRatio * normFull.length`.
 */
export function mapSelectedSentences(
  selectedText: string,
  fromSentences: readonly TextSpan[],
  toSentences: readonly TextSpan[],
  offsets?: SelectionOffsetRange | null,
  approxRatio?: number,
): TextSpan[] {
  if (!fromSentences.length || !toSentences.length) {
    return [];
  }
  const normSel = compactForMatch(selectedText);
  if (normSel.length < 2) {
    return [];
  }
  const fullFrom = fromSentences.map((s) => s.text).join(" ");
  const normFull = compactForMatch(fullFrom);

  const findNearestOccurrence = (targetPos: number): number => {
    let bestPos = -1;
    let bestDist = Infinity;
    let searchFrom = 0;
    while (searchFrom <= normFull.length - normSel.length) {
      const idx = normFull.indexOf(normSel, searchFrom);
      if (idx < 0) break;
      const dist = Math.abs(idx - targetPos);
      if (dist < bestDist) {
        bestDist = dist;
        bestPos = idx;
      }
      searchFrom = idx + 1;
    }
    return bestPos;
  };

  let hitPos = -1;
  let hitEnd = -1;
  let exactHit = false;
  if (offsets && offsets.end > offsets.start && normFull.length > 0) {
    // Scale DOM offset range into `normFull` space using total paragraph length
    // so KaTeX HTML vs raw LaTeX length differences never drift across sentences.
    const domTotal = Math.max(offsets.total ?? offsets.end, offsets.end, 1);
    if (offsets.total && offsets.total > 0) {
      hitPos = Math.floor((offsets.start / domTotal) * normFull.length);
      hitEnd = Math.ceil((offsets.end / domTotal) * normFull.length);
    } else if (offsets.start <= normFull.length) {
      hitPos = offsets.start;
      hitEnd = Math.min(normFull.length, offsets.end);
    } else {
      hitPos = Math.floor((offsets.start / domTotal) * normFull.length);
      hitEnd = Math.ceil((offsets.end / domTotal) * normFull.length);
    }
    // Refine exact occurrence nearest to `hitPos` when `normSel` appears in normFull.
    const bestPos = findNearestOccurrence(hitPos);
    if (bestPos >= 0) {
      hitPos = bestPos;
      hitEnd = bestPos + normSel.length;
      exactHit = true;
    } else if (normSel.length >= 12) {
      // If a long selection spans an inline formula with slight formatting diff,
      // anchor head & tail fragments near the scaled DOM offset range.
      const anchorLen = Math.min(12, Math.floor(normSel.length * 0.4));
      const head = normSel.slice(0, anchorLen);
      const tail = normSel.slice(normSel.length - anchorLen);
      let bestHead = -1;
      let bestHeadDist = Infinity;
      let sFrom = 0;
      while (sFrom <= normFull.length - head.length) {
        const idx = normFull.indexOf(head, sFrom);
        if (idx < 0) break;
        const d = Math.abs(idx - hitPos);
        if (d < bestHeadDist) {
          bestHeadDist = d;
          bestHead = idx;
        }
        sFrom = idx + 1;
      }
      if (bestHead >= 0) {
        const tIdx = normFull.indexOf(tail, bestHead);
        if (tIdx >= bestHead && tIdx - bestHead <= normSel.length * 1.6 + 32) {
          hitPos = bestHead;
          hitEnd = tIdx + tail.length;
          exactHit = true;
        }
      }
    }
  } else if (
    typeof approxRatio === "number" &&
    Number.isFinite(approxRatio) &&
    normFull.length > 0
  ) {
    const clampedRatio = Math.max(0, Math.min(1, approxRatio));
    const bestPos = findNearestOccurrence(
      Math.floor(clampedRatio * normFull.length),
    );
    if (bestPos >= 0) {
      hitPos = bestPos;
      hitEnd = bestPos + normSel.length;
      exactHit = true;
    }
  } else {
    hitPos = normFull.indexOf(normSel);
    if (hitPos >= 0) {
      hitEnd = hitPos + normSel.length;
      exactHit = true;
    }
  }

  let startIdx = -1;
  let endIdx = -1;
  if (hitPos >= 0 && hitEnd > hitPos) {
    const hitSpan = hitEnd - hitPos;
    // When using approximate scaled offsets (not an exact substring hit),
    // ignore tiny edge grazes (<15% of the selection) so a single selected
    // sentence never bleeds into the previous or next sentence.
    const minOverlap = exactHit
      ? 1
      : Math.min(8, Math.max(2, Math.floor(hitSpan * 0.15)));
    let cursor = 0;
    let bestFallbackIdx = -1;
    let bestFallbackOverlap = 0;
    for (let i = 0; i < fromSentences.length; i++) {
      const sLen = compactForMatch(fromSentences[i].text).length;
      const sStart = cursor;
      const sEnd = cursor + sLen;
      const overlap = Math.min(sEnd, hitEnd) - Math.max(sStart, hitPos);
      if (overlap > bestFallbackOverlap) {
        bestFallbackOverlap = overlap;
        bestFallbackIdx = i;
      }
      if (overlap >= minOverlap) {
        if (startIdx < 0) startIdx = i;
        endIdx = i;
      }
      cursor = sEnd;
    }
    if (startIdx < 0 && bestFallbackIdx >= 0) {
      startIdx = bestFallbackIdx;
      endIdx = bestFallbackIdx;
    }
  } else {
    // Fallback: match by overlapping significant fragments
    const probe = normSel.slice(0, Math.min(18, normSel.length));
    const tailProbe = normSel.slice(Math.max(0, normSel.length - 18));
    for (let i = 0; i < fromSentences.length; i++) {
      const ns = compactForMatch(fromSentences[i].text);
      if (
        ns.includes(probe) ||
        (probe.length >= 6 && normSel.includes(ns.slice(0, 12)))
      ) {
        if (startIdx < 0) startIdx = i;
        endIdx = i;
      }
      if (tailProbe.length >= 4 && ns.includes(tailProbe)) {
        if (startIdx < 0) startIdx = i;
        endIdx = i;
      }
    }
  }

  if (startIdx < 0 || endIdx < 0) {
    return [];
  }

  if (fromSentences.length === toSentences.length) {
    return toSentences.slice(startIdx, endIdx + 1);
  }
  const ratioStart = startIdx / fromSentences.length;
  const ratioEnd = (endIdx + 1) / fromSentences.length;
  const targetStart = Math.max(
    0,
    Math.min(
      toSentences.length - 1,
      Math.floor(ratioStart * toSentences.length),
    ),
  );
  const targetEnd = Math.max(
    targetStart,
    Math.min(
      toSentences.length - 1,
      Math.ceil(ratioEnd * toSentences.length) - 1,
    ),
  );
  return toSentences.slice(targetStart, targetEnd + 1);
}

const LIGATURE_MAP: Record<string, string> = {
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
};

/** Normalizes a single DOM character for matching (expands ligatures, normalizes quotes/dashes). */
function normalizeDomChar(ch: string): string {
  if (/[\s\u00a0\u200b\u00ad^_{}$\-‐‑‒–—−]/.test(ch)) {
    return "";
  }
  const lig = LIGATURE_MAP[ch];
  if (lig) {
    return lig;
  }
  if (ch === "\u201c" || ch === "\u201d") return '"';
  if (ch === "\u2018" || ch === "\u2019") return "'";
  return ch.toLowerCase();
}

/**
 * Strips whitespace, citation markers, LaTeX formatting commands/scripts,
 * hyphens, and normalizes PDF ligatures and smart quotes so raw LaTeX text,
 * KaTeX DOM text, and pdf.js `.textLayer` text compare identically.
 */
export function compactForMatch(text: string): string {
  const stripped = text
    // Unwrap superscript citation markers `[^47]` -> `47` so they match
    // rendered `<sup class="dsat-ws-cite">47</sup>` DOM text and pdf.js text.
    .replace(/\[\^([\d,\-\u2013\u2014\s]+)\]/g, "$1")
    // Strip LaTeX formatting commands while keeping their braced content, e.g. \text{self} -> self
    .replace(
      /\\(?:text|mathrm|mathbf|boldsymbol|mathcal|mathbb|mathit|mathsf|mathtt|operatorname|hat|tilde|bar|vec|dot|ddot|overline|underline)\s*\{([^}]*)\}/g,
      "$1",
    )
    // Strip sizing / spacing / delimiter LaTeX commands
    .replace(
      /\\(?:left|right|bigl?|bigr?|Bigl?|Bigr?|biggl?|biggr?|quad|qquad|cdot|times|[,;:!])/g,
      "",
    )
    .replace(/\$+/g, "");

  let out = "";
  for (let i = 0; i < stripped.length; i++) {
    out += normalizeDomChar(stripped[i]);
  }
  return out;
}

/**
 * Finds `needleText` inside `container`'s DOM text nodes (ignoring whitespace,
 * hyphens, `.katex-mathml` accessibility nodes, and `.annotationLayer` nodes)
 * and returns the exact client bounding rects of that substring via
 * `Range.getClientRects()`.
 *
 * When `preferredBounds` is supplied and multiple occurrences exist in
 * `container` (e.g. a full PDF page `.textLayer`), selects the occurrence
 * whose bounding box best overlaps or is closest to `preferredBounds`.
 */
export function findDomTextClientRects(
  container: Element,
  needleText: string,
  preferredBounds?: ClientBounds | null,
): DOMRect[] {
  const doc = container.ownerDocument;
  if (!doc) {
    return [];
  }
  const cleanNeedle = compactForMatch(needleText);
  if (cleanNeedle.length < 3) {
    return [];
  }

  // Collect visible text nodes along with compacted char-to-(node,offset) map.
  const chars: string[] = [];
  const nodes: Text[] = [];
  const offsets: number[] = [];

  const walker = doc.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const parent = cur.parentElement;
    if (
      parent?.closest?.(
        ".katex-mathml, .annotationLayer, .dsat-native-cross-highlight",
      )
    ) {
      continue;
    }
    const val = cur.nodeValue ?? "";
    for (let i = 0; i < val.length; i++) {
      const norm = normalizeDomChar(val[i]);
      if (!norm) {
        continue;
      }
      for (let k = 0; k < norm.length; k++) {
        chars.push(norm[k]);
        nodes.push(cur as Text);
        offsets.push(i);
      }
    }
  }
  if (!chars.length) {
    return [];
  }
  const haystack = chars.join("");

  const candidates: Array<[number, number]> = [];
  let searchFrom = 0;
  while (searchFrom <= haystack.length - cleanNeedle.length) {
    const idx = haystack.indexOf(cleanNeedle, searchFrom);
    if (idx < 0) break;
    candidates.push([idx, idx + cleanNeedle.length]);
    searchFrom = idx + Math.max(1, Math.floor(cleanNeedle.length * 0.5));
  }

  // If math/symbols differ slightly between extracted text and DOM text,
  // anchor on head & tail substrings (trying a few offsets in case the sentence
  // starts or ends with a symbol like `\alpha` vs `α`).
  if (!candidates.length && cleanNeedle.length >= 12) {
    const anchorLen = Math.min(16, Math.floor(cleanNeedle.length * 0.4));
    const headOffsets = [0, 8, 16].filter(
      (off) => off + anchorLen <= cleanNeedle.length * 0.5,
    );
    const tailOffsets = [0, 8, 16].filter(
      (off) => off + anchorLen <= cleanNeedle.length * 0.5,
    );
    outer: for (const hOff of headOffsets) {
      const head = cleanNeedle.slice(hOff, hOff + anchorLen);
      let hSearch = 0;
      while (hSearch <= haystack.length - head.length) {
        const hIdx = haystack.indexOf(head, hSearch);
        if (hIdx < 0) break;
        const estStart = Math.max(0, hIdx - hOff);
        for (const tOff of tailOffsets) {
          const tailStart = cleanNeedle.length - tOff - anchorLen;
          const tail = cleanNeedle.slice(tailStart, tailStart + anchorLen);
          const tIdx = haystack.indexOf(tail, hIdx);
          if (tIdx >= hIdx && tIdx - hIdx <= cleanNeedle.length * 1.6 + 40) {
            const estEnd = Math.min(nodes.length, tIdx + anchorLen + tOff);
            if (estEnd > estStart) {
              candidates.push([estStart, estEnd]);
              if (!preferredBounds) {
                break outer;
              }
              break;
            }
          }
        }
        hSearch = hIdx + 1;
      }
      if (candidates.length) {
        break;
      }
    }
  }

  if (!candidates.length) {
    return [];
  }

  const rectsForCandidate = ([mStart, mEnd]: [number, number]): DOMRect[] => {
    if (mStart < 0 || mEnd <= mStart || mEnd > nodes.length) {
      return [];
    }
    try {
      const range = doc.createRange();
      range.setStart(nodes[mStart], offsets[mStart]);
      const lastIdx = mEnd - 1;
      range.setEnd(nodes[lastIdx], offsets[lastIdx] + 1);
      return Array.from(range.getClientRects() ?? []).filter(
        (r) => r.width > 1 && r.height > 1,
      );
    } catch {
      return [];
    }
  };

  if (candidates.length === 1 || !preferredBounds) {
    return rectsForCandidate(candidates[0]);
  }

  let bestRects: DOMRect[] = [];
  let bestScore = -Infinity;
  const prefCx = (preferredBounds.left + preferredBounds.right) * 0.5;
  const prefCy = (preferredBounds.top + preferredBounds.bottom) * 0.5;
  for (const cand of candidates) {
    const rects = rectsForCandidate(cand);
    if (!rects.length) continue;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const r of rects) {
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    const ox = Math.max(
      0,
      Math.min(right, preferredBounds.right) -
        Math.max(left, preferredBounds.left),
    );
    const oy = Math.max(
      0,
      Math.min(bottom, preferredBounds.bottom) -
        Math.max(top, preferredBounds.top),
    );
    const overlapArea = ox * oy;
    const cx = (left + right) * 0.5;
    const cy = (top + bottom) * 0.5;
    const dist = Math.hypot(cx - prefCx, cy - prefCy);
    const score = overlapArea > 0 ? 1e6 + overlapArea - dist : -dist;
    if (score > bestScore) {
      bestScore = score;
      bestRects = rects;
    }
  }
  return bestRects;
}
