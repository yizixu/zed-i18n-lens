import {
  ALLOWED_API_KEY_ENV_RE,
  DEFAULT_CONFIG,
  extractPlaceholders as extractCoreParams,
  validateOpenAiBaseUrl,
} from './core.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const OFFICIAL_OPENAI_HOSTNAME = 'api.openai.com';
const PLACEHOLDER_RE = /\{\{[^{}\r\n]+\}\}|\{\s*[$A-Za-z0-9_.-]+\s*\}|%(?:\d+\$)?[sdifuxXoObc]|@(?:\.[A-Za-z_][\w-]*)?:[A-Za-z0-9_.-]+/g;
const COMPLEX_ICU_RE = /\{\s*[$A-Za-z_][\w.-]*\s*,/i;

export function sanitizeErrorMessage(message, secret = '') {
  let text = String(message || 'Unknown error');
  if (secret && typeof secret === 'string' && secret.length >= 4) {
    text = text.split(secret).join('[REDACTED]');
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 200 ? text.slice(0, 197) + '...' : text;
}

export function resolveApiKey(translationConfig = {}, env = process.env) {
  const provider = translationConfig.provider || DEFAULT_CONFIG.translation.provider;

  const inlineKey = typeof translationConfig.apiKey === 'string' ? translationConfig.apiKey.trim() : '';
  const configuredEnv = typeof translationConfig.apiKeyEnv === 'string' ? translationConfig.apiKeyEnv.trim() : '';
  if (configuredEnv) {
    // Explicit apiKeyEnv must never silently fall back to OPENAI_API_KEY / GOOGLE_TRANSLATE_API_KEY.
    if (!ALLOWED_API_KEY_ENV_RE.test(configuredEnv)) return '';
    const val = env && typeof env[configuredEnv] === 'string' ? env[configuredEnv].trim() : '';
    return val || inlineKey;
  }

  let defaults = [];
  if (provider === 'openai') {
    const urlCheck = validateOpenAiBaseUrl(translationConfig.baseUrl || DEFAULT_CONFIG.translation.baseUrl);
    if (urlCheck.ok) {
      const hostname = new URL(urlCheck.url).hostname.toLowerCase();
      if (urlCheck.isLoopback) {
        // Never transmit OPENAI_API_KEY automatically over loopback endpoints (e.g. Ollama).
        defaults = ['I18N_LENS_OPENAI_API_KEY', 'OLLAMA_API_KEY'];
      } else if (hostname === OFFICIAL_OPENAI_HOSTNAME) {
        defaults = ['I18N_LENS_OPENAI_API_KEY', 'OPENAI_API_KEY'];
      } else {
        // Third-party OpenAI-compatible endpoints must declare apiKeyEnv (or I18N_LENS_OPENAI_API_KEY)
        // so OPENAI_API_KEY is never leaked cross-endpoint.
        defaults = ['I18N_LENS_OPENAI_API_KEY'];
      }
    }
  } else if (provider === 'google') {
    defaults = ['I18N_LENS_GOOGLE_API_KEY', 'GOOGLE_TRANSLATE_API_KEY'];
  }

  for (const envName of defaults) {
    const val = env && typeof env[envName] === 'string' ? env[envName].trim() : '';
    if (val) return val;
  }

  return inlineKey;
}

export function resolveMappedLocale(locale, localeMap = {}) {
  const raw = String(locale || '').trim();
  if (!raw) return '';
  if (localeMap && typeof localeMap === 'object' && Object.hasOwn(localeMap, raw)) {
    return String(localeMap[raw]).trim();
  }
  return raw;
}

export function toGoogleLang(locale, localeMap = {}) {
  const mapped = resolveMappedLocale(locale, localeMap).replace(/_/g, '-');
  if (!mapped) return '';
  const lower = mapped.toLowerCase();
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh-hans' || lower.startsWith('zh-hans-')) {
    return 'zh-CN';
  }
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower === 'zh-hant' || lower.startsWith('zh-hant-')) {
    return 'zh-TW';
  }
  const primary = lower.split('-')[0];
  return primary || '';
}

export function hasComplexIcuSyntax(text) {
  return typeof text === 'string' && COMPLEX_ICU_RE.test(text);
}

export function extractPlaceholders(text) {
  if (typeof text !== 'string' || !text) return [];
  const matches = text.match(PLACEHOLDER_RE);
  return matches ? [...matches] : [];
}

