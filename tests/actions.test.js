import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parseDocument, DomUtils } from 'htmlparser2';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { parse as parseVue } from '@vue/compiler-dom';
import { getExtractCodeActions, getInlineCodeActions, getRawTextDiagnostics } from '../server/core.js';

function apply(text, edit) {
  return TextDocument.applyEdits(TextDocument.create('file:///x', 'vue', 0, text), [edit]);
}

function extract(text, flat = {}, range) {
  return getExtractCodeActions(text, 'vue', '/src/components/LoginForm.vue', range, range ? [] : getRawTextDiagnostics(text, 'vue', true), flat);
}

test('extract template text and attributes to a file-stem key', () => {
  const text = '<template><p title="Sign in now">Hello world</p></template>';
  const actions = extract(text);
  assert.deepEqual(actions.map((a) => [a.key, a.value]), [['LoginForm.sign_in_now', 'Sign in now'], ['LoginForm.hello_world', 'Hello world']]);
  assert.equal(apply(text, actions[0].edit), `<template><p :title="$t('LoginForm.sign_in_now')">Hello world</p></template>`);
  assert.equal(apply(text, actions[1].edit), `<template><p title="Sign in now">{{ $t('LoginForm.hello_world') }}</p></template>`);
});

test('extract rewrites bound string literal attributes', () => {
  const text = `<template><input :placeholder="'Your name'"></template>`;
  const [action] = extract(text);
  assert.equal(apply(text, action.edit), `<template><input :placeholder="$t('LoginForm.your_name')"></template>`);
});

test('extract rewrites static attributes with surrounding whitespace', () => {
  const text = '<template><input title = "  Hello world  "></template>';
  const [action] = extract(text);
  assert.equal(action.value, 'Hello world');
  assert.equal(apply(text, action.edit), `<template><input :title="$t('LoginForm.hello_world')"></template>`);
});

test('extract rewrites unquoted attributes to a bound $t call', () => {
  const text = '<template><input title=Hello></template>';
  const [action] = extract(text);
  assert.equal(action.value, 'Hello');
  assert.equal(apply(text, action.edit), `<template><input :title="$t('LoginForm.hello')"></template>`);
  const html = '<input title=Save>';
  const [htmlAction] = getExtractCodeActions(html, 'html', '/page.html', undefined, getRawTextDiagnostics(html, 'html', true), {});
  assert.equal(apply(html, htmlAction.edit), `<input :title="$t('page.save')">`);
});

test('extract rewrites padded bound string literal attributes', () => {
  const text = `<template><input :placeholder=" 'Enter name' "></template>`;
  const [action] = extract(text);
  assert.equal(action.value, 'Enter name');
  assert.equal(apply(text, action.edit), `<template><input :placeholder="$t('LoginForm.enter_name')"></template>`);
});

test('extract always creates a file-stem key (no reuse) and avoids collisions', () => {
  const text = '<template><b>Hello world</b></template>';
  assert.equal(extract(text, { 'common.hello': 'Hello world' })[0].key, 'LoginForm.hello_world');
  assert.equal(extract(text, { 'LoginForm.hello_world': 'Other' })[0].key, 'LoginForm.hello_world_2');
});

test('extract skips interpolation/entities, transliterates Chinese to pinyin, and hashes other non-Latin text', () => {
  assert.deepEqual(extract('<template><p>Tom &amp; Jerry</p></template>'), []);
  const parts = extract('<template><p>Hi {{ name }} there friend</p></template>');
  assert.deepEqual(parts.map((a) => a.value), ['there friend']);
  assert.equal(extract('<template><p>你好世界</p></template>')[0].key, 'LoginForm.ni_hao_shi_jie');
  assert.equal(extract('<template><p>记住密码</p></template>')[0].key, 'LoginForm.ji_zhu_mi_ma');
  assert.equal(extract('<template><p>绿色</p></template>')[0].key, 'LoginForm.lv_se');
  assert.equal(extract('<template><p>删除 API Key</p></template>')[0].key, 'LoginForm.shan_chu_api_key');
  assert.equal(extract('<template><p>请输入手机号码</p></template>')[0].key, 'LoginForm.qing_shu_ru_shou_ji_hao');
  assert.match(extract('<template><p>こんにちは</p></template>')[0].key, /^LoginForm\.text_[0-9a-f]+$/);
  assert.match(extract('<template><p>設定を保存</p></template>')[0].key, /^LoginForm\.text_[0-9a-f]+$/);
  assert.match(extract('<template><p>안녕하세요</p></template>')[0].key, /^LoginForm\.text_[0-9a-f]+$/);
});

