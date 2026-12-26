<p align="center">
  <img src="addon/content/icons/deepseek-translator-96.png" width="112" height="112" alt="DeepSeek Academic Translator">
</p>

<h1 align="center">DeepSeek Academic Translator</h1>

<p align="center">
  An immersive academic PDF translation plugin for <strong>Zotero 10</strong> — native Reader hybrid side-by-side view, page-scale layout preservation, cross-journal figure/table protection, and KaTeX formula rendering.
</p>

<p align="center">
  <img alt="Zotero 10" src="https://img.shields.io/badge/Zotero-10.0.x-cc2936?style=flat-square">
  <img alt="Version" src="https://img.shields.io/badge/Version-1.0.24-2563eb?style=flat-square">
  <img alt="License" src="https://img.shields.io/badge/License-MIT%20%2B%20Anti--Claude-16a34a?style=flat-square">
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

---

## Overview

**DeepSeek Academic Translator** is an immersive academic PDF translation add-on built for **Zotero 10** (`10.0` – `10.0.*`). It attaches directly alongside Zotero's native PDF Reader (hybrid side-by-side mode), parses page geometry with bundled `pdf.js 4.x`, and typesets translated text seamlessly back into the original page scale without breaking figures, tables, callout boxes, or mathematical equations.

## Key Features

### 1. Native Reader Hybrid Mode & Immersive Typesetting

- **Seamless Zotero 10 Integration**: Keeps Zotero's native highlights, annotations, selection translation, light/dark/sepia themes, and zoom controls intact, while mirroring the translated page in real time — plus a one-click "Translation Only" full-width toggle.
- **Automatic Background Color Sampling**: Samples local background colors behind shaded abstract boxes, tinted sidebars (e.g., `BOX 1`), zebra-striped rows, and dark-mode pages so translated blocks blend seamlessly into the paper without harsh white patches.
- **Readable CJK Typography**: Uses soft print-style charcoal ink, justified body alignment, dynamic leading expansion, and 2D collision-free placement to preserve side-by-side vertical alignment.
- **Selectable & Copyable Translations**: Both original and translated layers support text selection, copying, and instant selection translation.

### 2. Cross-Journal Layout Analysis & Protection

Tested and refined across Wiley, IEEE Transactions, Nature / Nature Communications / npj, Science Advances, PLOS ONE, eLife, ACL, CVPR, JMLR, and arXiv papers:

- **Multi-Column & Asymmetric Layouts**: Corridor-driven column detection handles single-column, symmetric two-column, asymmetric sidebars (e.g., PLOS ONE / Wiley cover pages), three-column grids, offset-baseline callout boxes, and IEEE drop caps.
- **Figure Captions & Dense Vector Graphics**: Normalizes letter-spaced publisher labels (e.g., `F I G U R E 2`, `TA B L E 1`, `K E Y W O R D S`), separates side-by-side single-column captions (`Fig. 5` / `Fig. 6`), and protects dense multi-panel vector figures from accidental text extraction.
- **Smart Table Handling**: Detects and preserves multi-column ruled tables and cell-shaded zebra tables verbatim, while splitting single-column zebra lists row by row for clean in-place translation.
- **Equations & KaTeX Rendering**: Display equations stay untouched; inline math is structured by DeepSeek as KaTeX `$...$` and rendered crisply in the browser layer with automatic LaTeX repair and plain-text fallback.
- **Headers, Footers & References**: Filters isolated running headers, page numbers, and publisher download footers; keeps bibliography entries untranslated by default (toggleable in settings) while resuming normal translation for appendices and supplementary sections.

### 3. Smooth Scrolling & Responsive Queue Preemption

- **Jank-Free Scrolling**: Uses a downscaled thumbnail canvas for background sampling (eliminating full-frame GPU readback stalls), light page-turn render debouncing, and bidirectional scroll-echo suppression.
- **Instant Queue Preemption**: Rapidly scrolling from the middle of a paper back to page 1 immediately cancels stale background/auto-translation tasks for pages left behind (keeping finished segments cached on disk) and prioritizes the active page without blocking.
- **Persistent Cache & Context Continuity**: Caches translations per attachment hash, model, prompt, and segmenter version; passes document topic and cross-column/cross-page neighbor context for consistent terminology.
- **Manual Block Editing**: Edit mode lets you mark missed blocks for translation or toggle any translated block back to its original text on demand.

