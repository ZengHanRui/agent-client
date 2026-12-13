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

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const theme = useAppStore((state) => state.theme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getHighlighter()
      .then((highlighter) => {
        if (cancelled) return;
        // 与改动前同一判定：getLoadedLanguages() 含别名（sh/zsh/cts/mts…），
        // 所以 shell 系与 cts/mts 仍能正常高亮，未注册语言降级为纯文本。
        const supported = highlighter.getLoadedLanguages().includes(lang) ? lang : 'text';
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