test('extract accepts lowercase, all-caps and short words', () => {
  for (const word of ['save', 'OK', 'Go', 'userName']) {
    const text = `<template><p>${word}</p></template>`;
    const p = { line: 0, character: text.indexOf(word) + 1 };
    assert.equal(extract(text, {}, { start: p, end: p })[0]?.value, word, word);
  }
  const url = '<template><p>https://example.com</p></template>';
  const q = { line: 0, character: 16 };
  assert.deepEqual(extract(url, {}, { start: q, end: q }), []);
});

test('extract offers selected raw text even without diagnostics', () => {
  const text = '<template><p>Hello world</p></template>';
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: text.length } };
  assert.equal(getExtractCodeActions(text, 'vue', '/a/App.vue', range, [], {})[0].key, 'App.hello_world');
});

const locales = { en: { flat: { greet: 'Say "hi" <now>', it: "it's" } }, zh: { flat: { greet: '你好' } } };
const at = (text, needle) => { const p = TextDocument.create('file:///x', 'vue', 0, text).positionAt(text.indexOf(needle) + 1); return { start: p, end: p }; };

test('inline template interpolation as plain text per locale', () => {
  const text = `<template><p>{{ $t('greet') }}</p></template>`;
  const actions = getInlineCodeActions(text, 'vue', at(text, '$t'), locales);
  assert.deepEqual(actions.map((a) => a.title), ['Inline i18n key "greet" as en', 'Inline i18n key "greet" as zh']);
  assert.equal(apply(text, actions[0].edit), '<template><p>Say &quot;hi&quot; &lt;now&gt;</p></template>');
  assert.equal(apply(text, actions[1].edit), '<template><p>你好</p></template>');
});

test('inline bound attribute becomes a plain attribute', () => {
  const text = `<template><img :alt="$t('greet')"></template>`;
  const [en] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
  assert.equal(apply(text, en.edit), '<template><img alt="Say &quot;hi&quot; &lt;now&gt;"></template>');
});

test('inline JS call becomes a quoted string literal', () => {
  const text = "const a = t('it');";
  const actions = getInlineCodeActions(text, 'javascript', at(text, 't('), locales);
  assert.equal(actions.length, 1);
  assert.equal(apply(text, actions[0].edit), "const a = 'it\\'s';");
});

