# Phase 1 verification record

> **Historical record:** This file records the Phase 1 build and its 2026-10-09
> evidence. It is not a verification report for version 0.9.16. See
> [../current-status.md](../current-status.md) for the current implementation
> status and known gaps.

Date: **2026-10-09** (Asia/Shanghai)
Host: Windows x64
Zotero: **10.0.6** (`C:\Program Files\Zotero\zotero.exe`, FileVersion 10.0.6)
Artifact under test: `.scaffold/build/deepseek-academic-translator.xpi`
(36,688 bytes, SHA-256 `D3376885E20E0E0C8A8DD828D5CBFF0843896AD24A232D11B0F7059EADE53999`)
and the identical unpacked add-on
Plugin version: 0.1.0

Everything below was produced by running real commands on this machine. Nothing
in this file is a simulation.

---

## 1. Commands executed

| Command                     | Result                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `npm install`               | 302 packages installed; toolkit 6.0.0, scaffold 0.9.2, zotero-types 4.1.3, typescript 5.9.3, esbuild 0.28.2 |
| `npm run build`             | **pass** — icons regenerated, bundle written, XPI packed, `tsc --noEmit` clean                              |
| `npm run lint:check`        | **pass** — "All matched files use Prettier code style!" plus a clean ESLint run                             |
| real Zotero launch (see §3) | **pass** — plugin loads, 11/11 capabilities, no errors                                                      |

## 2. Package contents (`deepseek-academic-translator.xpi`)

```
manifest.json
bootstrap.js
prefs.js
content/preferences.xhtml
content/styles.css
content/scripts/deepseek-translator.js
content/icons/deepseek-translator-48.png
content/icons/deepseek-translator-96.png
content/icons/section-16.svg
content/icons/section-20.svg
locale/en-US/deepseek-translator-addon.ftl
locale/en-US/deepseek-translator-mainWindow.ftl
locale/en-US/deepseek-translator-preferences.ftl
locale/zh-CN/deepseek-translator-addon.ftl
locale/zh-CN/deepseek-translator-mainWindow.ftl
locale/zh-CN/deepseek-translator-preferences.ftl
```

Checks performed on the packaged output:

- `manifest.json` carries `"strict_min_version": "10.0"`, `"strict_max_version": "10.0.*"`, the plugin id `deepseek-academic-translator@zotero-plugin.local`, both icons and an `update_url`.
- `prefs.js` contains the fully prefixed key `extensions.zotero.deepseek-translator.enable`.
- `content/preferences.xhtml` has every message id prefixed with `deepseek-translator-` and the control bound to `preference="extensions.zotero.deepseek-translator.enable"`.
- `bootstrap.js` has no leftover `__addonRef__` / `__addonInstance__` placeholders.
- No API key, `.env`, `.scaffold` or `node_modules` material is present.

## 3. Real-environment startup (the important part)

Launched Zotero 10.0.6 with a dedicated profile and `-ZoteroDebugText`;
Zotero's own debug output was captured to a file. Verbatim excerpt:

```
zotero(3): Calling bootstrap method 'startup' for plugin deepseek-academic-translator@zotero-plugin.local version 0.1.0 with reason APP_STARTUP
zotero(3): [DeepSeek Translator][bootstrap] startup() id=deepseek-academic-translator@zotero-plugin.local version=0.1.0
zotero(1): [DeepSeek Academic Translator][lifecycle][info] DeepSeek 学术翻译 0.1.0 已就绪
zotero(1): [DeepSeek Academic Translator][capabilities][info] addon=0.1.0 zotero=10.0.6 platform=Windows (x86_64) available=11/11
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.ItemPaneManager.registerSection (official)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.PreferencePanes.register (official)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.Reader.registerEventListener (official)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.MenuManager.registerMenu (official)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.ItemTreeManager.registerColumn (official)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero_Tabs.add (main window) (internal)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.PDFWorker.getFullText (internal)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.PDFWorker.getStructuredDocumentText (internal)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.HTTP.request (internal)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.DataDirectory.getSubdirectory (internal)
zotero(1): [DeepSeek Academic Translator][capabilities][info] OK   Zotero.OSKeyStore.encrypt/decrypt (internal) [available=true]
zotero(1): [DeepSeek Academic Translator][item-pane][info] section registered: deepseek-academic-translator\@zotero-plugin\.local-deepseek-translator-item-pane
zotero(1): [DeepSeek Academic Translator][lifecycle][info] plugin initialized
zotero(3): Plugin deepseek-academic-translator@zotero-plugin.local registered preference pane plugin-pane-…-deepseek-academic-translator@zotero-plugin.local ("DeepSeek 翻译")
zotero(1): [DeepSeek Academic Translator][preferences][info] pane registered: plugin-pane-…
```

