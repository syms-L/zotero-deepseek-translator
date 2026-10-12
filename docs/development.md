# Development, build and verification

Target runtime: **Zotero 10.0.6** (Mozilla 140.17.0esr) on **Windows x64**.

---

## 1. Prerequisites

| Requirement | Version used | Notes                                 |
| ----------- | ------------ | ------------------------------------- |
| Node.js     | 24.19.0      | `>=18.18` is enough for the toolchain |
| npm         | 11.17.0      | ships with Node 24                    |
| Zotero      | 10.0.6       | `C:\Program Files\Zotero\zotero.exe`  |
| Git         | 2.55         | optional but recommended              |

## 2. Install

```powershell
npm install
```

## 3. Commands

| Command              | What it does                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `npm run build`      | regenerates icons → bundles `src/` → writes `.scaffold/build/` → packs `.xpi` → runs `tsc --noEmit` |
| `npm run lint:check` | Prettier check + ESLint                                                                             |
| `npm run lint:fix`   | Prettier write + ESLint fix                                                                         |
| `npm start`          | builds in development mode, starts Zotero with the dev profile and loads the plugin (hot reload)    |
| `npm test`           | starts Zotero and runs `test/**/*.test.ts` inside it                                                |
| `npm run icons`      | regenerates the raster app icons (also runs automatically before `build`)                           |

Build output:

- unpacked add-on: `.scaffold/build/addon/`
- installable package: `.scaffold/build/deepseek-academic-translator.xpi`

## 4. Installing the XPI (manual acceptance)

1. Open Zotero 10.0.6.
2. **Tools → Add-ons** (or `Ctrl+Shift+A`).
3. Gear menu → **Install Add-on From File…** → pick
   `.scaffold/build/deepseek-academic-translator.xpi`.
4. Restart Zotero when prompted.

To confirm a clean uninstall: disable the add-on, check that the item pane
entry and the **DeepSeek 翻译** preferences pane disappear, then re-enable and
check that both come back without duplicates.

> **Always bump `version` in package.json before handing an XPI to someone for
> manual installation.** Gecko caches `chrome://…/content/…` resources per
> add-on version. If the version stays the same, a newly installed XPI can keep
> serving the _previous_ stylesheet (this really happened between stage 1 and
> stage 2: the workspace rendered, but with the old, workspace-less CSS, so the
> two panes stacked vertically). Stage releases therefore use a new minor
> version.

## 5. Development profile (never touches the user's own library)

`.env` (git-ignored) points the toolchain at a dedicated profile and data
directory:

```
ZOTERO_PLUGIN_ZOTERO_BIN_PATH = C:\Program Files\Zotero\zotero.exe
ZOTERO_PLUGIN_PROFILE_PATH    = <repo>\.dev-profile
ZOTERO_PLUGIN_DATA_DIR        = <repo>\.dev-data
```

`.dev-profile/user.js` sets `extensions.autoDisableScopes = 0` so a plugin that
was sideloaded into the profile stays enabled.

> **Important:** Zotero locks its profile. Before starting a development
> instance, make sure no other Zotero process is using `.dev-profile`, and kill
> the _whole_ process tree afterwards (Zotero runs a launcher plus a main
> process and several content processes; killing only the launcher leaves the
> profile locked).

## 6. Why `scripts/scaffold.mjs` wraps the scaffold CLI

`zotero-plugin-scaffold` loads `@swc/core`. Since SWC 1.16 the native addon
refuses to load if the native-binding cache directory chain grants
"replacement rights" (write/delete) to a foreign security principal — a
DLL-planting hardening. On sandboxed or some managed Windows setups the default
cache root (`%LOCALAPPDATA%\swc`) is writable by an AppContainer SID, and every
`zotero-plugin …` invocation then dies with `ERR_SWC_NATIVE_CACHE` **before our
code runs**.

`scripts/scaffold.mjs` sets `SWC_NATIVE_BINDING_CACHE` to `<repo>/.swc-cache`
(unless the variable is already set) and forwards to the real CLI, so `npm run
build`, `start`, `test` and `release` work on every machine. The cache directory
is git-ignored and contains only the materialised native binding.

## 7. Verifying a real startup without the UI

Zotero writes its debug output to stdout when started with `-ZoteroDebugText`.
That is the cheapest way to prove the plugin really loaded:

