<div align="center">

<img src="assets/icon.svg" alt="I18n Lens Icon" width="128" height="128" />

# I18n Lens for Zed

**See the real translation behind every i18n key — right inside Zed.**

[![Zed Extension](https://img.shields.io/badge/Zed-Extension-084CCF?style=flat-square&logo=zedindustries&logoColor=white)](https://zed.dev/extensions)
[![npm](https://img.shields.io/npm/v/i18n-lens-language-server?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/i18n-lens-language-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)

*Vue · Svelte · TypeScript · TSX · JavaScript · JSX · HTML · JSON*

**English** · [简体中文](README.zh-CN.md)

</div>

---

```ts
t("order.pay_now")   // 立即支付   ← inline hint from your default locale
```

## ✨ What You Get

| | Feature | What it does |
|---|---|---|
| 👀 | **Inline Translations** | Displays the default locale text inline after every i18n key via LSP inlay hints |
| 💬 | **Multi-Locale Hover** | Shows a read-only table of every loaded language on hover |
| 🩺 | **Smart Diagnostics** | Flags missing keys, mismatched `{params}`, duplicate JSON keys, and optional untranslated template text |
| 🌍 | **Auto-Translation** *(opt-in)* | Fill missing or `""` JSON entries — or extract & translate in one click — via **OpenAI-compatible** (OpenAI / DeepSeek / OpenRouter / Ollama) or **Google Translate** |
| 🪄 | **Extract & Inline** | Extract Vue/HTML text into new keys (with Chinese pinyin slugs!) or inline a key back to literal text |
| 🧭 | **Definition & References** | Jump to any language's locale file (default locale first) and find usages across open & saved files |
| 🎯 | **Custom Detection & Monorepo** | Support custom wrapper functions (`detection.functions`), custom regexes, Svelte, recursive namespaces, TS/JS modules, and monorepo `packages` |

---

## 🚀 Quick Start

### 1. Install
Open Zed → **Extensions** → install **I18n Lens**.
The extension automatically downloads [`i18n-lens-language-server`](https://www.npmjs.com/package/i18n-lens-language-server) into Zed's work directory at runtime.

### 2. Turn on Zed Inlay Hints
> 💡 **Required for inline text:** In Zed settings, enable **Inlay Hints** and **Show Other Hints** (`inlay_hints.enabled: true` and `inlay_hints.show_other_hints: true`). Hover, diagnostics, completion, and code actions work even without inlay hints.

### 3. Configure *(optional)*
Works out of the box if your locales live in `src/locales`, `src/i18n`, `locales`, or `i18n`.
Otherwise configure `lsp.i18n-lens.settings` in your project `.zed/settings.json` (or user-level Zed settings):

```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "defaultLocale": "zh-CN",
        "localeDirs": ["src/locales", "src/i18n"],
        "inlayHints": {
          "enabled": true,
          "maxLength": 24
        }
      }
    }
  }
}
```

---

## 🔍 Core Features

### 👀 Inline Hints, 💬 Hover & 🧭 Navigation
- **Inline hints** show `defaultLocale` (falling back to `zh-CN`) and truncate long values cleanly.
- **Hover** shows the full translation table across all loaded locales.
- **Go to Definition** (`Ctrl/Cmd+Click` or `F12`) returns every language file defining the key — **default locale first**.
- **Find References** works from both source usages and locale definitions (JSON/TS/JS), scoped to the current monorepo package and including unsaved open buffers.
- **Completion** suggests existing keys with default-locale previews strictly inside valid i18n key positions.

### 🩺 Diagnostics & ⚡ Safe Quick Fixes
- 🔴 **Error** when a key is missing from every loaded locale.
- 🟡 **Warning** when a key is missing from some locales, when `{param}` placeholders mismatch between code and locales, or when an open locale `.json` file contains **duplicate keys** (pointing to the first definition line).
- ⚡ **Quick Fixes** (`Ctrl+.` / `Cmd+.`):
  - Add missing / remove unused interpolation parameters.
  - **Create missing keys** across single-file or nested-directory JSON locales (including creating missing sibling namespace files) using versioned minimal edits.
- 📝 **Optional raw-text warnings**: set `"rawTextDiagnostics": true` to flag likely untranslated Vue/HTML template text and `title` / `alt` / `placeholder` / `label` / `aria-label` attributes *(off by default; add `translate="no"` to opt out)*.

### 🪄 Extract & Inline Code Actions
- **Extract template text** *(Vue & HTML)*: place the caret on raw text (or select it) and pick **Extract to i18n key "…"**.
  ```html
  <!-- Before -->
  <button>记住密码</button>
  <!-- After -->
  <button>{{ $t('Login.ji_zhu_mi_ma') }}</button>
  ```
  - Derives prefixes from nearby keys → file common prefix → filename stem.
  - Generates readable suffixes: ASCII slugs for English (`save_changes`), tone-free **pinyin** for Chinese (`ji_zhu_mi_ma`, up to 6 tokens), or a deterministic hash for other non-Latin scripts.
- **Inline a translation call** *(Vue, HTML, JS, TS, JSX, TSX — not Svelte)*: place the caret inside a zero-extra-arg call like `t('Login.save')` and replace it with any loaded locale's stored text using real Vue/Babel AST parsing.

<details>
<summary>📌 Editing safety rules &amp; boundaries</summary>

- **Safe minimal edits**: edits apply directly to your latest unsaved buffer in Zed (with version checks so concurrent typing never corrupts JSON), preserving indentation, key order, and CRLF line endings.
- **Path-scoped duplicate safety**: writes refuse duplicate keys on the target path or its ancestor objects, while unrelated duplicate keys elsewhere in a large JSON file are surfaced as warnings without blocking edits to unrelated keys.
- **JSON-only writes**: `.ts` / `.js` locale modules and JSONC are read-only; ambiguous layouts (mixed `.json`/`.ts` or overlapping directories) are refused rather than guessed.
- **Client capabilities**: quick fixes require `workspace.workspaceEdit.documentChanges`; creating missing namespace files also requires `resourceOperations: ["create"]`; auto-translation requires `workspace.applyEdit`.

</details>

---

## 🌍 Auto-Translation *(opt-in)*

Auto-translation is **off by default** (`translation.enabled: false`) and **never makes background network requests** or calls APIs while hovering/opening menus. Requests only run when you explicitly pick one of two Code Actions (`Ctrl+.` / `Cmd+.`):

1. **⚡ `Auto-translate "<key>" to ...`** — works from **source files AND JSON locale files** whenever any locale has non-empty text (prefers `defaultLocale`) and another JSON locale is missing the key or has `""` *(works even with 0 diagnostics)*. Never overwrites non-empty translations.
2. **🪄 `Extract to i18n key "<key>" & auto-translate (...)`** — extracts Vue/HTML text into `defaultLocale` and translates all writable JSON locales in one step *(offline Extract stays available right beside it)*.

### 🔌 Setup in User-Level Zed Settings (`zed: open settings`)

> 🔐 **Important:** Always configure `translation` provider & credentials in your **user-level** Zed `settings.json`, **not** in project `.zed/settings.json`.

**Option A — OpenAI-Compatible** *(OpenAI, DeepSeek, OpenRouter, local Ollama, etc.)*
```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "translation": {
          "enabled": true,
          "provider": "openai",
          "baseUrl": "https://api.deepseek.com/v1",
          "model": "deepseek-chat",
          "apiKeyEnv": "DEEPSEEK_API_KEY"
        }
      }
    }
  }
}
```
- **OpenAI official**: set `"baseUrl": "https://api.openai.com/v1"` — automatically reads `OPENAI_API_KEY` (or `I18N_LENS_OPENAI_API_KEY`).
- **Local Ollama** *(keyless)*: set `"baseUrl": "http://127.0.0.1:11434/v1"` and `"model": "qwen2.5"` — no API key needed.

**Option B — Google Cloud Translation v2** *(500k free chars/month)*
```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "translation": {
          "enabled": true,
          "provider": "google"
        }
      }
    }
  }
}
```
Reads `GOOGLE_TRANSLATE_API_KEY` (or `apiKeyEnv` / `apiKey`) and authenticates via `X-Goog-Api-Key` header.

<details>
<summary>🛡️ Security &amp; Safety Architecture</summary>

- **Two-tier trust boundary**: `enabled`, `provider`, `baseUrl`, `model`, `apiKey`, `apiKeyEnv`, `timeoutMs`, and `concurrency` are honored **only from user-level Zed settings**. Project `.zed/settings.json` and monorepo `packages[]` may only set `translation.localeMap` (e.g. `{ "zh-CN": "zh-Hans" }`). If a workspace `.zed/settings.json` (including OS/channel/profile blocks) contains sensitive `translation.*` keys, `lsp.i18n-lens.binary` overrides, or unparseable JSONC, auto-translation **fails closed** for that workspace.
- **Env var whitelist & key scoping**: the Rust extension only forwards translation-prefixed env vars (`I18N_LENS_*`, `OPENAI_*`, `GOOGLE_TRANSLATE_*`, `DEEPSEEK_*`, `OPENROUTER_*`, `OLLAMA_*`, `DASHSCOPE_*`, `MOONSHOT_*`, `ZHIPU_*`, `VOLC_*`) plus proxy/CA vars (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`; automatically sets `NODE_USE_ENV_PROXY=1` when a proxy is configured). `OPENAI_API_KEY` is only auto-read for `https://api.openai.com/v1`, never sent automatically to third-party or loopback endpoints.
- **Network guardrails**: `baseUrl` requires `https://` (blocking link-local, cloud metadata, IPv6 ULA, unspecified addresses, and query/fragment strings) or loopback `http://localhost` / `127.0.0.1` / `[::1]`. All requests enforce `redirect: "error"`, strict timeouts, a 1 MiB response cap, and secret redaction in error messages.
- **Post-fetch recomputation & placeholder checks**: edits are recomputed against the latest open document buffers/versions after translation finishes (aborting safely if source text or version drifted). Interpolation placeholders (`{name}`, `{ name }`, `{$id}`, `{{count}}`, `%s`, `%1$s`, `@:key`) and ICU syntax are verified before writing; invalid translations, `.ts`/`.js` locales, and complex ICU strings on Google providers are skipped cleanly with a warning.

</details>

---

## 🎯 Custom Detection & Svelte Support

Built-in matchers cover `$t`, `t`, `tc`, `$tc`, `i18n.t`, `i18n.tc`, `v-t`, `<i18n-t keypath>`, `<Trans i18nKey>`, and `formatMessage({ id })`.
For custom wrappers or Svelte helpers, configure `detection` under `lsp.i18n-lens.settings` in `.zed/settings.json` or user Zed settings:

```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "detection": {
          "functions": ["localize", "l", "i18n.get"],
          "keyMatchReg": [
            "[^\\w\\d](?:sl|slt|slc)\\(['\"`]([\\w\\d\\. \\-\\[\\]]+?)['\"`]"
          ],
          "includeBuiltins": true
        }
      }
    }
  }
}
```

- ✅ Prefer `detection.functions` for full completion, parameter checks, and Inline support.
- ✅ `.svelte` files work natively (including quoted attribute interpolations like `title="{l('common.save')}"`); `rawTextDiagnostics`, `Extract`, and `Inline` stay scoped to Vue/HTML (and JS/TS/JSX/TSX for Inline).

---

## 📁 Locale Discovery & 🏗️ Monorepo

Locale files are discovered automatically and hot-reloaded on save or buffer edit (open unsaved locale tabs override disk immediately):

```text
src/locales/en-US.json                       -> flat / nested keys
src/locales/en-US.ts                         -> static TS/JS module (read-only)
src/locales/en-US/common.json                -> common.*
src/locales/en-US/index.json                 -> (no prefix)
src/locales/en-US/system/user.json           -> system.user.*
src/locales/en-US/system/index.json          -> system.*
```

For monorepos, define `packages` under `lsp.i18n-lens.settings` in your project `.zed/settings.json` — the longest matching `root` wins and isolates Find References per package:

```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "defaultLocale": "en-US",
        "packages": [
          { "root": "apps/web", "localeDirs": ["src/locales"] },
          { "root": "packages/admin", "defaultLocale": "ja-JP", "localeDirs": ["src/i18n"] }
        ]
      }
    }
  }
}
```

---

## ⚙️ Configuration Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `defaultLocale` | `string` | `"zh-CN"` | Preferred locale for inline hints, Extract, and auto-translation source (supports case-insensitive, `_`/`-`, and language alias matching) |
| `localeDirs` | `string[]` | `["src/locales", "src/i18n", "locales", "i18n"]` | Workspace-relative (or package-relative) directories scanned for locale files |
| `inlayHints.enabled` | `boolean` | `true` | Toggle inline translation hints |
| `inlayHints.maxLength` | `number` | `24` | Max inline hint label length before truncation |
| `rawTextDiagnostics` | `boolean` | `false` | Opt-in warnings for likely untranslated Vue/HTML template text |
| `detection.functions` | `string[]` | `[]` | Extra translation function/method names |
| `detection.keyMatchReg` | `string[]` | `[]` | Custom JS regexes (first capture group = key) |
| `detection.includeBuiltins` | `boolean` | `true` | Keep built-in matchers enabled alongside custom `detection` rules |
| `translation` | `object` | `{ enabled: false, provider: "openai", ... }` | Opt-in auto-translation settings (**user-level Zed settings only**; repo config may only set `translation.localeMap`) |
| `packages` | `array` | `[]` | Monorepo package contexts (`root` + per-package overrides) |

---

## 🛠️ Local Development

```bash
npm install
npm test                                  # pure unit + real stdio LSP tests
cargo test --locked                       # Rust env-filter unit tests
cargo check --locked --target wasm32-wasip1
```

<details>
<summary>🧪 Testing local changes in Zed</summary>

1. **Rust/WASM changes (`src/lib.rs` / `extension.toml`)**: in Zed, run **`zed: install dev extension`** and select this repository root.
2. **Language server changes (`server/*.js`)**: pack and install into Zed's work cache, then run **`editor: restart language server`** in Zed:
   ```powershell
   ./scripts/deploy-local.ps1
   ```
3. To test the published npm install path instead, delete `%LOCALAPPDATA%\Zed\extensions\work\i18n-lens-language-server\node_modules` and restart the language server.

</details>