test('inline semicolonless JS assignments preserve the exact locale string', () => {
  const sources = [
    "const label = t('greet')",
    'const label = t("greet")\nconst following = "unchanged"',
    "let label\nlabel = i18n.t('greet')\n",
    "const markup = '<input title=';\nconst label = t('greet')",
  ];
  const values = ['A &amp; B', 'First\nSecond', 'It\'s "quoted" \\path\r\nNext <tag> {name}'];
  for (const text of sources) {
    for (const value of values) {
      const [action] = getInlineCodeActions(text, 'javascript', at(text, 'greet'), { en: { flat: { greet: value } } });
      assert.ok(action, text);
      const updated = apply(text, action.edit);
      assert.equal(updated, text.replace(/(?:i18n\.)?t\((['"])greet\1\)/, () => action.edit.newText), 'only the call is replaced');
      assert.equal(vm.runInNewContext(updated + '\nlabel', {}, { timeout: 1000 }), value, updated);
    }
  }
});

test('inline typed TS assignments change only the call expression', () => {
  const text = "const label: string = t('greet')\nconst following = 1";
  const value = 'A &amp; B\n"quoted"';
  const [action] = getInlineCodeActions(text, 'typescript', at(text, 'greet'), { en: { flat: { greet: value } } });
  assert.ok(action);
  assert.equal(apply(text, action.edit), text.replace("t('greet')", () => action.edit.newText));
  assert.equal(vm.runInNewContext(action.edit.newText, {}, { timeout: 1000 }), value);
});

test('inline JS/TS/JSX source ignores angle brackets and replaces only the call', () => {
  const value = 'A &amp; B\n"q" it\'s </script>';
  const sources = [
    "let a = 1, b = 2, label\nif (a<b) label = t('greet')",
    "const a = 1, b = 2\nconst c = a<b\nconst label = t('greet')",
    "const m = new Map<string, string>()\nconst label = t('greet')",
    "const ref = useRef<HTMLElement>(null)\nconst label = String(t('greet'))",
    "const onClick = () => { label = t('greet') }\nlet label\nonClick()",
  ];
  for (const text of sources) {
    const [action] = getInlineCodeActions(text, 'typescript', at(text, 'greet'), { en: { flat: { greet: value } } });
    assert.ok(action, text);
    const updated = apply(text, action.edit);
    assert.equal(updated, text.replace("t('greet')", () => action.edit.newText), 'only the call is replaced');
    const js = updated.replace(/<string, string>|<HTMLElement>/, '');
    assert.equal(vm.runInNewContext(js + '\nlabel', { Map, String, useRef: () => ({}) }, { timeout: 1000 }), value, updated);
  }
});

test('inline JSX children and attributes stay JS string expressions', () => {
  const cases = [
    [`const el = <h1>{t('greet')}</h1>`, `const el = <h1>{'Say "hi" <now>'}</h1>`],
    [`const el = <h1>{ t('greet') }</h1>`, `const el = <h1>{ 'Say "hi" <now>' }</h1>`],
    [`const el = <img title={t('greet')} />`, `const el = <img title={'Say "hi" <now>'} />`],
    [`const el = <p>{a<b && t('greet')}</p>`, `const el = <p>{a<b && 'Say "hi" <now>'}</p>`],
    [`const el = <h1>{t('it') + extra}</h1>`, `const el = <h1>{'it\\'s' + extra}</h1>`],
  ];
  for (const [text, expected] of cases) {
    const [en] = getInlineCodeActions(text, 'typescriptreact', at(text, 't('), locales);
    assert.equal(apply(text, en.edit), expected);
  }
  const braces = `<p>{t('greet')}</p>`;
  const [expr] = getInlineCodeActions(braces, 'javascript', at(braces, 't('), { en: { flat: { greet: '{++counter}' } } });
  assert.equal(apply(braces, expr.edit), `<p>{'{++counter}'}</p>`);
});

test('JSX text and static attribute look-alikes are not inline targets', () => {
  const sources = [
    `const el = <img title="t('greet')" />`,
    `const el = <p>t('greet')</p>`,
    `const el = <p>Hello t('greet')</p>`,
    `const el = <p>{a} t('greet')</p>`,
    `const el = <p>\n  Note: t('greet')\n</p>`,
  ];
  for (const text of sources) {
    assert.deepEqual(getInlineCodeActions(text, 'typescriptreact', at(text, 'greet'), locales), [], text);
    assert.deepEqual(getInlineCodeActions(text, 'javascript', at(text, 'greet'), locales), [], text);
  }
});

test('decorators elsewhere in a TS file do not disable inline', () => {
  const sources = [
    "@sealed\nclass View { label() { return t('greet'); } }",
    "class View { constructor(@inject foo: string) {} label() { return t('greet'); } }",
    "@sealed class View { accessor name = ''; label = t('greet'); }",
    "export @sealed class View { label = t('greet'); }",
  ];
  for (const text of sources) {
    for (const language of ['typescript', 'typescriptreact']) {
      const [action] = getInlineCodeActions(text, language, at(text, 'greet'), locales);
      assert.ok(action, `${language}: ${text}`);
      assert.equal(apply(text, action.edit), text.replace("t('greet')", `'Say "hi" <now>'`));
    }
  }
});

test('inline JS assignments inside HTML and Vue scripts stay string literals', () => {
  const sources = [
    "<script>const label = t('greet')\n</script>",
    "<template><p>Keep me</p></template>\n<script setup>const label = t('greet')\n</script>",
  ];
  const value = 'A &amp; B\n</script><img> "quoted"';
  for (const text of sources) {
    const [action] = getInlineCodeActions(text, text.includes('<template>') ? 'vue' : 'html', at(text, 'greet'), { en: { flat: { greet: value } } });
    assert.ok(action);
    const updated = apply(text, action.edit);
    assert.equal(updated, text.replace("t('greet')", () => action.edit.newText));
    const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(updated)[1];
    assert.equal(vm.runInNewContext(script + '\nlabel', {}, { timeout: 1000 }), value);
  }
});

test('inline assignment-like markup text does not become an attribute', () => {
  const text = "<template><p>label = t('greet')\n</p></template>";
  const value = 'A &amp; B\nNext';
  const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: value } } });
  assert.ok(action);
  const updated = apply(text, action.edit);
  assert.equal(updated, text.replace("t('greet')", () => action.edit.newText));
  assert.equal(DomUtils.textContent(parseDocument(updated)), 'label = ' + value + '\n');
});

test('inline retains attributes on nested void and self-closing elements', () => {
  const sources = [
    '<template><img data-before="x > y" :alt="t(\'greet\')"></template>',
    '<template><Card data-before="x > y" :title="t(\'greet\')" /></template>',
    '<template><img title=t(\'greet\') data-keep="same"></template>',
  ];
  const value = 'A &amp; B "quoted"';
  for (const text of sources) {
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: value } } });
    assert.ok(action, text);
    const element = DomUtils.findOne((node) => ['img', 'card'].includes(node.name), parseDocument(apply(text, action.edit), { recognizeSelfClosing: true }).children, true);
    assert.equal(element.attribs.alt ?? element.attribs.title, value);
    assert.equal(element.attribs['data-before'] ?? element.attribs['data-keep'], text.includes('data-before') ? 'x > y' : 'same');
  }
});

