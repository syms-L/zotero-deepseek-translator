/**
 * Per-service language code mapping.
 *
 * The plugin speaks BCP-47-ish codes ("zh-CN", "en", "auto"); each service
 * wants its own dialect. Keeping the mapping in one place makes it obvious what
 * a new backend has to provide.
 */

const CHINESE_SIMPLIFIED = ["zh", "zh-CN", "zh-SG", "zh-Hans"];
const CHINESE_TRADITIONAL = ["zh-TW", "zh-HK", "zh-MO", "zh-Hant"];

export function googleLang(code: string): string {
  if (!code || code === "auto") {
    return "auto";
  }
  // Google accepts the region-qualified form directly ("zh-CN", "pt-BR").
  return code;
}

export function bingLang(code: string): string {
  if (CHINESE_SIMPLIFIED.includes(code)) {
    return "zh-Hans";
  }
  if (CHINESE_TRADITIONAL.includes(code)) {
    return "zh-Hant";
  }
  return base(code);
}

export function libreLang(code: string): string {
  if (CHINESE_SIMPLIFIED.includes(code) || CHINESE_TRADITIONAL.includes(code)) {
    return "zh";
  }
  return base(code);
}

export function mtranserverLang(code: string): string {
  if (CHINESE_SIMPLIFIED.includes(code)) {
    return "zh-Hans";
  }
  if (CHINESE_TRADITIONAL.includes(code)) {
    return "zh-Hant";
  }
  return base(code);
}

export function deeplLang(code: string): string {
  // Verified against the live endpoint: DeepL's web front end wants plain "ZH"
  // for Chinese and rejects the API-style "ZH-HANS"/"ZH-HANT". The remaining
  // languages use their upper-case base code (and "AUTO" for auto-detect).
  if (CHINESE_SIMPLIFIED.includes(code) || CHINESE_TRADITIONAL.includes(code)) {
    return "ZH";
  }
  return base(code).toUpperCase();
}

function base(code: string): string {
  return (code || "").split("-")[0];
}
