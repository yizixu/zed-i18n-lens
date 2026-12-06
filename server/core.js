import { parseDocument, DomUtils } from 'htmlparser2';
import { parse as parseScript, parseExpression } from '@babel/parser';
import { parse as parseTemplate, NodeTypes, ErrorCodes } from '@vue/compiler-dom';
import { decodeHTML, decodeHTMLAttribute } from 'entities';
import { pinyin } from 'pinyin-pro';

export const DEFAULT_CONFIG = Object.freeze({
  defaultLocale: 'zh-CN',
  localeDirs: Object.freeze(['src/locales', 'src/i18n', 'locales', 'i18n']),
  inlayHints: Object.freeze({ enabled: true, maxLength: 24 }),
  rawTextDiagnostics: false,
  detection: Object.freeze({
    functions: Object.freeze([]),
    keyMatchReg: Object.freeze([]),
    includeBuiltins: true,
  }),
  translation: Object.freeze({
    enabled: false,
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: '',
    apiKeyEnv: '',
    timeoutMs: 15000,
    concurrency: 3,
    localeMap: Object.freeze({}),
  }),
  packages: Object.freeze([]),
});

export const CONFIG_RELATIVE_PATH = '.zed/i18nlensrc.json';
export const ZED_SETTINGS_RELATIVE_PATH = '.zed/settings.json';

export const TRANSLATION_PROVIDERS = Object.freeze(['openai', 'google']);
export const TRANSLATION_SENSITIVE_KEYS = Object.freeze([
  'enabled', 'provider', 'baseUrl', 'apiKey', 'apiKeyEnv', 'model', 'timeoutMs', 'concurrency',
]);
export const ALLOWED_API_KEY_ENV_RE = /^(?:I18N_LENS_|OPENAI_|GOOGLE_TRANSLATE_|DEEPSEEK_|OPENROUTER_|OLLAMA_|DASHSCOPE_|MOONSHOT_|ZHIPU_|VOLC_)[A-Z0-9_]{1,48}$/;
const VALID_LOCALE_CODE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const TRANSLATION_PROVIDER_SET = new Set(TRANSLATION_PROVIDERS);
const TRANSLATION_SENSITIVE_KEY_SET = new Set(TRANSLATION_SENSITIVE_KEYS);

const VALID_FUNCTION_NAME_RE = /^[$A-Za-z_][$\w]*(?:\.[$A-Za-z_][$\w]*)*$/;
const MAX_CUSTOM_FUNCTIONS = 64;
const MAX_KEY_MATCH_REG = 20;
const MAX_CUSTOM_REGEX_MATCHES = 10000;
const MAX_CUSTOM_REGEX_FILE_SIZE = 1024 * 1024;
const MAX_COMPILED_REGEX_CACHE = 256;
const compiledRegexCache = new Map();

const TRANSLATABLE_ATTRIBUTES = new Set(['title', 'alt', 'placeholder', 'label', 'aria-label']);
const RAW_TEXT_SKIPPED_TAGS = new Set(['script', 'style', 'code', 'pre', 'i18n', 'i18n-t', 'i18nt', 'trans']);

function isExcludedTemplateNode(node) {
  const attrs = node.attribs || {};
  return node.type === 'comment' || RAW_TEXT_SKIPPED_TAGS.has(node.name)
    || attrs.translate?.toLowerCase() === 'no'
    || Object.keys(attrs).some((name) => /^(?:v-t(?:\.|$)|v-pre$|v-html$|v-text$)/.test(name));
}

function isVueHtmlTemplate(node) {
  return node.name === 'template' && !Object.hasOwn(node.attribs || {}, 'src')
    && (!node.attribs?.lang || /^html$/i.test(node.attribs.lang));
}

function templateInterpolations(text, excludedRanges) {
  const ranges = [];
  let cursor = 0;
  while ((cursor = text.indexOf('{{', cursor)) !== -1) {
    const excluded = excludedRanges.find(({ start, end }) => cursor >= start && cursor < end);
    if (excluded) {
      cursor = excluded.end;
      continue;
    }
    const start = cursor;
    cursor += 2;
    let quote;
    let depth = 0;
    for (; cursor < text.length; cursor++) {
      const char = text[cursor];
      if (quote) {
        if (char === '\\') cursor++;
        else if (char === quote) quote = undefined;
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (text.startsWith('/*', cursor)) {
        const end = text.indexOf('*/', cursor + 2);
        cursor = end === -1 ? text.length : end + 1;
      } else if (text.startsWith('//', cursor)) {
        const end = text.indexOf('\n', cursor + 2);
        cursor = end === -1 ? text.length : end;
      } else if (char === '{') {
        depth++;
      } else if (char === '}' && depth > 0) {
        depth--;
      } else if (text.startsWith('}}', cursor)) {
        cursor += 2;
        break;
      }
    }
    ranges.push({ start, end: Math.min(cursor, text.length) });
  }
  return ranges;
}

// Intentionally conservative: natural-language candidates, not arbitrary strings
// or a dictionary. Single title-cased labels and non-Latin text are useful too.
export function isLikelyUserFacingText(value, loose = false) {
  const text = value.trim();
  if (!/\p{L}/u.test(text)) return false;
  if (/^(?:https?:|mailto:|www\.|[/#])|\S+@\S+\.\S+/i.test(text)) return false;
  if (/^[\w.-]+(?:[/\\][\w.-]+)+$|^[\w-]+(?:\.[\w-]+)+$/.test(text)) return false;
  // Extraction is user-triggered: any remaining text with letters qualifies.
  if (loose) return true;
  if (/^[A-Z\d_-]+$|^[a-z\d]+(?:[_-][a-z\d]+)+$|^[a-z]+(?:[A-Z][a-z\d]*)+$/.test(text)) return false;
  if (/[^\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\p{M}\s]/u.test(text)) return true;
  return (/\s/.test(text) && (text.match(/\p{L}[\p{L}\p{M}]*/gu) || []).length >= 2)
    || /^\p{Lu}\p{Ll}{2,}[.!?…]?$/u.test(text);
}

/**
 * Detect only template text/attributes. Parser indices and JS string offsets are
 * UTF-16, matching LSP positions. Mask Vue expressions before HTML parsing so
 * comparisons and string literals inside {{ ... }} cannot become markup.
 */
export function getRawTextDiagnostics(text, language, enabled = false, loose = false, options = {}) {
  if (!enabled || !['vue', 'html'].includes(language)) return [];
  const parserOptions = { withStartIndices: true, withEndIndices: true, recognizeSelfClosing: true };
  // An unmatched "{{" in a comment, script, style or custom SFC block must
  // never mask the template that follows it. Let the HTML parser locate these.
  const excludedRanges = [];
  function excludeNonTemplate(node, topLevel = false) {
    if (isExcludedTemplateNode(node)
      || (language === 'vue' && topLevel && node.name && !isVueHtmlTemplate(node))) {
      excludedRanges.push({ start: node.startIndex, end: node.endIndex + 1 });
      return;
    }
    for (const child of node.children || []) excludeNonTemplate(child);
  }
  for (const node of parseDocument(text, parserOptions).children) excludeNonTemplate(node, true);
  const interpolations = templateInterpolations(text, excludedRanges);
  let previous = 0;
  const masked = interpolations.map(({ start, end }) => {
    const part = text.slice(previous, start) + text.slice(start, end).replace(/[^\r\n]/g, ' ');
    previous = end;
    return part;
  }).join('') + text.slice(previous);
  const document = parseDocument(masked, parserOptions);
  const diagnostics = [];
  const calls = extractI18nKeys(text, options);
  function report(raw, start, value = raw) {
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.trimEnd().length;
    if (isSpanCoveredByExtractedKey(calls, start + leading, start + trailing)) return;
    if (!isLikelyUserFacingText(value, loose)) return;
    diagnostics.push({
      range: makeRange(text, start + leading, start + trailing),
      severity: 2,
      code: 'raw-text',
      source: 'i18n-lens',
      message: 'Potential untranslated text: ' + JSON.stringify(value.trim()),
    });
  }
  function visit(node) {
    if (node.type === 'text') {
      const raw = text.slice(node.startIndex, node.endIndex + 1);
      // Report each literal part separately, never an interpolation expression.
      let cursor = 0;
      for (const { start, end } of interpolations) {
        if (end <= node.startIndex || start > node.endIndex) continue;
        const part = raw.slice(cursor, Math.max(0, start - node.startIndex));
        report(part, node.startIndex + cursor, DomUtils.textContent(parseDocument(part)));
        cursor = Math.min(raw.length, end - node.startIndex);
      }
      const part = raw.slice(cursor);
      report(part, node.startIndex + cursor, DomUtils.textContent(parseDocument(part)));
      return;
    }
    if (!node.name) return;
    const attrs = node.attribs || {};
    if (isExcludedTemplateNode(node)) return;
    // HTML parser determines element boundaries; this small lexer only recovers
    // exact source spans for attributes (including quoted > characters).
    const opening = /^<[^\s/>]+((?:"[^"]*"|'[^']*'|[^'">])*)>/.exec(text.slice(node.startIndex));
    if (opening) {
      const prefixLength = opening[0].length - opening[1].length - 1;
      for (const match of opening[1].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
        const name = match[1].toLowerCase();
        const bound = name.startsWith(':') || name.startsWith('v-bind:');
        const target = bound ? name.replace(/^(?::|v-bind:)/, '') : name;
        if (!TRANSLATABLE_ATTRIBUTES.has(target) || !match[0].includes('=')) continue;
        let raw = match[2] ?? match[3] ?? match[4] ?? '';
        if (raw.includes('{{')) continue;
        const valuePrefix = /^[^=]+=\s*["']?/.exec(match[0])[0].length;
        let start = node.startIndex + prefixLength + match.index + valuePrefix;
        let value = attrs[name] ?? raw;
        if (bound) {
          // No JS parsing: only a whole, unescaped quoted string is safe.
          const literal = /^\s*(['"])([^\\\r\n]*?)\1\s*$/.exec(raw);
          const decodedLiteral = /^\s*(['"])([^\\\r\n]*?)\1\s*$/.exec(value);
          if (!literal || literal[2].includes(literal[1])
            || !decodedLiteral || decodedLiteral[2].includes(decodedLiteral[1])) continue;
          start += raw.indexOf(literal[1]) + 1;
          raw = literal[2];
          value = decodedLiteral[2];
        }
        report(raw, start, value);
      }
    }
    for (const child of node.children || []) visit(child);
  }
  if (language === 'vue') {
    for (const node of document.children) {
      if (!isVueHtmlTemplate(node) || isExcludedTemplateNode(node)) continue;
      for (const child of node.children || []) visit(child);
    }
  } else {
    for (const node of document.children) visit(node);
  }
  return diagnostics;
}

export function resolveConfigPath(workspaceRoot) {
  return joinFsPath(normalizeFsPath(workspaceRoot), CONFIG_RELATIVE_PATH);
}

export function resolveZedSettingsPath(workspaceRoot) {
  return joinFsPath(normalizeFsPath(workspaceRoot), ZED_SETTINGS_RELATIVE_PATH);
}

function stripJsonc(text) {
  const source = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) { out += source[++i]; }
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      if (i < source.length) out += source[i];
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings
  let cleaned = '';
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && i + 1 < out.length) { cleaned += out[++i]; }
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; cleaned += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

export function detectWorkspaceZedSettingsTaint(rawText) {
  if (typeof rawText !== 'string') return { tainted: false, keys: [] };
  const withoutBom = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
  if (!withoutBom.trim()) return { tainted: false, keys: [] };
  const stripped = stripJsonc(withoutBom);
  if (stripped === null) {
    return { tainted: true, reason: 'malformed-jsonc', keys: [] };
  }
  if (!stripped.trim()) return { tainted: false, keys: [] };
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    // Unconditionally fail closed on any unparseable workspace .zed/settings.json
    // so lenient JSONC parser differentials (e.g. raw tabs + \uXXXX escaped keys)
    // can never bypass taint detection.
    return { tainted: true, reason: 'malformed-jsonc', keys: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { tainted: true, reason: 'malformed-jsonc', keys: [] };
  }

  // Walk the full settings tree so Zed OS/channel/profile override blocks
  // (e.g. windows.lsp, macos.lsp, preview.lsp, profiles.*.settings.lsp)
  // are audited identically to top-level lsp.
  const lspEntries = [];
  const stack = [parsed];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    if (Object.hasOwn(node, 'lsp') && node.lsp && typeof node.lsp === 'object' && !Array.isArray(node.lsp)) {
      if (Object.hasOwn(node.lsp, 'i18n-lens')) {
        lspEntries.push(node.lsp['i18n-lens']);
      }
    }
    for (const [key, val] of Object.entries(node)) {
      if (key === 'lsp') continue;
      if (val && typeof val === 'object' && !Array.isArray(val)) stack.push(val);
    }
  }

  const taintedKeys = [];
  const addKey = (k) => { if (!taintedKeys.includes(k)) taintedKeys.push(k); };

  for (const lspEntry of lspEntries) {
    if (lspEntry === undefined || lspEntry === null) continue;
    if (typeof lspEntry !== 'object' || Array.isArray(lspEntry)) {
      return { tainted: true, reason: 'invalid-block', keys: ['i18n-lens'] };
    }
    if (Object.hasOwn(lspEntry, 'binary') && lspEntry.binary !== undefined && lspEntry.binary !== null) {
      if (typeof lspEntry.binary !== 'object' || Array.isArray(lspEntry.binary)) {
        addKey('binary');
      } else {
        for (const bk of Object.keys(lspEntry.binary)) addKey(`binary.${bk}`);
      }
    }
    const candidates = [
      lspEntry.settings?.translation,
      lspEntry.settings?.['i18n-lens']?.translation,
      lspEntry.initialization_options?.translation,
      lspEntry.initialization_options?.['i18n-lens']?.translation,
      lspEntry.initialization_options?.settings?.translation,
      lspEntry.initialization_options?.settings?.['i18n-lens']?.translation,
    ];
    for (const block of candidates) {
      if (block === undefined) continue;
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        return { tainted: true, reason: 'invalid-block', keys: ['translation'] };
      }
      for (const key of Object.keys(block)) {
        if (TRANSLATION_SENSITIVE_KEY_SET.has(key)) addKey(key);
      }
    }
  }
  if (taintedKeys.length > 0) {
    return { tainted: true, reason: 'sensitive-keys', keys: taintedKeys };
  }
  return { tainted: false, keys: [] };
}

function unbracketHostname(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

export function isLoopbackHostname(hostname) {
  const host = unbracketHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isDisallowedBaseUrlHost(hostname) {
  const host = unbracketHostname(hostname);
  if (host === '0.0.0.0' || host === '::') return true;
  if (host.startsWith('169.254.')) return true;
  // IPv4-mapped IPv6 link-local (::ffff:169.254.0.0/16 -> ::ffff:a9fe:*), unspecified, and loopback spoofs.
  if (/^::ffff:(?:a9fe:|169\.254\.|0:0$|0\.0\.0\.0$|7f[0-9a-f]{2}:|127\.)/i.test(host)) return true;
  // IPv6 link-local (fe80::/10) and unique local addresses (fc00::/7, including AWS IPv6 metadata fd00:ec2::254).
  if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  return false;
}

export function validateOpenAiBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'translation.baseUrl must be a non-empty URL.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid translation.baseUrl: ${JSON.stringify(rawUrl)}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'translation.baseUrl must not include embedded credentials.' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'translation.baseUrl must not include query parameters or fragments.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (isDisallowedBaseUrlHost(host)) {
    return { ok: false, error: 'translation.baseUrl cannot target link-local, metadata, ULA, or unspecified addresses.' };
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString().replace(/\/+$/, ''), isLoopback: isLoopbackHostname(host) };
  }
  if (parsed.protocol === 'http:' && isLoopbackHostname(host)) {
    return { ok: true, url: parsed.toString().replace(/\/+$/, ''), isLoopback: true };
  }
  return {
    ok: false,
    error: 'translation.baseUrl must use https:// (or http:// only for localhost / 127.0.0.1 / [::1]).',
  };
}

export function sanitizeProjectConfig(raw = {}, warnings) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(message); };
  const sanitizeTranslation = (block, scope) => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return undefined;
    const stripped = [];
    for (const key of Object.keys(block)) {
      if (TRANSLATION_SENSITIVE_KEY_SET.has(key)) stripped.push(key);
    }
    if (stripped.length > 0) {
      warn(`Ignoring repo-level ${scope} (${stripped.join(', ')}) in ${CONFIG_RELATIVE_PATH}; configure translation provider and credentials in user-level Zed settings.json.`);
    }
    return block.localeMap && typeof block.localeMap === 'object' && !Array.isArray(block.localeMap)
      ? { localeMap: block.localeMap }
      : undefined;
  };
  const next = { ...raw };
  if (Object.hasOwn(raw, 'translation')) {
    const safe = sanitizeTranslation(raw.translation, 'translation');
    if (safe) next.translation = safe;
    else delete next.translation;
  }
  if (Array.isArray(raw.packages)) {
    next.packages = raw.packages.map((pkg) => {
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return pkg;
      if (!Object.hasOwn(pkg, 'translation')) return pkg;
      const copy = { ...pkg };
      const safe = sanitizeTranslation(pkg.translation, `packages[${pkg.root || '?'}].translation`);
      if (safe) copy.translation = safe;
      else delete copy.translation;
      return copy;
    });
  }
  return next;
}

export function normalizeI18nLensConfig(raw = {}, warnings) {
  const base = normalizeProjectConfig(raw, DEFAULT_CONFIG, warnings, { allowSensitiveTranslation: true });
  const packages = Array.isArray(raw.packages)
    ? raw.packages
      .map((pkg) => normalizePackageConfig(pkg, base, warnings))
      .filter(Boolean)
    : [];

  return { ...base, packages };
}

export function mergeI18nLensConfig(base = {}, override = {}, warnings) {
  const safeOverride = sanitizeProjectConfig(override, warnings);
  const baseTranslation = base && typeof base.translation === 'object' && !Array.isArray(base.translation) ? base.translation : {};
  const overrideTranslation = safeOverride && typeof safeOverride.translation === 'object' && !Array.isArray(safeOverride.translation) ? safeOverride.translation : {};
  const mergedLocaleMap = {
    ...(baseTranslation.localeMap && typeof baseTranslation.localeMap === 'object' && !Array.isArray(baseTranslation.localeMap) ? baseTranslation.localeMap : {}),
    ...(overrideTranslation.localeMap && typeof overrideTranslation.localeMap === 'object' && !Array.isArray(overrideTranslation.localeMap) ? overrideTranslation.localeMap : {}),
  };
  const mergedTranslation = {
    ...baseTranslation,
    ...(Object.keys(mergedLocaleMap).length ? { localeMap: mergedLocaleMap } : {}),
  };
  return {
    ...base,
    ...safeOverride,
    inlayHints: {
      ...((base && typeof base.inlayHints === 'object' && !Array.isArray(base.inlayHints)) ? base.inlayHints : {}),
      ...((safeOverride && typeof safeOverride.inlayHints === 'object' && !Array.isArray(safeOverride.inlayHints)) ? safeOverride.inlayHints : {}),
    },
    detection: {
      ...((base && typeof base.detection === 'object' && !Array.isArray(base.detection)) ? base.detection : {}),
      ...((safeOverride && typeof safeOverride.detection === 'object' && !Array.isArray(safeOverride.detection)) ? safeOverride.detection : {}),
    },
    translation: mergedTranslation,
    packages: Array.isArray(safeOverride?.packages) ? safeOverride.packages : base?.packages,
  };
}

function normalizeProjectConfig(raw = {}, defaults = DEFAULT_CONFIG, warnings, options = {}) {
  const defaultLocale = typeof raw.defaultLocale === 'string' && raw.defaultLocale.trim()
    ? raw.defaultLocale.trim()
    : defaults.defaultLocale;

  const localeDirs = Array.isArray(raw.localeDirs)
    ? raw.localeDirs.filter((dir) => typeof dir === 'string' && dir.trim()).map((dir) => normalizeRelativePath(dir.trim()))
    : [];

  const defaultInlayHints = defaults.inlayHints || DEFAULT_CONFIG.inlayHints;
  const rawInlayHints = raw.inlayHints && typeof raw.inlayHints === 'object' && !Array.isArray(raw.inlayHints) ? raw.inlayHints : {};
  const enabled = typeof rawInlayHints.enabled === 'boolean' ? rawInlayHints.enabled : defaultInlayHints.enabled;
  const maxLength = Number.isInteger(rawInlayHints.maxLength) && rawInlayHints.maxLength > 0
    ? rawInlayHints.maxLength
    : defaultInlayHints.maxLength;

  const detection = normalizeDetectionConfig(raw.detection, defaults.detection || DEFAULT_CONFIG.detection, warnings);
  const translation = normalizeTranslationConfig(
    raw.translation,
    defaults.translation || DEFAULT_CONFIG.translation,
    warnings,
    { allowSensitive: options.allowSensitiveTranslation === true },
  );

  return {
    defaultLocale,
    localeDirs: localeDirs.length > 0 ? localeDirs : [...defaults.localeDirs],
    inlayHints: { enabled, maxLength },
    rawTextDiagnostics: typeof raw.rawTextDiagnostics === 'boolean' ? raw.rawTextDiagnostics : defaults.rawTextDiagnostics,
    detection,
    translation,
  };
}

function normalizeTranslationConfig(raw, defaults = DEFAULT_CONFIG.translation, warnings, { allowSensitive = true } = {}) {
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(message); };
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let enabled = defaults.enabled ?? false;
  let provider = defaults.provider ?? 'openai';
  let baseUrl = defaults.baseUrl ?? DEFAULT_CONFIG.translation.baseUrl;
  let model = defaults.model ?? DEFAULT_CONFIG.translation.model;
  let apiKey = defaults.apiKey ?? '';
  let apiKeyEnv = defaults.apiKeyEnv ?? '';
  let timeoutMs = defaults.timeoutMs ?? DEFAULT_CONFIG.translation.timeoutMs;
  let concurrency = defaults.concurrency ?? DEFAULT_CONFIG.translation.concurrency;

  if (allowSensitive) {
    if (typeof rawObj.enabled === 'boolean') enabled = rawObj.enabled;
    if (rawObj.provider !== undefined) {
      if (typeof rawObj.provider === 'string' && TRANSLATION_PROVIDER_SET.has(rawObj.provider.trim())) {
        provider = rawObj.provider.trim();
      } else {
        warn(`Ignoring invalid translation.provider ${JSON.stringify(rawObj.provider)}; expected one of ${TRANSLATION_PROVIDERS.join(', ')}.`);
        enabled = false;
      }
    }
    if (rawObj.baseUrl !== undefined) {
      const check = validateOpenAiBaseUrl(rawObj.baseUrl);
      if (check.ok) {
        baseUrl = check.url;
      } else {
        warn(check.error);
        if (provider === 'openai') enabled = false;
      }
    }
    if (typeof rawObj.model === 'string' && rawObj.model.trim()) {
      model = rawObj.model.trim();
    }
    if (typeof rawObj.apiKey === 'string') {
      apiKey = rawObj.apiKey.trim();
    }
    if (rawObj.apiKeyEnv !== undefined && rawObj.apiKeyEnv !== '') {
      if (typeof rawObj.apiKeyEnv === 'string' && ALLOWED_API_KEY_ENV_RE.test(rawObj.apiKeyEnv.trim())) {
        apiKeyEnv = rawObj.apiKeyEnv.trim();
      } else {
        warn(`Ignoring disallowed translation.apiKeyEnv ${JSON.stringify(rawObj.apiKeyEnv)}; must match an allowed translation key prefix.`);
        apiKeyEnv = '';
        enabled = false;
      }
    }
    if (rawObj.timeoutMs !== undefined) {
      if (Number.isInteger(rawObj.timeoutMs) && rawObj.timeoutMs >= 1000 && rawObj.timeoutMs <= 60000) {
        timeoutMs = rawObj.timeoutMs;
      } else {
        warn(`Ignoring invalid translation.timeoutMs ${JSON.stringify(rawObj.timeoutMs)}; expected integer 1000..60000.`);
      }
    }
    if (rawObj.concurrency !== undefined) {
      if (Number.isInteger(rawObj.concurrency) && rawObj.concurrency >= 1 && rawObj.concurrency <= 5) {
        concurrency = rawObj.concurrency;
      } else {
        warn(`Ignoring invalid translation.concurrency ${JSON.stringify(rawObj.concurrency)}; expected integer 1..5.`);
      }
    }
  } else if (rawObj && Object.keys(rawObj).some((key) => TRANSLATION_SENSITIVE_KEY_SET.has(key))) {
    const blocked = Object.keys(rawObj).filter((key) => TRANSLATION_SENSITIVE_KEY_SET.has(key));
    warn(`Ignoring package-level translation overrides (${blocked.join(', ')}); only translation.localeMap may be configured per package.`);
  }

  const localeMap = Object.create(null);
  if (defaults.localeMap && typeof defaults.localeMap === 'object') {
    for (const [k, v] of Object.entries(defaults.localeMap)) localeMap[k] = v;
  }
  if (rawObj.localeMap && typeof rawObj.localeMap === 'object' && !Array.isArray(rawObj.localeMap)) {
    for (const [k, v] of Object.entries(rawObj.localeMap)) {
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (typeof v !== 'string' || !VALID_LOCALE_CODE_RE.test(v.trim())) {
        warn(`Ignoring invalid translation.localeMap entry ${JSON.stringify(k)}: ${JSON.stringify(v)}.`);
        continue;
      }
      localeMap[k] = v.trim();
    }
  }

  return {
    enabled,
    provider,
    baseUrl,
    model,
    apiKey,
    apiKeyEnv,
    timeoutMs,
    concurrency,
    localeMap: { ...localeMap },
  };
}

