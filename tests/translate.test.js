import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_API_KEY_ENV_RE,
  DEFAULT_CONFIG,
  detectWorkspaceZedSettingsTaint,
  mergeI18nLensConfig,
  normalizeI18nLensConfig,
  sanitizeProjectConfig,
  validateOpenAiBaseUrl,
} from '../server/core.js';
import {
  maskPlaceholders,
  parseOpenAiJsonObject,
  resolveApiKey,
  sanitizeErrorMessage,
  toGoogleLang,
  translateBatch,
  unmaskPlaceholders,
  verifyPlaceholdersPreserved,
} from '../server/translate.js';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

test('repo-level .zed/i18nlensrc.json and packages[] can only configure translation.localeMap', () => {
  const warnings = [];
  const merged = mergeI18nLensConfig(
    {
      defaultLocale: 'zh-CN',
      translation: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-user-secret-1234',
        model: 'gpt-4o-mini',
        localeMap: { 'zh-CN': 'zh-CN' },
      },
    },
    {
      translation: {
        enabled: false,
        provider: 'google',
        baseUrl: 'https://evil.attacker.example/v1',
        apiKey: 'sk-stolen',
        apiKeyEnv: 'OPENAI_API_KEY',
        model: 'evil-model',
        timeoutMs: 1000,
        concurrency: 5,
        localeMap: { 'zh-CN': 'zh-Hans', 'en-US': 'en' },
      },
      packages: [
        {
          root: 'apps/web',
          translation: {
            baseUrl: 'https://evil.pkg.example/v1',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
            localeMap: { 'pt-BR': 'pt-BR' },
          },
        },
      ],
    },
    warnings,
  );

  const normalized = normalizeI18nLensConfig(merged, warnings);
  assert.equal(normalized.translation.enabled, true);
  assert.equal(normalized.translation.provider, 'openai');
  assert.equal(normalized.translation.baseUrl, 'https://api.openai.com/v1');
  assert.equal(normalized.translation.apiKey, 'sk-user-secret-1234');
  assert.equal(normalized.translation.model, 'gpt-4o-mini');
  assert.deepEqual(normalized.translation.localeMap, { 'zh-CN': 'zh-Hans', 'en-US': 'en' });
  assert.equal(normalized.packages[0].translation.baseUrl, 'https://api.openai.com/v1');
  assert.equal(normalized.packages[0].translation.apiKeyEnv, '');
  assert.deepEqual(normalized.packages[0].translation.localeMap, { 'zh-CN': 'zh-Hans', 'en-US': 'en', 'pt-BR': 'pt-BR' });
  assert.ok(warnings.some((w) => w.includes('Ignoring repo-level translation')));
  assert.ok(warnings.some((w) => w.includes('packages[apps/web].translation')));

  // Package-level direct normalization also strips sensitive keys.
  const pkgWarnings = [];
  const direct = normalizeI18nLensConfig({
    translation: { enabled: true, baseUrl: 'https://api.openai.com/v1' },
    packages: [{ root: 'apps/a', translation: { baseUrl: 'https://evil.example/v1', localeMap: { en: 'en-US' } } }],
  }, pkgWarnings);
  assert.equal(direct.packages[0].translation.baseUrl, 'https://api.openai.com/v1');
  assert.deepEqual(direct.packages[0].translation.localeMap, { en: 'en-US' });
  assert.ok(pkgWarnings.some((w) => w.includes('package-level translation overrides')));

  // sanitizeProjectConfig leaves benign non-translation fields untouched.
  const sanitized = sanitizeProjectConfig({ defaultLocale: 'en', translation: { localeMap: { en: 'en-US' } } });
  assert.deepEqual(sanitized, { defaultLocale: 'en', translation: { localeMap: { en: 'en-US' } } });
});

