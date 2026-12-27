import { TranslationError } from "../core/errors";
import type { TranslationSettings } from "../core/settings";
import { getApiKey, getBaseUrl, getModel } from "../storage/credential-store";
import { DeepSeekProvider } from "./deepseek-provider";
import { BingProvider } from "./mt/bing";
import { DeeplxProvider } from "./mt/deeplx";
import { GoogleProvider } from "./mt/google";
import { BaiduProvider } from "./mt/baidu";
import { CnkiProvider } from "./mt/cnki";
import { DeeplApiProvider } from "./mt/deepl-api";
import { GoogleApiProvider } from "./mt/google-api";
import { MicrosoftProvider } from "./mt/microsoft";
import { YoudaoApiProvider } from "./mt/youdao-api";
import { HaiciProvider } from "./mt/haici";
import { IcibaProvider } from "./mt/iciba";
import { HuoshanProvider } from "./mt/huoshan";
import { LingvaProvider } from "./mt/lingva";
import { LibreTranslateProvider } from "./mt/libretranslate";
import { MtranserverProvider } from "./mt/mtranserver";
import { MyMemoryProvider } from "./mt/mymemory";
import { YoudaoProvider } from "./mt/youdao";
import { getProviderEndpoints } from "./provider-config";
import type { ProviderKind, TranslationProvider } from "./translation-provider";

/**
 * The catalogue of translation backends and the one place that knows how to
 * build each of them from preferences.
 *
 * Adding a backend is a three step job: create the adapter, add a descriptor
 * here, and (optionally) add it to the automatic order in provider-config.ts.
 * Nothing else in the codebase needs to change - the translation service only
 * ever talks to a `Dispatcher`.
 */

export type ProviderId =
  | "deepseek"
  | "google"
  | "bing"
  | "lingva"
  | "youdao"
  | "huoshan"
  | "haici"
  | "cnki"
  | "iciba"
  | "deeplx"
  | "deeplapi"
  | "microsoft"
  | "googleapi"
  | "baidu"
  | "youdaoapi"
  | "mymemory"
  | "mtranserver"
  | "libretranslate";

export interface ProviderDescriptor {
  id: ProviderId;
  /** Human readable name, used in probe results and logs. */
  label: string;
  kind: ProviderKind;
  requiresSecret: boolean;
  requiresExternalConfig: boolean;
}

