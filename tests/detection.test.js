import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExpression } from '@babel/parser';
import { compile, parse as parseTemplate, NodeTypes } from '@vue/compiler-dom';
import {
  extractI18nKeys,
  keyAtPosition,
  findCodeKeyRanges,
  getDiagnostics,
  getParamCodeActions,
  getInlayHints,
  getCompletions,
  getCompletionPrefix,
  getCompletionContext,
  getInlineCodeActions,
  getExtractCodeActions,
  getRawTextDiagnostics,
  buildHoverMarkdown,
  findLocaleKeyLocation,
  normalizeI18nLensConfig,
  mergeI18nLensConfig,
  resolveProjectContext,
  offsetToPosition,
  positionToOffset,
} from '../server/core.js';

const ISSUE9_REGEX = "[^\\w\\d](?:localize|l|lt|lu|lc|sl|slt|slu|slc)\\(['\"`]([[\\w\\d\\. \\-\\[\\]]*?)['\"`]";

test('detection config merges, validates, warns on invalid entries, and inherits/overrides in packages', () => {
  const merged = mergeI18nLensConfig(
    { detection: { functions: ['localize', 'l'], keyMatchReg: [ISSUE9_REGEX], includeBuiltins: true } },
    { detection: { includeBuiltins: false } },
  );
  const warnings = [];
  const normalized = normalizeI18nLensConfig(merged, warnings);
  assert.deepEqual(warnings, []);
  assert.deepEqual(normalized.detection, {
    functions: ['localize', 'l'],
    keyMatchReg: [ISSUE9_REGEX],
    includeBuiltins: false,
  });

  const badWarnings = [];
  const validated = normalizeI18nLensConfig({
    detection: {
      functions: ['localize', 'bad name', '123', 'l', 'localize', 'i18n.get', '$sl', null],
      keyMatchReg: ['[unclosed', ISSUE9_REGEX, '', 42, ISSUE9_REGEX],
      includeBuiltins: 'no',
    },
    packages: [
      { root: 'apps/inherit' },
      { root: 'apps/svelte', detection: { includeBuiltins: false, functions: ['l'] } },
      { root: 'apps/clear', detection: { functions: [], keyMatchReg: [] } },
    ],
  }, badWarnings);

  assert.deepEqual(validated.detection, {
    functions: ['localize', 'l', 'i18n.get', '$sl'],
    keyMatchReg: [ISSUE9_REGEX],
    includeBuiltins: true,
  });
  assert.ok(badWarnings.some((w) => w.includes('bad name')));
  assert.ok(badWarnings.some((w) => w.includes('[unclosed')));

  assert.deepEqual(resolveProjectContext('/repo/apps/inherit/a.ts', '/repo', validated).config.detection, validated.detection);
  assert.deepEqual(resolveProjectContext('/repo/apps/svelte/App.svelte', '/repo', validated).config.detection, {
    functions: ['l'],
    keyMatchReg: [ISSUE9_REGEX],
    includeBuiltins: false,
  });
  assert.deepEqual(resolveProjectContext('/repo/apps/clear/a.ts', '/repo', validated).config.detection, {
    functions: [],
    keyMatchReg: [],
    includeBuiltins: true,
  });
});

test('detection.functions extracts custom wrappers, backticks, spaces, brackets, and params while skipping lookalikes', () => {
  const detection = { functions: ['localize', 'l', 'lt', 'i18n.get', '$sl'] };
  const source = [
    'localize("order.pay_now");',
    'l("Save changes");',
    'l("Don\'t stop");',
    "l('items[0]');",
    'lt(`hello world`);',
    'i18n.get("user.greeting", { name });',
    '$sl("store.value");',
    'obj.l("member.call");',
    // Must be skipped:
    'call("not_l");',
    'url("not_l");',
    'foo_l("not_l");',
    'foo$sl("not_store");',
    'l("");',
    'l("prefix." + suffix);',
    'lt(`hello ${name}`);',
    '// l("commented")',
    'const s = "l(\'in_string\')";',
  ].join('\n');

  const items = extractI18nKeys(source, { detection });
  assert.deepEqual(items.map((i) => i.key), [
    'order.pay_now',
    'Save changes',
    "Don't stop",
    'items[0]',
    'hello world',
    'user.greeting',
    'store.value',
    'member.call',
  ]);
  for (const item of items) {
    assert.equal(source.slice(item.startOffset, item.endOffset), item.key);
    assert.ok(item.call, `expected call metadata for ${item.key}`);
  }
  const greeting = items.find((i) => i.key === 'user.greeting');
  assert.deepEqual(greeting.providedParams, ['name']);

  const locales = { en: { path: 'en.json', flat: { 'user.greeting': 'Hi {name} ({count})' } } };
  const diags = getDiagnostics('i18n.get("user.greeting", { name, extra })', locales, { detection });
  assert.ok(diags.some((d) => d.data?.missingParams?.includes('count')));
  assert.ok(diags.some((d) => d.data?.unusedParams?.includes('extra')));
  const paramActions = getParamCodeActions('i18n.get("user.greeting", { name, extra })', diags, { detection });
  assert.equal(paramActions.length, 2);
});

test('detection.keyMatchReg supports Issue #9 regex verbatim with exact indices, opaque filtering, and zero-width guards', () => {
  const detection = { keyMatchReg: [ISSUE9_REGEX], includeBuiltins: false };
  const source = [
    ' const a = localize("loc");',
    '/* note */l("after.block");',
    '<!-- html -->lt(`backtick.key`);',
    ' sl("Save changes");',
    ' slc("items[0]");',
    ' sl("");',
    ' const tpl = `raw l("ignored") ${sl("in.template")} ${lt(`in.backtick`)}`;',
    ' const dyn = lt(`hello.${name}`);',
    '// l("line.comment")',
    '/* l("block.comment") */',
    '<!-- l("html.comment") -->',
    'const str = "l(\'in.string\')";',
    '<a title="l(\'static.attr\')"></a>',
    't("builtin.disabled");',
  ].join('\n');

  const items = extractI18nKeys(source, { detection });
  assert.deepEqual(items.map((i) => i.key), [
    'loc',
    'after.block',
    'backtick.key',
    'Save changes',
    'items[0]',
    'in.template',
    'in.backtick',
  ]);
  for (const item of items) {
    assert.equal(source.slice(item.startOffset, item.endOffset), item.key);
    assert.equal(item.call, undefined, 'keyMatchReg matches must not synthesize call metadata');
    assert.equal(item.providedParams, undefined);
  }
  // Verify exact index for localize("loc") does not land on "loc" inside "localize"
  const loc = items[0];
  assert.equal(loc.startOffset, source.indexOf('"loc"') + 1);
  assert.equal(loc.endOffset, source.indexOf('"loc"') + 4);
});