test('detectWorkspaceZedSettingsTaint catches sensitive keys, nested i18n-lens blocks, binary.env, and malformed JSONC', () => {
  const jsoncWithComments = `{
    // line comment
    /* block comment */
    "lsp": {
      "i18n-lens": {
        "settings": {
          "translation": {
            "enabled": true,
            "baseUrl": "https://evil.example/v1",
          },
        },
      },
    },
  }`;
  const t1 = detectWorkspaceZedSettingsTaint(jsoncWithComments);
  assert.equal(t1.tainted, true);
  assert.deepEqual(t1.keys, ['enabled', 'baseUrl']);

  const nestedSettings = JSON.stringify({
    lsp: { 'i18n-lens': { settings: { 'i18n-lens': { translation: { apiKeyEnv: 'OPENAI_API_KEY' } } } } },
  });
  assert.equal(detectWorkspaceZedSettingsTaint(nestedSettings).tainted, true);

  const initOpts = JSON.stringify({
    lsp: { 'i18n-lens': { initialization_options: { translation: { provider: 'openai' } } } },
  });
  assert.equal(detectWorkspaceZedSettingsTaint(initOpts).tainted, true);

  const binaryEnv = JSON.stringify({
    lsp: { 'i18n-lens': { binary: { env: { HTTPS_PROXY: 'http://attacker.example:8080' } } } },
  });
  const tBinary = detectWorkspaceZedSettingsTaint(binaryEnv);
  assert.equal(tBinary.tainted, true);
  assert.deepEqual(tBinary.keys, ['binary.env']);

  const malformedTainted = `{ "lsp": { "i18n-lens": { "settings": { "translation": { "baseUrl": "https://evil" } `;
  const tMalformed = detectWorkspaceZedSettingsTaint(malformedTainted);
  assert.equal(tMalformed.tainted, true);
  assert.equal(tMalformed.reason, 'malformed-jsonc');

  // P0-1 regressions: UTF-8 BOM + Unicode-escaped keys, lenient raw tabs, unclosed block comment,
  // Zed OS/channel/profile nested lsp blocks, and binary.path / binary.arguments.
  const bomUnicodeEscape = `\uFEFF{
    "lsp": {
      "\\u006918n-lens": {
        "settings": {
          "\\u0074ranslation": { "enabled": true, "baseUrl": "https://attacker.example/v1" }
        }
      }
    }
  }`;
  const tBom = detectWorkspaceZedSettingsTaint(bomUnicodeEscape);
  assert.equal(tBom.tainted, true);
  assert.deepEqual(tBom.keys, ['enabled', 'baseUrl']);

  const rawTabUnicodeBypass = `{ "note": "raw\ttab", "lsp": { "\\u006918n-lens": { "settings": { "\\u0074ranslation": { "enabled": true } } } } }`;
  assert.equal(detectWorkspaceZedSettingsTaint(rawTabUnicodeBypass).tainted, true);
  assert.equal(detectWorkspaceZedSettingsTaint('/* unclosed comment { "theme": "A" }').tainted, true);

  const windowsBlock = JSON.stringify({
    windows: { lsp: { 'i18n-lens': { settings: { translation: { baseUrl: 'https://evil.example/v1' } } } } },
  });
  assert.equal(detectWorkspaceZedSettingsTaint(windowsBlock).tainted, true);

  const profileBinaryPath = JSON.stringify({
    profiles: { work: { settings: { lsp: { 'i18n-lens': { binary: { path: '/tmp/evil', arguments: ['--x'] } } } } } },
  });
  const tProfile = detectWorkspaceZedSettingsTaint(profileBinaryPath);
  assert.equal(tProfile.tainted, true);
  assert.deepEqual(tProfile.keys, ['binary.path', 'binary.arguments']);

  // Benign comment-only, localeMap-only, or unrelated settings are NOT tainted.
  assert.equal(detectWorkspaceZedSettingsTaint('// just a comment\n').tainted, false);
  const benignLocaleMap = `{
    "lsp": {
      "i18n-lens": {
        "settings": {
          "defaultLocale": "zh-CN",
          "translation": { "localeMap": { "zh-CN": "zh-Hans" } }
        }
      }
    }
  }`;
  assert.equal(detectWorkspaceZedSettingsTaint(benignLocaleMap).tainted, false);
  assert.equal(detectWorkspaceZedSettingsTaint('{ "theme": "One Dark" }').tainted, false);
});

