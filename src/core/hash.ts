/**
 * Cheap, synchronous content fingerprint used to detect that a text changed.
 *
 * FNV-1a (32 bit) plus the text length. This is deliberately NOT a
 * cryptographic hash and must never be used for anything security related; it
 * only has to be stable across runs and fast enough to run on every page of a
 * long paper without touching the UI thread for long.
 *
 * The translation cache in stage 4 uses a real SHA-256 key instead; the two are
 * separate on purpose, because the cache key has to include a lot more than the
 * text and is computed far less often.
 */
export function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    // Math.imul keeps the 32-bit multiply exact.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16).padStart(8, "0")}${text.length.toString(16).padStart(6, "0")}`;
}