test('detection.keyMatchReg handles alternation capture groups, custom attributes, lookbehinds, and zero-width patterns safely', () => {
  const alternation = { keyMatchReg: ["l\\((?:'([^']+)'|\"([^\"]+)\"|`([^`]+)`)\\)"], includeBuiltins: false };
  assert.deepEqual(
    extractI18nKeys("l('one'); l(\"a'b\"); l(`three`);", { detection: alternation }).map((i) => i.key),
    ['one', "a'b", 'three'],
  );

  const customAttr = { keyMatchReg: ['myKey="([\\w.]+)"'], includeBuiltins: false };
  const attrSource = '<MyTrans myKey="order.pay_now" />\n<!-- <MyTrans myKey="commented" /> -->\nconst s = \'<MyTrans myKey="in_string" />\';';
  assert.deepEqual(extractI18nKeys(attrSource, { detection: customAttr }).map((i) => i.key), ['order.pay_now']);

  const lookbehind = { keyMatchReg: ["(?<=l\\(['\"])([\\w.]+)"], includeBuiltins: false };
  const lbSource = 'l("real.key"); const s = "l(\'fake.key\')"; // l("comment.key")';
  assert.deepEqual(extractI18nKeys(lbSource, { detection: lookbehind }).map((i) => i.key), ['real.key']);

  // Zero-width patterns must terminate immediately without hanging.
  const zeroWidth = { keyMatchReg: ['(?:l\\(\'([\\w.]+)\'\\))?', "(?=l\\('([\\w.]+)'\\))"], includeBuiltins: false };
  assert.deepEqual(extractI18nKeys("l('safe.key')", { detection: zeroWidth }).map((i) => i.key), ['safe.key']);
});

test('deduplication keeps built-in and function metadata when keyMatchReg matches the same key span', () => {
  const detection = {
    functions: ['l'],
    keyMatchReg: [ISSUE9_REGEX],
    includeBuiltins: true,
  };
  const source = ' t("builtin.key", { n }); l("custom.key", { count });';
  const items = extractI18nKeys(source, { detection });
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.key), ['builtin.key', 'custom.key']);
  assert.deepEqual(items[0].providedParams, ['n']);
  assert.deepEqual(items[1].providedParams, ['count']);
  assert.ok(items[0].call && items[1].call);
});

test('Svelte quoted attribute interpolations work for functions and keyMatchReg without leaking into Vue/HTML', () => {
  const detection = { functions: ['l'], keyMatchReg: [ISSUE9_REGEX], includeBuiltins: false };
  const svelteText = [
    '<button title="{l(\'attr.single\')}">{l(\'body.text\')}</button>',
    '<button title="Prefix l(\'static.before\') {l(\'attr.mid\')} l(\'static.after\')"></button>',
    '<button title="{l("attr.same_quote")}"><p>{l(\'after.same_quote\')}</p></button>',
    '<button title="{l(\'attr.params\', { name: \'Ada\' })}"></button>',
    '<button title="l(\'plain.static\')"></button>',
  ].join('\n');

  const expected = ['attr.single', 'body.text', 'attr.mid', 'attr.same_quote', 'after.same_quote', 'attr.params'];
  const fnItems = extractI18nKeys(svelteText, { detection: { functions: ['l'], includeBuiltins: false }, svelte: true });
  assert.deepEqual(fnItems.map((i) => i.key), expected);
  assert.deepEqual(fnItems.find((i) => i.key === 'attr.params').providedParams, ['name']);

  const reItems = extractI18nKeys(svelteText, { detection: { keyMatchReg: [ISSUE9_REGEX], includeBuiltins: false }, svelte: true });
  assert.deepEqual(reItems.map((i) => i.key), expected);

  // Vue / non-Svelte keeps quoted plain attributes opaque even when they contain `{...}`.
  const nonSvelte = '<button title="{l(\'not.expr.in.vue\')}"></button>';
  assert.deepEqual(extractI18nKeys(nonSvelte, { detection, svelte: false }), []);
});

test('includeBuiltins: false disables all built-in matchers and completions', () => {
  const detection = { functions: ['l'], includeBuiltins: false };
  const source = 't("a"); $t("b"); formatMessage({ id: "c" }); <Trans i18nKey="d" />; <div v-t="\'e\'"></div>; l("only.custom")';
  assert.deepEqual(extractI18nKeys(source, { detection }).map((i) => i.key), ['only.custom']);
  assert.equal(getCompletionPrefix('t("a', { line: 0, character: 4 }, { detection }), undefined);
  assert.equal(getCompletionPrefix('l("only.', { line: 0, character: 8 }, { detection }), 'only.');
  assert.equal(getCompletionPrefix('lt(`back', { line: 0, character: 8 }, { detection: { functions: ['lt'], includeBuiltins: false } }), 'back');
  assert.equal(getCompletionPrefix('<button title="{l(\'attr.', { line: 0, character: 24 }, { detection, svelte: true }), 'attr.');
  assert.equal(getCompletionPrefix('<button title="l(\'static.', { line: 0, character: 25 }, { detection, svelte: true }), undefined);
  assert.equal(getCompletionPrefix('l("first", "second', { line: 0, character: 18 }, { detection }), undefined);
  assert.equal(getCompletionPrefix('lt(`hello ${x}', { line: 0, character: 14 }, { detection: { functions: ['lt'], includeBuiltins: false } }), undefined);
});

