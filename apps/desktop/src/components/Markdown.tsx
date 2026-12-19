import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import langBash from 'shiki/langs/bash.mjs';
import langDiff from 'shiki/langs/diff.mjs';
import langJson from 'shiki/langs/json.mjs';
import langTs from 'shiki/langs/typescript.mjs';
import langTsx from 'shiki/langs/tsx.mjs';
import { Check, Copy } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { cx } from '../lib/utils';
import { monoDark, monoLight } from '../lib/monoTheme';

/**
 * 只注册实际会用到的 5 种语言。
 *
 * 之前用 `createHighlighter`（full bundle）：它把 bundledLanguages 整张动态 import 表
 * 都带进构建，Rollup 无法 tree-shake，于是 dist 里产出 303 个语言/主题 chunk、共 11 MB，
 * 而运行时只注册 5 种语言 —— 其余 298 个 chunk 永远不会被请求，纯死重量。
 * 换 core + 显式语言包后产物约 1 MB，高亮结果完全一致（未注册语言照旧降级为纯文本）。
 */
let highlighterPromise: Promise<HighlighterCore> | null = null;

/**
 * 常用语言 → 按需加载器。
 *
 * 只把 5 种最常用的语言随主包注册（启动零成本），其余语言首次用到时再动态 import，
 * 每个语言一个独立小 chunk —— 这样「全语言高亮」不会把 11 MB 的语言包全部塞进首屏。
 */
const LANG_LOADERS: Record<string, () => Promise<{ default: unknown }>> = {
  python: () => import('shiki/langs/python.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  less: () => import('shiki/langs/less.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  perl: () => import('shiki/langs/perl.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  makefile: () => import('shiki/langs/makefile.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  hcl: () => import('shiki/langs/hcl.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'),
  bat: () => import('shiki/langs/bat.mjs'),
  objc: () => import('shiki/langs/objc.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  erlang: () => import('shiki/langs/erlang.mjs'),
  haskell: () => import('shiki/langs/haskell.mjs'),
  zig: () => import('shiki/langs/zig.mjs'),
  nim: () => import('shiki/langs/nim.mjs'),
  julia: () => import('shiki/langs/julia.mjs'),
  groovy: () => import('shiki/langs/groovy.mjs'),
  clojure: () => import('shiki/langs/clojure.mjs'),
  latex: () => import('shiki/langs/latex.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  asm: () => import('shiki/langs/asm.mjs'),
  vb: () => import('shiki/langs/vb.mjs'),
  matlab: () => import('shiki/langs/matlab.mjs'),
  solidity: () => import('shiki/langs/solidity.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  shell: () => import('shiki/langs/shell.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  prisma: () => import('shiki/langs/prisma.mjs'),
  astro: () => import('shiki/langs/astro.mjs'),
  regex: () => import('shiki/langs/regex.mjs'),
  ocaml: () => import('shiki/langs/ocaml.mjs'),
  fsharp: () => import('shiki/langs/fsharp.mjs'),
};

/** 常见别名/扩展名写法归一化到 shiki 语言 id。 */
const LANG_ALIAS: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  sh: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  md: 'markdown',
  'c++': 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rs: 'rust',
  golang: 'go',
  rb: 'ruby',
  kt: 'kotlin',
  ps1: 'shell',
  cmd: 'bat',
  conf: 'ini',
  cfg: 'ini',
  yaml: 'yaml',
  json5: 'jsonc',
  mdx: 'markdown',
  text: 'text',
  plaintext: 'text',
  txt: 'text',
};

function getHighlighter() {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [monoDark, monoLight],
      langs: [langTs, langTsx, langBash, langJson, langDiff],
      engine: createJavaScriptRegexEngine(),
    });
  }
  return highlighterPromise;
}

/** 确保某语言已注册：主包 5 种之外的语言走动态 import，失败就降级成纯文本。 */
async function ensureLanguage(highlighter: HighlighterCore, raw: string): Promise<string> {
  const lang = String(raw || '').toLowerCase();
  if (!lang) return 'text';
  const loaded = highlighter.getLoadedLanguages();
  if (loaded.includes(lang)) return lang;
  const normalized = LANG_ALIAS[lang] ?? lang;
  if (loaded.includes(normalized)) return normalized;
  const loader = LANG_LOADERS[normalized];
  if (!loader) return 'text';
  try {
    const mod = await loader();
    // 动态 import 并发时同一个语言可能被注册两次，loadLanguage 会抛「已存在」，忽略即可
    try {
      await highlighter.loadLanguage(mod.default as never);
    } catch {
      /* 已注册 */
    }
    return highlighter.getLoadedLanguages().includes(normalized) ? normalized : 'text';
  } catch {
    return 'text';
  }
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const theme = useAppStore((state) => state.theme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getHighlighter()
      .then(async (highlighter) => {
        if (cancelled) return;
        // 全语言：常用语言按需加载（见 LANG_LOADERS），加载失败或未知语言降级纯文本
        const supported = await ensureLanguage(highlighter, lang);
        if (cancelled) return;
        const markup = highlighter.codeToHtml(code, {
          lang: supported,
          theme: theme === 'dark' ? 'mono-dark' : 'mono-light',
        });
        setHtml(markup);
      })
      .catch(() => setHtml(null));
    return () => {
      cancelled = true;
    };
  }, [code, lang, theme]);

  const copy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="my-3 overflow-hidden rounded-card border border-line bg-panel">
      <div className="flex h-8 items-center gap-2 border-b border-line px-3">
        <span className="font-mono text-2xs uppercase tracking-[0.12em] text-faint">{lang}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="ml-auto flex items-center gap-1 text-2xs text-faint transition-colors hover:text-ink"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {html ? (
        <div
          className="shiki-body overflow-x-auto px-3 py-2.5 text-xs"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-5 text-muted">{code}</pre>
      )}
    </div>
  );
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${index}`}
          className="rounded border border-line bg-raised px-1 py-px font-mono text-[11.5px] text-ink"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else {
      nodes.push(
        <strong key={`${keyPrefix}-b-${index}`} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    }
    last = match.index + token.length;
    index += 1;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.startsWith('```')) {
      const lang = line.slice(3).trim() || 'text';
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith('```')) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push(<CodeBlock key={`code-${key}`} code={code.join('\n')} lang={lang} />);
      key += 1;
      continue;
    }

    if (line.trim() === '') {
      index += 1;
      continue;
    }

    if (line.startsWith('- ')) {
      const items: string[] = [];
      while (index < lines.length && lines[index].startsWith('- ')) {
        items.push(lines[index].slice(2));
        index += 1;
      }
      blocks.push(
        <ul key={`ul-${key}`} className="my-2 space-y-1 pl-4">
          {items.map((item, itemIndex) => (
            <li key={itemIndex} className="relative text-[13px] leading-[1.72] text-muted">
              <span className="absolute -left-3.5 top-[9px] h-1 w-1 rounded-full bg-faint" />
              {renderInline(item, `li-${key}-${itemIndex}`)}
            </li>
          ))}
        </ul>,
      );
      key += 1;
      continue;
    }

    const paragraph: string[] = [];
    while (
      index < lines.length &&
      lines[index].trim() !== '' &&
      !lines[index].startsWith('```') &&
      !lines[index].startsWith('- ')
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push(
      <p key={`p-${key}`} className="my-2 text-[13px] leading-[1.75] text-muted">
        {renderInline(paragraph.join(' '), `p-${key}`)}
      </p>,
    );
    key += 1;
  }

  return <div className={cx('markdown-body', className)}>{blocks}</div>;
}