function normalizePlaceholderToken(token) {
  if (token.startsWith('{') && !token.startsWith('{{') && token.endsWith('}')) {
    return `{${token.slice(1, -1).trim()}}`;
  }
  return token;
}

function multisetKeyCounts(items) {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) || 0) + 1);
  return counts;
}

function hasBalancedBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function extractIcuHeads(text) {
  const heads = [];
  const re = /\{\s*([$A-Za-z_][\w.-]*)\s*,\s*([A-Za-z]+)/g;
  let match;
  while ((match = re.exec(String(text || '')))) {
    heads.push(`${match[1]}:${match[2].toLowerCase()}`);
  }
  return heads.sort();
}

function sameStringArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function verifyPlaceholdersPreserved(sourceText, translatedText) {
  if (typeof translatedText !== 'string' || !translatedText.trim()) return false;
  if (hasBalancedBraces(sourceText) && !hasBalancedBraces(translatedText)) return false;

  // Must remain consistent with diagnostic-layer extractPlaceholders so writing
  // the translation never introduces parameter-mismatch warnings.
  if (!sameStringArray(extractCoreParams(sourceText), extractCoreParams(translatedText))) {
    return false;
  }

  const sourceTokens = extractPlaceholders(sourceText).map(normalizePlaceholderToken);
  const translatedTokens = extractPlaceholders(translatedText).map(normalizePlaceholderToken);

  if (hasComplexIcuSyntax(sourceText)) {
    if (!sameStringArray(extractIcuHeads(sourceText), extractIcuHeads(translatedText))) {
      return false;
    }
    const expectedSet = new Set(sourceTokens);
    const actualSet = new Set(translatedTokens);
    if (expectedSet.size !== actualSet.size) return false;
    for (const token of expectedSet) {
      if (!actualSet.has(token)) return false;
    }
    return true;
  }

  const expected = multisetKeyCounts(sourceTokens);
  const actual = multisetKeyCounts(translatedTokens);
  if (expected.size !== actual.size) return false;
  for (const [token, count] of expected.entries()) {
    if (actual.get(token) !== count) return false;
  }
  return true;
}

function choosePlaceholderPrefix(text) {
  let prefix = '__PH';
  let suffix = 0;
  while (text.includes(prefix)) {
    prefix = `__I18NPH${suffix++}_`;
  }
  return prefix;
}

export function maskPlaceholders(text) {
  const source = String(text || '');
  const prefix = choosePlaceholderPrefix(source);
  const tokens = [];
  const masked = source.replace(PLACEHOLDER_RE, (match) => {
    const index = tokens.length;
    tokens.push(match);
    return `{${prefix}${index}__}`;
  });
  return { masked, tokens, prefix };
}

export function unmaskPlaceholders(text, tokens, prefix = '__PH') {
  if (!tokens || tokens.length === 0) return String(text || '');
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`[{｛]\\s*${escapedPrefix}(\\d+)__\\s*[}｝]`, 'gi');
  return String(text || '').replace(re, (full, idx) => {
    const i = Number(idx);
    return Number.isInteger(i) && i >= 0 && i < tokens.length ? tokens[i] : full;
  });
}

function tryExtractJsonObjectFromText(text) {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf('{', searchFrom);
    if (start < 0) return undefined;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') { i++; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        // Keep scanning subsequent `{` candidates (e.g. after prose containing `{name}`).
      }
    }
    searchFrom = start + 1;
  }
  return undefined;
}

export function parseOpenAiJsonObject(content) {
  if (typeof content !== 'string' || !content.trim()) return undefined;
  let cleaned = content
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) {
    const fromFence = tryExtractJsonObjectFromText(fence[1].trim());
    if (fromFence) return fromFence;
  }
  return tryExtractJsonObjectFromText(cleaned);
}

function buildOpenAiEndpoint(baseUrl) {
  const url = new URL(baseUrl);
  const cleanPath = url.pathname.replace(/\/+$/, '');
  url.pathname = cleanPath.endsWith('/chat/completions') ? cleanPath : `${cleanPath}/chat/completions`;
  return url.toString();
}

async function readResponseTextWithLimit(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Translation response exceeded maximum size of ${maxBytes} bytes`);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Translation response exceeded maximum size of ${maxBytes} bytes`);
  }
  return text;
}