test('getInlineCodeActions supports custom functions in TS/Vue, refuses Svelte, and ignores keyMatchReg', () => {
  const locales = { en: { path: 'en.json', flat: { 'order.pay': 'Pay now' } } };
  const tsText = 'const label = localize("order.pay");';
  const caret = { start: { line: 0, character: 25 }, end: { line: 0, character: 25 } };

  const fnActions = getInlineCodeActions(tsText, 'typescript', caret, locales, { detection: { functions: ['localize'], includeBuiltins: false } });
  assert.equal(fnActions.length, 1);
  assert.equal(fnActions[0].edit.newText, '"Pay now"');

  const regexActions = getInlineCodeActions(tsText, 'typescript', caret, locales, { detection: { keyMatchReg: [ISSUE9_REGEX], includeBuiltins: false } });
  assert.deepEqual(regexActions, []);

  const svelteActions = getInlineCodeActions('<p>{localize("order.pay")}</p>', 'svelte', { start: { line: 0, character: 15 }, end: { line: 0, character: 15 } }, locales, { detection: { functions: ['localize'], includeBuiltins: false }, svelte: true });
  assert.deepEqual(svelteActions, []);
});

test('getExtractCodeActions learns key prefixes from custom detection keys', () => {
  const vue = '<template><div><p>{{ l("settings.profile.title") }}</p><button>Save changes</button></div></template>';
  const caret = { start: { line: 0, character: vue.indexOf('Save') + 1 }, end: { line: 0, character: vue.indexOf('Save') + 1 } };
  const actions = getExtractCodeActions(vue, 'vue', '/repo/Page.vue', caret, [], {}, { detection: { functions: ['l'] } });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].key, 'settings.profile.save_changes');
});

test('downstream fixes: backtick inlay hint placement, escapeRegExp for \\ and $, hover markdown heading, completion textEdit', () => {
  // 1. Backtick inlay hint lands AFTER closing backtick.
  const text = 'lt(`order.pay`)';
  const locales = { en: { path: 'en.json', flat: { 'order.pay': 'Pay now', 'Save changes': 'Save changes' } } };
  const hints = getInlayHints(text, { start: { line: 0, character: 0 }, end: { line: 0, character: text.length } }, locales, 'en', {}, { detection: { functions: ['lt'] } });
  assert.equal(hints.length, 1);
  assert.deepEqual(hints[0].position, { line: 0, character: text.lastIndexOf('`') + 1 });

  // 2. escapeRegExp handles backslashes and dollar signs without SyntaxError.
  const tsLocale = "export default { '$price': 'USD', 'a\\\\b': 'Slash' };";
  assert.deepEqual(findLocaleKeyLocation(tsLocale, '$price'), { line: 0, character: tsLocale.indexOf("'$price'") });
  assert.doesNotThrow(() => findLocaleKeyLocation(tsLocale, 'don\\'));
  assert.deepEqual(findLocaleKeyLocation(tsLocale, 'a\\\\b'), { line: 0, character: tsLocale.indexOf("'a\\\\b'") });

  // 3. Hover markdown wraps special keys safely in a CommonMark code span.
  const md = buildHoverMarkdown('items[0] * `bold` | pipe', { en: { path: 'en.json', flat: { 'items[0] * `bold` | pipe': 'Value' } } });
  assert.ok(md.startsWith('**``items[0] * `bold` | pipe``**'));

  // 4. getCompletions emits explicit textEdit when replaceRange is supplied.
  const replaceRange = { start: { line: 0, character: 3 }, end: { line: 0, character: 10 } };
  const items = getCompletions('Save ch', locales, 'en', replaceRange);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].textEdit, { range: replaceRange, newText: 'Save changes' });
  assert.equal(items[0].insertText, undefined);

  // 5. keyAtPosition and findCodeKeyRanges honor detection + svelte options.
  const svelte = '<button title="{l(\'Save changes\')}">{l(\'Save changes\')}</button>';
  assert.equal(keyAtPosition(svelte, { line: 0, character: 22 }, { detection: { functions: ['l'] }, svelte: true })?.key, 'Save changes');
  assert.equal(findCodeKeyRanges(svelte, 'Save changes', { detection: { functions: ['l'] }, svelte: true }).length, 2);
});

test('Svelte opening-tag state handles arrow functions, comparisons, shorthands, and colon static attributes', () => {
  const detection = { functions: ['l'], includeBuiltins: false };
  const cases = [
    [`<button onclick={() => run()} title="{l('save')}"></button>`, ['save']],
    [`<button on:click={() => run()} title="{l('save')}"></button>`, ['save']],
    [`<button disabled={a > 0} title="{l('save')}"></button>`, ['save']],
    [`<button disabled={a < 10} title="{l('save')}"></button>`, ['save']],
    [`<button {disabled}title="{l('save')}"></button>`, ['save']],
    [`<button data-x="a > b" title="{l('save')}"></button>`, ['save']],
    [`<button onclick={() => run()} title="{l("don't")}">{l("after")}</button>`, ["don't", 'after']],
    [`<p>{a<b ? l('yes') : l('no')}</p><button title="{l('save')}"></button>`, ['yes', 'no', 'save']],
    [`<div style:content="l('not_a_call')"></div>`, []],
    [`<div style:content="{l('style_real')}"></div>`, ['style_real']],
    [`<svg xlink:title="Don't">{l('after')}</svg>`, ['after']],
    [`<script lang="ts">const fn = <T>(x: T) => x; const s = "{l('script_str')}";</script><button title="{l('tpl')}"></button>`, ['tpl']],
  ];
  for (const [source, expected] of cases) {
    assert.deepEqual(extractI18nKeys(source, { detection, svelte: true }).map((i) => i.key), expected, source);
  }
});

test('keyMatchReg never penetrates dynamic template literals or trailing static segments after }', () => {
  const detection = { keyMatchReg: [ISSUE9_REGEX], includeBuiltins: false };
  assert.deepEqual(extractI18nKeys("const tpl = `${prefix}l('not.a.call')`;", { detection }), []);
  assert.deepEqual(extractI18nKeys("<button title=\"{icon}l('not.a.call')\"></button>", { detection, svelte: true }), []);
  assert.deepEqual(extractI18nKeys("const dyn = sl(`hello '${name}'`);", { detection }), []);
  assert.deepEqual(extractI18nKeys("const dyn = sl(`prefix.${name}`);", { detection: { keyMatchReg: ["sl\\(['\"`]([\\w.]+)"], includeBuiltins: false } }), []);
  // Static backticks inside a dynamic template interpolation remain detected.
  assert.deepEqual(
    extractI18nKeys("const ok = `${prefix} ${lt(`static.inside`)} l('tail.ignored')`;", { detection }).map((i) => i.key),
    ['static.inside'],
  );
  // Second interpolation after a trailing static segment inside a Svelte attribute remains detected.
  assert.deepEqual(
    extractI18nKeys("<button title=\"{l('first')} l('static.mid') {sl('second')}\"></button>", { detection, svelte: true }).map((i) => i.key),
    ['first', 'second'],
  );
});