export const PROVIDER_DESCRIPTORS: readonly ProviderDescriptor[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "llm",
    requiresSecret: true,
    requiresExternalConfig: false,
  },
  {
    id: "google",
    label: "Google Translate",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "bing",
    label: "Bing Translator",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "lingva",
    label: "Lingva (Google backend)",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "youdao",
    label: "有道翻译",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "huoshan",
    label: "火山翻译",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "haici",
    label: "海词",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "cnki",
    label: "知网翻译",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "iciba",
    label: "金山词霸",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "deeplx",
    label: "DeepL / DeepLX",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "mymemory",
    label: "MyMemory",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: false,
  },
  {
    id: "mtranserver",
    label: "MTranServer (local)",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
  {
    id: "libretranslate",
    label: "LibreTranslate (local)",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },

  {
    id: "deeplapi",
    label: "DeepL API（需密钥）",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
  {
    id: "microsoft",
    label: "微软翻译（需密钥）",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
  {
    id: "googleapi",
    label: "Google Cloud 翻译（需密钥）",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
  {
    id: "baidu",
    label: "百度翻译（需密钥）",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
  {
    id: "youdaoapi",
    label: "有道智云（需密钥）",
    kind: "mt",
    requiresSecret: false,
    requiresExternalConfig: true,
  },
];

export function isProviderId(value: string): value is ProviderId {
  return PROVIDER_DESCRIPTORS.some((descriptor) => descriptor.id === value);
}

export function providerLabel(id: ProviderId): string {
  return (
    PROVIDER_DESCRIPTORS.find((descriptor) => descriptor.id === id)?.label ?? id
  );
}

/** Model id a backend should be called with (LLM only). */
export function providerModel(id: ProviderId): string {
  return id === "deepseek" ? getModel() : "";
}

/** Free endpoints throttle aggressively; keep a floor under the global setting. */
const FREE_MT_FLOOR_MS = 400;
/** The Chinese providers are the strictest about request rate. */
const CN_MT_FLOOR_MS = 600;

interface CachedProvider {
  /** Fingerprint of the settings the instance was built from. */
  signature: string;
  provider: TranslationProvider;
}

/**
 * One instance per backend, shared by every page.
 *
 * The rate-limiting gate lives on the instance (see `MtProvider.acquire`), and
 * the translation service builds a dispatcher per page. Without this cache three
 * concurrent pages would each pace themselves against the same free endpoint -
 * three times the request rate, and an immediate throttle. The signature makes a
 * settings or endpoint change rebuild instead of serving a stale instance.
 */
const providerCache = new Map<ProviderId, CachedProvider>();

function settingsSignature(settings: TranslationSettings): string {
  return JSON.stringify([
    settings.timeoutMs,
    settings.maxRetries,
    settings.mtChunkChars,
    settings.mtMinIntervalMs,
    settings.sourceLang,
    settings.targetLang,
    settings.thinkingEnabled,
    settings.reasoningEffort,
    getProviderEndpoints(),
  ]);
}

/**
 * Builds a backend from the current preferences.
 *
 * Throws `config_missing` when the backend cannot be used as configured (most
 * often: no DeepSeek API key). The automatic mode catches that and simply skips
 * the backend.
 */
export async function createProviderById(
  id: ProviderId,
  settings: TranslationSettings,
): Promise<TranslationProvider> {
  // The LLM backend carries a key and a model rather than a shared rate gate, so
  // it is rebuilt on every call instead of cached.
  if (id === "deepseek") {
    return buildProviderById(id, settings);
  }
  const signature = settingsSignature(settings);
  const cached = providerCache.get(id);
  if (cached && cached.signature === signature) {
    return cached.provider;
  }
  const provider = await buildProviderById(id, settings);
  providerCache.set(id, { signature, provider });
  return provider;
}

async function buildProviderById(
  id: ProviderId,
  settings: TranslationSettings,
): Promise<TranslationProvider> {
  const endpoints = getProviderEndpoints();
  const base = {
    timeoutMs: settings.timeoutMs,
    maxRetries: settings.maxRetries,
    chunkChars: settings.mtChunkChars,
    minIntervalMs: settings.mtMinIntervalMs,
    probeSourceLang: settings.sourceLang,
    probeTargetLang: settings.targetLang,
  };

  switch (id) {
    case "deepseek": {
      const apiKey = await getApiKey();
      if (!apiKey) {
        throw new TranslationError(
          "config_missing",
          "No DeepSeek API key is configured",
        );
      }
      return new DeepSeekProvider({
        baseUrl: getBaseUrl(),
        apiKey,
        timeoutMs: settings.timeoutMs,
        maxRetries: settings.maxRetries,
        thinkingEnabled: settings.thinkingEnabled,
        reasoningEffort: settings.reasoningEffort,
      });
    }
    case "google":
      return new GoogleProvider({
        ...base,
        endpoint: endpoints.google,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, FREE_MT_FLOOR_MS),
      });
    case "bing":
      return new BingProvider({
        ...base,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, FREE_MT_FLOOR_MS),
      });
    case "lingva":
      return new LingvaProvider({
        ...base,
        endpoint: endpoints.lingva,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, FREE_MT_FLOOR_MS),
      });
    case "youdao":
      return new YoudaoProvider({
        ...base,
        endpoint: endpoints.youdao,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, CN_MT_FLOOR_MS),
      });
    case "huoshan":
      return new HuoshanProvider({
        ...base,
        endpoint: endpoints.huoshan,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, CN_MT_FLOOR_MS),
      });
    case "haici":
      return new HaiciProvider({
        ...base,
        appIdEndpoint: endpoints.haiciAppId,
        translateEndpoint: endpoints.haiciTranslate,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, CN_MT_FLOOR_MS),
      });
    case "cnki":
      return new CnkiProvider({
        ...base,
        tokenEndpoint: endpoints.cnkiToken,
        translateEndpoint: endpoints.cnkiTranslate,
        chunkChars: Math.min(800, settings.mtChunkChars),
        minIntervalMs: Math.max(settings.mtMinIntervalMs, CN_MT_FLOOR_MS),
      });
    case "iciba":
      return new IcibaProvider({
        ...base,
        endpoint: endpoints.iciba,
        minIntervalMs: Math.max(settings.mtMinIntervalMs, CN_MT_FLOOR_MS),
      });
    case "deeplx":
      return new DeeplxProvider({
        ...base,
        endpoint: endpoints.deeplx,
        // DeepL throttles aggressive callers; keep a respectful floor.
        minIntervalMs: Math.max(settings.mtMinIntervalMs, 1000),
      });
    case "mymemory":
      return new MyMemoryProvider({
        ...base,
        email: endpoints.mymemoryEmail,
        // MyMemory rejects long bodies and has a tiny daily quota.
        chunkChars: Math.min(450, settings.mtChunkChars),
        minIntervalMs: 1000,
      });
    case "mtranserver":
      return new MtranserverProvider({
        ...base,
        endpoint: endpoints.mtranserver,
        minIntervalMs: 0,
      });
    case "libretranslate":
      return new LibreTranslateProvider({
        ...base,
        endpoint: endpoints.libretranslate,
        minIntervalMs: 0,
      });
    case "deeplapi":
      return new DeeplApiProvider({ ...base, endpoint: endpoints.deeplApi });
    case "microsoft":
      return new MicrosoftProvider({
        ...base,
        endpoint: endpoints.microsoft,
      });
    case "googleapi":
      return new GoogleApiProvider({ ...base, endpoint: endpoints.googleApi });
    case "baidu":
      return new BaiduProvider({ ...base, endpoint: endpoints.baidu });
    case "youdaoapi":
      return new YoudaoApiProvider({
        ...base,
        endpoint: endpoints.youdaoApi,
      });
    default: {
      const exhaustive: never = id;
      throw new TranslationError(
        "config_missing",
        `Unknown translation provider: ${String(exhaustive)}`,
      );
    }
  }
}