test('inline Vue attributes after a string containing a tag stay attributes', () => {
  const text = `<template><p>{{ '<script>' }}</p><img :alt="t('greet')"></template>`;
  const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
  assert.equal(apply(text, action.edit), `<template><p>{{ '<script>' }}</p><img alt="Say &quot;hi&quot; &lt;now&gt;"></template>`);
});

test('inline Vue attributes after tag-like interpolation expressions stay attributes', () => {
  for (const expression of ['/<script>/.test(markup)', '/<style>/.test(markup)', 'a<script>b', 'a<style>b']) {
    const text = `<template><p>{{ ${expression} }}</p><img :alt="t('greet')" data-keep="same"></template>`;
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
    assert.ok(action, expression);
    assert.equal(apply(text, action.edit), `<template><p>{{ ${expression} }}</p><img alt="Say &quot;hi&quot; &lt;now&gt;" data-keep="same"></template>`);
  }
});

test('braces in Vue script, style and directive values do not hide later attributes', () => {
  const sources = [
    `<script>const open = /{{/;</script><template><img :alt="t('greet')" data-keep="same">{{ count }}</template>`,
    `<style>a { background: url({{.png) }</style><template><img :alt="t('greet')" data-keep="same">{{ count }}</template>`,
    `<template><button @click="() => {{ foo(); } }">x</button><img :alt="t('greet')" data-keep="same">{{ count }}</template>`,
  ];
  for (const text of sources) {
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
    assert.ok(action, text);
    assert.equal(apply(text, action.edit), text.replace(`:alt="t('greet')"`, 'alt="Say &quot;hi&quot; &lt;now&gt;"'));
  }
});

test('inline offers nothing while a tag or interpolation is still open', () => {
  const sources = [
    ['vue', `<template><img :alt="t('greet')"`],
    ['html', `<div><img :alt="t('greet')"`],
    ['vue', `<template><p>{{ /<script>/.test(x)</p><img :alt="t('greet')"></template>`],
  ];
  for (const [language, text] of sources) {
    assert.deepEqual(getInlineCodeActions(text, language, at(text, 'greet'), locales), [], text);
  }
});

test('inline inside a larger Vue interpolation round-trips entities and quotes', () => {
  const value = 'A &amp; B "q" <now>';
  const text = `<template><p>{{ t('greet') + suffix }}</p></template>`;
  const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: value } } });
  const updated = apply(text, action.edit);
  const interpolation = parseVue(updated, { parseMode: 'sfc' }).children[0].children[0].children[0];
  assert.equal(vm.runInNewContext(interpolation.content.content, { suffix: '' }, { timeout: 1000 }), value, updated);
});

test('inline Vue text keeps interpolation delimiters in translations literal', () => {
  const text = `<template><p>Hello t('greet')</p></template>`;
  const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: '{{ secret }}' } } });
  const p = parseVue(apply(text, action.edit), { parseMode: 'sfc' }).children[0].children[0];
  assert.deepEqual(p.children.map((node) => node.type), [2], 'single text node, no interpolation');
  assert.equal(p.children[0].content, 'Hello {{ secret }}');
});

test('inline skips calls in style blocks and custom SFC blocks', () => {
  const sources = [
    `<template><p>x</p></template><style>.a::after { content: t('greet') }</style>`,
    `<template><p>x</p></template><docs>Use t('greet') here</docs>`,
  ];
  for (const text of sources) assert.deepEqual(getInlineCodeActions(text, 'vue', at(text, 'greet'), locales), [], text);
});

test('inline HTML top-level text and interpolation outside any element', () => {
  const interp = `{{ t('greet') }}`;
  const [a] = getInlineCodeActions(interp, 'html', at(interp, 'greet'), locales);
  assert.equal(apply(interp, a.edit), 'Say &quot;hi&quot; &lt;now&gt;');
  const plain = `Hello t('greet')!`;
  const [b] = getInlineCodeActions(plain, 'html', at(plain, 'greet'), locales);
  assert.equal(apply(plain, b.edit), 'Hello Say &quot;hi&quot; &lt;now&gt;!');
  const afterScript = `<script>var x = 1</script>\n{{ t('greet') }}`;
  const [c] = getInlineCodeActions(afterScript, 'html', at(afterScript, 'greet'), locales);
  assert.equal(apply(afterScript, c.edit), '<script>var x = 1</script>\nSay &quot;hi&quot; &lt;now&gt;');
});

test('inline attributes on a script opening tag use HTML escaping', () => {
  const text = `<script data-label="t('greet')">var x = 1</script>`;
  const [action] = getInlineCodeActions(text, 'html', at(text, 'greet'), locales);
  assert.equal(apply(text, action.edit), `<script data-label="Say &quot;hi&quot; &lt;now&gt;">var x = 1</script>`);
});