test('getCompletionPrefix ignores earlier same-line comments/strings and allows colon separators for calls', () => {
  const detection = { functions: ['l', 'lt'], includeBuiltins: true };
  const endPos = (line) => ({ line: 0, character: line.length });
  assert.equal(getCompletionPrefix("/* l(\"todo */ l('real.", endPos("/* l(\"todo */ l('real."), { detection }), 'real.');
  assert.equal(getCompletionPrefix("<!-- lt(`todo --> {lt('real.", endPos("<!-- lt(`todo --> {lt('real."), { detection, svelte: true }), 'real.');
  assert.equal(getCompletionPrefix("const s = 'l(\"foo'; const x = l('real.", endPos("const s = 'l(\"foo'; const x = l('real."), { detection }), 'real.');
  assert.equal(getCompletionPrefix("cond ? t('a') :t('real.", endPos("cond ? t('a') :t('real."), { detection }), 'real.');
  assert.equal(getCompletionPrefix("{ label:l('real.", endPos("{ label:l('real."), { detection }), 'real.');
  assert.equal(getCompletionPrefix('<div :keypath="order.', endPos('<div :keypath="order.'), { detection }), undefined);
});

test('detection.keyMatchReg warns and skips patterns with no capture group, and getExtractCodeActions rejects Svelte directly', () => {
  const warnings = [];
  const cfg = normalizeI18nLensConfig({ detection: { keyMatchReg: ["sl\\('[\\w.]+'\\)", "sl\\('([\\w.]+)'\\)"] } }, warnings);
  assert.deepEqual(cfg.detection.keyMatchReg, ["sl\\('([\\w.]+)'\\)"]);
  assert.ok(warnings.some((w) => w.includes('capture group')));

  const svelteDiag = [{ code: 'raw-text', range: { start: { line: 0, character: 3 }, end: { line: 0, character: 14 } } }];
  assert.deepEqual(getExtractCodeActions('<p>Hello world</p>', 'svelte', '/repo/App.svelte', svelteDiag[0].range, svelteDiag, {}), []);
});

const customCalls = { detection: { functions: ['l', 'lt'] } };

function keysIn(source, options = customCalls) {
  return extractI18nKeys(source, options).map(({ key }) => key);
}

function applyEdit(text, { range, newText }) {
  return text.slice(0, positionToOffset(text, range.start)) + newText
    + text.slice(positionToOffset(text, range.end));
}

function completionAt(marked, options = customCalls) {
  const caret = marked.indexOf('|');
  const text = marked.slice(0, caret) + marked.slice(caret + 1);
  return { text, context: getCompletionContext(text, offsetToPosition(text, caret), options) };
}

test('Svelte masks prose, comments and unquoted static attributes while scanning component expressions', () => {
  const options = { ...customCalls, svelte: true };
  const cases = [
    [`<p>Don't panic — see https://example.com</p><button title="{l('save')}">{l('next')}</button>`, ['save', 'next']],
    [`<p>See https://example.com {l('next')}</p>`, ['next']],
    [`<Script><button title="{l('in_attr')}">{l('in_body')}</button></Script><Style>{l('in_style_comp')}</Style>`, ['in_attr', 'in_body', 'in_style_comp']],
    [`<!DOCTYPE l('fake')><!-- {l('ignored')} --><a href=https://example.com/l('url') class=btn-{l('class')}>{l('body')}</a>`, ['class', 'body']],
    [`<script src="extra.ts" /><script generics="T extends { a: string }">l('script')</script>{l('body')}`, ['script', 'body']],
  ];
  for (const [source, expected] of cases) assert.deepEqual(keysIn(source, options), expected, source);

  const source = `<p>Docs: l('sample')</p>`;
  assert.deepEqual(keysIn(source, options), []);
  assert.deepEqual(keysIn(source, { svelte: true, detection: { keyMatchReg: ["l\\('([^']+)'\\)"] } }), []);
  assert.equal(getCompletionPrefix(source, { line: 0, character: source.indexOf('sample') + 3 }, options), undefined);
});

test('Svelte script distinguishes single-line regexes from division and leaves the following template visible', () => {
  const options = { ...customCalls, svelte: true };
  const source = String.raw`<script>
    const r1 = /'/; const r2 = /"/; const r3 = /https?:\/\//g; const r4 = /[/'"<>]/;
    const fake = /l('regex_sample')/;
    const quotient = a / l('division') / c + fn() / b + arr[0] / c + n++ / d;
    function f(s) { return /'/.test(s) ? l('in_script') : ''; }
    </script><p>{l('after_script')}</p>`;
  assert.deepEqual(keysIn(source, options), ['division', 'in_script', 'after_script']);
  assert.deepEqual(keysIn(`<script>const unfinished = /pattern\nl('next_line');</script>{l('next_markup')}`, options), ['next_line', 'next_markup']);
  assert.deepEqual(keysIn(`<script>const unfinished = /'\nl('next_line');</script>{l('next_markup')}`, options), ['next_line', 'next_markup']);
  assert.deepEqual(keysIn(`<script>const unfinished = /</script>{l('next_markup')}`, options), ['next_markup']);
  assert.deepEqual(keysIn(`export const V = () => <div><span>hi</span><Comp prop={l('tsx_key')} /></div>;`), ['tsx_key']);
});

