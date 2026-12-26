import { assert } from "chai";
import { validateTranslation } from "../src/adapters/response-validation";
import { getAutoOrder } from "../src/adapters/provider-config";
import { config } from "../package.json";
import {
  cancelAllTranslations,
  cancelPrefetch,
  enqueuePageTranslation,
  isTranslating,
  queueSnapshot,
  translationQueue,
} from "../src/core/translation-service";

describe("github issue regressions (#8, #12, #16)", function () {
  afterEach(function () {
    cancelAllTranslations();
    translationQueue.cancelAll();
    translationQueue.resume();
  });

  it("#8: cancelling a queued prefetch cleans up pending/cancellations and allows re-enqueue", async function () {
    translationQueue.pause();
    const attachmentID = 999999;
    const pageIndex = 2;

    const first = enqueuePageTranslation(attachmentID, pageIndex, {
      priority: "prefetch",
    });
    assert.isTrue(isTranslating(attachmentID, pageIndex));
    assert.equal(queueSnapshot().pending, 1);

    cancelPrefetch(attachmentID);
    assert.equal(queueSnapshot().pending, 0);
    assert.isFalse(isTranslating(attachmentID, pageIndex));

    const settled = await first;
    assert.isFalse(settled.running);

    void enqueuePageTranslation(attachmentID, pageIndex, {
      priority: "user",
    }).catch(() => {});
    assert.equal(queueSnapshot().pending, 1);
  });

  it("#12: getAutoOrder never drops explicitly checked providers outside provider.auto.order", function () {
    const orderKey = `${config.prefsPrefix}.provider.auto.order`;
    const enabledKey = `${config.prefsPrefix}.provider.auto.enabled`;
    const prevOrder = Zotero.Prefs.get(orderKey, true);
    const prevEnabled = Zotero.Prefs.get(enabledKey, true);
    try {
      Zotero.Prefs.set(orderKey, "google,bing,deepseek", true);
      Zotero.Prefs.set(enabledKey, "deeplapi,baidu", true);
      assert.deepEqual(getAutoOrder(), ["deeplapi", "baidu"]);

      Zotero.Prefs.set(enabledKey, "youdao,deepseek,baidu", true);
      assert.deepEqual(getAutoOrder(), ["deepseek", "youdao", "baidu"]);
    } finally {
      if (prevOrder === undefined) Zotero.Prefs.clear(orderKey, true);
      else Zotero.Prefs.set(orderKey, prevOrder, true);
      if (prevEnabled === undefined) Zotero.Prefs.clear(enabledKey, true);
      else Zotero.Prefs.set(enabledKey, prevEnabled, true);
    }
  });

  it("#16: catches CJK repetition without spaces and allows brace-wrapped math sets", function () {
    const repeatedCjk = validateTranslation({
      sourceText: "We propose a novel deep learning method for robotic swarms.",
      targetText: "我们提出了一种基于深度学习的全新方法。".repeat(6),
      provider: "deepseek",
      providerKind: "llm",
      targetLang: "zh-CN",
    });
    assert.isFalse(repeatedCjk.valid);

    const mathSet = validateTranslation({
      sourceText: "{x \\in \\mathbb{R} : x > 0}",
      targetText: "{x \\in \\mathbb{R} \\mid x > 0}",
      provider: "deepseek",
      providerKind: "llm",
      targetLang: "zh-CN",
      allowStructured: false,
    });
    assert.isTrue(mathSet.valid);

    const leakedJson = validateTranslation({
      sourceText: "Hello world.",
      targetText: '{"translation": "你好世界。"}',
      provider: "deepseek",
      providerKind: "llm",
      targetLang: "zh-CN",
      allowStructured: false,
    });
    assert.isFalse(leakedJson.valid);
  });
});
