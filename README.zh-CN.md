<div align="center">

<img src="assets/icon.svg" alt="I18n Lens 图标" width="128" height="128" />

# I18n Lens for Zed

**在 Zed 编辑器里，直接看穿每个 i18n key 背后的真实多语言文案。**

[![Zed Extension](https://img.shields.io/badge/Zed-Extension-084CCF?style=flat-square&logo=zedindustries&logoColor=white)](https://zed.dev/extensions)
[![npm](https://img.shields.io/npm/v/i18n-lens-language-server?style=flat-square&color=CB3837&logo=npm&logoColor=white)](https://www.npmjs.com/package/i18n-lens-language-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E?style=flat-square)](LICENSE)

*Vue · Svelte · TypeScript · TSX · JavaScript · JSX · HTML · JSON*

[English](README.md) · **简体中文**

</div>

---

```ts
t("order.pay_now")   // 立即支付   ← 来自默认语言的行内翻译提示
```

## ✨ 核心特性一览

| | 功能 | 说明 |
|---|---|---|
| 👀 | **行内翻译提示** | 通过 LSP Inlay Hints 在每个 i18n key 后实时显示默认语言文案 |
| 💬 | **多语言悬停表格** | 悬停在 key 上即可查看所有已加载语言的完整对照表 |
| 🩺 | **智能诊断** | 检查缺失 key、插值 `{param}` 不一致、语言 JSON 重复键，以及可选的模板硬编码文案提示 |
| 🌍 | **按需自动翻译** *(可选开启)* | 一键补全缺失或 `""` 空串的 JSON 翻译，或提取文案并自动翻译 —— 支持 **OpenAI 兼容接口**（OpenAI / DeepSeek / OpenRouter / 本地 Ollama）与 **Google Cloud Translation v2** |
| 🪄 | **提取与内联重构** | 将 Vue/HTML 模板原文提取为新 key（中文自动生成无声调拼音！），或把无参翻译调用内联还原为文案 |
| 🧭 | **多语言跳转与引用** | `Ctrl/Cmd+Click` 列出所有定义该 key 的语言文件（默认语言排第一），支持双向查找引用（含未保存文件） |
| 🎯 | **自定义检测与 Monorepo** | 支持自定义翻译函数名（`detection.functions`）、自定义正则、Svelte、多层目录命名空间、TS/JS 语言模块与 Monorepo `packages` 隔离 |

---

## 🚀 快速上手

### 1. 安装扩展
打开 Zed → **Extensions（扩展市场）** → 搜索并安装 **I18n Lens**。
扩展会在运行时自动把语言服务器 [`i18n-lens-language-server`](https://www.npmjs.com/package/i18n-lens-language-server) 下载到 Zed 的扩展工作目录。

### 2. 开启 Zed 的 Inlay Hints
> 💡 **显示行内翻译必开**：在 Zed 设置中开启 **Inlay Hints** 以及 **Show Other Hints**（`inlay_hints.enabled: true` 且 `inlay_hints.show_other_hints: true`）。即使关闭行内提示，悬停、诊断、补全、跳转和 Code Action 仍可正常使用。

### 3. 项目配置 *(可选)*
如果你的语言文件位于 `src/locales`、`src/i18n`、`locales` 或 `i18n` 下，**零配置即可直接使用**。
如需自定义目录或默认语言，在项目 `.zed/settings.json`（或用户级 Zed 设置）中添加 `lsp.i18n-lens.settings`：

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

## 🔍 核心能力

### 👀 行内提示、💬 悬停与 🧭 跳转导航
- **行内翻译提示**：默认展示 `defaultLocale` 对应文案（未配置时默认 `zh-CN`），过长文案自动截断保持代码整洁。
- **悬停预览**：悬停在任意 key 上展示所有已加载语言的完整翻译表。
- **跳转定义**（`Ctrl/Cmd+Click` 或 `F12`）：列出所有定义该 key 的语言文件，且**默认语言排在最前**，可直接跳到目标语种。
- **查找引用**：支持从源码调用或语言文件（JSON/TS/JS）双向查找引用，自动按 Monorepo 子包隔离，并包含尚未保存到磁盘的打开文件。
- **智能补全**：仅在合法的 i18n key 位置触发，提供已有 key 列表及默认语言文案预览。

### 🩺 诊断与 ⚡ 安全快速修复
- 🔴 **Error**：所有已加载语言中均缺失该 key。
- 🟡 **Warning**：部分语言缺失该 key、源码与各语言 `{param}` 占位符不一致，或打开的语言 `.json` 文件存在**重复键**（直接标注首次定义行号）。
- ⚡ **快速修复**（`Ctrl+.` / `Cmd+.`）：
  - 一键补齐缺失的插值参数或移除多余参数；
  - **安全创建缺失 key**：支持单文件与多层目录式 JSON（含按兄弟语言布局自动新建缺失的命名空间文件），全部使用版本化最小局部编辑。
- 📝 **可选硬编码文案检测**：设置 `"rawTextDiagnostics": true` 后可提示 Vue/HTML 模板中疑似未国际化的文本及 `title` / `alt` / `placeholder` / `label` / `aria-label` 属性 *(默认关闭；在标签上加 `translate="no"` 可跳过)*。

### 🪄 提取与内联 Code Action
- **提取模板文本** *(Vue / HTML)*：将光标放在模板原文上（或选中文本），按 `Ctrl+.` 选择 **Extract to i18n key "…"**。
  ```html
  <!-- 提取前 -->
  <button>记住密码</button>
  <!-- 提取后 -->
  <button>{{ $t('Login.ji_zhu_mi_ma') }}</button>
  ```
  - **前缀推导**：优先参考附近已有 key 前缀 → 文件公共前缀 → 文件名。
  - **后缀生成**：英文取 ASCII 词组（`save_changes`），**中文自动转为无声调拼音**（`ji_zhu_mi_ma`，最多 6 个音节/词），其他非拉丁文字回退为确定性哈希。
- **内联还原翻译调用** *(Vue / HTML / JS / TS / JSX / TSX，不含 Svelte)*：光标放在无额外参数的翻译调用（如 `t('Login.save')`）上，可通过真实 Vue/Babel AST 解析替换为任一语言的原文。

<details>
<summary>📌 编辑安全规则与已知边界</summary>

- **未保存文件安全编辑**：直接基于你编辑器标签页里未保存的最新内容做最小局部修改，并校验文档版本防止并发输入时写串行，同时保留原有缩进、键序与 CRLF 换行符。
- **按路径精准判重**：仅当目标写入路径本身或其祖先对象存在重复键时拒绝写入；大型 JSON 文件别处遗留的无关重复键会以 Warning 诊断提示，不会阻塞无关 key 的提取、创建或翻译。
- **仅写入 JSON**：`.ts` / `.js` 语言模块与 JSONC 仅作只读解析；遇到目录结构歧义或 `.json`/`.ts` 混用时会安全拒绝，绝不猜测落盘。
- **客户端能力门控**：多文件快速修复需要客户端支持 `workspace.workspaceEdit.documentChanges`；自动建文件需要 `resourceOperations: ["create"]`；自动翻译需要 `workspace.applyEdit`。

</details>

---

## 🌍 按需自动翻译 *(可选开启)*

自动翻译**默认关闭**（`translation.enabled: false`），**绝不在后台静默发请求**，悬停或打开 Code Action 菜单时也零网络请求。只有当你主动点击以下两个 Code Action（`Ctrl+.` / `Cmd+.`）时才会触发翻译：

1. **⚡ `Auto-translate "<key>" to ...`** — 在**源码文件或 JSON 语言文件**中均可触发；只要任一语言已有非空译文（优先 `defaultLocale`），且存在其他缺失或为 `""` 空串的可写 JSON 语言，即可一键补齐 *(即使 0 诊断也能触发)*，绝不覆盖已有非空译文。
2. **🪄 `Extract to i18n key "<key>" & auto-translate (...)`** — 一步完成 Vue/HTML 文本提取（写入 `defaultLocale`）并自动翻译所有其他可写 JSON 语言 *(同时保留离线 Extract 动作)*。

### 🔌 在用户级 Zed 设置中启用（`zed: open settings`）

> 🔐 **安全提示**：`translation` 的服务商与密钥配置**必须写在用户级 Zed `settings.json` 中**，不要写在项目仓库的 `.zed/settings.json` 里。

**方式 A — OpenAI 兼容接口** *(OpenAI、DeepSeek、OpenRouter、本地免费 Ollama 等)*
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
- **OpenAI 官方**：设置 `"baseUrl": "https://api.openai.com/v1"`，默认自动读取环境变量 `OPENAI_API_KEY`（或 `I18N_LENS_OPENAI_API_KEY`）。
- **本地 Ollama** *(完全免费离线、免 Key)*：设置 `"baseUrl": "http://127.0.0.1:11434/v1"` 与 `"model": "qwen2.5"`，无需填写 API Key。

**方式 B — Google Cloud Translation v2 官方接口** *(每月自带 50 万字符免费额度)*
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
默认读取环境变量 `GOOGLE_TRANSLATE_API_KEY`（或通过 `apiKeyEnv` / `apiKey` 指定），通过 `X-Goog-Api-Key` 请求头鉴权。

<details>
<summary>🛡️ 安全隔离与并发防护架构</summary>

- **双层信任边界**：`enabled`、`provider`、`baseUrl`、`model`、`apiKey`、`apiKeyEnv`、`timeoutMs`、`concurrency` **仅从用户级 Zed 设置生效**。项目 `.zed/settings.json` 及 Monorepo `packages[]` 仅允许配置无害的 `translation.localeMap`（如 `{ "zh-CN": "zh-Hans" }`）。若工作区 `.zed/settings.json`（含 `windows`/`macos`/`linux`/`preview`/`profiles` 等条件块）试图写入敏感 `translation.*` 字段、`lsp.i18n-lens.binary` 覆盖项或畸形 JSONC，自动翻译会立即 **Fail-Closed 自动禁用**。
- **环境变量白名单与密钥隔离**：Rust 扩展层仅透传翻译前缀环境变量（`I18N_LENS_*`、`OPENAI_*`、`GOOGLE_TRANSLATE_*`、`DEEPSEEK_*`、`OPENROUTER_*`、`OLLAMA_*`、`DASHSCOPE_*`、`MOONSHOT_*`、`ZHIPU_*`、`VOLC_*`）以及标准代理/证书变量（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR`；检测到代理时自动注入 `NODE_USE_ENV_PROXY=1`）。`OPENAI_API_KEY` 仅在官方 `https://api.openai.com/v1` 时自动读取，绝不会静默泄漏给第三方网关或本机回环地址。
- **网络护栏**：`baseUrl` 仅允许 `https://`（拦截链路本地、云元数据、IPv6 ULA、未指定地址及 `?query`/`#hash`）或本机回环 `http://localhost` / `127.0.0.1` / `[::1]`；所有请求强制 `redirect: "error"`、严格超时、1 MiB 响应体上限及错误信息密钥脱敏。
- **后置重算与占位符校验**：翻译网络返回后，重新读取最新未保存 buffer 与文档 `version` 计算编辑（若翻译期间源码版本或源语言文案被修改则安全中止）。落盘前严格校验插值占位符（`{name}`、`{ name }`、`{$id}`、`{{count}}`、`%s`、`%1$s`、`@:key`）及 ICU 语法，校验不通过、非 JSON 语言文件或 Google 后端遇到复杂 ICU 语法时均安全跳过并弹窗告警。

</details>

---

## 🎯 自定义检测规则与 Svelte 支持

内置已支持 `$t`、`t`、`tc`、`$tc`、`i18n.t`、`i18n.tc`、`v-t`、`<i18n-t keypath>`、`<Trans i18nKey>`、`formatMessage({ id })`。
如果项目使用了自定义封装函数或 Svelte 辅助方法，可在 `.zed/settings.json` 或用户级 Zed 设置的 `lsp.i18n-lens.settings` 中配置 `detection`：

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

- ✅ 常规函数/方法调用优先配置 `detection.functions`，可获得完整的补全、插值参数诊断与 Inline 支持。
- ✅ 原生支持 `.svelte` 文件（含引号属性插值如 `title="{l('common.save')}"`）；`rawTextDiagnostics`、`Extract`、`Inline` 仍限定在 Vue/HTML（以及 JS/TS/JSX/TSX 的 Inline）。

---

## 📁 语言文件发现与 🏗️ Monorepo 支持

语言文件自动递归扫描，保存或直接编辑打开的语言标签页均会实时热更新（未保存的语言文件优先于磁盘内容）：

```text
src/locales/zh-CN.json                       -> 扁平 / 嵌套 key
src/locales/zh-CN.ts                         -> 静态解析 TS/JS 模块（只读，不执行代码）
src/locales/zh-CN/common.json                -> common.*
src/locales/zh-CN/index.json                 -> 无文件名前缀
src/locales/zh-CN/system/user.json           -> system.user.*
src/locales/zh-CN/system/index.json          -> system.*
```

对于 Monorepo 项目，在项目根目录 `.zed/settings.json` 的 `lsp.i18n-lens.settings` 下配置 `packages` —— 按最长路径前缀匹配当前文件所属子包，且自动隔离各子包的 Find References：

```json
{
  "lsp": {
    "i18n-lens": {
      "settings": {
        "defaultLocale": "zh-CN",
        "packages": [
          { "root": "apps/web", "localeDirs": ["src/locales"] },
          { "root": "packages/admin", "defaultLocale": "en-US", "localeDirs": ["src/i18n"] }
        ]
      }
    }
  }
}
```

---

## ⚙️ 配置项一览

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultLocale` | `string` | `"zh-CN"` | 行内提示、提取与自动翻译的首选源语言（支持大小写、`_`/`-` 及语言前缀匹配） |
| `localeDirs` | `string[]` | `["src/locales", "src/i18n", "locales", "i18n"]` | 相对工作区根目录（或子包根目录）的语言目录列表 |
| `inlayHints.enabled` | `boolean` | `true` | 是否启用行内翻译提示 |
| `inlayHints.maxLength` | `number` | `24` | 行内提示最大显示字符数（超出自动截断） |
| `rawTextDiagnostics` | `boolean` | `false` | 可选开启 Vue/HTML 模板疑似未翻译硬编码文本警告 |
| `detection.functions` | `string[]` | `[]` | 额外识别的自定义翻译函数/方法名 |
| `detection.keyMatchReg` | `string[]` | `[]` | 自定义 JS 正则表达式（取首个捕获组作为 key） |
| `detection.includeBuiltins` | `boolean` | `true` | 配置自定义 `detection` 时是否继续保留内置匹配规则 |
| `translation` | `object` | `{ enabled: false, provider: "openai", ... }` | 可选自动翻译配置（**敏感字段仅在用户级 Zed 设置生效**；项目级仅允许 `translation.localeMap`） |
| `packages` | `array` | `[]` | Monorepo 子包配置（`root` 及按子包覆盖各项配置） |

---

## 🛠️ 本地开发与测试

```bash
npm install
npm test                                  # 纯函数单测 + 真实 stdio LSP 集成测试
cargo test --locked                       # Rust 环境变量白名单单元测试
cargo check --locked --target wasm32-wasip1
```

<details>
<summary>🧪 在本地 Zed 中调试</summary>

1. **修改了 Rust/WASM（`src/lib.rs` / `extension.toml`）**：在 Zed 命令面板运行 **`zed: install dev extension`** 并选择本仓库根目录。
2. **仅修改了语言服务器（`server/*.js`）**：打包安装到本地 Zed 缓存后，在 Zed 里执行 **`editor: restart language server`**：
   ```powershell
   ./scripts/deploy-local.ps1
   ```
3. 如需验证真实 npm 安装路径，删除 `%LOCALAPPDATA%\Zed\extensions\work\i18n-lens-language-server\node_modules` 后重启语言服务器即可。

</details>