### What this proves

| Claim                                                                 | Evidence                                                    |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| The plugin loads in real Zotero 10.0.6                                | `Calling bootstrap method 'startup' … reason APP_STARTUP`   |
| The bundle runs and initialises                                       | `[lifecycle][info] plugin initialized`                      |
| The Chinese locale is active and resolves                             | `DeepSeek 学术翻译 0.1.0 已就绪` (from `addon.ftl`)         |
| The sidebar entry registers with the official API                     | `[item-pane][info] section registered: …`                   |
| The preferences pane registers and is labelled                        | `registered preference pane … ("DeepSeek 翻译")`            |
| The stylesheet is injected                                            | `chrome://deepseek-translator/content/styles.css`           |
| Every API stage 2–6 depends on is reachable **from a plugin sandbox** | the 11 capability `OK` lines                                |
| `Zotero_Tabs.add` works in Zotero 10 (Phase 0 risk R1)                | `OK   Zotero_Tabs.add (main window) (internal)`             |
| `Zotero.OSKeyStore` is usable for API-key storage (Phase 0 risk R8)   | `OK   Zotero.OSKeyStore.encrypt/decrypt … [available=true]` |
| No startup exception from our code                                    | no error/exception lines containing `DeepSeek`              |

## 4. Defects found and fixed during this verification

| #   | Defect                                                                                                                                                                                                                  | Fix                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `@swc/core` 1.16 refuses to load when the default native-binding cache root is writable by a foreign principal → the build died before running any of our code                                                          | added `scripts/scaffold.mjs`, which pins `SWC_NATIVE_BINDING_CACHE` inside the workspace. Documented in `docs/development.md` §6 |
| 2   | `zotero-plugin-toolkit` 6.0.0 no longer exports `ZoteroToolkit` from the package root                                                                                                                                   | import from the `zotero-plugin-toolkit/ztoolkit` subpath                                                                         |
| 3   | `ItemPaneManager.unregisterSection()` was called with the raw pane id, but Zotero stores the registration under the **CSS-escaped, plugin-scoped** key returned by `registerSection()` — the unregister silently failed | store the returned id and pass exactly that to `unregisterSection()`                                                             |
| 4   | The build's pref-prefixing regex (`preference="…"`) also matches inside HTML comments, which produced a bogus warning                                                                                                   | reworded the comment so the attribute name is not written in quotes                                                              |
| 5   | XPI was named `deep-seek-academic-translator.xpi` (kebab-case split "DeepSeek")                                                                                                                                         | set `xpiName` explicitly                                                                                                         |

## 5. Not verified (must not be reported as passing)

1. **Disable / re-enable at runtime.** `.xpi` installation through the Zotero
   UI and the disable→enable round trip were not automated; doing so requires
   driving `AddonManager.disable()` through the Browser Toolbox or the remote
   debugging protocol. The cleanup path is implemented and additionally backed
   by Zotero's own `PluginAPIBase` shutdown observer, but the _observable_
   result (entry disappears and returns without duplicates) still needs a
   2-click manual confirmation.
2. **`npm run test`.** The scaffold's test harness installs the add-on but never
   reaches "tests passed" — it hangs waiting for its debug-bridge handshake.
   Investigate in stage 7; stage 1 verification used the direct-launch method
   instead.
3. **Any stage-2+ behaviour** (PDF extraction, workspace tab, translation,
   selection popup, preferences beyond the placeholder).
4. **macOS / Linux.** Only Windows x64 was exercised.