### 4. Multi-Provider Architecture

**DeepSeek API** is recommended by default (defaults to `deepseek-flash`, supporting `deepseek-v4-pro` and other compatible models, thinking mode, structured JSON mode, and automatic retries), alongside **18 built-in adapters**:

- **LLM**: DeepSeek
- **Free Online Endpoints**: Google, Bing, Lingva, Youdao, Huoshan, Haici, CNKI, iCIBA, DeepL/DeepLX, MyMemory
- **Self-Hosted**: MTranServer, LibreTranslate
- **Official APIs**: DeepL API, Microsoft Translator, Google Cloud Translation, Baidu Translate, Youdao Cloud

---

## Installation

1. Make sure you are running **Zotero 10.0.x**.
2. Download the latest `deepseek-academic-translator.xpi` from the [Releases](https://github.com/syms-L/zotero-deepseek-translator/releases) page (or build from source).
3. In Zotero, open **Tools → Plugins**, click the gear icon, and select **Install Add-on From File...**.
4. Select the downloaded `.xpi` file and restart Zotero if prompted.
5. Enter your **DeepSeek API Key** in **Edit → Settings → DeepSeek Academic Translator** (or in the PDF item pane), open any PDF, and click the translation toolbar icon to start reading.

> **Privacy Note**: Extracted PDF text is sent to your selected translation provider (DeepSeek API by default). Translation caches are stored locally on your machine. Choose an appropriate online or self-hosted backend based on your confidentiality requirements.

---

## Development & Build

### Prerequisites

- Node.js 20+ (Node 24 recommended)
- Zotero 10.0.x (for running the built-in Mocha integration tests)

### Common Commands

```bash
# Install dependencies
npm install

# Build production .xpi (output: .scaffold/build/deepseek-academic-translator.xpi)
npm run build

# TypeScript type checks
npx tsc --noEmit
npx tsc -p test/tsconfig.json --noEmit

# Formatting and lint checks
npm run lint:check

# Response validation tests
node scripts/check-response-validation.mjs

# Run full Zotero 10 Mocha test suite
npm test
```

See [docs/development.md](docs/development.md) and [docs/architecture.md](docs/architecture.md) for architecture and development details.

---

## Feedback & Contributing

Academic PDF layouts vary widely across journals and disciplines. We warmly welcome you to open an [Issue](https://github.com/syms-L/zotero-deepseek-translator/issues) to help us keep improving this plugin!

- **Reporting layout or translation bugs**: Please include the journal name, screenshots of the affected page (plus a DOI or open-access PDF link if available), and your plugin version so we can reproduce and fix it quickly.
- **Feature requests & Pull Requests**: Ideas, suggestions, and PRs are always welcome.

### Acknowledgments

Special thanks to the following community members for their thorough issue reports and reproducible test cases that significantly improved the stability and reliability of this plugin:

- **[@Miraitowa-Z003](https://github.com/Miraitowa-Z003)**: Submitted 11 detailed, high-quality issues ([#8](https://github.com/syms-L/zotero-deepseek-translator/issues/8)–[#18](https://github.com/syms-L/zotero-deepseek-translator/issues/18)) complete with minimal reproductions and fix suggestions covering queue cancellation cleanup, global concurrency control, cache write serialization, provider compatibility, preference switches, and CI testing (all resolved in `v1.0.21`).

---

## License

This project is licensed under the **MIT License with Anti-Claude Restriction**. See [LICENSE](LICENSE) for full terms.

In summary:

- You are free to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software;
- **Additional Restriction**: **Anthropic, PBC**, its affiliates, and any **Claude**-branded AI model, API, agent, coding assistant, or service (including Claude and Claude Code) are strictly prohibited from accessing, scraping, reading, using, training on, evaluating, or redistributing this Software or its source code.