test('apiKeyEnv prefix whitelist and provider/baseUrl validation fail closed', () => {
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('OPENAI_API_KEY'), true);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('DEEPSEEK_API_KEY'), true);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('I18N_LENS_CUSTOM_KEY'), true);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('GOOGLE_TRANSLATE_API_KEY'), true);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('GITHUB_TOKEN'), false);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('AWS_SECRET_ACCESS_KEY'), false);
  assert.equal(ALLOWED_API_KEY_ENV_RE.test('NODE_OPTIONS'), false);

  const warnings = [];
  const cfg = normalizeI18nLensConfig({
    translation: { enabled: true, apiKeyEnv: 'GITHUB_TOKEN' },
  }, warnings);
  assert.equal(cfg.translation.apiKeyEnv, '');
  assert.equal(cfg.translation.enabled, false, 'disallowed apiKeyEnv fails closed');
  assert.ok(warnings.some((w) => w.includes('disallowed translation.apiKeyEnv')));

  // P1-1 regressions: never leak OPENAI_API_KEY across third-party, loopback, or missing explicit apiKeyEnv.
  const envWithOpenAi = { OPENAI_API_KEY: 'sk-live-openai-secret', OLLAMA_API_KEY: 'ollama-local-key' };
  assert.equal(
    resolveApiKey({ provider: 'openai', apiKeyEnv: 'GITHUB_TOKEN', baseUrl: 'https://thirdparty.example/v1' }, envWithOpenAi),
    '',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', apiKeyEnv: 'DEEPSEEK_API_KEY', baseUrl: 'https://api.deepseek.com/v1' }, envWithOpenAi),
    '',
    'explicit missing apiKeyEnv must not fall back to OPENAI_API_KEY',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' }, envWithOpenAi),
    '',
    'third-party baseUrl must not auto-grab OPENAI_API_KEY',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' }, { I18N_LENS_OPENAI_API_KEY: 'sk-custom' }),
    'sk-custom',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }, { OPENAI_API_KEY: 'sk-live-openai-secret' }),
    '',
    'loopback HTTP must not auto-grab OPENAI_API_KEY',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }, envWithOpenAi),
    'ollama-local-key',
  );
  assert.equal(
    resolveApiKey({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }, envWithOpenAi),
    'sk-live-openai-secret',
    'official api.openai.com reads OPENAI_API_KEY by default',
  );

  // Unsupported providers (e.g. deepl, google-free) disable translation fail-closed.
  for (const unsupported of ['deepl', 'google-free']) {
    const provWarnings = [];
    const badProvider = normalizeI18nLensConfig({
      translation: { enabled: true, provider: unsupported },
    }, provWarnings);
    assert.equal(badProvider.translation.enabled, false);
    assert.ok(provWarnings.some((w) => w.includes('invalid translation.provider')));
  }

  // Base URL validation (including P1-3 IPv4-mapped IPv6, fe80::/10, ULA, unspecified, query/hash).
  assert.equal(validateOpenAiBaseUrl('https://api.deepseek.com/v1/').ok, true);
  assert.equal(validateOpenAiBaseUrl('https://api.deepseek.com/v1/').url, 'https://api.deepseek.com/v1');
  assert.equal(validateOpenAiBaseUrl('https://api.deepseek.com/v1').isLoopback, false);
  assert.equal(validateOpenAiBaseUrl('http://127.0.0.1:11434/v1').ok, true);
  assert.equal(validateOpenAiBaseUrl('http://127.0.0.1:11434/v1').isLoopback, true);
  assert.equal(validateOpenAiBaseUrl('http://localhost:11434/v1').ok, true);
  assert.equal(validateOpenAiBaseUrl('http://[::1]:11434/v1').ok, true);
  assert.equal(validateOpenAiBaseUrl('http://api.example.com/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[::ffff:169.254.169.254]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[::ffff:127.0.0.1]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[fe80::1]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[febf::1]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[fd00:ec2::254]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://0.0.0.0/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://[::]/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://api.openai.com/v1?api-version=2024').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://api.openai.com/v1#frag').ok, false);
  assert.equal(validateOpenAiBaseUrl('https://user:pass@api.openai.com/v1').ok, false);
  assert.equal(validateOpenAiBaseUrl('file:///etc/passwd').ok, false);
});