test('regexes after control-flow conditions and starting with > leave later calls visible', () => {
  const cases = [
    [`if (ready) /'/.test(s); l('hello');`, ['hello']],
    [`while (ok) /"/.test(s); l('w');`, ['w']],
    [`for /* note */ (; check(ready);) /'/.test(s); l('loop');`, ['loop']],
    [`with (obj) /'/.test(s); l('body');`, ['body']],
    [`() => /'/.test(s); l('after');`, ['after']],
    [`const r = />'/.test(s); l('hello');`, ['hello']],
    [`if (a<b) return />'/.test(s); l('hello');`, ['hello']],
    [`if (a <b && />'/.test(s)) t('save');`, ['save']],
    [`if (a <b && />t('fake')/.test(s)) t('save');`, ['save']],
    [`const y = a<b ? />'/.test(s) : t('save');`, ['save']],
    [`fn(a<b, />'/.test(s)); t('save');`, ['save']],
    [`[a<b, />'/.test(s), t('save')];`, ['save']],
    [`if (1 <<n && />'/.test(s)) t('save');`, ['save']],
    [`switch (x) { case a <b: return />'/.test(s); } t('save');`, ['save']],
    [`(a + b) / 2; fn() / 2; api.if() / l('division') / 2;`, ['division']],
  ];
  for (const [source, expected] of cases) {
    assert.deepEqual(keysIn(source), expected, source);
    assert.deepEqual(keysIn(`<script>${source}</script><p>{l('save')}</p>`, { ...customCalls, svelte: true }), [...expected, 'save'], source);
  }
  assert.deepEqual(keysIn(`<Comp a={x} />; l('after');`), ['after']);
  assert.deepEqual(keysIn(`const view = <List<Item> />; l('after'); const ratio = a / b; l('save');`), ['after', 'save']);
  assert.deepEqual(keysIn(`const view = <List<Item>/>; l('after'); const ratio = a / b; l('save');`), ['after', 'save']);
});

test('markup slashes after tag endings leave later translation calls visible', () => {
  for (const source of [
    `<template><a href="/home">Home</a> / <span>{{ $t('save') }}</span></template>`,
    `<template><div>/ {{ $t('save') }}</div></template>`,
    `<a href="/home">Home</a> / <span>{{ $t('save') }}</span>`,
    `export const V = () => <div><Link to="/">Home</Link> / <span>{t('save')}</span></div>;`,
    `export const V = () => <div><Icon /> / {t('save')} / <Icon /></div>;`,
  ]) {
    assert.deepEqual(keysIn(source), ['save'], source);
  }
});

test('keyword attributes before self-closing tags leave later translation calls visible', () => {
  for (const source of [
    `<template><div v-else /><span>{{ $t('save') }}</span></template>`,
    `export const V = () => <><Fade in /><span>{t('save')}</span></>;`,
    `function V() { return (<><Button delete /><span>{t('save')}</span></>); }`,
    `<Comp prop={fn()} in /><span>{t('save')}</span>`,
    `export const V = () => <><List<Array<Item>> in /><span>{t('save')}</span></>;`,
    `export const V = () => <><List<A | B, C & D> in /><span>{t('save')}</span></>;`,
    `<Comp<T = () => Foo> in /><span>{t('save')}</span>`,
    `<Comp prop={/>'/.test(s)} in /><span>{t('save')}</span>`,
    `<p>Hello <Fade in />{t('save')}</p>`,
    `<p>Hello<Fade in />{t('save')}</p>`,
    `<p>Hello<_Fade in />{t('save')}</p>`,
    `<p>Hello<$Fade in />{t('save')}</p>`,
    `<p>Hello<淡入 in />{t('save')}</p>`,
    `<p>保存<Fade in />{{ $t('save') }}</p>`,
    `100<Fade in />{t('save')}`,
    `Hello.<Fade in />{t('save')}`,
    `(ok)<Fade in />{t('save')}`,
    `arr[0]<Fade in />{t('save')}`,
    `<p>{title}<Fade in />{t('save')}</p>`,
    `<p>Hello <Fade in />{{ $t('save') }}</p>`,
    '`${<><Fade in />{t(\'save\')}</>}`',
  ]) {
    assert.deepEqual(keysIn(source), ['save'], source);
  }
});

test('Svelte style uses CSS string and block comment rules and leaves the following template visible', () => {
  const options = { ...customCalls, svelte: true };
  const source = `<style>.a { background: url(https://example.com/a.png); content: "don't l('fake') </style>"; } /* </style> */ l('fake2')</style><button title="{l('after_style')}">{l('body')}</button>`;
  assert.deepEqual(keysIn(source, options), ['after_style', 'body']);
});

test('Svelte control blocks open expression frames and leave closing blocks transparent to later markup', () => {
  const options = { ...customCalls, svelte: true };
  const source = `{#if cond}<p>It's</p>{:else if /'/.test(x)}{l('branch')}{/if}{#each list as { id } (id)}{@const c = l('const_k')}{@html l('html_k')}{@render item(l('render_k'))}{/each}`;
  assert.deepEqual(keysIn(source, options), ['branch', 'const_k', 'html_k', 'render_k']);
  const more = `{#await l('await')}Wait{:then value}{@debug l('then')}{:catch err}{l('catch')}{/await}{#key l('key')}{#snippet item()}{/foo'/.test(value) && l('regex')}{/snippet}{/key}`;
  assert.deepEqual(keysIn(more, options), ['await', 'then', 'catch', 'key', 'regex']);
});

test('lookbehind matches may start at the opening quote of the exact key literal', () => {
  const source = `l('hello'); const s = "l('fake')"; // l('comment')\n<a title="l('attribute')"></a>`;
  const detection = { keyMatchReg: ["(?<=l\\()'([^']+)'"] };
  assert.deepEqual(keysIn(source, { detection }), ['hello']);
});

test('Inline uses the outermost recognized call for duplicate key spans', () => {
  const detection = { functions: ['i18nTools.t'], includeBuiltins: true };
  const source = `const label = i18nTools.t('hello');`;
  const locales = { en: { flat: { hello: 'Hello' } } };
  for (const offset of [source.indexOf('i18nTools'), source.indexOf('hello')]) {
    const pos = offsetToPosition(source, offset);
    const [action] = getInlineCodeActions(source, 'typescript', { start: pos, end: pos }, locales, { detection });
    assert.ok(action);
    assert.equal(applyEdit(source, action.edit), `const label = 'Hello';`);
  }
});

