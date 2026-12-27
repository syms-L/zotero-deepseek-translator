/**
 * Lightweight, zero-dependency CSV glossary parser and per-paragraph matcher.
 *
 * Accepts standard `source,target` CSV (including quoted fields with commas),
 * TSV (`source\ttarget`), or `source=target` lines. Only terms that actually
 * appear in the current paragraph are injected into the LLM prompt so large
 * domain glossaries (hundreds/thousands of terms) cost near-zero extra tokens.
 */

export interface GlossaryEntry {
  source: string;
  target: string;
}

const HEADER_SOURCES = new Set(["source", "src", "term", "english", "原文"]);
const HEADER_TARGETS = new Set([
  "target",
  "tgt",
  "translation",
  "chinese",
  "译文",
]);

/** Parses one CSV line supporting double-quoted fields and escaped `""`. */
function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === "," || ch === "\t") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseGlossaryCsv(raw: string): GlossaryEntry[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const seen = new Map<string, GlossaryEntry>();
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const cols = parseCsvRow(line);
    if (cols.length < 2) {
      continue;
    }
    const source = cols[0].trim();
    const target = cols[1].trim();
    if (!source || !target) {
      continue;
    }
    // Skip standard header row on first non-empty line.
    if (
      seen.size === 0 &&
      HEADER_SOURCES.has(source.toLowerCase()) &&
      HEADER_TARGETS.has(target.toLowerCase())
    ) {
      continue;
    }
    seen.set(source.toLowerCase(), { source, target });
  }
  // Longer phrases first so multi-word domain terms match before sub-words.
  return [...seen.values()].sort((a, b) => b.source.length - a.source.length);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Returns only the glossary entries that actually occur in `text` (up to
 * `maxTerms`), keeping per-request prompt token overhead minimal.
 */
export function matchGlossaryTerms(
  text: string,
  entries: readonly GlossaryEntry[],
  maxTerms = 24,
): GlossaryEntry[] {
  if (!text || !entries.length) {
    return [];
  }
  const lower = text.toLowerCase();
  const matched: GlossaryEntry[] = [];
  for (const entry of entries) {
    if (matched.length >= maxTerms) {
      break;
    }
    const needle = entry.source.toLowerCase();
    if (!lower.includes(needle)) {
      continue;
    }
    // Enforce word boundaries for ASCII-letter terms so "cat" does not match "category".
    if (
      /^[A-Za-z0-9]/.test(entry.source) &&
      /[A-Za-z0-9]$/.test(entry.source)
    ) {
      const re = new RegExp(`\\b${escapeRegExp(entry.source)}\\b`, "i");
      if (!re.test(text)) {
        continue;
      }
    }
    matched.push(entry);
  }
  return matched;
}

export function formatGlossaryBlock(matched: readonly GlossaryEntry[]): string {
  if (!matched.length) {
    return "";
  }
  const lines = matched.map((e) => `- ${e.source} => ${e.target}`);
  return [
    "<glossary>",
    "Follow these domain term translations strictly when the terms appear:",
    ...lines,
    "</glossary>",
  ].join("\n");
}
