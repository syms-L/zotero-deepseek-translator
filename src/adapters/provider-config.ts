import { config } from "../../package.json";

/**
 * Preferences that belong to a single translation backend (endpoints, an
 * optional contact email). Kept out of `core/settings.ts` because they are only
 * read while a backend is being constructed, and out of the typed preference
 * map so adding a backend does not require regenerating typings.
 */

const PREFIX = config.prefsPrefix;

function readString(key: string, fallback: string): string {
  try {
    const value = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    return typeof value === "string" ? value : fallback;
  } catch {
    return fallback;
  }
}

export interface ProviderEndpoints {
  google: string;
  lingva: string;
  youdao: string;
  huoshan: string;
  haiciAppId: string;
  haiciTranslate: string;
  cnkiToken: string;
  cnkiTranslate: string;
  iciba: string;
  deeplApi: string;
  microsoft: string;
  googleApi: string;
  baidu: string;
  youdaoApi: string;
  libretranslate: string;
  mtranserver: string;
  deeplx: string;
  mymemoryEmail: string;
}

export const DEFAULT_ENDPOINTS: ProviderEndpoints = {
  google: "https://translate.googleapis.com",
  lingva: "https://lingva.ml",
  youdao: "https://aidemo.youdao.com/trans",
  huoshan: "https://translate.volcengine.com/crx/translate/v1/",
  haiciAppId: "http://capi.dict.cn/fanyi.php",
  haiciTranslate:
    "http://api.microsofttranslator.com/V2/Ajax.svc/TranslateArray",
  cnkiToken: "https://dict.cnki.net/fyzs-front-api/getToken",
  cnkiTranslate:
    "https://dict.cnki.net/fyzs-front-api/translate/literaltranslation",
  iciba: "https://ifanyi.iciba.com/index.php",
  deeplApi: "https://api-free.deepl.com/v2/translate",
  microsoft: "https://api.cognitive.microsofttranslator.com/translate",
  googleApi: "https://translation.googleapis.com/language/translate/v2",
  baidu: "https://fanyi-api.baidu.com/api/trans/vip/translate",
  youdaoApi: "https://openapi.youdao.com/api",
  libretranslate: "http://localhost:5000",
  mtranserver: "http://localhost:8989/translate",
  deeplx: "https://www2.deepl.com/jsonrpc",
  mymemoryEmail: "",
};

export function getProviderEndpoints(): ProviderEndpoints {
  return {
    google: readString("provider.google.endpoint", DEFAULT_ENDPOINTS.google),
    lingva: readString("provider.lingva.endpoint", DEFAULT_ENDPOINTS.lingva),
    youdao: readString("provider.youdao.endpoint", DEFAULT_ENDPOINTS.youdao),
    huoshan: readString("provider.huoshan.endpoint", DEFAULT_ENDPOINTS.huoshan),
    haiciAppId: readString(
      "provider.haici.appIdEndpoint",
      DEFAULT_ENDPOINTS.haiciAppId,
    ),
    haiciTranslate: readString(
      "provider.haici.translateEndpoint",
      DEFAULT_ENDPOINTS.haiciTranslate,
    ),
    cnkiToken: readString(
      "provider.cnki.tokenEndpoint",
      DEFAULT_ENDPOINTS.cnkiToken,
    ),
    cnkiTranslate: readString(
      "provider.cnki.translateEndpoint",
      DEFAULT_ENDPOINTS.cnkiTranslate,
    ),
    iciba: readString("provider.iciba.endpoint", DEFAULT_ENDPOINTS.iciba),
    deeplApi: readString("provider.deepl.endpoint", DEFAULT_ENDPOINTS.deeplApi),
    microsoft: readString(
      "provider.microsoft.endpoint",
      DEFAULT_ENDPOINTS.microsoft,
    ),
    googleApi: readString(
      "provider.google.apiEndpoint",
      DEFAULT_ENDPOINTS.googleApi,
    ),
    baidu: readString("provider.baidu.endpoint", DEFAULT_ENDPOINTS.baidu),
    youdaoApi: readString(
      "provider.youdaoapi.endpoint",
      DEFAULT_ENDPOINTS.youdaoApi,
    ),
    libretranslate: readString(
      "provider.libretranslate.endpoint",
      DEFAULT_ENDPOINTS.libretranslate,
    ),
    mtranserver: readString(
      "provider.mtranserver.endpoint",
      DEFAULT_ENDPOINTS.mtranserver,
    ),
    deeplx: readString("provider.deeplx.endpoint", DEFAULT_ENDPOINTS.deeplx),
    mymemoryEmail: readString(
      "provider.mymemory.email",
      DEFAULT_ENDPOINTS.mymemoryEmail,
    ),
  };
}

/** Order in which the automatic mode tries backends. */
export const DEFAULT_AUTO_ORDER = [
  "google",
  "bing",
  "lingva",
  "youdao",
  "huoshan",
  "haici",
  "cnki",
  "iciba",
  "deeplx",
  "mymemory",
  "mtranserver",
  "libretranslate",
  "deepseek",
  "deeplapi",
  "microsoft",
  "googleapi",
  "baidu",
  "youdaoapi",
];

export function getAutoOrder(): string[] {
  const raw = readString("provider.auto.order", "");
  const parsed = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const order = parsed.length ? parsed : [...DEFAULT_AUTO_ORDER];
  /**
   * When the user explicitly checks sources in the settings pane
   * (`provider.auto.enabled`), honour every checked source: preserve their
   * relative order from `order` and append any checked source not listed in
   * `order` so newly checked / paid APIs are never silently dropped.
   */
  const enabled = [
    ...new Set(
      readString("provider.auto.enabled", "")
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    ),
  ];
  if (!enabled.length) {
    return order;
  }
  const enabledSet = new Set(enabled);
  const ordered = order.filter((id) => enabledSet.has(id));
  const orderedSet = new Set(ordered);
  const extras = enabled.filter((id) => !orderedSet.has(id));
  return [...ordered, ...extras];
}
