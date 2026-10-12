/**
 * Text splitting for machine-translation services.
 *
 * Free MT endpoints impose very different limits: MyMemory refuses anything
 * past a few hundred characters, while LibreTranslate happily takes a whole
 * paragraph. Splitting on sentence boundaries keeps each request inside the
 * limit without cutting a sentence in half (which produces visibly broken
 * translations at the seam).
 */

/**
 * Splits `text` into chunks no longer than `maxChars`, preferring sentence
 * boundaries. A single sentence longer than the limit is hard-split, because
 * there is no shorter unit to use.
 */
export function splitIntoChunks(text: string, maxChars: number): string[] {
  const limit = Math.max(50, Math.floor(maxChars));
  const sentences = splitSentences(text);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current) {
      chunks.push(current);
      current = "";
    }
  };

  for (const sentence of sentences) {
    if (sentence.length > limit) {
      flush();
      for (const piece of hardSplit(sentence, limit)) {
        chunks.push(piece);
      }
      continue;
    }
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= limit) {
      current += ` ${sentence}`;
    } else {
      flush();
      current = sentence;
    }
  }
  flush();

  return chunks.length ? chunks : [text];
}

/** Re-joins translated chunks with the separator that split them apart. */
export function joinChunks(parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" ");
}

/**
 * Splits on sentence-ending punctuation followed by whitespace.
 *
 * The lookbehind is supported by the Firefox 115 engine this plugin targets.
 * Whitespace between sentences is consumed by the split and re-created by
 * `joinChunks`, so a small amount of normalisation is acceptable here.
 */
function splitSentences(text: string): string[] {
  const parts = text
    .split(/(?<=[.!?。！？])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length ? parts : [text.trim()];
}

function hardSplit(text: string, limit: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += limit) {
    out.push(text.slice(i, i + limit));
  }
  return out.length ? out : [text];
}
