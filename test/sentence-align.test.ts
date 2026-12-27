import { assert } from "chai";
import {
  compactForMatch,
  findDomTextClientRects,
  getDomSelectionOffsets,
  mapSelectedSentences,
  mergeLineRects,
  splitChineseSentences,
  splitEnglishSentences,
} from "../src/core/sentence-align";

interface FakeNode {
  nodeType: number;
  nodeValue?: string;
  childNodes: FakeNode[];
  parentElement: FakeElement | null;
  classList?: { contains(cls: string): boolean };
  closest?: (selector: string) => FakeElement | null;
}

interface FakeElement extends FakeNode {
  nodeType: 1;
  classes: Set<string>;
  ownerDocument?: FakeDocument;
}

interface FakeText extends FakeNode {
  nodeType: 3;
  nodeValue: string;
}

interface FakeDocument {
  createTreeWalker(root: FakeNode): { nextNode(): FakeNode | null };
  createRange(): {
    startNode: FakeText | null;
    startOffset: number;
    endNode: FakeText | null;
    endOffset: number;
    setStart(n: FakeText, o: number): void;
    setEnd(n: FakeText, o: number): void;
    getClientRects(): DOMRect[];
  };
}

function makeFakeElement(
  classes: string[] = [],
  children: FakeNode[] = [],
): FakeElement {
  const classSet = new Set(classes);
  const el: FakeElement = {
    nodeType: 1,
    classes: classSet,
    childNodes: [],
    parentElement: null,
    classList: { contains: (c: string) => classSet.has(c) },
    closest(selector: string) {
      const wanted = selector
        .split(",")
        .map((s) => s.trim().replace(/^\./, ""));
      let cur: FakeElement | null = el;
      while (cur) {
        if (wanted.some((w) => cur!.classes.has(w))) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
  };
  for (const ch of children) {
    ch.parentElement = el;
    el.childNodes.push(ch);
  }
  return el;
}

function makeFakeText(text: string): FakeText {
  return {
    nodeType: 3,
    nodeValue: text,
    childNodes: [],
    parentElement: null,
  };
}

function attachFakeDoc(
  root: FakeElement,
  rectForNode: (node: FakeText) => DOMRect,
): void {
  const collectTexts = (node: FakeNode, out: FakeText[]): void => {
    if (node.nodeType === 3) {
      out.push(node as FakeText);
      return;
    }
    for (const ch of node.childNodes) {
      collectTexts(ch, out);
    }
  };

  const doc: FakeDocument = {
    createTreeWalker(walkRoot: FakeNode) {
      const list: FakeText[] = [];
      collectTexts(walkRoot, list);
      let idx = 0;
      return {
        nextNode() {
          return idx < list.length ? list[idx++] : null;
        },
      };
    },
    createRange() {
      const range = {
        startNode: null as FakeText | null,
        startOffset: 0,
        endNode: null as FakeText | null,
        endOffset: 0,
        setStart(n: FakeText, o: number) {
          range.startNode = n;
          range.startOffset = o;
        },
        setEnd(n: FakeText, o: number) {
          range.endNode = n;
          range.endOffset = o;
        },
        getClientRects(): DOMRect[] {
          const list: FakeText[] = [];
          collectTexts(root, list);
          const sIdx = range.startNode ? list.indexOf(range.startNode) : -1;
          const eIdx = range.endNode ? list.indexOf(range.endNode) : -1;
          if (sIdx < 0 || eIdx < sIdx) {
            return [];
          }
          return list.slice(sIdx, eIdx + 1).map(rectForNode);
        },
      };
      return range;
    },
  };
  root.ownerDocument = doc;
}

function rect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

describe("sentence alignment and cross-pane highlight", function () {
  it("normalizes LaTeX commands, scripts, ligatures, and hyphens in compactForMatch", function () {
    assert.equal(
      compactForMatch("通过将 $w_q$ 解释为"),
      compactForMatch("通过将 wq 解释为"),
    );
    assert.equal(
      compactForMatch("self-interaction function $h_{\\text{self}}$, and $f$."),
      compactForMatch("selfinteraction function h self, and f."),
    );
    assert.equal(
      compactForMatch("sepa-\nrated ﬁgure"),
      compactForMatch("separated figure"),
    );
  });

  it("computes full container total length in getDomSelectionOffsets without breaking early", function () {
    const t0 = makeFakeText("第一句智能体。");
    const t1 = makeFakeText("第二句智能体。");
    const t2 = makeFakeText("第三句智能体。");
    const root = makeFakeElement([], [t0, t1, t2]);

    const range = {
      startContainer: t0,
      startOffset: 3,
      endContainer: t0,
      endOffset: 6,
    } as unknown as Range;

    const offsets = getDomSelectionOffsets(root as unknown as Element, range);
    assert.deepEqual(offsets, { start: 3, end: 6, total: 21 });
  });

  it("handles Element range endpoints and skips .katex-mathml in getDomSelectionOffsets", function () {
    const before = makeFakeText("我们指出，通过将 ");
    const mathml = makeFakeElement(
      ["katex-mathml"],
      [makeFakeText("w_q annotation")],
    );
    const katexHtml = makeFakeElement(
      ["katex-html"],
      [makeFakeText("w"), makeFakeText("q")],
    );
    const katex = makeFakeElement(["dsat-ws-katex"], [mathml, katexHtml]);
    const after = makeFakeText(" 解释为大小。");
    const root = makeFakeElement([], [before, katex, after]);

    // Start on Element boundary right before `katex`, end inside `after` after "解释"
    const range = {
      startContainer: root,
      startOffset: 1,
      endContainer: after,
      endOffset: 3,
    } as unknown as Range;

    const offsets = getDomSelectionOffsets(root as unknown as Element, range);
    // "我们指出，通过将" = 8 chars; "wq" = 2 chars; "解释" = 2 chars; "为大小。" = 4 chars -> total 16
    assert.deepEqual(offsets, { start: 8, end: 12, total: 16 });
  });

  it("maps KaTeX inline-formula selection to the exact English sentence", function () {
    const enPara =
      "Note that leftover function $v_j$ conveys information solely from the $j$th agent without loss of generality. " +
      "So far, we have decomposed an individual transition function into four parts; variable-wise interaction strength function $w^q$, leftover function $v$, self-interaction function $h_{\\text{self}}$, and overall function $f$. " +
      "We note that our formulation aptly applies to a physical system governed by force dynamics by interpreting $w^q$ as the magnitude of a component of an exerting force vector, while the leftover function vector $v$ contains directional information.";
    const zhPara =
      "注意，在不失一般性的前提下，剩余函数 $v_j$ 仅传递来自第 $j$ 个智能体的信息。" +
      "到目前为止，我们已将单个转移函数分解为四个部分：逐变量的交互强度函数 $w_q$、剩余函数 $v$、自交互函数 $h_{\\text{self}}$ 以及整体函数 $f$。" +
      "我们指出，通过将 $w_q$ 解释为施加力向量的某一分量的大小，同时剩余函数向量 $v$ 包含方向信息，我们的表述恰当地适用于受力的动力学支配的物理系统。";

    const enSents = splitEnglishSentences(enPara);
    const zhSents = splitChineseSentences(zhPara);
    assert.equal(enSents.length, 3);
    assert.equal(zhSents.length, 3);

    // Selecting "将 wq 解释" in the 3rd Chinese sentence (KaTeX renders w_q as wq)
    const mapped = mapSelectedSentences("将 wq 解释", zhSents, enSents, {
      start: 96,
      end: 101,
      total: 142,
    });
    assert.equal(mapped.length, 1);
    assert.isTrue(mapped[0].text.startsWith("We note that our formulation"));
  });

  it("disambiguates repeated words via approxRatio when DOM offsets are absent", function () {
    const enPara =
      "First sentence mentions agent. Second sentence mentions agent. Third sentence mentions agent.";
    const zhPara = "第一句提到智能体。第二句提到智能体。第三句提到智能体。";
    const enSents = splitEnglishSentences(enPara);
    const zhSents = splitChineseSentences(zhPara);

    const mapped = mapSelectedSentences("agent", enSents, zhSents, null, 0.85);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0].text, "第三句提到智能体。");
  });

  it("matches LaTeX sentences against pdf.js textLayer and disambiguates by preferredBounds", function () {
    const tTop = makeFakeText("interpreting w q as the magnitude");
    const tBot = makeFakeText("interpreting w q as the magnitude");
    const root = makeFakeElement(["textLayer"], [tTop, tBot]);
    attachFakeDoc(root, (node) =>
      node === tTop ? rect(50, 100, 200, 14) : rect(50, 500, 200, 14),
    );

    const rects = findDomTextClientRects(
      root as unknown as Element,
      "interpreting $w^q$ as the magnitude",
      { left: 40, top: 480, right: 260, bottom: 530 },
    );
    assert.equal(rects.length, 1);
    assert.equal(rects[0].top, 500);
  });

  it("maps a single Chinese sentence containing superscript citations to only the matching English sentence", function () {
    const enPara =
      "First, AgentNet can handle various types of state variables by minimizing cross-entropy for discrete variables and the mean squared error for continuous variables. " +
      "Second, when the decision rule of a target system is stochastic, there are several ways to construct a neural network with probabilistic output[^45-48]. " +
      "AgentNet employs a Gaussian neural network[^47] as the decoder of the stochastic AgentNet, which produces means and variances of multiple univariate Gaussian distributions. " +
      "Lastly, some of the collective phenomena in complex systems appear in non-Markovian settings where past states affect the future state. " +
      "In this study, we use long short-term memory (LSTM) models for the encoder and decoder of AgentNet to capture (potential) memory effects in the system.";
    const zhPara =
      "首先，AgentNet 可以通过对离散变量最小化交叉熵、对连续变量最小化均方误差来处理各种类型的状态变量。" +
      "其次，当目标系统的决策规则是随机的时，有若干种方法可以构建具有概率输出的神经网络[^45-48]。" +
      "AgentNet 采用高斯神经网络[^47]作为随机 AgentNet 的解码器，该解码器输出多个单变量高斯分布的均值和方差。" +
      "最后，复杂系统中的一些集体现象出现在非马尔可夫设定中，即过去的状态会影响未来的状态。" +
      "在本研究中，我们使用长短期记忆 (LSTM) 模型作为 AgentNet 的编码器和解码器，以捕捉系统（潜在的）记忆效应。";

    const enSents = splitEnglishSentences(enPara);
    const zhSents = splitChineseSentences(zhPara);
    assert.equal(enSents.length, 5);
    assert.equal(zhSents.length, 5);

    // Selecting sentence 2 in DOM where `[^47]` renders as visible `47`
    const mapped = mapSelectedSentences(
      "AgentNet 采用高斯神经网络47作为随机 AgentNet 的解码器，该解码器输出多个单变量高斯分布的均值和方差。",
      zhSents,
      enSents,
      { start: 86, end: 138, total: 225 },
    );
    assert.equal(mapped.length, 1);
    assert.isTrue(mapped[0].text.startsWith("AgentNet employs a Gaussian"));
  });

  it("merges superscript rects onto the same visual line in mergeLineRects", function () {
    const merged = mergeLineRects([
      rect(50, 100, 80, 14),
      rect(131, 97, 6, 7), // superscript `q` shifted slightly up
      rect(138, 100, 90, 14),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].left, 50);
    assert.equal(merged[0].width, 178);
  });
});
