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
}

/**
 * Computes the compacted `[start, end]` character offsets of a DOM `Range`
 * inside `container`, skipping `.katex-mathml` nodes and whitespace so it
 * aligns with `compactForMatch`.
 */
export function getDomSelectionOffsets(
  container: Element,
  range: Range,
): SelectionOffsetRange | null {
  const doc = container.ownerDocument;
  if (!doc) {
    return null;
  }
  const walker = doc.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
  let cur: Node | null;
  let count = 0;
  let start = -1;
  let end = -1;
  const startNode = range.startContainer;
  const endNode = range.endContainer;

  while ((cur = walker.nextNode())) {
    const parent = cur.parentElement;
    if (parent?.closest?.(".katex-mathml")) {
      continue;
    }
    const val = cur.nodeValue ?? "";
    const isStart = cur === startNode;
    const isEnd = cur === endNode;
    for (let i = 0; i < val.length; i++) {
      if (isStart && i >= range.startOffset && start < 0) {
        start = count;
      }
      if (isEnd && i >= range.endOffset && end < 0) {
        end = count;
      }
      const ch = val[i];
      if (!/[\s\u00a0\u200b]/.test(ch)) {
        count++;
      }
    }
    if (isStart && start < 0) {
      start = count;
    }
    if (isEnd && end < 0) {
      end = count;
    }
    if (start >= 0 && end >= 0) {
      break;
    }
  }
  if (start < 0 || end < 0 || end < start) {
    return null;
  }
  return { start, end };
}

/**
 * Given a selected substring inside `fromSentences`, maps the covered sentence
 * range `[startIdx, endIdx]` onto the corresponding sentence(s) in `toSentences`.
 * When `offsets` (from `getDomSelectionOffsets`) is provided, uses the exact
 * position inside the paragraph so repeated words like "智能体" or "the"
 * map to the exact sentence the user selected.
 */
export function mapSelectedSentences(
  selectedText: string,
  fromSentences: readonly TextSpan[],
  toSentences: readonly TextSpan[],
  offsets?: SelectionOffsetRange | null,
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

  let hitPos = -1;
  let hitEnd = -1;
  if (offsets && offsets.end > offsets.start && normFull.length > 0) {
    // Clamp DOM offset range into `normFull` space (small drift can happen if
    // rendered KaTeX differs slightly in character count from raw LaTeX).
    const domTotal = Math.max(offsets.end, 1);
    if (offsets.start <= normFull.length) {
      hitPos = offsets.start;
      hitEnd = Math.min(normFull.length, offsets.end);
    } else {
      const ratioS = offsets.start / domTotal;
      const ratioE = offsets.end / domTotal;
      hitPos = Math.floor(ratioS * normFull.length);
      hitEnd = Math.ceil(ratioE * normFull.length);
    }
    // Refine exact occurrence nearest to `hitPos` when `normSel` appears multiple times.
    let bestPos = -1;
    let bestDist = Infinity;
    let searchFrom = 0;
    while (searchFrom <= normFull.length - normSel.length) {
      const idx = normFull.indexOf(normSel, searchFrom);
      if (idx < 0) break;
      const dist = Math.abs(idx - hitPos);
      if (dist < bestDist) {
        bestDist = dist;
        bestPos = idx;
      }
      searchFrom = idx + 1;
    }
    if (bestPos >= 0) {
      hitPos = bestPos;
      hitEnd = bestPos + normSel.length;
    }
  } else {
    hitPos = normFull.indexOf(normSel);
    if (hitPos >= 0) {
      hitEnd = hitPos + normSel.length;
    }
  }

  let startIdx = -1;
  let endIdx = -1;
  if (hitPos >= 0 && hitEnd > hitPos) {
    let cursor = 0;
    for (let i = 0; i < fromSentences.length; i++) {
      const sLen = compactForMatch(fromSentences[i].text).length;
      const sStart = cursor;
      const sEnd = cursor + sLen;
      if (sEnd > hitPos && sStart < hitEnd) {
        if (startIdx < 0) startIdx = i;
        endIdx = i;
      }
      cursor = sEnd;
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

/** Strips whitespace, citation markers, and math punctuation for robust matching. */
function compactForMatch(text: string): string {
  return text
    .replace(/\[\^[\d,\-\u2013\u2014\s]+\]/g, "")
    .replace(/\$+/g, "")
    .replace(/[\s\u00a0\u200b]+/g, "")
    .toLowerCase();
}

/**
 * Finds `needleText` inside `container`'s DOM text nodes (ignoring whitespace
 * and skipped `.katex-mathml` accessibility nodes) and returns the exact
 * client bounding rects of that substring via `Range.getClientRects()`.
 */
export function findDomTextClientRects(
  container: Element,
  needleText: string,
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
    if (parent?.closest?.(".katex-mathml")) {
      continue;
    }
    const val = cur.nodeValue ?? "";
    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      if (/[\s\u00a0\u200b]/.test(ch)) {
        continue;
      }
      chars.push(ch.toLowerCase());
      nodes.push(cur as Text);
      offsets.push(i);
    }
  }
  if (!chars.length) {
    return [];
  }
  const haystack = chars.join("");

  let matchStart = haystack.indexOf(cleanNeedle);
  let matchEnd = matchStart >= 0 ? matchStart + cleanNeedle.length : -1;

  // If math/superscripts differ slightly between extracted text and DOM text,
  // anchor on the first 16 chars and last 16 chars of the sentence!
  if (matchStart < 0 && cleanNeedle.length >= 12) {
    const headLen = Math.min(16, Math.floor(cleanNeedle.length * 0.45));
    const tailLen = Math.min(16, Math.floor(cleanNeedle.length * 0.45));
    const head = cleanNeedle.slice(0, headLen);
    const tail = cleanNeedle.slice(cleanNeedle.length - tailLen);
    const hIdx = haystack.indexOf(head);
    if (hIdx >= 0) {
      const tIdx = haystack.indexOf(tail, hIdx);
      if (tIdx >= hIdx && tIdx - hIdx <= cleanNeedle.length * 1.6 + 40) {
        matchStart = hIdx;
        matchEnd = tIdx + tail.length;
      }
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart || matchEnd > nodes.length) {
    return [];
  }

  try {
    const range = doc.createRange();
    range.setStart(nodes[matchStart], offsets[matchStart]);
    const lastIdx = matchEnd - 1;
    range.setEnd(nodes[lastIdx], offsets[lastIdx] + 1);
    return Array.from(range.getClientRects() ?? []).filter(
      (r) => r.width > 1 && r.height > 1,
    );
  } catch {
    return [];
  }
}