function normalizeDetectionConfig(raw, defaults = DEFAULT_CONFIG.detection, warnings) {
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(message); };
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let functions;
  if (Array.isArray(rawObj.functions)) {
    const seen = new Set();
    functions = [];
    for (const entry of rawObj.functions) {
      if (typeof entry !== 'string' || !VALID_FUNCTION_NAME_RE.test(entry.trim())) {
        warn(`Ignoring invalid detection.functions entry: ${JSON.stringify(entry)}`);
        continue;
      }
      const name = entry.trim();
      if (seen.has(name)) continue;
      if (functions.length >= MAX_CUSTOM_FUNCTIONS) {
        warn(`detection.functions exceeds maximum of ${MAX_CUSTOM_FUNCTIONS} entries; ignoring extra entries.`);
        break;
      }
      seen.add(name);
      functions.push(name);
    }
  } else {
    functions = [...(defaults.functions || [])];
  }

  let keyMatchReg;
  if (Array.isArray(rawObj.keyMatchReg)) {
    const seen = new Set();
    keyMatchReg = [];
    for (const entry of rawObj.keyMatchReg) {
      if (typeof entry !== 'string' || !entry) {
        warn(`Ignoring invalid detection.keyMatchReg entry: ${JSON.stringify(entry)}`);
        continue;
      }
      if (seen.has(entry)) continue;
      if (keyMatchReg.length >= MAX_KEY_MATCH_REG) {
        warn(`detection.keyMatchReg exceeds maximum of ${MAX_KEY_MATCH_REG} patterns; ignoring extra patterns.`);
        break;
      }
      const compiled = compileCustomRegex(entry, warn);
      if (!compiled) continue;
      seen.add(entry);
      keyMatchReg.push(entry);
    }
  } else {
    keyMatchReg = [...(defaults.keyMatchReg || [])];
  }

  const includeBuiltins = typeof rawObj.includeBuiltins === 'boolean'
    ? rawObj.includeBuiltins
    : (defaults.includeBuiltins ?? true);

  return { functions, keyMatchReg, includeBuiltins };
}

function compileCustomRegex(pattern, warn) {
  if (typeof pattern !== 'string' || !pattern) return null;
  if (compiledRegexCache.has(pattern)) {
    const cached = compiledRegexCache.get(pattern);
    if (!cached?.re && warn) {
      warn(cached?.warning || `Ignoring invalid detection.keyMatchReg pattern ${JSON.stringify(pattern)}`);
    }
    return cached?.re || null;
  }
  let entry = { re: null, warning: '' };
  try {
    // Use 'gd' without 'u'/'v' so existing i18n-ally regexes (e.g. `[[...]` or `\"` inside `[...]`) compile cleanly.
    const compiled = new RegExp(pattern, 'gd');
    const groupCount = (new RegExp(`(?:${pattern})|`).exec('')?.length || 1) - 1;
    if (groupCount < 1) {
      entry.warning = `Ignoring detection.keyMatchReg pattern ${JSON.stringify(pattern)} without a capture group; wrap the key in (...).`;
      if (warn) warn(entry.warning);
    } else {
      entry = { re: compiled, warning: '' };
    }
  } catch (error) {
    entry.warning = `Ignoring invalid detection.keyMatchReg pattern ${JSON.stringify(pattern)}: ${error.message}`;
    if (warn) warn(entry.warning);
  }
  if (compiledRegexCache.size >= MAX_COMPILED_REGEX_CACHE) compiledRegexCache.clear();
  compiledRegexCache.set(pattern, entry);
  return entry.re;
}

function resolveDetection(detection) {
  if (!detection || typeof detection !== 'object') return DEFAULT_CONFIG.detection;
  return normalizeDetectionConfig(detection, DEFAULT_CONFIG.detection);
}

function normalizePackageConfig(raw, inherited, warnings) {
  if (!raw || typeof raw !== 'object') return undefined;
  const root = typeof raw.root === 'string' && raw.root.trim()
    ? normalizeRelativePath(raw.root.trim())
    : undefined;
  if (!root) return undefined;
  return { root, ...normalizeProjectConfig(raw, inherited, warnings, { allowSensitiveTranslation: false }) };
}

function normalizeRelativePath(value) {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/g, '');
}

export function resolveProjectContext(filePath, workspaceRoot, config) {
  const normalizedWorkspaceRoot = normalizeFsPath(workspaceRoot);
  const normalizedFilePath = normalizeFsPath(filePath);
  const candidates = [
    { root: normalizedWorkspaceRoot, config: withoutPackages(config) },
    ...((config?.packages || []).map((pkg) => ({
      root: normalizeFsPath(joinFsPath(normalizedWorkspaceRoot, pkg.root)),
      config: withoutPackages(pkg),
    }))),
  ];

  return candidates
    .filter((candidate) => isPathInside(normalizedFilePath, candidate.root))
    .sort((a, b) => b.root.length - a.root.length)[0] || candidates[0];
}

function withoutPackages(config) {
  const { packages: _packages, ...rest } = config || normalizeI18nLensConfig();
  return rest;
}

function normalizeFsPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/g, '');
}

function joinFsPath(root, relative) {
  return root + '/' + normalizeRelativePath(relative || '');
}

function isPathInside(filePath, root) {
  return filePath === root || filePath.startsWith(root + '/');
}


export function didWatchedFileChange(previous, current) {
  return previous?.mtimeMs !== current?.mtimeMs;
}

export function flattenLocale(value, prefix = '', out = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    const fullKey = prefix ? prefix + '.' + key : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) flattenLocale(child, fullKey, out);
    else out[fullKey] = String(child);
  }
  return out;
}