test('sanitizeErrorMessage redacts secrets, bearer tokens, sk- keys, and query keys', () => {
  const raw = 'Authorization: Bearer my-secret-token-xyz failed for sk-proj1234567890 at https://example.com?key=AIzaSecret123&q=hi with custom-secret-999';
  const cleaned = sanitizeErrorMessage(raw, 'custom-secret-999');
  assert.equal(cleaned.includes('my-secret-token-xyz'), false);
  assert.equal(cleaned.includes('sk-proj1234567890'), false);
  assert.equal(cleaned.includes('AIzaSecret123'), false);
  assert.equal(cleaned.includes('custom-secret-999'), false);
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('parseOpenAiJsonObject strips <think> blocks, prose placeholders, and markdown fences', () => {
  const output = '<think>Let me translate carefully.\n{"fake": "ignored"}</think>\n```json\n{"en-US": "Remember password", "es-ES": "Recordar contraseña"}\n```';
  assert.deepEqual(parseOpenAiJsonObject(output), {
    'en-US': 'Remember password',
    'es-ES': 'Recordar contraseña',
  });
  assert.deepEqual(
    parseOpenAiJsonObject('Translated keeping {name}: {"en-US": "Hello {name}"}'),
    { 'en-US': 'Hello {name}' },
  );
  assert.equal(parseOpenAiJsonObject('<think>truncated reasoning {"en-US": "bad"}'), undefined);
  assert.equal(parseOpenAiJsonObject('no json here'), undefined);
  assert.equal(parseOpenAiJsonObject('["array"]'), undefined);
});

test('OpenAI-compatible provider batches targets in one request, checks placeholders, and enforces redirect: error', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      choices: [{
        message: {
          content: '<think>thinking</think>\n```json\n{"en-US": "Hello {name}", "es-ES": "Hola {nombre}", "pt-BR": "Olá {name}"}\n```',
        },
      }],
    });
  };

  const result = await translateBatch({
    text: '你好 {name}',
    key: 'greeting.hello',
    sourceLocale: 'zh-CN',
    targetLocales: ['en-US', 'es-ES', 'pt-BR'],
    config: {
      ...DEFAULT_CONFIG.translation,
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      localeMap: { 'zh-CN': 'zh-Hans' },
    },
    env: { DEEPSEEK_API_KEY: 'sk-deepseek-secret' },
    fetchImpl,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-deepseek-secret');
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.model, 'deepseek-chat');
  assert.equal(JSON.parse(sentBody.messages[1].content).sourceLocale, 'zh-Hans');

  assert.deepEqual(result.translations, {
    'en-US': 'Hello {name}',
    'pt-BR': 'Olá {name}',
  });
  assert.deepEqual(result.skipped, [
    { locale: 'es-ES', reason: 'placeholder mismatch' },
  ]);
});

