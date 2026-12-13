/**
 * 一次性验证：改用 shiki core + JS 引擎 + 显式语言包后，高亮仍然真的产出 token，
 * 且颜色仍是纯灰度（R=G=B），不破坏「界面无彩色」的硬约束。
 * 运行：node data/highlight-check.mjs
 */
import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import langBash from 'shiki/langs/bash.mjs';
import langDiff from 'shiki/langs/diff.mjs';
import langJson from 'shiki/langs/json.mjs';
import langTs from 'shiki/langs/typescript.mjs';
import langTsx from 'shiki/langs/tsx.mjs';

const mono = (name, type, fg, kw, str, cmt) => ({
  name,
  type,
  colors: { 'editor.background': '#00000000', 'editor.foreground': fg },
  settings: [
    { settings: { foreground: fg } },
    { scope: ['comment'], settings: { foreground: cmt, fontStyle: 'italic' } },
    { scope: ['keyword', 'storage'], settings: { foreground: kw, fontStyle: 'bold' } },
    { scope: ['string'], settings: { foreground: str } },
  ],
});

const highlighter = await createHighlighterCore({
  themes: [
    mono('mono-dark', 'dark', '#e8e8e8', '#ffffff', '#b4b4b4', '#7c7c7c'),
    mono('mono-light', 'light', '#1a1a1a', '#000000', '#4a4a4a', '#8a8a8a'),
  ],
  langs: [langTs, langTsx, langBash, langJson, langDiff],
  engine: createJavaScriptRegexEngine(),
});

const samples = {
  ts: 'const x: number = 42;\n// comment\nconsole.log("hi", x);',
  tsx: 'export const A = () => <div className="x">t</div>;',
  bash: 'echo "hello" && ls -la',
  json: '{"a": 1, "b": [true]}',
  diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new',
};

let failed = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`[${ok ? 'OK' : 'FAIL'}] ${label}${detail ? ' ' + detail : ''}`);
};

for (const [lang, code] of Object.entries(samples)) {
  const html = highlighter.codeToHtml(code, { lang, theme: 'mono-dark' });
  const tokens = [...html.matchAll(/color:(#[0-9a-fA-F]{6})/g)].map((m) => m[1]);
  const colored = [...new Set(tokens)].filter((hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return !(r === g && g === b);
  });
  check(`${lang} 产出 token`, tokens.length >= 2, `${tokens.length} 个着色 token`);
  check(`${lang} 颜色纯灰度`, colored.length === 0, colored.join(',') || 'R=G=B');
}

const light = highlighter.codeToHtml(samples.ts, { lang: 'ts', theme: 'mono-light' });
check('light 主题可用', light.includes('color:#'), light.includes('color:#') ? 'ok' : light.slice(0, 60));
const langs = highlighter.getLoadedLanguages();
check("别名已注册（ts/sh/cts 仍可高亮）", ["ts","tsx","bash","sh","zsh","cts","mts","json","diff"].every((l) => langs.includes(l)), langs.join(","));

console.log(failed === 0 ? 'HIGHLIGHT_OK' : `HIGHLIGHT_FAILED (${failed})`);
process.exit(failed === 0 ? 0 : 1);