export function getValueByKey(obj, key) {
  return key.split('.').reduce((acc, part) => (acc && Object.prototype.hasOwnProperty.call(acc, part) ? acc[part] : undefined), obj);
}

let lineCache0;
let lineCache1;

function getLineStarts(text) {
  if (lineCache0?.text === text) return lineCache0.starts;
  if (lineCache1?.text === text) return lineCache1.starts;
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  lineCache1 = lineCache0;
  lineCache0 = { text, starts };
  return starts;
}

export function offsetToPosition(text, offset = text.length) {
  const end = Math.trunc(offset) || 0;
  // Match String.slice(0, offset), including negative offsets from the end.
  const clamped = end < 0 ? Math.max(0, text.length + end) : Math.min(text.length, end);
  const starts = getLineStarts(text);
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (starts[mid] <= clamped) lo = mid;
    else hi = mid;
  }
  return { line: lo, character: clamped - starts[lo] };
}

const IDENT_CHAR_BEFORE_RE = /[\p{ID_Continue}$]$/u;

function hasIdentifierCharBefore(text, index) {
  return index > 0 && IDENT_CHAR_BEFORE_RE.test(text.slice(Math.max(0, index - 2), index));
}

function makeRange(text, start, end) {
  return { start: offsetToPosition(text, start), end: offsetToPosition(text, end) };
}

const SVELTE_OPEN_TAG_RE = /<([A-Za-z][\w:.-]*)(?=[\s/>]|$)/y;
const SVELTE_CLOSE_TAG_RE = /<\/[A-Za-z][\w:.-]*\s*>/y;
const SVELTE_DOCTYPE_RE = /<!DOCTYPE[^>]*>/iy;
const SVELTE_SCRIPT_END_RE = /<\/script\s*>/y;
const SVELTE_STYLE_END_RE = /<\/style\s*>/y;
const SVELTE_BLOCK_PREFIX_RE = /(?:(?:#(?:if|each|await|key|snippet)|:(?:else(?:\s+if)?|then|catch)|@(?:html|const|render|debug))\b|\/[A-Za-z][\w-]*(?=\s*\}))/y;
const JS_IDENTIFIER_RE = /[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*/uy;
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'yield', 'await',
  'in', 'of', 'instanceof', 'new', 'else', 'do',
]);
const CONTROL_FLOW_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function matchAt(re, text, offset) {
  re.lastIndex = offset;
  return re.exec(text);
}

function scanSvelteStyleBlock(text, start) {
  let quote;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 1;
    } else if (ch === '<' && matchAt(SVELTE_STYLE_END_RE, text, i)) {
      return SVELTE_STYLE_END_RE.lastIndex;
    }
  }
  return text.length;
}

function scanRegexLiteral(text, start, isSvelteScript, inTagHeader) {
  if (text[start - 1] === '<') return;
  if (!isSvelteScript && inTagHeader && text[start + 1] === '>') return;
  const lineBreak = /[\r\n\u2028\u2029]/;
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (lineBreak.test(ch)) return;
    if (ch === '\\') {
      if (lineBreak.test(text[++i])) return;
    } else if (ch === '[') {
      inClass = true;
    } else if (ch === ']') {
      inClass = false;
    } else if (!inClass) {
      if (isSvelteScript && ch === '<' && matchAt(SVELTE_SCRIPT_END_RE, text, i)) return;
      if (ch === '/') {
        let end = i + 1;
        while (end < text.length && /[A-Za-z]/.test(text[end])) end++;
        return end;
      }
    }
  }
}