test('inline JS does not treat tags inside string literals as HTML context', () => {
  const text = "const html = '<p>'; const label = t('greet');";
  const [en] = getInlineCodeActions(text, 'javascript', at(text, "t('"), { en: { flat: { greet: 'Hello' } } });
  assert.equal(apply(text, en.edit), "const html = '<p>'; const label = 'Hello';");
});

test('inline JS inside HTML script breaks </script> in the generated string', () => {
  const text = `<script>const label = t('greet');</script>`;
  const [en] = getInlineCodeActions(text, 'html', at(text, 't('), { en: { flat: { greet: 'Hello</script><img>' } } });
  assert.equal(apply(text, en.edit), `<script>const label = 'Hello<\\/script><img>';</script>`);
  const mixed = `<script>const label = t('greet');</script>`;
  const [upper] = getInlineCodeActions(mixed, 'html', at(mixed, 't('), { en: { flat: { greet: '</SCRIPT>' } } });
  assert.equal(apply(mixed, upper.edit), `<script>const label = '<\\/SCRIPT>';</script>`);
});

test('inline skips calls with params or outside a call', () => {
  const text = "t('greet', { n: 1 }); x";
  assert.deepEqual(getInlineCodeActions(text, 'javascript', at(text, 'greet'), locales), []);
  assert.deepEqual(getInlineCodeActions(text, 'javascript', { start: { line: 0, character: text.length } }, locales), []);
});

test('inline skips partial attribute expressions', () => {
  const text = `<template><div :title="$t('greet') + ' suffix'"></div></template>`;
  assert.deepEqual(getInlineCodeActions(text, 'vue', at(text, 'greet'), locales), []);
});

test('inline works for t() inside element that has unrelated attributes', () => {
  const text = `<template><h2 class="x">{{ t('greet') }}</h2></template>`;
  const actions = getInlineCodeActions(text, 'vue', at(text, 't('), locales);
  assert.equal(actions.length, 2);
  assert.match(actions[0].title, /Inline i18n key "greet"/);
});

test('inline escapes quotes when rewriting bound attribute values', () => {
  const text = `<template><div :aria-label="$t('greet')"></div></template>`;
  const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
  assert.equal(apply(text, action.edit), '<template><div aria-label="Say &quot;hi&quot; &lt;now&gt;"></div></template>');
});

test('inline HTML text node replaces the call with raw locale text', () => {
  const text = `<p>$t('greet')</p>`;
  const actions = getInlineCodeActions(text, 'html', at(text, '$t'), locales);
  assert.equal(apply(text, actions[0].edit), '<p>Say &quot;hi&quot; &lt;now&gt;</p>');
  assert.equal(apply(text, actions[1].edit), '<p>你好</p>');
  const mixed = `<p>Hello $t('it')!</p>`;
  const [en] = getInlineCodeActions(mixed, 'html', at(mixed, '$t'), { en: { flat: { it: 'LiG' } } });
  assert.equal(apply(mixed, en.edit), '<p>Hello LiG!</p>');
});

test('HTML attribute $t is inlined, not extracted', () => {
  const text = `<a title="$t('greet')">x</a>`;
  const range = at(text, '$t');
  assert.deepEqual(getExtractCodeActions(text, 'html', '/page.html', range, [], {}), []);
  const [en] = getInlineCodeActions(text, 'html', range, locales);
  assert.equal(apply(text, en.edit), '<a title="Say &quot;hi&quot; &lt;now&gt;">x</a>');
  const tc = `<img alt="$tc('greet')">`;
  assert.equal(apply(tc, getInlineCodeActions(tc, 'html', at(tc, '$tc'), locales)[0].edit), '<img alt="Say &quot;hi&quot; &lt;now&gt;">');
  const i18nT = `<img alt="i18n.t('greet')">`;
  assert.equal(apply(i18nT, getInlineCodeActions(i18nT, 'html', at(i18nT, 'i18n.t'), locales)[0].edit), '<img alt="Say &quot;hi&quot; &lt;now&gt;">');
  const selfClosing = `<img title="t('greet')" />`;
  assert.equal(apply(selfClosing, getInlineCodeActions(selfClosing, 'html', at(selfClosing, 't('), locales)[0].edit), '<img title="Say &quot;hi&quot; &lt;now&gt;" />');
});

test('inline skips partial HTML attribute expressions', () => {
  const text = `<a title="$t('greet') + 'x'">x</a>`;
  assert.deepEqual(getInlineCodeActions(text, 'html', at(text, 'greet'), locales), []);
});

test('extract still rewrites ordinary HTML attributes', () => {
  const text = '<p title="Hello world">Save</p>';
  const actions = getExtractCodeActions(text, 'html', '/page.html', undefined, getRawTextDiagnostics(text, 'html', true), {});
  assert.deepEqual(actions.map((a) => a.value).sort(), ['Hello world', 'Save']);
});

