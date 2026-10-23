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
  /**
   * Re-checked against the live web endpoint (`www2.deepl.com/jsonrpc`): plain
   * "ZH" is the only accepted Chinese code - "ZH-HANS" and "ZH-HANT" both come
   * back as HTTP 400 "Invalid target_lang" - and "ZH" answers in Simplified
   * Chinese. So this umbrella code is not the reason a translation ever comes
   * back Traditional, and switching it to a variant code only breaks the source.
   * The remaining languages use their upper-case base code ("AUTO" for
   * auto-detect).
   */
  if (CHINESE_SIMPLIFIED.includes(code) || CHINESE_TRADITIONAL.includes(code)) {
    return "ZH";
  }
  return base(code).toUpperCase();
}

function base(code: string): string {
  return (code || "").split("-")[0];
}