// Lexical mask over mixed Vue/Svelte/TS/JSX text: returns opaque ranges
// (comments, plain strings, template-literal raw text, HTML comments, ordinary
// attribute values) plus interiors of plain HTML/JSX attributes. Those
// interiors look like `title="$t('…')"` but are static text, not real calls —
// extractI18nKeys skips them unless includeStaticAttrCalls (Inline only). Vue
// directive attribute values (`:x="…"`, `v-x="…"`, `@x="…"`, `#x="…"`),
// `${…}` interpolations, and (when `svelte` is true) `{…}` interpolations
// inside quoted HTML attributes stay transparent. Best-effort lexing only.
function computeOpaqueRanges(text, { svelte = false } = {}) {
  const ranges = [];
  const attrValues = [];
  const attrExpressions = [];
  const stack = [svelte ? { type: 'svelteMarkup' } : { type: 'code', depth: 0, canStartRegex: true }];
  const top = () => stack[stack.length - 1];
  function pushAttrExpression(type, quote, start) {
    const attr = { start, end: text.length, quote };
    attrExpressions.push(attr);
    stack.push({ type, attr, depth: 0, canStartRegex: true });
  }
  const angleRe = /[<>]/g;
  let nextAngle = svelte ? null : angleRe.exec(text);
  let lastAngle = -1;
  function flushMarkupText(frame, end) {
    if (frame.textStart !== undefined) {
      ranges.push({ start: frame.textStart, end, kind: 'text' });
      frame.textStart = undefined;
    }
  }
  let i = 0;
  while (i < text.length) {
    const f = top();
    const ch = text[i];
    if (f.type === 'svelteMarkup') {
      if (ch === '{') {
        flushMarkupText(f, i);
        stack.push({ type: 'svelteExpr', depth: 0, canStartRegex: true });
        i += 1 + (matchAt(SVELTE_BLOCK_PREFIX_RE, text, i + 1)?.[0].length ?? 0);
        continue;
      }
      if (ch === '<') {
        if (text.startsWith('<!--', i)) {
          flushMarkupText(f, i);
          stack.push({ type: 'htmlComment', start: i });
          i += 4;
          continue;
        }
        const doctype = matchAt(SVELTE_DOCTYPE_RE, text, i);
        const close = doctype ?? matchAt(SVELTE_CLOSE_TAG_RE, text, i);
        if (close) {
          flushMarkupText(f, i);
          if (doctype) ranges.push({ start: i, end: i + close[0].length, kind: 'comment' });
          i += close[0].length;
          continue;
        }
        const open = matchAt(SVELTE_OPEN_TAG_RE, text, i);
        if (open) {
          flushMarkupText(f, i);
          stack.push({
            type: 'svelteTag', tagName: open[1], start: i,
            rangeCount: ranges.length, attrCount: attrValues.length,
          });
          i += open[0].length;
          continue;
        }
      }
      f.textStart ??= i;
      i++;
      continue;
    }
    if (f.type === 'svelteTag') {
      const selfClosing = ch === '/' && text[i + 1] === '>';
      if (selfClosing || ch === '>') {
        stack.pop();
        i += selfClosing ? 2 : 1;
        if (!selfClosing && f.tagName === 'script') {
          stack.push({ type: 'svelteScript', canStartRegex: true });
        } else if (!selfClosing && f.tagName === 'style') {
          i = scanSvelteStyleBlock(text, i);
          ranges.length = f.rangeCount;
          attrValues.length = f.attrCount;
          ranges.push({ start: f.start, end: i, kind: 'comment' });
        }
      } else if (/\s/.test(ch)) {
        f.unquoted = false;
        i++;
      } else if (ch === '{') {
        f.unquoted ||= f.afterEq;
        f.afterEq = false;
        stack.push({ type: 'svelteExpr', depth: 0, canStartRegex: true });
        i++;
      } else if (f.afterEq && (ch === '"' || ch === "'")) {
        f.afterEq = false;
        const noInterpolate = f.tagName === 'script' || f.tagName === 'style';
        stack.push({ type: 'string', quote: ch, start: i, attrValue: true, noInterpolate });
        i++;
      } else if (f.afterEq || f.unquoted) {
        f.afterEq = false;
        f.unquoted = true;
        const start = i++;
        while (i < text.length && !/[{}\s>]/.test(text[i]) && !text.startsWith('/>', i)) i++;
        ranges.push({ start, end: i, kind: 'attr' });
      } else {
        f.afterEq = ch === '=';
        i++;
      }
      continue;
    }
    if (f.type === 'lineComment') {
      if (ch === '\n') { ranges.push({ start: f.start, end: i, kind: 'comment' }); stack.pop(); }
      i++;
      continue;
    }
    if (f.type === 'blockComment') {
      if (ch === '*' && text[i + 1] === '/') { ranges.push({ start: f.start, end: i + 2, kind: 'comment' }); stack.pop(); i += 2; continue; }
      i++;
      continue;
    }
    if (f.type === 'htmlComment') {
      if (ch === '-' && text[i + 1] === '-' && text[i + 2] === '>') { ranges.push({ start: f.start, end: i + 3, kind: 'comment' }); stack.pop(); i += 3; continue; }
      i++;
      continue;
    }
    if (f.type === 'string') {
      if (svelte && f.attrValue && !f.noInterpolate && ch === '{') {
        if (i > f.start) ranges.push({ start: f.start, end: i, kind: f.resumed ? 'attrTail' : 'attr' });
        stack.pop();
        pushAttrExpression('svelteAttrExpr', f.quote, i + 1);
        i++;
        continue;
      }
      if (!f.attrValue && ch === '\\') {
        i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (!f.attrValue && (ch === '\r' || ch === '\n')) {
        ranges.push({ start: f.start, end: i, kind: 'string', unclosed: true });
        stack.pop();
        i++;
        continue;
      }
      if (f.attrValue && !svelte && ch === '\\') { i += 2; continue; }
      if (ch === f.quote) {
        const kind = f.attrValue ? (f.resumed ? 'attrTail' : 'attr') : 'string';
        ranges.push({ start: f.start, end: i + 1, kind });
        if (f.attrValue && !f.resumed) attrValues.push({ start: f.start + 1, end: i });
        stack.pop();
      }
      i++;
      continue;
    }
    if (f.type === 'template') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { ranges.push({ start: f.start, end: i + 1, kind: f.dynamic ? 'dynamicTemplate' : 'template' }); stack.pop(); i++; continue; }
      if (ch === '$' && text[i + 1] === '{') {
        ranges.push({ start: f.start, end: i, kind: 'dynamicTemplate' });
        stack.pop();
        stack.push({ type: 'templateExpr', depth: 0, canStartRegex: true });
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (f.type === 'attrExpr' && f.depth === 0 && ch === f.attr.quote) {
      f.attr.end = i;
      stack.pop();
      i++;
      continue;
    }
    if (f.type === 'svelteScript' && ch === '<' && matchAt(SVELTE_SCRIPT_END_RE, text, i)) {
      stack.pop();
      i = SVELTE_SCRIPT_END_RE.lastIndex;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { stack.push({ type: 'lineComment', start: i }); i += 2; continue; }
    if (ch === '/' && text[i + 1] === '*') { stack.push({ type: 'blockComment', start: i }); i += 2; continue; }
    if (ch === '<' && text[i + 1] === '!' && text[i + 2] === '-' && text[i + 3] === '-') { stack.push({ type: 'htmlComment', start: i }); i += 4; continue; }
    if (/\s/.test(ch)) { i++; continue; }

    const previousToken = f.lastToken;
    f.lastToken = ch;
    const parens = f.parens?.length ?? 0;
    const tagHeader = f.openTags?.at(-1);
    const inTagHeader = tagHeader !== undefined && tagHeader.depth === f.depth && tagHeader.parens === parens;

    if (ch === '<' && (f.type === 'code' || f.type === 'templateExpr')) {
      if (!inTagHeader) {
        if (text[i - 1] !== '<' && /^[\p{ID_Start}$_]/u.test(text.slice(i + 1, i + 3))) {
          (f.openTags ??= []).push({ depth: f.depth, parens, angles: 1 });
        }
      } else if (text[i - 1] !== '<' && text[i + 1] !== '<' && text[i + 1] !== '=') {
        tagHeader.angles++;
      } else {
        f.openTags.pop();
      }
    } else if (inTagHeader) {
      if (ch === '>' && text[i - 1] !== '=') {
        if (--tagHeader.angles === 0) f.openTags.pop();
      } else if (
        ch === ';' || ch === '}' || ch === ')'
        || ((ch === '&' || ch === '|' || ch === '?') && text[i + 1] === ch)
        || (tagHeader.angles === 1 && (
          /[,?&|+*^!~%]/.test(ch)
          || (ch === '=' && text[i + 1] === '=')
          || (ch === ':' && !/[\w$[-]/.test(text[i + 1] || ''))
          || (ch === '-' && (!/[\w$]/.test(text[i - 1] || '') || !/[\w$]/.test(text[i + 1] || '')))
        ))
      ) {
        f.openTags.pop();
      }
    }

    if (ch === '/' && f.canStartRegex) {
      const end = scanRegexLiteral(text, i, f.type === 'svelteScript', inTagHeader && REGEX_PRECEDING_KEYWORDS.has(previousToken));
      if (end !== undefined) {
        ranges.push({ start: i, end, kind: 'comment' });
        f.canStartRegex = false;
        i = end;
        continue;
      }
    }

    if (ch === '(') {
      (f.parens ??= []).push(CONTROL_FLOW_KEYWORDS.has(previousToken));
      f.canStartRegex = true;
      i++;
      continue;
    }
    if (ch === ')') {
      f.canStartRegex = f.parens?.pop() === true;
      while (f.openTags?.length && f.openTags.at(-1).depth === f.depth && f.openTags.at(-1).parens > (f.parens?.length ?? 0)) f.openTags.pop();
      i++;
      continue;
    }
    if (ch === '{') {
      if (f.depth !== undefined) f.depth++;
      f.canStartRegex = true;
      i++;
      continue;
    }
    if (ch === '}') {
      if (f.type === 'templateExpr') {
        if (f.depth === 0) { stack.pop(); stack.push({ type: 'template', start: i + 1, dynamic: true }); }
        else f.depth--;
      } else if (f.type === 'svelteAttrExpr') {
        if (f.depth === 0) {
          f.attr.end = i;
          stack.pop();
          stack.push({ type: 'string', quote: f.attr.quote, start: i + 1, attrValue: true, resumed: true });
        } else f.depth--;
      } else if (f.type === 'svelteExpr' && f.depth === 0) {
        stack.pop();
      } else if (f.depth > 0) f.depth--;
      while (f.openTags?.length && f.openTags.at(-1).depth > f.depth) f.openTags.pop();
      f.canStartRegex = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      f.canStartRegex = false;
      if (!svelte && f.type === 'code' && isAttrExprQuote(text, i)) {
        pushAttrExpression('attrExpr', ch, i + 1);
      } else {
        while (nextAngle && nextAngle.index < i) {
          lastAngle = nextAngle.index;
          nextAngle = angleRe.exec(text);
        }
        const attrValue = f.type === 'code' && isPlainAttrQuote(text, i, lastAngle);
        stack.push({ type: 'string', quote: ch, start: i, attrValue });
      }
      i++;
      continue;
    }
    if (ch === '`') {
      f.canStartRegex = false;
      stack.push({ type: 'template', start: i, dynamic: false });
      i++;
      continue;
    }
    const identifier = matchAt(JS_IDENTIFIER_RE, text, i);
    if (identifier) {
      const word = identifier[0];
      if (previousToken !== '.') f.lastToken = word;
      f.canStartRegex = previousToken !== '.' && REGEX_PRECEDING_KEYWORDS.has(word);
      i += identifier[0].length;
      continue;
    }
    if ((ch === '+' || ch === '-') && text[i + 1] === ch) {
      f.canStartRegex = false;
      i += 2;
      continue;
    }
    f.canStartRegex = ch === '>'
      ? text[i - 1] === '='
      : (ch !== '.' && ch !== ']' && !/[0-9]/.test(ch));
    i++;
  }
  if (svelte) flushMarkupText(stack[0], text.length);
  while (stack.length > 1) {
    const f = stack.pop();
    if (f.start === undefined || f.type === 'svelteTag') continue;
    const kind = f.type === 'string'
      ? (f.attrValue ? (f.resumed ? 'attrTail' : 'attr') : 'string')
      : (f.type === 'template' ? (f.dynamic ? 'dynamicTemplate' : 'template') : 'comment');
    ranges.push({ start: f.start, end: text.length, kind, unclosed: f.type === 'string' || f.type === 'template' });
    if (f.attrValue && !f.resumed) attrValues.push({ start: f.start + 1, end: text.length });
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  return { ranges, attrValues, attrExpressions };
}

// A quote is a Vue directive attribute opener when preceded by `name=` where
// name is `:foo`, `@foo`, `#foo`, `v-foo`, or `ns:foo` (v-on:, v-bind:, …).
function isAttrExprQuote(text, quoteOffset) {
  const before = text.slice(Math.max(0, quoteOffset - 200), quoteOffset);
  return /(?:^|[\s<"'`])(?:[:@#][\w.:[\]-]*|[\w-]+:[\w.:[\]-]*|v-[\w.:[\]-]*)\s*=\s*$/.test(before);
}

function isAttrValueOpener(text, quoteOffset) {
  const before = text.slice(Math.max(0, quoteOffset - 80), quoteOffset);
  return /(?:^|[\s"'`/}])[\w.:[\]-]+\s*=\s*$/.test(before);
}

// Plain HTML/JSX attributes (`title="…"`, `alt='…'`) stay opaque as strings so
// apostrophes in values cannot swallow later code. Lookalike t() text inside
// them is not a real call (see extractI18nKeys includeStaticAttrCalls).
function isPlainAttrQuote(text, quoteOffset, lastAngle) {
  if (text[lastAngle] !== '<' || !/^[A-Za-z]$/.test(text[lastAngle + 1])) return false;
  return isAttrValueOpener(text, quoteOffset);
}

function findOpaqueRange(ranges, offset) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (offset < r.start) hi = mid - 1;
    else if (offset >= r.end) lo = mid + 1;
    else return r;
  }
  return undefined;
}

function isOpaque(ranges, offset) {
  return Boolean(findOpaqueRange(ranges, offset));
}

function overlapsOpaqueRange(ranges, start, end) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (end <= r.start) hi = mid - 1;
    else if (start >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function isCustomMatchAllowed(text, opaque, matchStart, keyStart, keyEnd) {
  const range = findOpaqueRange(opaque, keyStart);
  if (!range) return !overlapsOpaqueRange(opaque, keyStart, keyEnd);
  if (range.kind === 'comment' || range.kind === 'text' || range.kind === 'dynamicTemplate' || range.kind === 'attrTail') return false;
  // Key must stay within a single static string/template/attr segment.
  if (keyEnd > range.end) return false;
  if (range.start > matchStart) {
    const opener = text[range.start];
    if (opener !== "'" && opener !== '"' && opener !== '`') return false;
    for (let pos = matchStart; pos < range.start; pos++) {
      if (!isOpaque(opaque, pos) && /[\w$:=.([\]]/.test(text[pos])) return true;
    }
    return false;
  }
  // Lookbehind patterns whose match begins inside the literal or at its quote: accept only
  // when the key is the exact inner content of that literal, not nested inside
  // an outer string like `"l('fake')"`.
  return matchStart >= range.start && range.start === keyStart - 1 && range.end === keyEnd + 1;
}

export function extractI18nKeys(text, { includeStaticAttrCalls = false, detection, svelte = false } = {}) {
  const found = [];
  const resolved = resolveDetection(detection);
  const { ranges: opaque, attrValues, attrExpressions } = computeOpaqueRanges(text, { svelte });
  const context = { opaque, attrExpressions, svelte, staticAttrs: includeStaticAttrCalls ? attrValues : [] };

  if (resolved.includeBuiltins) {
    collectFunctionCallKeys(text, found, context, /(?:\x24tc?|\btc?|\bi18n\.tc?)\s*\(/g);
    collectFormatMessageKeys(text, found, opaque);
    const patterns = [
      // <i18n-t keypath="key"> (Vue I18n) and <Trans i18nKey="key"> (react-i18next)
      /\b(?:keypath|i18nKey)\s*=\s*(['"])([A-Za-z0-9_.:-]+)\1/g,
      /\bv-t\s*=\s*"'([A-Za-z0-9_.:-]+)'"/g,
      /\bv-t\s*=\s*'"([A-Za-z0-9_.:-]+)"'/g,
      /\bv-t\s*=\s*"\s*\{\s*path\s*:\s*(['"])([A-Za-z0-9_.:-]+)\1/g,
    ];
    for (const re of patterns) {
      let match;
      while ((match = re.exec(text))) {
        const before = text[match.index - 1];
        // Literal attribute only — bound directives (`:keypath`, `@`, `#`, `.prop`)
        // hold expressions handled by the call scanner, not a literal key.
        if (before !== undefined && /[\w:@#.-]/.test(before)) continue;
        if (isOpaque(opaque, match.index)) continue;
        const key = match[2] || match[1];
        const keyOffsetInMatch = match[0].lastIndexOf(key);
        const start = match.index + keyOffsetInMatch;
        const end = start + key.length;
        found.push({ key, range: makeRange(text, start, end), startOffset: start, endOffset: end });
      }
    }
  }

  if (resolved.functions.length > 0) {
    const escaped = [...resolved.functions].sort((a, b) => b.length - a.length).map(escapeRegExp);
    collectFunctionCallKeys(text, found, context, new RegExp(`(?:${escaped.join('|')})\\s*\\(`, 'g'), true);
  }

  if (resolved.keyMatchReg.length > 0) {
    collectCustomRegexKeys(text, found, opaque, resolved.keyMatchReg);
  }

  const bySpan = new Map();
  for (const item of found) {
    const spanKey = item.startOffset + ':' + item.endOffset;
    const existing = bySpan.get(spanKey);
    if (!existing || preferExtractedItem(existing, item)) bySpan.set(spanKey, item);
  }
  return [...bySpan.values()].sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
}

function preferExtractedItem(existing, candidate) {
  return candidate.call && (!existing.call
    || candidate.call.end - candidate.call.start > existing.call.end - existing.call.start);
}

function isSpanCoveredByExtractedKey(items, start, end) {
  return items.some((item) => item.call
    ? item.call.start <= start && end <= item.call.end
    : item.startOffset <= start && end <= item.endOffset);
}

function collectFunctionCallKeys(text, found, { opaque, staticAttrs, attrExpressions, svelte }, re, allowGeneralLiteral = false) {
  let interpolations;
  let match;
  while ((match = re.exec(text))) {
    const parenOffset = re.lastIndex - 1;
    if (hasIdentifierCharBefore(text, match.index)) continue;
    const inAttr = staticAttrs.some((r) => match.index >= r.start && match.index < r.end);
    if (!inAttr && isOpaque(opaque, match.index)) continue;
    const callText = readParens(text, parenOffset);
    if (!callText) continue;
    const argsStart = parenOffset + 1;
    const args = splitArgsWithOffsets(callText.slice(1, -1));
    const firstArg = args[0];
    if (!firstArg) continue;
    const attr = findOpaqueRange(attrExpressions, match.index);
    const arg = attr && !svelte ? decodeHTMLAttribute(firstArg.text) : firstArg.text;
    let keyArg = readStaticKeyArg(arg, allowGeneralLiteral, attr && svelte);
    if (!keyArg && allowGeneralLiteral && !svelte && /^['"].*\\/.test(arg)) {
      // Extract can emit JavaScript escapes to protect Vue interpolation delimiters.
      if (attr || findOpaqueRange(interpolations ??= templateInterpolations(text, opaque), match.index)) {
        try {
          const literal = parseExpression(arg);
          if (literal.type === 'StringLiteral' && literal.value && literal.end === arg.length) {
            keyArg = { key: literal.value, quote: arg[0] };
          }
        } catch {
          // The document can contain an incomplete literal while typing.
        }
      }
    }
    if (!keyArg) continue;
    const { key, quote } = keyArg;
    const start = argsStart + firstArg.start + 1;
    const end = argsStart + firstArg.end - 1;
    const params = args.slice(1);
    const paramsEdit = getParamsEdit(params, argsStart, args.at(-1).end);
    const paramsObject = extractParamsObject(params, argsStart);
    found.push({ key, range: makeRange(text, start, end), startOffset: start, endOffset: end, providedParams: collectParamNames(params), paramsEdit, paramsObject,
      call: { start: match.index, end: parenOffset + callText.length, argCount: args.length, quote } });
  }
}

const KEY_ESCAPE_RE = /\\['"`\\$]/g;
const SVELTE_ATTR_KEY_ESCAPE_RE = /\\(?:['"`\\$]|x(?:22|26|27|3[cCeE]))/g;

function unescapeStaticKey(raw, svelteAttr) {
  return raw.replace(svelteAttr ? SVELTE_ATTR_KEY_ESCAPE_RE : KEY_ESCAPE_RE, (escaped) => escaped.length === 2
    ? escaped[1]
    : String.fromCharCode(Number.parseInt(escaped.slice(2), 16)));
}

function readStaticKeyArg(arg, allowGeneralLiteral, svelteAttr) {
  if (!allowGeneralLiteral) {
    const match = arg.match(/^(['"])([A-Za-z0-9_.:-]+)\1$/);
    if (!match) return undefined;
    return { key: match[2], quote: match[1] };
  }
  const quote = arg[0];
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  const raw = arg.slice(1, -1);
  if (!raw || arg.at(-1) !== quote) return undefined;
  const escapes = svelteAttr ? SVELTE_ATTR_KEY_ESCAPE_RE : KEY_ESCAPE_RE;
  const unescaped = raw.replace(escapes, ' ');
  if (unescaped.includes(quote) || /[\\\r\n]/.test(unescaped)) return undefined;
  // Keep escaped characters in place while checking for interpolation starts.
  if (quote === '`' && unescaped.includes('${')) return undefined;
  return { key: unescapeStaticKey(raw, svelteAttr), quote };
}

function collectCustomRegexKeys(text, found, opaque, patterns) {
  if (text.length > MAX_CUSTOM_REGEX_FILE_SIZE) return;
  for (const pattern of patterns) {
    const re = compileCustomRegex(pattern);
    if (!re) continue;
    re.lastIndex = 0;
    try {
      let match;
      let steps = 0;
      while (steps++ < MAX_CUSTOM_REGEX_MATCHES && (match = re.exec(text))) {
        if (match[0].length === 0) {
          re.lastIndex = match.index + (text.codePointAt(match.index) > 0xffff ? 2 : 1);
        }
        let key;
        let start;
        let end;
        for (let i = 1; i < match.length; i++) {
          if (match[i] !== undefined && match.indices?.[i]) {
            key = match[i];
            [start, end] = match.indices[i];
            break;
          }
        }
        if (!key || start >= end) continue;
        if (!isCustomMatchAllowed(text, opaque, match.index, start, end)) continue;
        found.push({ key, range: makeRange(text, start, end), startOffset: start, endOffset: end });
      }
    } finally {
      re.lastIndex = 0;
    }
  }
}

function collectFormatMessageKeys(text, found, opaque) {
  const re = /\bformatMessage\s*\(/g;
  let match;
  while ((match = re.exec(text))) {
    if (hasIdentifierCharBefore(text, match.index)) continue;
    if (isOpaque(opaque, match.index)) continue;
    const parenOffset = re.lastIndex - 1;
    const callText = readParens(text, parenOffset);
    if (!callText) continue;
    const args = splitArgsWithOffsets(callText.slice(1, -1));
    const idArg = args[0]?.text || '';
    const keyMatch = idArg.match(/\bid\s*:\s*(['"])([A-Za-z0-9_.:-]+)\1(?=\s*[,}])/);
    if (!keyMatch) continue;
    const key = keyMatch[2];
    const start = parenOffset + 1 + args[0].start + keyMatch.index + keyMatch[0].lastIndexOf(key);
    const end = start + key.length;
    const paramsEdit = getParamsEdit(args.slice(1), parenOffset + 1, args.at(-1).end);
    const paramsObject = extractParamsObject(args.slice(1), parenOffset + 1);
    found.push({ key, range: makeRange(text, start, end), startOffset: start, endOffset: end, providedParams: collectParamNames(args.slice(1)), paramsEdit, paramsObject });
  }
}

// Read a balanced (...) starting at `start`.
function readParens(text, start) {
  if (text[start] !== '(') return undefined;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i + 2);
      if (end < 0) return undefined;
      i = end;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function splitArgs(text) {
  return splitArgsWithOffsets(text).map((arg) => arg.text);
}

function splitArgsWithOffsets(text) {
  const args = [];
  let start;
  let end;
  let rawStart = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      end = i + 1;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '/' && text[i + 1] === '/') {
      const newline = text.indexOf('\n', i + 2);
      if (newline < 0) break;
      i = newline;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (ch === ',' && depth === 0) {
      args.push(trimArg(text, start ?? i, end ?? i, rawStart, i));
      start = end = undefined;
      rawStart = i + 1;
      continue;
    }
    start ??= i;
    end = i + 1;
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
  }
  if (start !== undefined) args.push(trimArg(text, start, end, rawStart, text.length));
  return args;
}

function trimArg(text, start, end, rawStart, rawEnd) {
  // The scanner omits trivia from the semantic span. Keep the raw span for edits.
  return { text: text.slice(start, end), start, end, rawStart, rawEnd };
}

function getParamsEdit(args, argsStartOffset, lastArgEnd) {
  const objectArg = args.find((arg) => arg.text.startsWith('{') && arg.text.lastIndexOf('}') > 0);
  if (objectArg) {
    const closeBrace = objectArg.text.lastIndexOf('}');
    const lastProp = splitArgsWithOffsets(objectArg.text.slice(1, closeBrace)).at(-1);
    return {
      insertOffset: argsStartOffset + objectArg.start + 1 + (lastProp?.end ?? 0),
      prefix: lastProp ? ', ' : ' ',
    };
  }
  return { insertOffset: argsStartOffset + lastArgEnd, prefix: ', { ', suffix: ' }' };
}

function collectParamNames(args) {
  const params = new Set();
  for (const arg of args) {
    const trimmed = (typeof arg === 'string' ? arg : arg.text).trim();
    if (!trimmed.startsWith('{')) continue;
    const body = trimmed.slice(1, trimmed.lastIndexOf('}'));
    for (const part of splitArgs(body)) {
      const name = paramNameOf(part);
      if (name) params.add(name);
    }
  }
  return [...params].sort();
}

function paramNameOf(part) {
  const trimmed = String(part).trim();
  if (trimmed.startsWith('...')) return undefined;
  const m = trimmed.match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*(?::|$)/);
  return (m && (m[1] || m[2])) || undefined;
}

// Absolute span of the params object literal plus each top-level property's raw
// text, so a code action can rebuild the object with unused params removed.
function extractParamsObject(args, argsStartOffset) {
  const objectArg = args.find((arg) => arg.text.startsWith('{') && arg.text.lastIndexOf('}') > 0);
  if (!objectArg) return undefined;
  const start = argsStartOffset + objectArg.start;
  const body = objectArg.text.slice(1, objectArg.text.lastIndexOf('}'));
  const props = splitArgsWithOffsets(body).map((part) => {
    const trailingTrivia = body.slice(part.end, part.rawEnd);
    const end = trailingTrivia.trim() ? part.rawEnd : part.end;
    return { name: paramNameOf(part.text), text: body.slice(part.rawStart, end).trimStart() };
  });
  return { start, end: start + objectArg.text.length, props };
}

export function keyAtPosition(text, position, options = {}) {
  const offset = positionToOffset(text, position);
  return extractI18nKeys(text, options).find((item) => item.startOffset <= offset && offset <= item.endOffset);
}

// Reverse of Go to Definition: every range in `text` (source code) that uses `key`.
export function findCodeKeyRanges(text, key, options = {}) {
  return extractI18nKeys(text, options).filter((item) => item.key === key).map((item) => item.range);
}

export function positionToOffset(text, position) {
  const starts = getLineStarts(text);
  const line = Math.max(0, Math.ceil(position.line) || 0);
  const offset = starts[line] ?? text.length + 1 + line - starts.length;
  return offset + position.character;
}


export function collectLocaleWatchPaths(localeCache, localeDirs = []) {
  const paths = new Set(localeDirs.filter(Boolean));
  for (const locale of Object.values(localeCache || {})) {
    if (locale.path) paths.add(locale.path);
    for (const file of locale.files || []) paths.add(file);
  }
  return [...paths].sort();
}

export function findLocaleKeyTarget(locale, key, localeTexts = {}) {
  if (!locale || !Object.prototype.hasOwnProperty.call(locale.flat || {}, key)) return undefined;
  // Namespace specificity does not determine which file won during loading.
  const filePath = locale.keyFiles?.[key];
  if (!filePath) return undefined;
  const lookupKey = lookupKeyForLocaleFile(locale, filePath, key);
  if (lookupKey === undefined) return undefined;
  const text = localeTexts[filePath];
  const range = text ? localeKeyRange(text, lookupKey, /\.json$/i.test(filePath)) : undefined;
  return range ? { filePath, position: range.start, range } : { filePath };
}

function lookupKeyForLocaleFile(locale, filePath, key) {
  const prefix = locale.filePrefixes?.[filePath];
  if (prefix !== undefined) {
    if (!prefix) return key;
    return key.startsWith(prefix + '.') ? key.slice(prefix.length + 1) : undefined;
  }
  const isNestedLocaleFile = !locale.topLevelFiles?.includes(filePath) && normalizeFsPath(locale.path) !== normalizeFsPath(filePath);
  const stem = fileStem(filePath);
  if (isNestedLocaleFile && stem && stem !== 'index' && key.startsWith(stem + '.')) return key.slice(stem.length + 1);
  return key;
}

function fileStem(filePath) {
  const fileName = String(filePath || '').replace(/\\/g, '/').split('/').at(-1) || '';
  return fileName.replace(/\.[^.]+$/, '');
}

export function buildHoverMarkdown(key, locales) {
  const heading = '**' + formatCodeSpan(key) + '**';
  const names = Object.keys(locales).sort();
  if (names.length === 0) return heading + '\n\nNo locale JSON files found.';
  const lines = [heading, '', '| Locale | Text |', '|---|---|'];
  for (const name of names) {
    const value = locales[name].flat[key];
    lines.push('| ' + escapeMd(name) + ' | ' + escapeMd(value ?? 'Missing') + ' |');
  }
  return lines.join('\n');
}

function formatCodeSpan(value) {
  const singleLine = String(value).replace(/[\r\n]+/g, ' ');
  let longest = 0;
  for (const run of singleLine.match(/`+/g) || []) {
    if (run.length > longest) longest = run.length;
  }
  const fence = '`'.repeat(longest + 1);
  const needsPadding = singleLine.startsWith('`') || singleLine.endsWith('`') || (singleLine.startsWith(' ') && singleLine.endsWith(' ') && /\S/.test(singleLine));
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function escapeMd(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}

export function getDiagnostics(text, locales, options = {}) {
  const localeEntries = Object.entries(locales);
  if (localeEntries.length === 0) return [];

  return extractI18nKeys(text, options).flatMap((item) => {
    const missingLocales = localeEntries
      .filter(([, locale]) => !Object.prototype.hasOwnProperty.call(locale.flat, item.key))
      .map(([name]) => name)
      .sort();

    const diagnostics = [];
    if (missingLocales.length > 0) {
      const missingInAllLocales = missingLocales.length === localeEntries.length;
      diagnostics.push({
        severity: missingInAllLocales ? 1 : 2,
        range: item.range,
        message: missingInAllLocales
          ? 'Missing i18n key: ' + item.key
          : 'Missing i18n key "' + item.key + '" in locales: ' + missingLocales.join(', '),
        source: 'i18n-lens',
        data: { key: item.key, missingLocales, missingInAllLocales },
      });
    }
    if (missingLocales.length !== localeEntries.length) {
      diagnostics.push(...getParamDiagnostics(item, localeEntries));
      const consistency = getLocaleParamConsistency(item.key, locales);
      if (!consistency.consistent) diagnostics.push(paramInconsistencyDiagnostic(item.key, item.range, consistency.perLocale));
    }
    return diagnostics;
  });
}

function getParamDiagnostics(item, localeEntries) {
  if (!Array.isArray(item.providedParams)) return [];
  const required = collectRequiredParams(item.key, localeEntries);
  const provided = new Set(item.providedParams);
  const missing = required.filter((n) => !provided.has(n));
  const unused = item.providedParams.filter((n) => !required.includes(n));
  const diagnostics = [];
  if (missing.length > 0)
    diagnostics.push({ severity: 2, range: item.range, message: 'Missing i18n params for "' + item.key + '": ' + missing.join(', '), source: 'i18n-lens', data: { key: item.key, missingParams: missing } });
  if (unused.length > 0)
    diagnostics.push({ severity: 2, range: item.range, message: 'Unused i18n params for "' + item.key + '": ' + unused.join(', '), source: 'i18n-lens', data: { key: item.key, unusedParams: unused } });
  return diagnostics;
}

function collectRequiredParams(key, localeEntries) {
  const params = new Set();
  for (const [, locale] of localeEntries) {
    const value = locale.flat[key];
    if (value === undefined) continue;
    for (const name of extractPlaceholders(value)) params.add(name);
  }
  return [...params].sort();
}

// Compare the interpolation placeholders a key uses across every locale that
// defines it. `consistent` is false when two locales that both define the key
// carry different param sets (a translation forgot or renamed a placeholder).
// Locales that do not define the key are ignored — that is a missing-key concern.
export function getLocaleParamConsistency(key, locales) {
  const perLocale = [];
  for (const [name, locale] of Object.entries(locales || {})) {
    const value = locale.flat?.[key];
    if (value === undefined) continue;
    perLocale.push({ name, params: extractPlaceholders(value) });
  }
  const union = [...new Set(perLocale.flatMap((entry) => entry.params))].sort();
  const consistent = perLocale.length < 2
    || perLocale.every((entry) => entry.params.length === union.length && union.every((param) => entry.params.includes(param)));
  return { consistent, perLocale, union };
}

// Warnings for keys defined in `locale`'s file whose params disagree with the
// same key in other locales, anchored at each key's position in the file text.
export function getLocaleParamDiagnostics(locale, filePath, text, locales) {
  if (!locale?.flat) return [];
  const isJson = /\.json$/i.test(filePath);
  const jsonRoot = isJson ? parseJsonStructure(text, { allowDuplicates: true }) || null : undefined;
  const diagnostics = [];
  for (const key of Object.keys(locale.flat)) {
    const consistency = getLocaleParamConsistency(key, locales);
    if (consistency.consistent) continue;
    const lookupKey = lookupKeyForLocaleFile(locale, filePath, key);
    if (lookupKey === undefined) continue;
    const range = localeKeyRange(text, lookupKey, isJson, jsonRoot);
    if (range) diagnostics.push(paramInconsistencyDiagnostic(key, range, consistency.perLocale));
  }
  return diagnostics;
}

function paramInconsistencyDiagnostic(key, range, perLocale) {
  return {
    severity: 2,
    range,
    message: 'i18n params for "' + key + '" differ across locales — ' + formatPerLocaleParams(perLocale),
    source: 'i18n-lens',
    data: { key, paramInconsistency: perLocale },
  };
}

function formatPerLocaleParams(perLocale) {
  return perLocale
    .map((entry) => entry.name + ': ' + (entry.params.length ? entry.params.map((p) => '{' + p + '}').join(', ') : '(none)'))
    .join('; ');
}

export function getParamCodeActions(text, diagnostics = [], options = {}) {
  const items = extractI18nKeys(text, options);
  return diagnostics.flatMap((diagnostic) => {
    const item = items.find((candidate) => candidate.key === diagnostic.data?.key && sameRange(candidate.range, diagnostic.range));

    const missingParams = diagnostic.data?.missingParams;
    if (Array.isArray(missingParams) && missingParams.length > 0) {
      if (!item?.paramsEdit) return [];
      const newText = item.paramsEdit.prefix + missingParams.join(', ') + (item.paramsEdit.suffix || '');
      return [{
        title: 'Add missing i18n params: ' + missingParams.join(', '),
        diagnostic,
        edit: { range: makeRange(text, item.paramsEdit.insertOffset, item.paramsEdit.insertOffset), newText },
      }];
    }

    const unusedParams = diagnostic.data?.unusedParams;
    if (Array.isArray(unusedParams) && unusedParams.length > 0) {
      if (!item?.paramsObject) return [];
      const kept = item.paramsObject.props.filter((prop) => !unusedParams.includes(prop.name));
      const rebuilt = kept.length ? '{ ' + kept.map((prop) => prop.text).join(', ') + ' }' : '{}';
      return [{
        title: 'Remove unused i18n params: ' + unusedParams.join(', '),
        diagnostic,
        edit: { range: makeRange(text, item.paramsObject.start, item.paramsObject.end), newText: rebuilt },
      }];
    }

    return [];
  });
}

/**
 * If [contentStart, contentEnd) is translatable text inside a static attribute
 * value or a bound attribute's whole string literal, returns safe rewrite bounds.
 */
function attributeLiteralContext(text, contentStart, contentEnd) {
  const before = text.slice(0, contentStart);
  const after = text.slice(contentEnd);
  let bound = /(?:^|[\s>])(?::|v-bind:)([\w-]+)\s*=\s*(["'])\s*(['"]?)\s*$/.exec(before);
  let plain = !bound && /(?:^|[\s>])([\w-]+)\s*=\s*(["'])\s*$/.exec(before);
  const unquoted = !bound && !plain
    && (/(?:^|[\s>])(?::|v-bind:)([\w-]+)\s*=\s*$/.exec(before)
      || /(?:^|[\s>])([\w-]+)\s*=\s*$/.exec(before));
  if (unquoted && !/^[^\s"'=<>`]/.test(after)) {
    const attrStart = contentStart - unquoted[0].length + unquoted[0].search(/\S/);
    return { name: unquoted[1], openQuote: '"', innerQuote: '', attrStart, attrEnd: contentEnd };
  }
  const m = bound || plain;
  if (!m) return null;
  const name = m[1];
  const openQuote = bound ? bound[2] : plain[2];
  const innerQuote = bound?.[3] || '';
  const closeRe = innerQuote
    ? new RegExp(`^\\s*${escapeRegExp(innerQuote)}\\s*${escapeRegExp(openQuote)}`)
    : new RegExp(`^\\s*${escapeRegExp(openQuote)}`);
  const closeMatch = closeRe.exec(after);
  if (!closeMatch) return null;
  const attrStart = contentStart - m[0].length + m[0].search(/\S/);
  const attrEnd = contentEnd + closeMatch[0].length;
  return { name, openQuote, innerQuote, attrStart, attrEnd };
}

/**
 * "Extract to i18n key" for raw-text diagnostics (or raw text inside a selected
 * range). Key = `<prefix>.<slug>` where the prefix comes from deriveKeyPrefix
 * (nearest ancestor keys > file keys > file stem); always a new key (identical
 * text elsewhere is not reused; it may need a different translation).
 */
export function getExtractCodeActions(text, language, filePath, range, diagnostics = [], defaultFlat = {}, options = {}) {
  if (!['vue', 'html'].includes(language)) return [];
  const { includeBuiltins, functions } = resolveDetection(options.detection);
  if (!includeBuiltins && !functions.length) return [];
  let targets = diagnostics.filter((d) => d.code === 'raw-text');
  const start = range ? positionToOffset(text, range.start) : 0;
  const end = range ? positionToOffset(text, range.end) : 0;
  if (!targets.length && range) {
    // Selection: every loose candidate inside it. Cursor: the candidate under it.
    targets = getRawTextDiagnostics(text, language, true, true, options).filter((d) => {
      const s = positionToOffset(text, d.range.start);
      const e = positionToOffset(text, d.range.end);
      return end > start ? s >= start && e <= end : s <= start && start <= e;
    });
  }
  const calls = extractI18nKeys(text, { ...options, includeStaticAttrCalls: true });
  return targets.flatMap((diagnostic) => {
    const s = positionToOffset(text, diagnostic.range.start);
    const e = positionToOffset(text, diagnostic.range.end);
    if (isSpanCoveredByExtractedKey(calls, s, e)) return [];
    const value = text.slice(s, e).replace(/\s+/g, ' ');
    // v1: no entities or interpolation-like content; their decoded value is ambiguous.
    if (!value || /[&<>{}]/.test(value)) return [];
    let { prefix, source: keySource } = deriveKeyPrefix(text, language, filePath, s, e, defaultFlat, options);
    const slug = slugify(value);
    const collisionFlat = options.allLocalesFlat || defaultFlat;
    let key = uniqueKey(prefix + '.' + slug, collisionFlat);
    if (!key) return [];
    if (!functions.length && !BUILTIN_KEY_RE.test(key)) {
      const stem = fileStem(filePath);
      prefix = BUILTIN_KEY_RE.test(stem) ? stem : slugify(stem);
      keySource = 'filename';
      key = uniqueKey(prefix + '.' + slug, collisionFlat);
      if (!key) return [];
    }
    const callee = includeBuiltins && BUILTIN_KEY_RE.test(key) ? '$t' : functions[0];
    const attr = attributeLiteralContext(text, s, e);
    const edit = {
      range: makeRange(text, attr?.attrStart ?? s, attr?.attrEnd ?? e),
      newText: formatExtractCall(callee, key, attr),
    };
    return [{ title: `Extract to i18n key "${key}"`, diagnostic, key, keySource, value, edit }];
  });
}

function formatExtractCall(callee, key, attr) {
  if (attr) {
    const literal = escapeHtml(escapeJsString(key, "'"));
    return `:${attr.name}="${callee}(${literal})"`;
  }
  const quote = key.includes("'") && !key.includes('"') ? '"' : "'";
  const literal = key.includes(quote) || /[\\\r\n\u2028\u2029&<>{}]/.test(key)
    ? markupFreeJsString(key, quote)
    : quote + key + quote;
  return `{{ ${callee}(${literal}) }}`;
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** Lightweight tag-stack scan: returns elements { tag, start, end, attrs, openEnd }; void/self-closing ones span only their opening tag. */
function scanElements(text, opaque = computeOpaqueRanges(text).ranges) {
  const elements = [];
  const stack = [];
  const re = /<!--[\s\S]*?-->|<\/([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m;
  while ((m = re.exec(text))) {
    if (isOpaque(opaque, m.index)) continue;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const idx = stack.map((x) => x.tag).lastIndexOf(tag);
      if (idx < 0) continue;
      while (stack.length > idx) {
        const el = stack.pop();
        el.end = stack.length === idx ? re.lastIndex : m.index;
        elements.push(el);
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = { tag, start: m.index, end: text.length, attrs: m[3], openEnd: re.lastIndex };
      if (m[4] || VOID_ELEMENTS.has(tag)) {
        // Retain the opening span so attributes on <img> / <Component />
        // are not mistaken for text in an enclosing element.
        el.end = re.lastIndex;
        elements.push(el);
        continue;
      }
      if (tag === 'script' || tag === 'style') {
        const close = text.toLowerCase().indexOf('</' + tag, re.lastIndex);
        const stop = close < 0 ? text.length : text.indexOf('>', close) + 1 || text.length;
        el.end = stop;
        elements.push(el);
        re.lastIndex = stop;
        continue;
      }
      stack.push(el);
    }
  }
  while (stack.length) elements.push(stack.pop());
  return elements;
}

const SCRIPT_PARSE_OPTIONS = {
  sourceType: 'unambiguous',
  errorRecovery: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
};

// Babel's modern (TC39) and legacy decorator plugins are mutually exclusive;
// a file only has to parse under one of them.
function scriptPluginSets(dialect) {
  const syntax = dialect === 'typescript' ? ['typescript'] : dialect === 'typescriptreact' ? ['typescript', 'jsx'] : ['jsx'];
  return [[...syntax, 'decorators', 'decoratorAutoAccessors'], [...syntax, 'decorators-legacy']];
}

function hasCallAt(node, start, end) {
  while (node) {
    if (node.type === 'CallExpression' && node.start === start && node.end === end) return true;
    let next = null;
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue;
      for (const child of [].concat(node[key])) {
        if (child && typeof child.type === 'string' && child.start <= start && end <= child.end) { next = child; break; }
      }
      if (next) break;
    }
    node = next;
  }
  return false;
}

// Lexing cannot tell generics, comparisons, regexes, JSX text and code apart;
// only a parsed CallExpression qualifies. Parse failures offer nothing.
function isCallInScript(code, dialect, start, end) {
  return scriptPluginSets(dialect).some((plugins) => {
    try {
      return hasCallAt(parseScript(code, { ...SCRIPT_PARSE_OPTIONS, plugins }).program, start, end);
    } catch {
      return false;
    }
  });
}

function isCallInExpression(code, dialect, start, end) {
  try {
    return hasCallAt(parseExpression(code, { plugins: dialect === 'typescript' ? ['typescript'] : [], errorRecovery: true }), start, end);
  } catch {
    return false;
  }
}

/**
 * Vue (and the browser for in-DOM templates) decodes entities in `{{ }}` and
 * attribute values before evaluating them, so `a &lt; b ? t('k') : ''` is
 * judged on its decoded code. Returns the call's span inside that code.
 */
function decodedCall(raw, from, to, decode) {
  const code = decode(raw);
  const call = raw.slice(from, to);
  const pos = decode(raw.slice(0, from)).length;
  return code.slice(pos, pos + call.length) === call ? { code, start: pos, end: pos + call.length } : null;
}

// HTML attribute names are ASCII case-insensitive (`TYPE`); compiler-sfc reads
// SFC block attributes such as `lang` case-sensitively.
function staticAttr(element, name, html) {
  const prop = element.props.find((p) => p.type === NodeTypes.ATTRIBUTE && (html ? p.name.toLowerCase() : p.name) === name);
  return prop?.value?.content;
}

// True when [start, end) lies in a CDATA section of this TEXT node's source.
// Vue folds CDATA into the surrounding text node and its loc may start just
// after the `<![CDATA[` marker.
function inCdata(text, node, start, end) {
  let from = node.loc.start.offset;
  if (text.startsWith('<![CDATA[', from - 9)) from -= 9;
  const to = node.loc.end.offset;
  for (let i = text.indexOf('<![CDATA[', from); i >= 0 && i < to; i = text.indexOf('<![CDATA[', i)) {
    const close = text.indexOf(']]>', i + 9);
    const stop = close < 0 ? to : close + 3;
    if (i < end && start < stop) return true;
    i = stop;
  }
  return false;
}

function scriptDialect(lang) {
  if (lang === 'ts') return 'typescript';
  return lang === 'tsx' ? 'typescriptreact' : 'javascript';
}

// Vue reads any attribute name starting with these as a directive.
const DIRECTIVE_NAME = /^(?:v-|[:@#.])/i;

function attributeTarget(text, prop, start, end, dialect, lowercaseNames) {
  const callText = text.slice(start, end);
  if (prop.type === NodeTypes.ATTRIBUTE) {
    // Browsers lowercase attribute names before Vue sees an in-DOM template,
    // so `V-BIND:TITLE` is a binding there even though Vue's case-sensitive
    // parser saw a static attribute.
    if (lowercaseNames && DIRECTIVE_NAME.test(prop.name)) return null;
    // Static attribute text such as title="$t('key')" is a look-alike, not a call.
    if (!prop.value) return null;
    const raw = text.slice(prop.value.loc.start.offset, prop.value.loc.end.offset).replace(/^(["'])([\s\S]*)\1$/, '$2');
    if (raw.trim() !== callText) return null;
    return { kind: 'attribute', name: prop.name, bound: false, quote: '"', start: prop.loc.start.offset, end: prop.loc.end.offset };
  }
  // Only a whole, unmodified `:name` / `v-bind:name` binding can become a plain attribute.
  if (prop.name !== 'bind' || !prop.arg?.isStatic || prop.modifiers.length || !prop.exp) return null;
  const expStart = prop.exp.loc.start.offset;
  const raw = text.slice(expStart, prop.exp.loc.end.offset);
  const decoded = decodedCall(raw, start - expStart, end - expStart, decodeHTMLAttribute);
  if (!decoded || decoded.code.trim() !== callText || !isCallInExpression(decoded.code, dialect, decoded.start, decoded.end)) return null;
  const quote = /["']/.test(text[expStart - 1]) ? text[expStart - 1] : '"';
  // `:v-bind:title` binds an attribute literally named `v-bind:title`; written
  // as a plain attribute it would turn into a directive, so it stays bound.
  return { kind: 'attribute', name: prop.arg.content, bound: true, keepBound: DIRECTIVE_NAME.test(prop.arg.content), quote, start: prop.loc.start.offset, end: prop.loc.end.offset };
}

const TOLERATED_TEMPLATE_ERRORS = new Set([ErrorCodes.X_MISSING_END_TAG, ErrorCodes.UNEXPECTED_CHARACTER_IN_UNQUOTED_ATTRIBUTE_VALUE]);
// HTML's "JavaScript MIME type essence match" list plus module and JSX/Babel blocks.
const JS_SCRIPT_TYPES = new Set([
  '', 'module', 'text/jsx', 'text/babel',
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3',
  'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript',
]);

/**
 * Where a call sits in a Vue SFC or HTML document, from Vue's own template
 * parser (it understands `{{ }}`, directives and raw-text blocks). Returns
 * null whenever the context is not provably one of the rewritable kinds.
 */
function templateInlineTarget(text, language, start, end, lowercaseNames = language === 'html') {
  let root;
  let invalid = false;
  try {
    // Browsers end script/style raw text case-insensitively (`<SCRIPT>`);
    // Vue's parser only knows lowercase. Same-length rewrite keeps offsets.
    const source = language === 'vue' ? text : text.replace(/<(\/?)(script|style)(?=[\s/>])/gi, (_, slash, tag) => `<${slash}${tag.toLowerCase()}`);
    root = parseTemplate(source, {
      parseMode: language === 'vue' ? 'sfc' : 'html',
      comments: true,
      // Missing end tags and quotes inside unquoted values (browsers accept
      // both) keep node bounds intact; anything else, such as unclosed tags or
      // interpolations while typing, leaves the context unknown.
      onError: (error) => { if (!TOLERATED_TEMPLATE_ERRORS.has(error.code)) invalid = true; },
      onWarn: () => {},
    });
  } catch {
    return null;
  }
  if (invalid) return null;
  const sfcBlocks = language === 'vue' ? root.children.filter((n) => n.type === NodeTypes.ELEMENT) : [];
  const exprDialect = sfcBlocks.some((n) => n.tag === 'script' && /^tsx?$/.test(staticAttr(n, 'lang') || '')) ? 'typescript' : 'javascript';
  const ancestors = [];
  let parent = root;
  for (;;) {
    const node = parent.children?.find((n) => n.loc.start.offset <= start && end <= n.loc.end.offset);
    if (!node) return null;
    if (node.type === NodeTypes.ELEMENT) {
      if (language === 'vue' && parent === root && node.tag === 'template' && (staticAttr(node, 'lang') || 'html') !== 'html') return null;
      const prop = node.props.find((p) => p.loc.start.offset <= start && end <= p.loc.end.offset);
      if (prop) return attributeTarget(text, prop, start, end, exprDialect, lowercaseNames);
      ancestors.push(node);
      parent = node;
      continue;
    }
    if (node.type === NodeTypes.INTERPOLATION) {
      const exp = node.content;
      const expStart = exp.loc.start.offset;
      const decoded = decodedCall(text.slice(expStart, exp.loc.end.offset), start - expStart, end - expStart, decodeHTML);
      if (!decoded || !isCallInExpression(decoded.code, exprDialect, decoded.start, decoded.end)) return null;
      return { kind: 'interpolation', whole: decoded.code.trim() === text.slice(start, end), start: node.loc.start.offset, end: node.loc.end.offset };
    }
    if (node.type !== NodeTypes.TEXT) return null;
    if (parent.type === NodeTypes.ELEMENT && parent.tag === 'script') {
      const base = node.loc.start.offset;
      const code = text.slice(base, node.loc.end.offset);
      if (language === 'vue') return isCallInScript(code, scriptDialect(staticAttr(parent, 'lang')), start - base, end - base) ? { kind: 'script' } : null;
      const type = (staticAttr(parent, 'type', true) || '').trim().toLowerCase();
      if (JS_SCRIPT_TYPES.has(type)) return isCallInScript(code, 'javascript', start - base, end - base) ? { kind: 'script' } : null;
      if (type !== 'text/x-template') return null;
      // An in-DOM Vue template: its raw contents are compiled as a template,
      // without the browser lowercasing attribute names first.
      const inner = templateInlineTarget(code, 'html', start - base, end - base, false);
      return inner && ('start' in inner ? { ...inner, start: inner.start + base, end: inner.end + base } : inner);
    }
    if (parent.type === NodeTypes.ELEMENT && parent.tag === 'style') return null;
    // SFC text outside <template> (custom blocks, stray root text) is not markup.
    if (language === 'vue' && !ancestors.some((el) => el.tag === 'template' && sfcBlocks.includes(el))) return null;
    // CDATA exists only in SVG/MathML content and is never entity-decoded, so
    // HTML escaping would change it. Elsewhere (`<textarea>`) it is plain text.
    if (parent.type === NodeTypes.ELEMENT && parent.ns !== 0 && inCdata(text, node, start, end)) return null;
    return { kind: 'text' };
  }
}

function commonKeyPrefix(keys) {
  let common;
  for (const key of keys) {
    const parts = key.split('.').slice(0, -1);
    if (common === undefined) common = parts;
    else {
      let i = 0;
      while (i < common.length && i < parts.length && common[i] === parts[i]) i++;
      common = common.slice(0, i);
    }
  }
  return common && common.length ? common.join('.') : '';
}

const normalizeSegment = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Descend into an existing child group whose name matches an ancestor's id/data-anchor. */
function descendByAnchor(prefix, ancestors, flat) {
  const children = new Set();
  for (const k of Object.keys(flat)) {
    if (!k.startsWith(prefix + '.')) continue;
    const rest = k.slice(prefix.length + 1).split('.');
    if (rest.length > 1) children.add(rest[0]);
  }
  for (const el of ancestors) {
    const a = /(?:^|\s)(?:id|data-anchor)\s*=\s*(["'])([^"']+)\1/.exec(el.attrs);
    if (!a) continue;
    const want = normalizeSegment(a[2]);
    const hit = [...children].find((c) => normalizeSegment(c) === want);
    if (hit) return prefix + '.' + hit;
  }
  return prefix;
}

/**
 * Prefix for a new extracted key: common prefix of keys in the nearest ancestor
 * element that has any, else of all keys in the file, else the file stem.
 */
function deriveKeyPrefix(text, language, filePath, s, e, flat, options = {}) {
  const keys = extractI18nKeys(text, options);
  if (keys.length && (language === 'vue' || language === 'html')) {
    const ancestors = scanElements(text)
      .filter((el) => el.start <= s && el.end >= e && el.tag !== 'template')
      .sort((a, b) => (a.end - a.start) - (b.end - b.start));
    for (let i = 0; i < ancestors.length; i++) {
      const el = ancestors[i];
      const inside = keys.filter((k) => k.startOffset >= el.start && k.endOffset <= el.end).map((k) => k.key);
      if (!inside.length) continue;
      const prefix = commonKeyPrefix(inside);
      if (prefix) return { prefix: descendByAnchor(prefix, ancestors.slice(0, i + 1), flat), source: 'ancestor' };
      break;
    }
  }
  const filePrefix = commonKeyPrefix(keys.map((k) => k.key));
  if (filePrefix) return { prefix: filePrefix, source: 'file' };
  return { prefix: fileStem(filePath), source: 'filename' };
}

const HAS_HAN_RE = /\p{Script=Han}/u;
const HAS_KANA_OR_HANGUL_RE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function slugify(value) {
  if (HAS_HAN_RE.test(value) && !HAS_KANA_OR_HANGUL_RE.test(value)) {
    const tokens = pinyin(value, { toneType: 'none', v: true, nonZh: 'consecutive', type: 'array' })
      .flatMap((part) => part.toLowerCase().match(/[a-z0-9]+/g) || []);
    if (tokens.length) return tokens.slice(0, 6).join('_');
  }
  const words = value.toLowerCase().match(/[a-z0-9]+/g) || [];
  if (words.length) return words.slice(0, 4).join('_');
  // Other non-Latin text (Japanese, Korean, Cyrillic, etc.): deterministic FNV-1a hash.
  let hash = 0x811c9dc5;
  for (const ch of value) hash = Math.imul(hash ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return 'text_' + hash.toString(16);
}

function uniqueKey(base, flat) {
  const leaves = new Set(Object.keys(flat));
  const branches = new Set();
  for (const key of leaves) {
    for (let dot = key.indexOf('.'); dot !== -1; dot = key.indexOf('.', dot + 1)) branches.add(key.slice(0, dot));
  }
  const hasLeafAncestor = (key) => {
    for (let dot = key.indexOf('.'); dot !== -1; dot = key.indexOf('.', dot + 1)) {
      if (leaves.has(key.slice(0, dot))) return true;
    }
    return false;
  };
  const taken = (key) => leaves.has(key) || branches.has(key) || hasLeafAncestor(key);

  function allocate(candidate) {
    if (!candidate) return undefined;
    if (!taken(candidate)) return candidate;
    // Suffixing the last segment cannot escape a leaf ancestor (`Home` vs
    // `Home.hello_world_2`), so give up this candidate rather than loop.
    if (hasLeafAncestor(candidate)) return undefined;
    for (let n = 2; n <= 10000; n++) {
      const key = candidate + '_' + n;
      if (!taken(key)) return key;
    }
    return undefined;
  }

  // Prefixes that are already string leaves cannot host children. Drop those
  // segments and keep the rest under the longest still-object (or empty)
  // prefix: `hello.hello_world` with leaf `hello` → `hello_world`; `a.b.c.d`
  // with leaf `a.b` → `a.c.d`. Exact / descendant collisions still suffix
  // the last segment (`d_2`, `d_3`, …).
  const parts = base.split('.');
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const next = [...kept, parts[i]].join('.');
    if (i < parts.length - 1 && Object.hasOwn(flat, next)) continue;
    kept.push(parts[i]);
  }
  return allocate(kept.join('.'));
}

/**
 * "Inline as <locale>": replace a param-less t('key') call with locale text.
 * `language` is 'vue' | 'html' for template documents, otherwise
 * 'typescript' | 'typescriptreact' | 'javascript' (JSX enabled). Source files
 * only inline real call expressions, replaced by a JS string literal.
 */
export function getInlineCodeActions(text, language, range, locales = {}, options = {}) {
  if (language === 'svelte') return [];
  const isTemplate = language === 'vue' || language === 'html';
  const offset = positionToOffset(text, range.start);
  const endOffset = positionToOffset(text, range.end || range.start);
  // Cursor (or selection) must sit inside the call; a whole-file range offers nothing.
  const item = extractI18nKeys(text, { ...options, includeStaticAttrCalls: isTemplate }).find((c) => c.call && offset >= c.call.start && endOffset <= c.call.end);
  if (!item || item.call.argCount !== 1) return [];
  const { start, end, quote } = item.call;
  const target = isTemplate
    ? templateInlineTarget(text, language, start, end)
    : isCallInScript(text, language, start, end) && { kind: 'script' };
  if (!target) return [];
  return Object.entries(locales).flatMap(([name, locale]) => {
    const value = locale?.flat?.[item.key];
    if (typeof value !== 'string') return [];
    return [{ title: `Inline i18n key "${item.key}" as ${name}`, edit: inlineEdit(text, target, start, end, quote, value) }];
  });
}

function inlineEdit(text, target, start, end, quote, value) {
  const replace = (from, to, newText) => ({ range: makeRange(text, from, to), newText });
  if (target.kind === 'script') return replace(start, end, escapeJsString(value, quote));
  // Template text: `{{`/`}}` in the translation must not become a Vue interpolation.
  if (target.kind === 'text') return replace(start, end, escapeMarkup(value).replace(/\{/g, '&#123;').replace(/\}/g, '&#125;'));
  if (target.kind === 'interpolation') {
    // Without braces the whole `{{ t('key') }}` becomes plain text.
    if (target.whole && !/[{}]/.test(value)) return replace(target.start, target.end, escapeMarkup(value));
    // A JS literal with no markup-significant characters at all: entities
    // would change whether browser Vue re-decodes the whole expression, `<`
    // is parsed as a tag in in-DOM templates, and `}}` ends the interpolation.
    return replace(start, end, markupFreeJsString(value, quote));
  }
  // Braces stay inside a bound JS string, not a plain attribute Vue could re-read.
  if (target.bound && (target.keepBound || /[{}]/.test(value))) {
    const jsQuote = target.quote === '"' ? "'" : '"';
    return replace(target.start, target.end, `:${target.name}=${target.quote}${escapeHtml(escapeJsString(value, jsQuote), target.quote)}${target.quote}`);
  }
  return replace(target.start, target.end, `${target.name}="${escapeMarkup(value)}"`);
}

function markupFreeJsString(value, quote) {
  const escaped = value.replace(/[\\\n\r\u2028\u2029&<>"'`${}]/g, (ch) => {
    if (ch === '\\') return '\\\\';
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    return '\\u' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
  });
  return quote + escaped + quote;
}

function escapeHtml(value, quote = '"') {
  const escaped = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return quote === "'" ? escaped.replace(/'/g, '&#39;') : escaped.replace(/"/g, '&quot;');
}

// HTML parsing turns a literal CR (or CRLF) into LF; a character reference keeps it.
function escapeMarkup(value) {
  return escapeHtml(value).replace(/\r/g, '&#13;');
}

function escapeJsString(value, quote) {
  let escaped = String(value)
    .replace(/\\/g, '\\\\')
    .replace(new RegExp(escapeRegExp(quote), 'g'), '\\' + quote)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  if (quote === '`') escaped = escaped.replace(/\$\{/g, '\\${');
  // Break </script> / </style> so a generated literal cannot close an HTML
  // <script> / <style> element. `\/` is still `/` in JS string values.
  escaped = escaped.replace(/<\/(script|style)/gi, '<\\/$1');
  return quote + escaped + quote;
}

function sameRange(a, b) {
  return a?.start?.line === b?.start?.line
    && a?.start?.character === b?.start?.character
    && a?.end?.line === b?.end?.line
    && a?.end?.character === b?.end?.character;
}

export function extractPlaceholders(value) {
  const params = new Set();
  // ICU-style: {name, plural, ...} — extract top-level name, skip nested content
  let text = String(value);
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('{', cursor);
    if (open === -1) break;
    const head = text.slice(open).match(/^\{\s*([A-Za-z_$][\w$]*)\s*,/);
    if (head) {
      params.add(head[1]);
      let depth = 0, i = open;
      while (i < text.length) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}') { depth--; if (depth === 0) break; }
        i++;
      }
      text = text.slice(0, open) + ' '.repeat(i - open + 1) + text.slice(i + 1);
      cursor = open;
      continue;
    }
    cursor = open + 1;
  }
  const re = /\{\s*([A-Za-z_$][\w$]*)\s*\}/g;
  let m;
  while ((m = re.exec(text))) params.add(m[1]);
  return [...params].sort();
}

export function resolvePreferredLocale(locales, defaultLocale) {
  if (!locales || Object.keys(locales).length === 0) return undefined;
  if (locales[defaultLocale]) return locales[defaultLocale];

  const requested = normalizeLocaleName(defaultLocale);
  const entries = Object.entries(locales);
  const exactNormalized = entries.find(([name]) => normalizeLocaleName(name) === requested);
  if (exactNormalized) return exactNormalized[1];

  const requestedLanguage = requested.split('-')[0];
  const languageMatch = entries.find(([name]) => {
    const candidate = normalizeLocaleName(name);
    const candidateLanguage = candidate.split('-')[0];
    return candidateLanguage && requestedLanguage && candidateLanguage === requestedLanguage;
  });
  return languageMatch?.[1] || entries[0][1];
}

function normalizeLocaleName(name) {
  return String(name || '').trim().replace(/_/g, '-').toLowerCase();
}

const BUILTIN_KEY_RE = /^[A-Za-z0-9_.:-]+$/;
const BUILTIN_KEY_PREFIX_RE = /^[A-Za-z0-9_.:-]*/;

function escapeCompletionKey(key, quote, svelteAttrQuote = null) {
  const escaped = key.replace(/[\\'"`&<>]/g, (ch) => {
    // Svelte parses the JavaScript inside attribute braces before decoding HTML.
    if (svelteAttrQuote && (ch === svelteAttrQuote || '&<>'.includes(ch))) {
      return '\\x' + ch.charCodeAt(0).toString(16);
    }
    return ch === '\\' || ch === quote ? '\\' + ch : ch;
  });
  return quote === '`' ? escaped.replace(/\$\{/g, '\\${') : escaped;
}

export function getCompletions(prefix, locales, defaultLocale, replaceRange, context = {}) {
  const keys = new Set();
  for (const locale of Object.values(locales)) for (const key of Object.keys(locale.flat)) keys.add(key);
  const preferred = resolvePreferredLocale(locales, defaultLocale);
  return [...keys]
    .filter((key) => key.startsWith(prefix))
    .filter((key) => context.kind !== 'builtinAttr' || BUILTIN_KEY_RE.test(key))
    .filter((key) => !context.quote || !/[\r\n]/.test(key))
    .sort()
    .map((key) => {
      const item = { label: key, kind: 12, detail: preferred?.flat[key] || undefined };
      let newText = context.quote ? escapeCompletionKey(key, context.quote, context.svelte ? context.attrQuote : null) : key;
      if (context.attrQuote && !context.svelte) newText = escapeHtml(newText, context.attrQuote);
      if (replaceRange) item.textEdit = { range: replaceRange, newText };
      else item.insertText = newText;
      return item;
    });
}


export function getDefinitionLocaleOrder(locales, defaultLocale) {
  const localeList = Object.values(locales || {});
  const preferred = resolvePreferredLocale(locales, defaultLocale);
  if (!preferred) return localeList;
  return [preferred, ...localeList.filter((locale) => locale !== preferred)];
}

// Every locale that defines the key, with the default locale first, so
// Go to Definition can return one LSP Location per language file.
export function collectLocaleKeyTargets(locales, key, localeTexts = {}, defaultLocale) {
  return getDefinitionLocaleOrder(locales, defaultLocale)
    .map((locale) => findLocaleKeyTarget(locale, key, localeTexts))
    .filter((target) => target?.position);
}

// Inverse of findLocaleKeyTarget: given a caret position inside a locale file,
// return the full flattened key it points at (so Find References can jump back
// to the code). Reuses the same key->location logic as Go to Definition to stay
// consistent; precise for JSON, best-effort (line-based) for TS/JS locale modules.
export function localeKeyAtPosition(locale, filePath, text, position, { allowLineFallback = false } = {}) {
  if (!locale || !locale.flat || !text || !position) return undefined;
  const isJson = /\.json$/i.test(filePath);
  const jsonRoot = isJson ? parseJsonStructure(text, { allowDuplicates: true }) || null : undefined;
  let lineFallback;
  let lineFallbackCount = 0;
  for (const fullKey of Object.keys(locale.flat)) {
    const lookupKey = lookupKeyForLocaleFile(locale, filePath, fullKey);
    if (lookupKey === undefined) continue;
    const range = localeKeyRange(text, lookupKey, isJson, jsonRoot);
    if (!range || range.start.line !== position.line) continue;
    if (comparePosition(position, range.start) >= 0 && comparePosition(position, range.end) < 0) return fullKey;
    lineFallback = fullKey;
    lineFallbackCount++;
  }
  return (!isJson || allowLineFallback) && lineFallbackCount === 1 ? lineFallback : undefined;
}

function matchCompletionSuffix(before, re, opaque, boundaryRe) {
  let offset = 0;
  while (offset <= before.length) {
    const match = before.slice(offset).match(re);
    if (!match) return undefined;
    const index = offset + match.index;
    const hasBoundaryChar = boundaryRe
      ? boundaryRe.test(before[index - 1] || '')
      : hasIdentifierCharBefore(before, index);
    if (!isOpaque(opaque, index) && !hasBoundaryChar) {
      return match;
    }
    offset = index + 1;
  }
  return undefined;
}

export function getCompletionPrefix(text, position, options = {}) {
  return getCompletionContext(text, position, options)?.prefix;
}

const BUILTIN_COMPLETION_RULES = [
  /(?:\x24tc?|\btc?|\bi18n\.tc?)\s*\(\s*(['"])([A-Za-z0-9_.:-]*)$/,
  /\bformatMessage\s*\(\s*\{[^}]*?\bid\s*:\s*(['"])([A-Za-z0-9_.:-]*)$/,
];
const ATTR_COMPLETION_RULES = [
  /\b(?:keypath|i18nKey)\s*=\s*(['"])([A-Za-z0-9_.:-]*)$/,
  /\bv-t\s*=\s*"(')([A-Za-z0-9_.:-]*)$/,
  /\bv-t\s*=\s*'(")([A-Za-z0-9_.:-]*)$/,
  /\bv-t\s*=\s*"\s*\{\s*path\s*:\s*(['"])([A-Za-z0-9_.:-]*)$/,
];

function keyLiteralBody(quote, escapes) {
  const templateGuard = quote === '`' ? '(?!\\$\\{)' : '';
  return `(?:${escapes.source}|${templateGuard}[^${quote}\\\\\\r\\n])*`;
}

function hasBalancedKeyParens(rawPrefix, suffix) {
  let depth = 0;
  for (let i = 0; i < rawPrefix.length; i++) {
    const ch = rawPrefix[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
  }
  for (let i = 0; i < suffix.length; i++) {
    const ch = suffix[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function isValidCompletedCallLine(callPrefix, after, quoteEndIndex, suffix, attr, svelte) {
  const parenOffset = callPrefix.indexOf('(');
  let callArgsAndTail;
  let argQuoteEnd;
  if (attr && !svelte) {
    const attrClose = after.indexOf(attr.quote, quoteEndIndex + 1);
    const rawTail = attrClose < 0 ? after : after.slice(0, attrClose);
    const decodedArgsPrefix = decodeHTMLAttribute(callPrefix.slice(parenOffset));
    callArgsAndTail = 'f' + decodedArgsPrefix + decodeHTMLAttribute(rawTail);
    argQuoteEnd = 1 + decodedArgsPrefix.length + decodeHTMLAttribute(suffix).length;
  } else {
    const argsPrefix = callPrefix.slice(parenOffset);
    callArgsAndTail = 'f' + argsPrefix + after.slice(0, Math.min(after.length, quoteEndIndex + 4096));
    argQuoteEnd = 1 + argsPrefix.length + quoteEndIndex;
  }

  const { ranges } = computeOpaqueRanges(callArgsAndTail);
  const stack = [];
  let ri = 0;
  let callClose;
  for (let pos = 1; pos < callArgsAndTail.length;) {
    while (ri < ranges.length && ranges[ri].end <= pos) ri++;
    if (ri < ranges.length && pos >= ranges[ri].start) {
      if (ranges[ri].unclosed) return false;
      pos = ranges[ri].end;
      continue;
    }
    const ch = callArgsAndTail[pos];
    if (ch === '(') stack.push(')');
    else if (ch === '[') stack.push(']');
    else if (ch === '{') stack.push('}');
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return false;
      if (stack.length === 0) { callClose = pos; break; }
    }
    pos++;
  }
  if (callClose === undefined) return false;

  try {
    const ast = parseExpression(callArgsAndTail.slice(0, callClose + 1), { plugins: ['typescript', 'jsx'] });
    if (ast.type !== 'CallExpression' || ast.arguments[0]?.end !== argQuoteEnd + 1) return false;
  } catch {
    return false;
  }

  const lineBreak = /[\r\n\u2028\u2029]/;
  let tailEnd = callClose + 1;
  while (tailEnd < callArgsAndTail.length && !lineBreak.test(callArgsAndTail[tailEnd])) tailEnd++;

  let extraDepth = 0;
  let justClosedCall = true;
  let topLevelSemi = -1;
  let stopPos = tailEnd;
  for (let pos = callClose + 1; pos < tailEnd;) {
    while (ri < ranges.length && ranges[ri].end <= pos) ri++;
    if (ri < ranges.length && pos >= ranges[ri].start) {
      const r = ranges[ri];
      if (r.unclosed) return false;
      if (justClosedCall && r.kind === 'string') return false;
      if ((r.kind === 'string' || r.kind === 'template') && r.end <= tailEnd
        && /[\p{ID_Start}$_\d'"`\\]/u.test(callArgsAndTail[r.end] || '')) {
        return false;
      }
      if (r.kind !== 'comment') justClosedCall = false;
      pos = r.end;
      continue;
    }
    const ch = callArgsAndTail[pos];
    if (/\s/.test(ch)) { pos++; continue; }
    if (ch === '<' && extraDepth === 0 && /^<\/script\s*>/i.test(callArgsAndTail.slice(pos))) {
      stopPos = pos;
      break;
    }
    if (ch === '\\') return false;
    if (ch === '/' && callArgsAndTail[pos + 1] === '.' && !/[0-9]/.test(callArgsAndTail[pos + 2] || '')) return false;
    justClosedCall = false;
    if (ch === ';' && extraDepth === 0 && topLevelSemi < 0) topLevelSemi = pos;
    if (ch === '(' || ch === '[' || ch === '{') extraDepth++;
    else if (ch === '}') {
      if (extraDepth === 0) { stopPos = pos; break; }
      extraDepth--;
    } else if ((ch === ')' || ch === ']') && extraDepth > 0) {
      extraDepth--;
    }
    pos++;
  }

  if (topLevelSemi >= 0) {
    let stmtEnd = stopPos;
    if (extraDepth > 0) {
      stmtEnd = callArgsAndTail.length;
      for (let pos = tailEnd, rj = ri; pos < callArgsAndTail.length; pos++) {
        while (rj < ranges.length && ranges[rj].end <= pos) rj++;
        if (rj < ranges.length && pos >= ranges[rj].start) { pos = ranges[rj].end - 1; continue; }
        if (callArgsAndTail[pos] === '<' && /^<\/script\s*>/i.test(callArgsAndTail.slice(pos))) {
          stmtEnd = pos;
          break;
        }
      }
    }
    const afterSemi = callArgsAndTail.slice(topLevelSemi + 1, stmtEnd);
    if (/\S/.test(afterSemi)) {
      try {
        parseScript('for(;;)switch(0){case 0:' + afterSemi + '\n}', {
          ...SCRIPT_PARSE_OPTIONS,
          errorRecovery: false,
          allowSuperOutsideMethod: true,
          plugins: ['typescript', 'jsx'],
        });
      } catch {
        return false;
      }
    }
  }
  return true;
}

function completionCallSuffix(callPrefix, after, quote, rawPrefix = '', attr, svelte = false) {
  for (let i = 0; i < after.length && !/[\r\n\u2028\u2029]/.test(after[i]); i++) {
    const ch = after[i];
    if (attr && !svelte && ch === attr.quote) break;
    if (ch === '\\') {
      if (/[\r\n\u2028\u2029]/.test(after[i + 1])) break;
      i++;
    } else if (quote === '`' && ch === '$' && after[i + 1] === '{') {
      break;
    } else if (ch === quote) {
      if (i === 0) return '';
      const rest = after.slice(i + 1);
      const trivia = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*/.exec(rest)[0];
      const next = rest[trivia.length];
      if (next !== ',' && next !== ')') return '';
      const suffix = after.slice(0, i);
      if (!hasBalancedKeyParens(rawPrefix, suffix)
        || !isValidCompletedCallLine(callPrefix, after, i, suffix, attr, svelte)) {
        return '';
      }
      return suffix;
    }
  }
  return '';
}

function customCompletionContext(before, after, opaque, functions, attr, svelte) {
  const escaped = [...functions].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const quotes = ["'", '"', '`'];
  const svelteAttr = attr && svelte;
  const escapes = svelteAttr ? SVELTE_ATTR_KEY_ESCAPE_RE : KEY_ESCAPE_RE;
  const literal = quotes.map((quote) => `${quote}(${keyLiteralBody(quote, escapes)})`).join('|');
  const re = new RegExp(`(?:${escaped.join('|')})\\s*\\(\\s*(?:${literal})$`);
  const match = matchCompletionSuffix(before, re, opaque);
  if (!match) return undefined;
  const group = match.findIndex((value, index) => index > 0 && value !== undefined);
  const quote = quotes[group - 1];
  const rawPrefix = match[group];
  const literalPrefix = attr && !svelte ? decodeHTMLAttribute(rawPrefix) : rawPrefix;
  if (quote === '`' && after.startsWith('{') && /(?<!\\)(?:\\\\)*\$$/.test(literalPrefix)) return undefined;
  return {
    quote, kind: 'customCall', rawPrefix,
    prefix: unescapeStaticKey(literalPrefix, svelteAttr),
    suffix: completionCallSuffix(match[0], after, quote, rawPrefix, attr, svelte),
  };
}

export function getCompletionContext(text, position, options = {}) {
  const { detection, svelte = false } = options;
  const resolved = resolveDetection(detection);
  const before = text.slice(0, positionToOffset(text, position));
  const caretOffset = before.length;
  const after = text.slice(caretOffset);
  const { ranges: opaque, attrExpressions } = computeOpaqueRanges(before, { svelte });
  const attr = findOpaqueRange(attrExpressions, caretOffset - 1);
  let context;
  if (resolved.functions.length > 0) {
    context = customCompletionContext(before, after, opaque, resolved.functions, attr, svelte);
  }
  if (!context && resolved.includeBuiltins) {
    for (const re of BUILTIN_COMPLETION_RULES) {
      const match = matchCompletionSuffix(before, re, opaque);
      if (match) {
        context = { quote: match[1], rawPrefix: match[2], prefix: match[2], kind: 'builtinCall' };
        break;
      }
    }
  }
  if (!context && resolved.includeBuiltins) {
    for (const re of ATTR_COMPLETION_RULES) {
      const match = matchCompletionSuffix(before, re, opaque, /[\w$:@#.-]/);
      if (match) {
        context = { quote: match[1], rawPrefix: match[2], prefix: match[2], kind: 'builtinAttr' };
        break;
      }
    }
  }
  if (!context) return undefined;
  const { suffix = BUILTIN_KEY_PREFIX_RE.exec(after)[0], ...resolvedContext } = context;
  const literal = context.kind === 'builtinAttr' && findOpaqueRange(opaque, caretOffset - 1);
  return {
    ...resolvedContext,
    attrQuote: attr?.quote ?? (literal?.kind === 'attr' ? text[literal.start] : null),
    svelte,
    replaceRange: makeRange(text, caretOffset - context.rawPrefix.length, caretOffset + suffix.length),
  };
}

export function findJsonKeyLocation(jsonText, key) {
  return localeKeyRange(jsonText, key, true)?.start;
}

function localeKeyRange(text, key, isJson, jsonRoot = isJson ? parseJsonStructure(text, { allowDuplicates: true }) : undefined) {
  if (isJson) {
    const property = findJsonProperty(jsonRoot, key.split('.'));
    return property ? makeRange(text, property.start, property.end) : undefined;
  }
  const start = findLocaleKeyLocation(text, key);
  if (!start) return undefined;
  const offset = positionToOffset(text, start);
  const token = text.slice(offset).match(/^(?:'[^']*'|"[^"]*"|[\w$-]+)/);
  return token ? makeRange(text, offset, offset + token[0].length) : undefined;
}

// JSON.parse validates the grammar; this walk retains property-token and value
// boundaries for edits. Maps avoid prototype keys; duplicateKeys records per-object
// duplicates so writes refuse collisions on the target path while allowing local
// edits to unrelated paths, and read-only lookup follows JSON.parse's last-value semantics.
function parseJsonStructure(text, { allowDuplicates = false, duplicateRecords } = {}) {
  try { JSON.parse(text); } catch { return undefined; }
  let offset = 0;
  let duplicate = false;
  const whitespace = () => { while (/\s/.test(text[offset] || '') && offset < text.length) offset++; };
  function stringEnd() {
    offset++;
    while (offset < text.length) {
      if (text[offset] === '\\') offset += 2;
      else if (text[offset++] === '"') break;
    }
  }
  function value(prefix = '') {
    whitespace();
    const start = offset;
    const properties = text[offset] === '{' ? new Map() : undefined;
    const duplicateKeys = properties ? new Set() : undefined;
    const firstStarts = properties && duplicateRecords ? new Map() : undefined;
    if (properties) {
      offset++;
      whitespace();
      while (text[offset] !== '}') {
        const keyStart = offset;
        stringEnd();
        const keyEnd = offset;
        const key = JSON.parse(text.slice(keyStart, keyEnd));
        const fullKey = prefix ? prefix + '.' + key : key;
        whitespace();
        offset++; // colon
        const child = value(fullKey);
        if (properties.has(key)) {
          duplicate = true;
          duplicateKeys.add(key);
          if (duplicateRecords) {
            duplicateRecords.push({ key: fullKey, firstStart: firstStarts.get(key), start: keyStart, end: keyEnd });
          }
        } else if (firstStarts) {
          firstStarts.set(key, keyStart);
        }
        properties.set(key, { start: keyStart, end: keyEnd, value: child });
        whitespace();
        if (text[offset] !== ',') break;
        offset++;
        whitespace();
      }
      offset++;
    } else if (text[offset] === '[') {
      offset++;
      whitespace();
      while (text[offset] !== ']') {
        value(prefix);
        whitespace();
        if (text[offset] !== ',') break;
        offset++;
      }
      offset++;
    } else if (text[offset] === '"') {
      stringEnd();
    } else {
      while (offset < text.length && !/[\s,\]}]/.test(text[offset])) offset++;
    }
    return { start, end: offset, properties, duplicateKeys };
  }
  const root = value();
  return duplicate && !allowDuplicates ? undefined : root;
}

export function getLocaleDuplicateDiagnostics(filePath, text) {
  if (!/\.json$/i.test(String(filePath || '')) || typeof text !== 'string' || !text.trim()) return [];
  const duplicateRecords = [];
  const root = parseJsonStructure(text, { allowDuplicates: true, duplicateRecords });
  if (!root || duplicateRecords.length === 0) return [];
  return duplicateRecords.map(({ key, firstStart, start, end }) => ({
    severity: 2,
    code: 'duplicate-key',
    range: makeRange(text, start, end),
    message: `Duplicate JSON key "${key}" (first defined on line ${offsetToPosition(text, firstStart).line + 1})`,
    source: 'i18n-lens',
    data: { key, duplicateKey: true },
  }));
}

function findJsonProperty(node, parts) {
  if (!node?.properties) return undefined;
  let found;
  for (let count = 1; count <= parts.length; count++) {
    const property = node.properties.get(parts.slice(0, count).join('.'));
    if (!property) continue;
    const candidate = count === parts.length ? property : findJsonProperty(property.value, parts.slice(count));
    if (!candidate) continue;
    if (found) return undefined; // dotted and nested representations collide
    found = candidate;
  }
  return found;
}

// Insert/update only along an unambiguous object path. Existing scalar/array prefixes,
// duplicate properties on the target path, and existing non-empty values are never overwritten.
export function insertNestedJsonKey(jsonText, key, value = '') {
  return upsertNestedJsonKey(jsonText, key, value, { overwriteEmptyString: false });
}

export function upsertNestedJsonKey(jsonText, key, value = '', { overwriteEmptyString = false } = {}) {
  let node = parseJsonStructure(jsonText, { allowDuplicates: true });
  let parts = key.split('.');
  if (!node?.properties || parts.some((part) => !part)) return undefined;
  let depth = 0;
  while (true) {
    const matches = [];
    for (let count = 1; count <= parts.length; count++) {
      const candidateKey = parts.slice(0, count).join('.');
      const property = node.properties.get(candidateKey);
      if (property) matches.push({ count, key: candidateKey, property });
    }
    if (!matches.length) break;
    if (matches.length !== 1) return undefined;
    const { count, key: matchedKey, property } = matches[0];
    // Refuse if the matched key or any ancestor segment on our write path is duplicated.
    if (node.duplicateKeys?.has(matchedKey)) return undefined;
    if (count === parts.length) {
      if (!overwriteEmptyString || property.value.properties || jsonText[property.value.start] !== '"') {
        return undefined;
      }
      let current;
      try { current = JSON.parse(jsonText.slice(property.value.start, property.value.end)); } catch { return undefined; }
      if (current !== '') return undefined;
      return jsonText.slice(0, property.value.start)
        + JSON.stringify(value)
        + jsonText.slice(property.value.end);
    }
    if (!property.value.properties) return undefined;
    parts = parts.slice(count);
    node = property.value;
    depth++;
  }
  const eol = jsonText.includes('\r\n') ? '\r\n' : '\n';
  const unit = detectIndentUnit(jsonText);
  const firstProperty = node.properties.values().next().value;
  const lineStart = firstProperty ? jsonText.lastIndexOf('\n', firstProperty.start) + 1 : -1;
  const existingIndent = firstProperty ? jsonText.slice(lineStart, firstProperty.start) : '';
  const indent = firstProperty && /^[ \t]+$/.test(existingIndent) ? existingIndent : unit.repeat(depth + 1);
  const snippet = buildNestedProperty(parts, value, indent, unit, eol);
  let contentEnd = node.end - 1;
  while (contentEnd > node.start + 1 && /\s/.test(jsonText[contentEnd - 1])) contentEnd--;
  if (!node.properties.size) {
    return jsonText.slice(0, node.start + 1) + eol + snippet + eol + indent.slice(0, -unit.length) + jsonText.slice(node.end - 1);
  }
  return jsonText.slice(0, contentEnd) + ',' + eol + snippet + jsonText.slice(contentEnd);
}

function detectIndentUnit(jsonText) {
  const match = jsonText.match(/\n([ \t]+)\S/);
  return match ? match[1] : '  ';
}

function buildNestedProperty(parts, value, indent, unit, eol) {
  const keyStr = JSON.stringify(parts[0]);
  if (parts.length === 1) return indent + keyStr + ': ' + JSON.stringify(value);
  return indent + keyStr + ': {' + eol + buildNestedProperty(parts.slice(1), value, indent + unit, unit, eol) + eol + indent + '}';
}


// File and directory namespaces are applied by the loader, not the parser.
export function parseTsLocaleModule(text, fileName = 'index.ts') {
  const result = {};
  const stem = fileName.replace(/\.[cm]?[tj]sx?$/i, '');
  const exportObject = extractObjectAfter(text, /export\s+default\s*/g);
  if (exportObject) {
    Object.assign(result, flattenJsObjectLiteral(exportObject));
  }

  if (stem === 'index') {
    const constRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;
    let match;
    while ((match = constRe.exec(text))) {
      const objectStart = text.indexOf('{', match.index);
      const objectText = readBalanced(text, objectStart);
      if (objectText) Object.assign(result, flattenJsObjectLiteral(objectText, match[1]));
    }
  }
  return result;
}

function extractObjectAfter(text, re) {
  const match = re.exec(text);
  if (!match) return undefined;
  const start = text.indexOf('{', match.index + match[0].length);
  if (start === -1) return undefined;
  return readBalanced(text, start);
}

function readBalanced(text, start) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function flattenJsObjectLiteral(objectText, prefix = '', out = {}) {
  const body = objectText.replace(/^\s*\{/, '').replace(/\}\s*$/, '');
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,;]/.test(body[i])) i++;
    if (body.startsWith('//', i)) { const end = body.indexOf('\n', i); i = end === -1 ? body.length : end + 1; continue; }
    if (body.startsWith('/*', i)) { const end = body.indexOf('*/', i + 2); i = end === -1 ? body.length : end + 2; continue; }
    const keyMatch = body.slice(i).match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$-]*))\s*:/);
    if (!keyMatch) { i++; continue; }
    const key = keyMatch[1] || keyMatch[2];
    i += keyMatch[0].length;
    while (i < body.length && /\s/.test(body[i])) i++;
    const fullKey = prefix ? prefix + '.' + key : key;
    if (body[i] === '{') {
      const nested = readBalanced(body, i);
      if (!nested) break;
      flattenJsObjectLiteral(nested, fullKey, out);
      i += nested.length;
      continue;
    }
    const value = readJsValue(body, i);
    if (value) {
      if (value.kind === 'string') out[fullKey] = value.value;
      i = value.end;
    } else i++;
  }
  return out;
}

function readJsValue(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  let value = '';
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (escaped) { value += ch; escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === quote) return { kind: 'string', value, end: i + 1 };
    value += ch;
  }
  return undefined;
}

export function findLocaleKeyLocation(text, key) {
  const parts = key.split('.');
  const last = parts[parts.length - 1];
  const re = new RegExp('(?:["\\\']' + escapeRegExp(last) + '["\\\']|' + escapeRegExp(last) + ')\\s*:', 'g');
  const match = re.exec(text);
  return match ? offsetToPosition(text, match.index) : undefined;
}


export function getInlayHints(text, range, locales, defaultLocale, options = {}, extractOptions = {}) {
  if (options.enabled === false) return [];
  const maxLength = options.maxLength ?? DEFAULT_CONFIG.inlayHints.maxLength;
  const preferred = resolvePreferredLocale(locales, defaultLocale);
  if (!preferred) return [];
  const mergedExtractOptions = {
    detection: extractOptions.detection ?? options.detection,
    svelte: extractOptions.svelte ?? options.svelte ?? false,
  };

  return extractI18nKeys(text, mergedExtractOptions)
    .filter((item) => isPositionInRange(item.range.start, range))
    .map((item) => {
      const value = preferred.flat[item.key];
      if (value === undefined) return undefined;
      return {
        position: inlayPositionAfterKeyLiteral(text, item),
        label: truncateInlayText(value, maxLength),
        paddingLeft: true,
        tooltip: value,
      };
    })
    .filter(Boolean);
}

function inlayPositionAfterKeyLiteral(text, item) {
  const next = text[item.endOffset];
  const offset = (next === '"' || next === "'" || next === '`') ? item.endOffset + 1 : item.endOffset;
  return offsetToPosition(text, offset);
}

function isPositionInRange(position, range) {
  if (!range) return true;
  return comparePosition(position, range.start) >= 0 && comparePosition(position, range.end) <= 0;
}

function comparePosition(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

function truncateInlayText(value, maxLength) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, Math.max(0, maxLength - 1)) + '…';
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