test('inline Vue interpolation keeps a JS string when the translation contains braces', () => {
  const text = `<template><p>{{ t('greet') }}</p></template>`;
  for (const value of ['{++counter}', 'Hello {name}', '{{ test }}', 'a }} b &amp; "q"']) {
    const [action] = getInlineCodeActions(text, 'vue', at(text, 't('), { en: { flat: { greet: value } } });
    const p = parseVue(apply(text, action.edit), { parseMode: 'sfc' }).children[0].children[0];
    assert.deepEqual(p.children.map((node) => node.type), [5], value);
    const context = { counter: 0 };
    assert.equal(vm.runInNewContext(p.children[0].content.content, context, { timeout: 1000 }), value);
    assert.equal(context.counter, 0);
  }
});

test('inline judges Vue expressions after entity decoding', () => {
  for (const expression of [`a &lt; b ? t('greet') : ''`, `a &amp;&amp; t('greet')`]) {
    const text = `<template><p>{{ ${expression} }}</p></template>`;
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: 'A &amp; "B"' } } });
    assert.ok(action, expression);
    const p = parseVue(apply(text, action.edit), { parseMode: 'sfc' }).children[0].children[0];
    assert.equal(vm.runInNewContext(p.children[0].content.content, { a: 1, b: 2 }, { timeout: 1000 }), 'A &amp; "B"', expression);
  }
});

test('inline HTML scripts follow their MIME type, case-insensitively', () => {
  const value = '&apos; + secret + &apos;';
  for (const open of ['<script type="text/x-template">', '<script TYPE="Text/X-Template">', '<SCRIPT type="text/x-template">']) {
    for (const body of [`{{ t('greet') }}`, `<p>{{ t('greet') }}</p>`]) {
      const text = `${open}${body}</script>`;
      const [action] = getInlineCodeActions(text, 'html', at(text, 'greet'), { en: { flat: { greet: value } } });
      assert.ok(action, text);
      const template = /<script[^>]*>([\s\S]*)<\/script>/i.exec(apply(text, action.edit))[1];
      const textOf = (node) => (node.type === 2 ? node.content : (node.children || []).map(textOf).join(''));
      assert.equal(textOf(parseVue(template, { parseMode: 'html' })), value, template);
    }
  }
  const plain = `<script type="text/plain">t('greet')</script>`;
  assert.deepEqual(getInlineCodeActions(plain, 'html', at(plain, 'greet'), locales), []);
  for (const [open, close] of [['<script type="module">', '</script>'], ['<SCRIPT>', '</SCRIPT>'], ['<Script>', '</script>']]) {
    const text = `${open}const label = t('greet')${close}`;
    const [js] = getInlineCodeActions(text, 'html', at(text, 'greet'), locales);
    assert.ok(js, open);
    const body = apply(text, js.edit).slice(open.length, -close.length);
    assert.equal(vm.runInNewContext(body + '\nlabel', {}, { timeout: 1000 }), 'Say "hi" <now>', open);
  }
});

test('inline JS strings inside interpolations carry no markup characters', () => {
  // Browser Vue re-decodes an expression containing `&`, and in-DOM templates
  // parse `<` as tags, so the inserted literal must avoid both.
  const value = 'Say "hi" <b> & {{x}} \'q\'';
  const text = `<script type="text/x-template"><p>{{ a<b ? t('greet') : '' }}</p></script>`;
  const [action] = getInlineCodeActions(text, 'html', at(text, 'greet'), { en: { flat: { greet: value } } });
  assert.doesNotMatch(action.edit.newText.slice(1, -1), /[&<>"{}]/);
  assert.equal(vm.runInNewContext(action.edit.newText, {}, { timeout: 1000 }), value);
  assert.equal(apply(text, action.edit), text.replace("t('greet')", () => action.edit.newText));
});

test('inline offers nothing inside CDATA sections only', () => {
  for (const text of [`<template><svg><![CDATA[t('greet')]]></svg></template>`, `<template><svg>a<![CDATA[t('greet')]]>b</svg></template>`]) {
    assert.deepEqual(getInlineCodeActions(text, 'vue', at(text, 'greet'), locales), [], text);
  }
  for (const text of [`<template><p title="<![CDATA[">t('greet')]]></p></template>`, `<template><svg><![CDATA[x]]>t('greet')</svg></template>`, `<template><!-- <![CDATA[ --><p>t('greet')</p></template>`, `<template><textarea><![CDATA[t('greet')]]></textarea></template>`]) {
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), locales);
    assert.ok(action, text);
    assert.equal(apply(text, action.edit), text.replace("t('greet')", 'Say &quot;hi&quot; &lt;now&gt;'));
  }
});