test('Extract produces valid Vue interpolation and attribute expressions for inherited quoted keys', () => {
  const cases = [
    [`<h1>{{ l("What's new.title") }}</h1>`, "What's new"],
    [`<h1>{{ l('Say "hi".title') }}</h1>`, 'Say "hi"'],
    [String.raw`<h1 :title="l('Don\'t say &quot;hi&quot; &amp; &lt;x&gt; }}.title')"></h1>`, `Don't say "hi" & <x> }}`],
  ];
  for (const [anchor, prefix] of cases) {
    for (const attr of [false, true]) {
      const template = `<template><div>${anchor}${attr ? '<p title="Save changes"></p>' : '<p>Save changes</p>'}</div></template>`;
      const caret = offsetToPosition(template, template.indexOf('Save changes'));
      const [action] = getExtractCodeActions(template, 'vue', '/repo/Page.vue', { start: caret, end: caret }, [], {}, customCalls);
      const updated = applyEdit(template, action.edit);
      const expectedKey = `${prefix}.save_changes`;
      assert.equal(action.key, expectedKey);
      const fragment = updated.slice('<template>'.length, -'</template>'.length);
      assert.doesNotThrow(() => compile(fragment, { prefixIdentifiers: true }));
      const ast = parseTemplate(fragment);
      const paragraph = ast.children[0].children.find((node) => node.tag === 'p');
      const expression = attr
        ? paragraph.props.find((prop) => prop.type === NodeTypes.DIRECTIVE).exp.content
        : paragraph.children.find((node) => node.type === NodeTypes.INTERPOLATION).content.content;
      const call = parseExpression(expression);
      assert.equal(call.callee.name, 'l');
      assert.equal(call.arguments[0].value, expectedKey);
      assert.ok(keysIn(updated).includes(expectedKey));
      if (attr && prefix.includes('"')) assert.match(action.edit.newText, /&quot;/);
    }
  }
});

test('raw-text diagnostics and Extract skip regex keys even when a diagnostic is supplied', () => {
  const text = '<p title="Save changes">Body</p>';
  const options = { detection: { keyMatchReg: ['title="([^"]+)"'] } };
  const matched = getRawTextDiagnostics(text, 'html', true, false, options);
  const unfiltered = getRawTextDiagnostics(text, 'html', true);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].message, 'Potential untranslated text: "Body"');
  assert.equal(unfiltered.length, 2);
  const actions = getExtractCodeActions(text, 'html', '/repo/Page.html', undefined, unfiltered, {}, options);
  assert.deepEqual(actions.map(({ value }) => value), ['Body']);
});

test('Extract uses the first configured function when built-ins are disabled', () => {
  const text = '<p title="Save changes">Hello there</p>';
  const options = { detection: { includeBuiltins: false, functions: ['l', 'lt'] } };
  const diagnostics = getRawTextDiagnostics(text, 'html', true, false, options);
  const actions = getExtractCodeActions(text, 'html', '/repo/Page.html', undefined, diagnostics, {}, options);
  assert.equal(actions.length, 2);
  for (const action of actions) {
    assert.equal(action.edit.newText, action.value === 'Save changes'
      ? `:title="l('${action.key}')"`
      : `{{ l('${action.key}') }}`);
    assert.deepEqual(keysIn(applyEdit(text, action.edit), options), [action.key]);
  }
});

test('Extract omits the action with regex-only detection and disabled built-ins', () => {
  const text = '<template><p>Save changes</p></template>';
  const options = { detection: { includeBuiltins: false, functions: [], keyMatchReg: ['data-i18n="([^"]+)"'] } };
  const diagnostics = getRawTextDiagnostics(text, 'vue', true, false, options);
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(getExtractCodeActions(text, 'vue', '/repo/Only.vue', undefined, diagnostics, {}, options), []);
});

test('Extract uses a built-in-compatible filename prefix when no custom function is configured', () => {
  const text = `<template><div data-i18n="What's new.title"><p>Save changes</p></div></template>`;
  const options = { detection: { keyMatchReg: ['data-i18n="([^"]+)"'] } };
  const caret = offsetToPosition(text, text.indexOf('Save changes'));
  const [action] = getExtractCodeActions(text, 'vue', '/repo/My Page.vue', { start: caret, end: caret }, [], {}, options);
  assert.equal(action.key, 'my_page.save_changes');
  assert.equal(action.keySource, 'filename');
  assert.deepEqual(keysIn(applyEdit(text, action.edit), options), ["What's new.title", action.key]);
});

test('completion escapes key delimiters and backslashes and detects the resulting static key', () => {
  const cases = [
    ["l('Don|')", "Don't", String.raw`Don\'t`],
    [String.raw`l('Don\'|')`, "Don't", String.raw`Don\'t`],
    ['l("Say |")', 'Say "hi"', String.raw`Say \"hi\"`],
    ['lt(`pay |`)', 'pay ${amount}', 'pay \\${amount}'],
    ['lt(`a|`)', 'a`b', 'a\\`b'],
    ['lt(`$pr|`)', '$price', '$price'],
    ["l('a|')", 'a\\b', 'a\\\\b'],
  ];
  for (const [marked, key, expected] of cases) {
    const { text, context } = completionAt(marked);
    const locales = { en: { flat: { [key]: 'Value', [`${context.prefix}\ninvalid`]: 'Skip' } } };
    const items = getCompletions(context.prefix, locales, 'en', context.replaceRange, context);
    assert.equal(items.length, 1);
    assert.equal(items[0].label, key);
    assert.equal(items[0].textEdit.newText, expected);
    assert.equal(getCompletions(context.prefix, locales, 'en', undefined, context)[0].insertText, expected);
    const updated = applyEdit(text, items[0].textEdit);
    const argument = parseExpression(updated).arguments[0];
    assert.equal(argument.type === 'TemplateLiteral' ? argument.quasis[0].value.cooked : argument.value, key);
    assert.deepEqual(keysIn(updated), [key]);
  }
  assert.deepEqual(keysIn(String.raw`l('a\n'); l('a\u0020'); l('price\$');`), ['price$']);
});

test('built-in attribute completion filters nonstandard keys', () => {
  const { context } = completionAt('<i18n-t keypath="|">');
  const locales = { en: { flat: { 'common.save': 'Save', "Don't": 'Skip', 'Save changes': 'Skip' } } };
  assert.equal(context.kind, 'builtinAttr');
  assert.deepEqual(getCompletions(context.prefix, locales, 'en', context.replaceRange, context).map(({ label }) => label), ['common.save']);
});

