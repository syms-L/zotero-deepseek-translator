/**
 * Checks the response validator against the failures it exists to catch.
 *
 * Why a script and not a unit test: `npm test` runs the scaffold's harness,
 * which needs a working Zotero test runner, while the validator is pure text in
 * and a verdict out. This runs it directly, prints one line per case, and exits
 * non-zero when a case behaves differently than it should, so it can be wired
 * into CI alongside `lint:check`.
 *
 * Usage: node scripts/check-response-validation.mjs
 */
import { validateTranslation } from "../src/adapters/response-validation.ts";

/** The exact text a free endpoint returned instead of a translation. */
const SERVICE_ERROR =
  "AUTO' IS AN INVALID SOURCE LANGUAGE. EXAMPLE: LANGPAIR=EN|IT USING 2 LETTER ISO OR RFC3066 LIKE ZH-CN. ALMOST ALL LANGUAGES SUPPORTED BUT SOME MAY HAVE NO CONTENT";

const PROSE =
  "The development of complex systems ensembles that operate in uncertain environments is a central problem. Many approaches rely on self-organisation. This paper reviews them and discusses the open questions in the field.";

const CHINESE =
  "面向不确定环境下运行的复杂系统群落开发是一个核心问题。许多方法依赖自组织。本文对其进行综述并讨论了该领域的开放问题。";

const REFERENCE =
  "[1] Y. Jin, Y. Meng, Morphogenetic robotics: An emerging new field in developmental robotics, IEEE Trans. Syst. Man Cybern. C 41 (2) (2011) 145-160.";

const cases = [
  {
    name: "a free service's error sentence",
    expect: false,
    providerKind: "mt",
    input: { sourceText: PROSE, targetText: SERVICE_ERROR },
  },
  {
    name: "the same error repeated once per chunk",
    expect: false,
    providerKind: "mt",
    input: {
      sourceText: PROSE,
      targetText: Array(6).fill(SERVICE_ERROR).join(" "),
    },
  },
  {
    name: "a real Chinese translation",
    expect: true,
    providerKind: "llm",
    input: { sourceText: PROSE, targetText: CHINESE },
  },
  {
    name: "a reference entry returned unchanged",
    expect: true,
    providerKind: "llm",
    input: { sourceText: REFERENCE, targetText: REFERENCE },
  },
  {
    name: "a reference whose periods make it look like prose",
    expect: true,
    providerKind: "llm",
    input: {
      sourceText:
        "[4] M.A. Hsieh, A. Cowley, J.C. Keller, L. Chaimowicz, B. Grocholsky, V. Kumar, C.J. Taylor, Y. Endo, R.C. Arkin, B. Jung, Adaptive teams of autonomous aerial and ground robots for situational awareness, J. Field Robot. 24 (2007) 991-1014.",
      targetText:
        "[4] M.A. Hsieh, A. Cowley, J.C. Keller, L. Chaimowicz, B. Grocholsky, V. Kumar, C.J. Taylor, Y. Endo, R.C. Arkin, B. Jung, Adaptive teams of autonomous aerial and ground robots for situational awareness, J. Field Robot. 24 (2007) 991-1014.",
    },
  },
  {
    name: "a machine-translation service echoing the source",
    expect: false,
    providerKind: "mt",
    input: { sourceText: PROSE, targetText: PROSE },
  },
  {
    name: "prose still in the source language",
    expect: false,
    providerKind: "mt",
    input: { sourceText: PROSE, targetText: PROSE },
  },
  {
    name: "an empty response",
    expect: false,
    providerKind: "mt",
    input: { sourceText: PROSE, targetText: "   " },
  },
  {
    name: "an HTML error page",
    expect: false,
    providerKind: "mt",
    input: {
      sourceText: PROSE,
      targetText: "<!DOCTYPE html><html><body>Error</body></html>",
    },
  },
  {
    name: "a translation whose source quotes an error phrase",
    expect: true,
    providerKind: "llm",
    input: {
      sourceText:
        "The service returns INVALID SOURCE LANGUAGE when the language pair is wrong. This paper studies such errors and proposes a filter.",
      targetText:
        "当语言对错误时，该服务会返回 INVALID SOURCE LANGUAGE。本文研究此类错误并提出了一种过滤器。",
    },
  },
];

let failures = 0;
for (const testCase of cases) {
  const verdict = validateTranslation({
    provider: "test",
    targetLang: "zh-CN",
    providerKind: testCase.providerKind,
    ...testCase.input,
  });
  const passed = verdict.valid === testCase.expect;
  if (!passed) {
    failures++;
  }
  const label = verdict.valid ? "accepted" : "rejected";
  const detail = verdict.valid ? "" : `  <- ${verdict.reason}`;
  console.log(
    `${passed ? "PASS" : "FAIL"}  ${label.padEnd(8)} ${testCase.name}${detail}`,
  );
}

console.log(
  `${cases.length - failures}/${cases.length} case(s) behaved as expected`,
);
if (failures > 0) {
  process.exitCode = 1;
}