test('inline leaves HTML bindings with uppercase directive names alone', () => {
  for (const text of [`<div V-BIND:TITLE="t('greet')"></div>`, `<div V-bind:title="t('greet')"></div>`]) {
    assert.deepEqual(getInlineCodeActions(text, 'html', at(text, 'greet'), locales), [], text);
  }
  // Raw x-template contents are not lowercased by the browser: `V-TITLE` stays static.
  const raw = `<script type="text/x-template"><div V-TITLE="t('greet')"></div></script>`;
  const [action] = getInlineCodeActions(raw, 'html', at(raw, 'greet'), locales);
  assert.equal(apply(raw, action.edit), `<script type="text/x-template"><div V-TITLE="Say &quot;hi&quot; &lt;now&gt;"></div></script>`);
});

test('inline keeps bindings whose attribute name looks like a directive', () => {
  for (const attribute of [':v-bind:title', '::title', 'v-bind:v-bind:title']) {
    const text = `<template><div ${attribute}="t('greet')"></div></template>`;
    const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: 'Hello' } } });
    const div = parseVue(apply(text, action.edit), { parseMode: 'sfc' }).children[0].children[0];
    const [prop] = div.props;
    assert.equal(prop.type, 7, attribute);
    assert.equal(prop.arg.content, attribute.replace(/^(?::|v-bind:)/, ''), attribute);
    assert.equal(vm.runInNewContext(prop.exp.content, {}, { timeout: 1000 }), 'Hello', attribute);
  }
});

test('inline plain attributes and text keep carriage returns', () => {
  const value = 'Line1\r\nLine2';
  for (const [language, text] of [['html', `<svg><a :xlink:href="t('greet')">x</a></svg>`], ['vue', `<template><img :alt="t('greet')"></template>`], ['vue', `<template><p>t('greet')</p></template>`]]) {
    const [action] = getInlineCodeActions(text, language, at(text, 'greet'), { en: { flat: { greet: value } } });
    assert.doesNotMatch(action.edit.newText, /\r/, text);
    // `whitespace: 'preserve'` isolates entity decoding from Vue's default text condensing.
    const root = parseVue(apply(text, action.edit), { parseMode: language === 'vue' ? 'sfc' : 'html', whitespace: 'preserve' });
    const find = (node) => node.type === 2 ? node : node.props?.find((p) => p.type === 6) || (node.children || []).map(find).find(Boolean);
    const found = find(root);
    assert.equal(found.type === 2 ? found.content : found.value.content, value, text);
  }
});

test('inline treats legacy JavaScript MIME types as scripts and honours SFC attribute case', () => {
  for (const type of ['text/x-javascript', 'application/x-javascript', 'text/javascript1.5', 'text/jscript', 'text/livescript']) {
    const text = `<script type="${type}">window.label = t('greet');</script>`;
    const [action] = getInlineCodeActions(text, 'html', at(text, 'greet'), locales);
    assert.ok(action, type);
    assert.equal(action.edit.newText, `'Say "hi" <now>'`);
  }
  // compiler-sfc ignores `LANG`, so this template is plain HTML.
  const sfc = `<template LANG="pug"><p>{{ t('greet') }}</p></template>`;
  assert.equal(getInlineCodeActions(sfc, 'vue', at(sfc, 'greet'), locales).length, 2);
});

test('inline Vue bound attribute keeps a string when the translation contains {', () => {
  const text = `<template><img :alt="$t('greet')"></template>`;
  const [en] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: '{{ test }}' } } });
  assert.equal(apply(text, en.edit), `<template><img :alt="'{{ test }}'"></template>`);
});

test('inline bound attributes round-trip braces, quotes and entities through HTML and JS', () => {
  const attributes = [
    `:alt="t('greet')"`,
    `:alt='t("greet")'`,
    `v-bind:alt="t('greet')"`,
    `v-bind:alt='t("greet")'`,
  ];
  const values = [
    'Hello {name}, say "hi"',
    "It's {name}",
    '{++counter} &quot; &#39; & <tag> "both\'quotes" \\path\r\nNext line',
  ];
  for (const attribute of attributes) {
    const text = `<template><img ${attribute} data-keep="unchanged"></template>`;
    for (const value of values) {
      const [action] = getInlineCodeActions(text, 'vue', at(text, 'greet'), { en: { flat: { greet: value } } });
      assert.ok(action, attribute);
      const updated = apply(text, action.edit);
      const image = DomUtils.findOne((node) => node.name === 'img', parseDocument(updated).children, true);
      assert.deepEqual(Object.keys(image.attribs).sort(), [':alt', 'data-keep'], updated);
      assert.equal(image.attribs['data-keep'], 'unchanged');
      const context = { counter: 0 };
      assert.equal(vm.runInNewContext(image.attribs[':alt'], context, { timeout: 1000 }), value, updated);
      assert.equal(context.counter, 0, 'translation stays text rather than executing an expression');
    }
  }
});