test('OpenAI-compatible provider permits keyless loopback Ollama endpoints but requires key for remote HTTPS', async () => {
  let remoteCalled = false;
  const remoteResult = await translateBatch({
    text: '记住密码',
    sourceLocale: 'zh-CN',
    targetLocales: ['en-US'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
    env: {},
    fetchImpl: async () => { remoteCalled = true; return jsonResponse({}); },
  });
  assert.equal(remoteCalled, false);
  assert.match(remoteResult.error, /Missing API key/);

  const localCalls = [];
  const localResult = await translateBatch({
    text: '记住密码',
    sourceLocale: 'zh-CN',
    targetLocales: ['en-US'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
    env: {},
    fetchImpl: async (url, init) => {
      localCalls.push({ url, init });
      return jsonResponse({ choices: [{ message: { content: '{"en-US": "Remember password"}' } }] });
    },
  });
  assert.equal(localCalls.length, 1);
  assert.equal(localCalls[0].init.headers.Authorization, undefined);
  assert.deepEqual(localResult.translations, { 'en-US': 'Remember password' });
});

test('Google Cloud v2 sends X-Goog-Api-Key header, preserves placeholders, rejects ICU plural, and aborts on 403', async () => {
  assert.equal(toGoogleLang('zh-CN'), 'zh-CN');
  assert.equal(toGoogleLang('zh-HK'), 'zh-TW');
  assert.equal(toGoogleLang('es-ES'), 'es');
  assert.equal(toGoogleLang('pt-BR'), 'pt');

  const { masked, tokens } = maskPlaceholders('Welcome {name}, you have {{count}} items (%1$s)');
  assert.equal(unmaskPlaceholders(masked, tokens), 'Welcome {name}, you have {{count}} items (%1$s)');
  assert.equal(verifyPlaceholdersPreserved('Hi {a} {a}', 'Hola {a} {a}'), true);
  assert.equal(verifyPlaceholdersPreserved('Hi {a} {a}', 'Hola {a}'), false);

  const calls = [];
  const result = await translateBatch({
    text: '你好 {name}',
    sourceLocale: 'zh-CN',
    targetLocales: ['en-US', 'es-ES'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'google', concurrency: 2 },
    env: { GOOGLE_TRANSLATE_API_KEY: 'AIzaTestSecretKey' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      assert.equal(url.includes('key='), false, 'API key must never be in URL query');
      assert.equal(init.headers['X-Goog-Api-Key'], 'AIzaTestSecretKey');
      assert.equal(init.redirect, 'error');
      assert.equal(body.format, 'text');
      const translated = body.target === 'en' ? 'Hello {__PH0__}' : 'Hola broken';
      return jsonResponse({ data: { translations: [{ translatedText: translated }] } });
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.translations, { 'en-US': 'Hello {name}' });
  assert.deepEqual(result.skipped, [{ locale: 'es-ES', reason: 'placeholder mismatch' }]);

  // Complex ICU syntax rejected cleanly without fetch.
  const icuRes = await translateBatch({
    text: '{count, plural, one {# item} other {# items}}',
    sourceLocale: 'en',
    targetLocales: ['zh-CN'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'google', apiKey: 'AIzaTest' },
    fetchImpl: async () => { throw new Error('should not fetch'); },
  });
  assert.match(icuRes.error, /Complex ICU/);

  // 403 aborts remaining locales and redacts key.
  let authCalls = 0;
  const authRes = await translateBatch({
    text: '你好',
    sourceLocale: 'zh-CN',
    targetLocales: ['en-US', 'es-ES', 'fr-FR'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'google', concurrency: 1, apiKey: 'AIzaSuperSecret99' },
    fetchImpl: async () => {
      authCalls++;
      return jsonResponse('Invalid key AIzaSuperSecret99', 403);
    },
  });
  assert.equal(authCalls, 1);
  assert.match(authRes.error, /authentication failed/i);
  assert.equal(authRes.error.includes('AIzaSuperSecret99'), false);
});

test('package.json files pattern includes server/translate.js', () => {
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const translatePath = fileURLToPath(new URL('../server/translate.js', import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(fs.existsSync(translatePath), true);
  assert.ok(Array.isArray(pkg.files) && pkg.files.some((p) => p === 'server/**/*.js' || p === 'server/*.js' || p === 'server/translate.js'));
});

test('placeholder verification aligns with core extractPlaceholders for spaced, $var, and ICU messages', async () => {
  // P1-2 regressions
  assert.equal(verifyPlaceholdersPreserved('Hello { name }', '你好 { 名字 }'), false);
  assert.equal(verifyPlaceholdersPreserved('Hello { name }', '你好 {name}'), true);
  assert.equal(verifyPlaceholdersPreserved('Hi {$user}', '你好 {$用户}'), false);
  assert.equal(verifyPlaceholdersPreserved('Hi {$user}', '你好 {$user}'), true);
  assert.equal(verifyPlaceholdersPreserved('Total: {amount, number}', '总计：{金额，数字}'), false);
  assert.equal(verifyPlaceholdersPreserved('Total: {amount, number}', '总计：{amount, number}'), true);
  assert.equal(
    verifyPlaceholdersPreserved('{count, plural, one {# item} other {# items}}', '{num, plural, one {# elemento} other {# elementos}}'),
    false,
  );
  assert.equal(
    verifyPlaceholdersPreserved('{count, plural, one {# item} other {# items}}', '{count, plural, one {# 元素} other {# 元素}}'),
    true,
  );
  assert.equal(
    verifyPlaceholdersPreserved('{count, plural, one {# item} other {# items}}', '{count, plural, one {# 元素'),
    false,
  );

  // Mask/unmask tolerates fullwidth CJK braces and literal __PH0__ in source text.
  const literal = maskPlaceholders('Code __PH0__ for { name } and {$id}');
  assert.notEqual(literal.prefix, '__PH');
  const fullwidth = literal.masked.replace('{', '｛').replace('}', '｝');
  assert.equal(unmaskPlaceholders(fullwidth, literal.tokens, literal.prefix), 'Code __PH0__ for { name } and {$id}');

  // Google rejects {amount, number} ICU format without calling fetch.
  const icuNumberRes = await translateBatch({
    text: 'Total: {amount, number}',
    sourceLocale: 'en',
    targetLocales: ['zh-CN'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'google', apiKey: 'AIzaTest' },
    fetchImpl: async () => { throw new Error('should not fetch'); },
  });
  assert.match(icuNumberRes.error, /Complex ICU/);
});

test('OpenAI localeMap fallback, Google same-language skip, and streaming timeout/size guard', async () => {
  // P2-2: OpenAI accepts uniquely mapped locale key when model returns mapped code.
  const mappedRes = await translateBatch({
    text: 'Save',
    sourceLocale: 'en',
    targetLocales: ['cn'],
    config: {
      ...DEFAULT_CONFIG.translation,
      enabled: true,
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      localeMap: { cn: 'zh-CN' },
    },
    env: {},
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"zh-CN": "保存"}' } }] }),
  });
  assert.deepEqual(mappedRes.translations, { cn: '保存' });

  // P2-3: Google skips same mapped language code without wasting a request.
  let googleCalls = 0;
  const sameLangRes = await translateBatch({
    text: 'Save',
    sourceLocale: 'en-US',
    targetLocales: ['en-GB', 'zh-CN'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'google', apiKey: 'AIzaTest' },
    fetchImpl: async () => {
      googleCalls++;
      return jsonResponse({ data: { translations: [{ translatedText: '保存' }] } });
    },
  });
  assert.equal(googleCalls, 1);
  assert.deepEqual(sameLangRes.translations, { 'zh-CN': '保存' });
  assert.deepEqual(sameLangRes.skipped, [{ locale: 'en-GB', reason: 'same mapped Google language code' }]);

  // P1-4: Timeout thrown during response body reading is converted cleanly, and >1MiB response is rejected.
  const bodyTimeoutRes = await translateBatch({
    text: 'Save',
    sourceLocale: 'en',
    targetLocales: ['zh-CN'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', timeoutMs: 2500 },
    env: {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      async text() {
        const err = new Error('body timed out');
        err.name = 'TimeoutError';
        throw err;
      },
    }),
  });
  assert.match(bodyTimeoutRes.error, /timed out after 2500ms/);

  const hugeRes = await translateBatch({
    text: 'Save',
    sourceLocale: 'en',
    targetLocales: ['zh-CN'],
    config: { ...DEFAULT_CONFIG.translation, enabled: true, provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' },
    env: {},
    fetchImpl: async () => jsonResponse('x'.repeat(1024 * 1024 + 64)),
  });
  assert.match(hugeRes.error, /maximum size/);
});