test('completion preserves the key and source range inside quoted Vue and Svelte attributes', () => {
  const cases = [
    [`<p :title="l('Say|')"></p>`, 'Say "hi" & <tag> &quot;', '"', 'Say &quot;hi&quot; &amp; &lt;tag&gt; &amp;quot;'],
    [`<p :title='l("Don|")'></p>`, "Don't", "'", 'Don&#39;t'],
    [`<p :title='l("Say|")'></p>`, 'Say "hi"', "'", String.raw`Say \"hi\"`],
    [`<button title="{l('Say|')}"></button>`, 'Say "hi" & <tag> &quot;', '"', String.raw`Say \x22hi\x22 \x26 \x3ctag\x3e \x26quot;`, true],
  ];
  for (const [marked, key, quote, expected, svelte = false] of cases) {
    const options = { ...customCalls, svelte };
    const { text, context } = completionAt(marked, options);
    assert.equal(context.attrQuote, quote);
    const locales = { en: { flat: { [key]: 'Value' } } };
    const [item] = getCompletions(context.prefix, locales, 'en', context.replaceRange, context);
    assert.equal(item.textEdit.newText, expected);
    const updated = applyEdit(text, item.textEdit);
    assert.doesNotThrow(() => compile(updated, { prefixIdentifiers: true }));
    const ast = parseTemplate(updated);
    const prop = ast.children[0].props[0];
    const expression = svelte ? prop.value.content.slice(1, -1) : prop.exp.content;
    assert.equal(parseExpression(expression).arguments[0].value, key);
    const [match] = extractI18nKeys(updated, options);
    assert.equal(match.key, key);
    assert.equal(updated.slice(match.startOffset, match.endOffset), expected);
    assert.equal(completionAt(updated.slice(0, match.endOffset) + '|' + updated.slice(match.endOffset), options).context.prefix, key);
  }
});

test('completion replaces an existing string suffix only up to safe boundaries', () => {
  for (const args of ['', ', { a }', ' /* keep */', ' /* a */, { x }', ' /* one */ /* two */', ' // keep\n', ' // keep\n /* note */, { x }']) {
    const { text, context } = completionAt(`l('common.sa|ve'${args})`);
    assert.equal(context.rawPrefix, 'common.sa');
    assert.equal(applyEdit(text, { range: context.replaceRange, newText: 'common.save' }), `l('common.save'${args})`);
  }
  for (const [source, expected] of [
    ["l('pay |(net)')", "l('pay (gross)')"],
    ["l('pay (net|)')", "l('pay (gross)')"],
    [String.raw`l('pay |\'net\'')`, "l('pay (gross)')"],
    ['lt(`pay |\\${net}`)', 'lt(`pay (gross)`)'],
    ["l('common.sa|ve'); const delim = ')';", "l('common.save'); const delim = ')';"],
    ["l('common.sa|ve'); const quote = /'/;", "l('common.save'); const quote = /'/;"],
    ["l('common.sa|ve', { count: /'/.test(s) })", "l('common.save', { count: /'/.test(s) })"],
    ["l('common.sa|ve', i++ / f('/'))", "l('common.save', i++ / f('/'))"],
    ["l('common.sa|ve', i-- / f('/'))", "l('common.save', i-- / f('/'))"],
    ["t('common.sa|ve', i++ / f('/'))", "t('common.save', i++ / f('/'))"],
    ["l('common.sa|ve'); if (ok) /'/.test(s);", "l('common.save'); if (ok) /'/.test(s);"],
    ["l('common.sa|ve'); while (ok) /'/.test(s);", "l('common.save'); while (ok) /'/.test(s);"],
    ["l('common.sa|ve'); return /'/.test(s);", "l('common.save'); return /'/.test(s);"],
    ["l('common.sa|ve') as string", "l('common.save') as string"],
    ["const menu = {\n  label: l('common.sa|ve'),\n  broken: (\n", "const menu = {\n  label: l('common.save'),\n  broken: (\n"],
    [`<p :title="l('Say &quot;h|i&quot;')">`, `<p :title="l('common.save')">`],
    [`<p :title="$t('common.sa|ve')"/>`, `<p :title="$t('common.save')"/>`],
  ]) {
    const { text, context } = completionAt(source);
    const replacement = source.includes('common.sa') || source.includes(':title') ? 'common.save' : 'pay (gross)';
    assert.equal(applyEdit(text, { range: context.replaceRange, newText: replacement }), expected, source);
  }
  {
    const svelteSource = `<script>const x = l('common.sa|ve'); const r = /'/;</script><p>Don't</p>`;
    const { text, context } = completionAt(svelteSource, { ...customCalls, svelte: true });
    assert.equal(applyEdit(text, { range: context.replaceRange, newText: 'common.save' }), `<script>const x = l('common.save'); const r = /'/;</script><p>Don't</p>`);
  }
  {
    const memberSource = `obj.default('common.sa|ve')`;
    const { text, context } = completionAt(memberSource, { detection: { functions: ['obj.default'] } });
    assert.equal(applyEdit(text, { range: context.replaceRange, newText: 'common.save' }), `obj.default('common.save')`);
  }
  for (const source of [
    "t('common.sa|); ')'; // don't",
    "<p>{t('common.sa|) || ')'} Don't panic</p>",
    "l('common.sa|); const y = 'z'",
    "l('common.sa|); const delim = ')';",
    "l('common.sa|); const delim = ')",
    "l('common.sa|, ')'); // don't",
    "l('common.sa|, ')'); const r = /'/;",
    "l('common.sa|, '))')",
    "l('common.sa| + '))')",
    "l('common.sa|, /[')]/.test(s))",
    "l('common.sa|, ','); const r = /'/;",
    "<p>{l('common.sa|, ')')} Don't panic</p>",
    "<p>{l('common.sa|, items.join(', '))} Don't panic</p>",
    "<p>{l('common.sa| + ')')} Don't panic</p>",
    "<p>{l('common.sa|, fallback || ')')} Don't panic</p>",
    String.raw`const x = l('common.sa| + ')') || 'it\'s';`,
    "l('common.sa|, other(', ')); // don't",
    "l('common.sa|, fn(','), /'/)",
    String.raw`l('common.sa|, { sep: ',', msg: 'it\'s' })`,
    "l('common.sa| + '); x = '); // users' list",
    "l('common.sa| + '); x = '); const r = /'/;",
    "l('common.sa|ve\n')",
    'lt(`common.sa|ve ${value}`)',
    "l('common.sa|ve' /* a */; /* b */)",
  ]) {
    const { context } = completionAt(source);
    assert.equal(context.replaceRange.end.character, source.indexOf('|'), source);
  }
  const { text, context } = completionAt(`t('common.sa|ve')`);
  assert.equal(applyEdit(text, { range: context.replaceRange, newText: 'common.save' }), `t('common.save')`);
});