test('extract key prefix comes from the nearest ancestor with keys', () => {
  const text = `<template><div><p>{{ t('header.title') }}</p><section class="s"><h2>{{ t('palette.sections.syntaxTitle') }}</h2><p>Syntax</p></section></div></template>`;
  const [action] = extract(text);
  assert.equal(action.key, 'palette.sections.syntax');
  assert.equal(action.keySource, 'ancestor');
  assert.equal(action.title, 'Extract to i18n key "palette.sections.syntax"');
});

test('extract key prefix uses ancestor common prefix and descends by id anchor', () => {
  const text = `<template><section id="syntax"><h2>{{ $t('palette.intro.a') }}</h2><h3 :title="$t('palette.other.b')"></h3><p>Keywords here</p></section></template>`;
  assert.equal(extract(text)[0].key, 'palette.keywords_here');
  assert.equal(extract(text, { 'palette.syntax.x': 'X' })[0].key, 'palette.syntax.keywords_here');
});

test('extract key prefix falls back to file-level common prefix', () => {
  const text = `<template><header>{{ t('app.nav.home') }}</header><main><img src="a.png"><p>Welcome back</p></main></template><script>t('app.nav.about')</script>`;
  const [action] = extract(text);
  assert.equal(action.key, 'app.nav.welcome_back');
  assert.equal(action.keySource, 'file');
});

test('extract key prefix falls back to file stem when no keys exist', () => {
  const [action] = extract('<template><p>Hello world</p></template>');
  assert.equal(action.key, 'LoginForm.hello_world');
  assert.equal(action.keySource, 'filename');
});

test('extract key prefix excludes the last segment; single-segment keys give no prefix', () => {
  assert.equal(extract(`<template><div>{{ t('save') }}<p>Hello world</p></div></template>`)[0].keySource, 'filename');
  assert.equal(extract(`<template><div>{{ t('a.b') }}<p>Hello world</p></div></template>`)[0].key, 'a.hello_world');
});

test('extract derived key avoids collisions', () => {
  const text = `<template><section><h2>{{ t('palette.sections.syntaxTitle') }}</h2><p>Syntax</p></section></template>`;
  assert.equal(extract(text, { 'palette.sections.syntax': 'S' })[0].key, 'palette.sections.syntax_2');
  assert.equal(extract(text, { 'palette.sections.syntax.x': 'S' })[0].key, 'palette.sections.syntax_2');
});

test('extract bounds dense collision searches without rescanning all locale keys', { timeout: 2000 }, () => {
  const text = '<template><p>Hello world</p></template>';
  const flat = Object.fromEntries(Array.from({ length: 100000 }, (_, i) => [`other.key${i}`, 'Other']));
  flat['LoginForm.hello_world'] = 'Taken';
  for (let i = 2; i <= 10000; i++) flat[`LoginForm.hello_world_${i}`] = 'Taken';
  assert.deepEqual(extract(text, flat), []);
  delete flat['LoginForm.hello_world_9999'];
  flat['LoginForm.hello_world_9999.child'] = 'Taken branch';
  delete flat['LoginForm.hello_world_10000'];
  assert.equal(extract(text, flat)[0].key, 'LoginForm.hello_world_10000');
});

test('extract uses an alt key when a parent locale key is a leaf', () => {
  const text = '<template><p>Hello world</p></template>';
  const raw = getRawTextDiagnostics(text, 'vue', true);
  assert.equal(getExtractCodeActions(text, 'vue', '/src/Home.vue', undefined, raw, { Home: '首页' })[0].key, 'hello_world');
  assert.equal(getExtractCodeActions(text, 'vue', '/src/hello.vue', undefined, raw, { hello: 'x' })[0].key, 'hello_world');
  assert.equal(getExtractCodeActions(text, 'vue', '/src/Home.vue', undefined, raw, { Home: '首页', hello_world: 'other' })[0].key, 'hello_world_2');

  const nested = `<template><section><h2>{{ t('palette.sections.syntaxTitle') }}</h2><p>Syntax</p></section></template>`;
  assert.equal(extract(nested, { 'palette.sections': 'S' })[0].key, 'palette.syntax');

  const deep = `<template><section><h2>{{ t('a.b.c.existing') }}</h2><p>Hello world</p></section></template>`;
  assert.equal(extract(deep, { 'a.b.c.existing': 'x' })[0].key, 'a.b.c.hello_world');
  assert.equal(extract(deep, { 'a.b.c.existing': 'x', 'a.b.c.hello_world': 'y' })[0].key, 'a.b.c.hello_world_2');
  assert.equal(extract(deep, { 'a.b': 'leaf' })[0].key, 'a.c.hello_world');
});