async function fetchJsonWithGuard(fetchImpl, url, init, timeoutMs, secret) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  let rawBody;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error', signal });
    rawBody = await readResponseTextWithLimit(response);
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    if (isTimeout) throw new Error(`Request timed out after ${timeoutMs}ms`);
    const baseMsg = error?.message || String(error);
    const causeMsg = error?.cause?.message && !baseMsg.includes(error.cause.message)
      ? `${baseMsg} (${error.cause.message})`
      : baseMsg;
    throw new Error(sanitizeErrorMessage(causeMsg, secret));
  }
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status}: ${sanitizeErrorMessage(rawBody || response.statusText, secret)}`);
    err.status = response.status;
    throw err;
  }
  try {
    return JSON.parse(rawBody);
  } catch {
    const err = new Error(`Non-JSON response from translation endpoint: ${sanitizeErrorMessage(rawBody, secret)}`);
    err.nonJson = true;
    throw err;
  }
}

async function translateWithOpenAi({ text, key, sourceLocale, targetLocales, config, apiKey, fetchImpl }) {
  const urlCheck = validateOpenAiBaseUrl(config.baseUrl || DEFAULT_CONFIG.translation.baseUrl);
  if (!urlCheck.ok) return { translations: {}, skipped: [], error: urlCheck.error };
  if (!urlCheck.isLoopback && !apiKey) {
    const configuredEnv = typeof config.apiKeyEnv === 'string' ? config.apiKeyEnv.trim() : '';
    const hint = configuredEnv
      ? `environment variable ${configuredEnv} is not set`
      : 'set apiKeyEnv (e.g. DEEPSEEK_API_KEY / OPENAI_API_KEY) or translation.apiKey in user Zed settings';
    return { translations: {}, skipped: [], error: `Missing API key for OpenAI-compatible provider (${hint}).` };
  }

  const endpoint = buildOpenAiEndpoint(urlCheck.url);
  const localeMap = config.localeMap || {};
  const mappedTargets = Object.fromEntries(targetLocales.map((loc) => [loc, resolveMappedLocale(loc, localeMap)]));
  const mappedCounts = new Map();
  for (const loc of targetLocales) {
    const mapped = mappedTargets[loc];
    mappedCounts.set(mapped, (mappedCounts.get(mapped) || 0) + 1);
  }

  const payload = {
    model: config.model || DEFAULT_CONFIG.translation.model,
    temperature: 0.1,
    messages: [
      {
        role: 'system',
        content: [
          'You are a software UI localization translator.',
          'Translate the given source text into every requested target locale.',
          'Preserve all interpolation placeholders (such as {name}, {{count}}, %s, %1$s, @:key, and ICU variable/format names) verbatim without translating or renaming them.',
          'Return ONLY a valid JSON object whose keys are the exact target locale keys from targetLocales and whose values are the translated strings. No markdown, no explanations.',
        ].join(' '),
      },
      {
        role: 'user',
        content: JSON.stringify({
          key: key || undefined,
          sourceLocale: resolveMappedLocale(sourceLocale, localeMap),
          sourceText: text,
          targetLocales: mappedTargets,
        }),
      },
    ],
  };

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let data;
  try {
    data = await fetchJsonWithGuard(fetchImpl, endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }, config.timeoutMs, apiKey);
  } catch (error) {
    return { translations: {}, skipped: [], error: `OpenAI translation failed: ${sanitizeErrorMessage(error.message, apiKey)}` };
  }

  const content = data?.choices?.[0]?.message?.content;
  const parsed = parseOpenAiJsonObject(typeof content === 'string' ? content : '');
  if (!parsed) {
    return { translations: {}, skipped: [], error: 'OpenAI response did not contain a valid JSON object.' };
  }

  const translations = {};
  const skipped = [];
  for (const locale of targetLocales) {
    let candidate;
    if (Object.hasOwn(parsed, locale)) {
      candidate = parsed[locale];
    } else {
      const mapped = mappedTargets[locale];
      if (mapped && mappedCounts.get(mapped) === 1 && Object.hasOwn(parsed, mapped)) {
        candidate = parsed[mapped];
      }
    }
    if (typeof candidate !== 'string' || !candidate.trim()) {
      skipped.push({ locale, reason: 'missing translation in response' });
      continue;
    }
    if (!verifyPlaceholdersPreserved(text, candidate)) {
      skipped.push({ locale, reason: 'placeholder mismatch' });
      continue;
    }
    translations[locale] = candidate;
  }
  return { translations, skipped };
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let aborted = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!aborted) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      const res = await worker(items[idx], () => { aborted = true; });
      results[idx] = res;
    }
  });
  await Promise.all(workers);
  return results;
}

async function translateWithGoogle({ text, sourceLocale, targetLocales, config, apiKey, fetchImpl }) {
  if (!apiKey) {
    return { translations: {}, skipped: [], error: 'Missing API key for Google Cloud Translation v2 (set GOOGLE_TRANSLATE_API_KEY / apiKeyEnv or translation.apiKey in user Zed settings).' };
  }
  if (hasComplexIcuSyntax(text)) {
    return { translations: {}, skipped: [], error: 'Complex ICU format syntax is not supported by Google Translate; use provider "openai" or translate manually.' };
  }

  const localeMap = config.localeMap || {};
  const sourceLang = toGoogleLang(sourceLocale, localeMap);
  const { masked, tokens, prefix } = maskPlaceholders(text);
  const endpoint = 'https://translation.googleapis.com/language/translate/v2';
  const concurrency = Math.max(1, Math.min(5, config.concurrency || 3));

  const translations = {};
  const skipped = [];
  let fatalError;

  await runWithConcurrency(targetLocales, concurrency, async (locale, abortAll) => {
    const targetLang = toGoogleLang(locale, localeMap);
    if (!targetLang) {
      skipped.push({ locale, reason: 'unsupported locale code' });
      return;
    }
    if (sourceLang && sourceLang.toLowerCase() === targetLang.toLowerCase()) {
      skipped.push({ locale, reason: 'same mapped Google language code' });
      return;
    }
    const body = { q: masked, target: targetLang, format: 'text' };
    if (sourceLang) body.source = sourceLang;
    try {
      const data = await fetchJsonWithGuard(fetchImpl, endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
        },
        body: JSON.stringify(body),
      }, config.timeoutMs, apiKey);
      const rawTranslated = data?.data?.translations?.[0]?.translatedText;
      if (typeof rawTranslated !== 'string' || !rawTranslated.trim()) {
        skipped.push({ locale, reason: 'empty translation response' });
        return;
      }
      const restored = unmaskPlaceholders(rawTranslated, tokens, prefix);
      if (!verifyPlaceholdersPreserved(text, restored)) {
        skipped.push({ locale, reason: 'placeholder mismatch' });
        return;
      }
      translations[locale] = restored;
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        fatalError = `Google Translate authentication failed: ${sanitizeErrorMessage(error.message, apiKey)}`;
        abortAll();
        return;
      }
      skipped.push({ locale, reason: sanitizeErrorMessage(error.message, apiKey) });
    }
  });

  if (fatalError && Object.keys(translations).length === 0) {
    return { translations: {}, skipped: [], error: fatalError };
  }
  return { translations, skipped, error: fatalError };
}

export async function translateBatch({
  text,
  key = '',
  sourceLocale,
  targetLocales = [],
  config = DEFAULT_CONFIG.translation,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!config?.enabled) {
    return { translations: {}, skipped: [], error: 'Auto-translation is disabled.' };
  }
  if (typeof text !== 'string' || !text.trim()) {
    return { translations: {}, skipped: [], error: 'Source text is empty.' };
  }
  const uniqueTargets = [...new Set(targetLocales.filter((loc) => typeof loc === 'string' && loc.trim()))];
  if (uniqueTargets.length === 0) {
    return { translations: {}, skipped: [] };
  }
  if (typeof fetchImpl !== 'function') {
    return { translations: {}, skipped: [], error: 'Fetch API is unavailable in this Node.js runtime.' };
  }

  const effectiveConfig = {
    ...DEFAULT_CONFIG.translation,
    ...config,
    timeoutMs: Number.isInteger(config.timeoutMs) ? config.timeoutMs : DEFAULT_CONFIG.translation.timeoutMs,
  };
  const apiKey = resolveApiKey(effectiveConfig, env);

  if (effectiveConfig.provider === 'openai') {
    return translateWithOpenAi({ text, key, sourceLocale, targetLocales: uniqueTargets, config: effectiveConfig, apiKey, fetchImpl });
  }
  if (effectiveConfig.provider === 'google') {
    return translateWithGoogle({ text, sourceLocale, targetLocales: uniqueTargets, config: effectiveConfig, apiKey, fetchImpl });
  }
  return { translations: {}, skipped: [], error: `Unsupported translation provider: ${effectiveConfig.provider}` };
}