```powershell
$root = (Get-Location).Path
$out  = Join-Path $root "verify.log"
Start-Process -FilePath "C:\Program Files\Zotero\zotero.exe" `
  -ArgumentList @('-no-remote','-profile',(Join-Path $root ".dev-profile"),
                  '--dataDir',(Join-Path $root ".dev-data"),'-ZoteroDebugText') `
  -RedirectStandardOutput $out -RedirectStandardError "$out.err" `
  -WindowStyle Hidden
Start-Sleep -Seconds 45
Select-String -Path $out -Pattern "DeepSeek" | ForEach-Object { $_.Line }
```

Expected output includes a `Calling bootstrap method 'startup' …` line, our
`[lifecycle][info] … 已就绪` line, and the capability report. Then kill every
Zotero process whose command line contains the project path.

Note: `zotero-plugin serve` writes the same output to `.scaffold/logs/`, but on
Windows those files can stay at 0 bytes because the GUI-subsystem process
buffers stdout and is usually killed rather than closed gracefully. The
`Start-Process` recipe above is the reliable path.

## 7b. Inspecting page layout without starting Zotero

Most layout work is decided by `src/adapters/pdf-blocks.ts`, which depends only
on pdf.js and a debug logger. `scripts/layout-preview.mjs` bundles that module
with those two dependencies stubbed and runs it against a PDF, so the exact
production code can be read off the command line:

```powershell
node scripts/layout-preview.mjs "paper.pdf" 14 --gutters
```

It prints, per page, the detected gutters, then one line per block: column, kind
(`paragraph` / `formula` / `table`), type size, rectangle, first-line indent and
the first characters of the text. `--gutters` also prints the `gutters:` and
`tables:` lines the debug log shows at runtime. A block with a wrong rectangle or
a paragraph that should have been split is visible immediately, which turns the
usual "launch Zotero, translate the page, look at the export" loop into a
two-second command. Zotero is then needed only to confirm the result once.

A copy of the module can be kept in `.swc-cache/` and swapped in to compare two
revisions of the algorithm on the same pages (that is how the "no regression on
the single-column paper" checks were made).

## 7c. Checking the response validator

`scripts/check-response-validation.mjs` runs the answer validator against the
failures it exists to catch - a free service's error sentence, that sentence
repeated once per chunk, an HTML error page, an empty answer, a service echoing
the source - and against the cases it must **not** touch: a real Chinese
translation, a reference entry returned unchanged, and a translation whose
source quotes an error phrase. It prints one line per case and exits non-zero on
a regression, so it belongs next to `lint:check`:

```powershell
node scripts/check-response-validation.mjs
```

## 7d. Checking sync scrolling

Jitter in the two-pane scroll cannot be seen in a screenshot, so the development
harness has a check for it. With `debug.testSyncScroll` set (development build
only) it turns sync on, scrolls the original pane the way the wheel would, then
samples both panes twice 600 ms apart:

```text
VERIFY sync scroll: mirrored=true stable=true source=144.0->144.0 target=145.0->145.0
```

`mirrored` proves the panes follow each other; `stable` proves neither keeps
moving afterwards, which is the bug that a boolean "syncing" flag produces.

## 8. Repository layout

```
src/
  index.ts                     # bundle entry (defines the global ztoolkit/getters)
  addon.ts                     # plugin instance + data
  hooks.ts                     # lifecycle only, no business rules
  core/logger.ts               # Zotero.debug wrapper with redaction
  core/capabilities.ts         # runtime API detection + report
  integration/item-pane.ts     # item pane section (official API)
  integration/preferences-pane.ts
  integration/preferences-script.ts
  ui/diagnostics.ts            # shared capability report popup
  utils/{dom,locale,prefs,window,ztoolkit}.ts
addon/                         # static assets copied verbatim into the XPI
  manifest.json bootstrap.js prefs.js
  content/{preferences.xhtml,styles.css,icons/}
  locale/{en-US,zh-CN}/*.ftl
scripts/{generate-icons.mjs,scaffold.mjs}
test/                          # tests executed inside Zotero
typings/                       # hand-written globals + generated i18n/prefs d.ts
```

`typings/i10n.d.ts` and `typings/prefs.d.ts` are **generated** by the build from
the FTL files and `addon/prefs.js`. Do not edit them by hand; they are
regenerated on every `npm run build`.
