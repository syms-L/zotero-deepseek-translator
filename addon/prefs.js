// Default preference values for DeepSeek Academic Translator.
// Keys are automatically prefixed with the plugin prefix
// (extensions.zotero.deepseek-translator) by zotero-plugin-scaffold.
//
pref("enable", true);

// API (settings UI arrives in stage 6; the values are already read here)
pref("api.baseUrl", "https://api.deepseek.com");
pref("api.model", "deepseek-flash");
// Encrypted with Zotero.OSKeyStore when the platform keystore is available.
pref("api.key", "");

// Translation
pref("translate.provider", "deepseek");
pref("translate.targetLang", "zh-CN");
pref("translate.sourceLang", "auto");
pref("translate.systemPrompt", "");
pref("translate.translateReferences", false);
pref("translate.thinkingEnabled", false);
pref("translate.reasoningEffort", "high");
pref("translate.glossaryCsv", "");
pref("ai.autoSummary", false);

// Translation sources other than DeepSeek.
// The automatic mode probes these in order and spreads segments across the ones
// that answer; free services come first so the default order is also the
// cheapest one.
pref(
  "provider.auto.order",
  "google,bing,lingva,youdao,huoshan,haici,cnki,iciba,deeplx,mymemory,mtranserver,libretranslate,deepseek,deeplapi,microsoft,googleapi,baidu,youdaoapi",
);
pref("provider.google.endpoint", "https://translate.googleapis.com");
pref("provider.libretranslate.endpoint", "http://localhost:5000");
pref("provider.mtranserver.endpoint", "http://localhost:8989/translate");
pref("provider.deeplx.endpoint", "https://www2.deepl.com/jsonrpc");
pref("provider.mymemory.email", "");

// Credentials for the keyed backends. Declared here (with empty defaults)
// because zotero-plugin-scaffold only prefixes `preference` bindings in
// preferences.xhtml for keys listed in this file - undeclared keys would be
// written to unprefixed global prefs that the adapters never read.
pref("provider.deepl.key", "");
pref("provider.microsoft.key", "");
pref("provider.microsoft.region", "");
pref("provider.google.key", "");
pref("provider.baidu.appid", "");
pref("provider.baidu.key", "");
pref("provider.youdaoapi.appkey", "");
pref("provider.youdaoapi.secret", "");
pref("provider.lingva.endpoint", "https://lingva.ml");

// Machine translation limits (chunking + rate limiting).
pref("mt.chunkChars", 2000);
pref("mt.minIntervalMs", 200);
pref("mt.probeTimeoutMs", 8000);

// Performance
pref("perf.concurrency", 3);
pref("perf.timeoutMs", 30000);
pref("perf.maxRetries", 3);
pref("perf.segmentMaxChars", 1200);
pref("perf.contextMaxChars", 2000);

// Translation flow
pref("translate.auto", false);
pref("ui.autoTranslateResetV1", false);
pref("prefetch.enabled", true);
pref("prefetch.radius", 2);

// Cache, statistics and UI
pref("cache.enabled", true);
pref("stats.metric", "chars");
pref("stats.target", "all");
pref("ui.logLines", 5);
pref("ui.readerMode", "hybrid");
pref("ui.readerSplit", 50);
pref("reader.selectionPopup", false);
