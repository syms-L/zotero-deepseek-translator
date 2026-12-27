import { assert } from "chai";
import { classifyBaiduError } from "../src/adapters/mt/baidu";
import { validateTranslation } from "../src/adapters/response-validation";
import {
  isPostReferenceSectionHeading,
  looksLikeReference,
  stripLatexMarkup,
} from "../src/core/text-segmenter";

describe("GitHub issues #19-#32 regressions", function () {
  it("#19 rejects DeepL deprecated-client notice in validateTranslation", function () {
    const notice =
      "You're using an older version of DeepL. To continue using the app, please update to the latest version. 您正在使用旧版本的 DeepL。";
    const verdict = validateTranslation({
      sourceText:
        "We propose a novel method for translating academic papers with complex mathematical formulas.",
      targetText: notice,
      provider: "deeplx",
      providerKind: "mt",
      targetLang: "zh-CN",
    });
    assert.isFalse(verdict.valid);
  });

  it("#23 recognizes common post-reference headings and avoids author-initial false positives", function () {
    for (const heading of [
      "Supporting Information",
      "Electronic supplementary material",
      "Funding",
      "Funding Information",
      "Conflict of Interest",
      "Declaration of Competing Interest",
      "Availability of data and materials",
      "Authors' contributions",
      "Ethics approval and consent to participate",
      "CRediT authorship contribution statement",
      "Abbreviations",
    ]) {
      assert.isTrue(
        isPostReferenceSectionHeading(heading),
        `expected post-reference heading: ${heading}`,
      );
    }

    assert.isFalse(
      looksLikeReference(
        "In 2023, Smith, J. and Lee, K. reported a 20% improvement in accuracy, and many follow-up studies confirmed the trend in clinical practice.",
      ),
    );
  });

  it("#26 validates English target responses against echo and CJK output", function () {
    const enSrc =
      "We propose a novel method for translating academic papers and evaluate our approach on several benchmark datasets.";
    assert.isFalse(
      validateTranslation({
        sourceText: enSrc,
        targetText: enSrc,
        provider: "google",
        providerKind: "mt",
        targetLang: "en-US",
      }).valid,
    );
    assert.isFalse(
      validateTranslation({
        sourceText: enSrc,
        targetText:
          "我们提出了一种用于学术论文翻译的新方法，并在多个基准数据集上评估了我们的方法。",
        provider: "bing",
        providerKind: "mt",
        targetLang: "en-US",
      }).valid,
    );
    assert.isFalse(
      validateTranslation({
        sourceText: "Deep Learning Methods",
        targetText: "PLEASE SELECT TWO DISTINCT LANGUAGES",
        provider: "mymemory",
        providerKind: "mt",
        targetLang: "en-US",
      }).valid,
    );
  });

  it("#27 classifies Baidu 52001/52002 as retryable timeout/server_error", function () {
    assert.equal(classifyBaiduError("52001"), "timeout");
    assert.equal(classifyBaiduError("52002"), "server_error");
    assert.equal(classifyBaiduError("52003"), "auth_failed");
    assert.equal(classifyBaiduError("54003"), "rate_limited");
    assert.equal(classifyBaiduError("54004"), "insufficient_balance");
  });

  it("#28 preserves complex LaTeX formulas inside stripLatexMarkup", function () {
    const input =
      "损失函数定义为 $L = \\frac{1}{N} \\sum_{i=1}^{N} \\ell(y_i, \\hat{y}_i)$，其中权重矩阵 $\\mathbf{W} \\in \\mathbb{R}^{d \\times k}$。";
    const output = stripLatexMarkup(input);
    assert.include(output, "\\frac{1}{N}");
    assert.include(output, "\\sum_{i=1}^{N}");
    assert.include(output, "\\mathbb{R}^{d \\times k}");
  });
});