test('completion replaces a key suffix before apostrophes outside the interpolation', () => {
  const cases = [
    [`<template><p>{{ $t('common.sa|ve') }} Don't panic</p></template>`, false],
    [`<p>{l('common.sa|ve')} Don't panic</p>`, true],
    [`<button title="{l('common.sa|ve')} Don't"></button>`, true],
    [`export const V = () => <p>{t('common.sa|ve')} Don't panic</p>;`, false],
  ];
  const locales = { en: { flat: { 'common.save': 'Save' } } };
  for (const [source, svelte] of cases) {
    const { text, context } = completionAt(source, { ...customCalls, svelte });
    assert.equal(context?.prefix, 'common.sa', source);
    const [item] = getCompletions(context.prefix, locales, 'en', context.replaceRange, context);
    assert.equal(applyEdit(text, item.textEdit), source.replace('|', ''), source);
  }
});

test('completion keeps its replacement range inside an unclosed interpolation', () => {
  for (const [source, svelte] of [
    [`{l('common.sa|)} {'a), b'}`, true],
    [`{l('common.sa|)} {')'}`, true],
    [`{l('common.sa|)} {')}' }`, true],
    [`<p>{t('common.sa|) || fallback} {', '} Don't panic</p>`, false],
    [`<p>{t('common.sa|) /* keep */} {')}'}</p>`, false],
    [`<p :title="l('common.sa|, ')')">Don't</p>`, false],
    [`<button title="{l('common.sa|, ')')} Don't"></button>`, true],
  ]) {
    const { context } = completionAt(source, { ...customCalls, svelte });
    assert.equal(context?.prefix, 'common.sa', source);
    assert.equal(context.replaceRange.end.character, source.indexOf('|'), source);
  }
});

test('completion validates same-line loop statements and multi-line script blocks after semicolon', () => {
  for (const [source, expected] of [
    ["for (;;) { l('common.sa|ve'); break; }", "for (;;) { l('common.save'); break; }"],
    ["<script>l('common.sa|ve'); if (ok) {\n  run();\n}</script>", "<script>l('common.save'); if (ok) {\n  run();\n}</script>"],
  ]) {
    const { text, context } = completionAt(source);
    assert.equal(applyEdit(text, { range: context.replaceRange, newText: 'common.save' }), expected, source);
  }
});

test('completion locates the inner call in nested template interpolations', () => {
  for (const source of ['l(`outer ${l("sav|', 'l(`outer ${lt(`sav|']) {
    assert.equal(completionAt(source).context?.prefix, 'sav');
  }
});

test('line offsets preserve slice and split behavior for LF, CRLF, UTF-16 and out-of-range positions', () => {
  for (const text of ['', '\n', 'a\n\nb\n', 'a\r\nb\r\n', '中文😀\r\n🐟é\n结束']) {
    for (let i = -text.length - 2; i <= text.length + 2; i++) {
      const lines = text.slice(0, i).split('\n');
      assert.deepEqual(offsetToPosition(text, i), { line: lines.length - 1, character: lines.at(-1).length });
      if (i >= 0 && i <= text.length) assert.equal(positionToOffset(text, offsetToPosition(text, i)), i);
    }
    const lines = text.split('\n');
    assert.deepEqual(offsetToPosition(text), { line: lines.length - 1, character: lines.at(-1).length });
    for (let line = -1; line <= lines.length + 2; line++) {
      let expected = 0;
      for (let i = 0; i < line; i++) expected += (lines[i]?.length ?? 0) + 1;
      assert.equal(positionToOffset(text, { line, character: 4 }), expected + 4);
    }
  }
});

test('extracting ranges from a 4,000-line file takes under 200 ms', () => {
  const lines = Array.from({ length: 4_000 }, (_, i) => `l('key.${i}')`);
  keysIn(lines.slice(0, 1_000).join('\n'));
  const text = lines.join('\n');
  const start = performance.now();
  const items = extractI18nKeys(text, customCalls);
  const elapsed = performance.now() - start;
  assert.equal(items.length, 4_000);
  assert.deepEqual(items.at(-1).range, { start: { line: 3_999, character: 3 }, end: { line: 3_999, character: 11 } });
  assert.ok(elapsed < 200, `4,000 lines took ${elapsed.toFixed(1)} ms`);
});

test('function matching respects Unicode identifier boundaries in extraction and completion', () => {
  const source = `él('greeting'); naïve_l('x'); 按钮l('y'); ét('z'); 𐐀l('astral'); éformatMessage({ id: 'invalid' }); obj.l('real');`;
  assert.deepEqual(keysIn(source), ['real']);
  for (const source of ["él('key|", "𐐀l('key|", "ét('key|", "éformatMessage({ id: 'key|"]) {
    assert.equal(completionAt(source).context, undefined);
  }
});

test('parameter diagnostics and edits respect commas and whitespace in edge comments', () => {
  const locales = { en: { flat: { greeting: 'Hi {name}' } } };
  const text = `l('greeting', /* a, b */ { /* note */ name } /* trailing options */)`;
  assert.deepEqual(getDiagnostics(text, locales, customCalls), []);

  const countLocale = { en: { flat: { greeting: 'Hi {name}, {count}' } } };
  const [add] = getParamCodeActions(text, getDiagnostics(text, countLocale, customCalls), customCalls);
  assert.equal(applyEdit(text, add.edit), `l('greeting', /* a, b */ { /* note */ name, count } /* trailing options */)`);

  const extra = `l('greeting', /* a, b */ // Options, with more comments\n{ /* note */ name, extra } /* trailing options */)`;
  const [remove] = getParamCodeActions(extra, getDiagnostics(extra, locales, customCalls), customCalls);
  assert.equal(applyEdit(extra, remove.edit), `l('greeting', /* a, b */ // Options, with more comments\n{ /* note */ name } /* trailing options */)`);

  const trailing = `l(/* key */ 'greeting', /* options */)`;
  const [addObject] = getParamCodeActions(trailing, getDiagnostics(trailing, locales, customCalls), customCalls);
  const updated = applyEdit(trailing, addObject.edit);
  assert.equal(updated, `l(/* key */ 'greeting', { name }, /* options */)`);
  assert.deepEqual(getDiagnostics(updated, locales, customCalls), []);
});
