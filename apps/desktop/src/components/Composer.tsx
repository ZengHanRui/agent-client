import { useEffect, useRef, useState } from 'react';
import { ArrowUp, CornerUpLeft, FileText, Folder, ImagePlus, Paperclip, Plus, Square, X } from 'lucide-react';
import { bridge } from '../lib/bridge';
import { useAppStore } from '../store/useAppStore';
import { EffortMenu, ModelMenu, OptionMenu, PermissionMenu } from './ComposerMenus';
import { cx, estimateTokens, formatTokens } from '../lib/utils';
import type { ImageAttachment, Turn, WorkbenchTab } from '../types';

const EMPTY_TURNS: Turn[] = [];
const MAX_IMAGES = 4;
const MAX_FILE_REFS = 6;
const MAX_IMAGE_BYTES = 1024 * 1024;

interface FileRef {
  path: string;
  name: string;
  text: string;
  truncated: boolean;
}

interface PaletteState {
  kind: 'command' | 'file';
  query: string;
  start: number;
  end: number;
}

/** 光标前最近的 / 或 @ token（只在行首或空白后触发，避免网址、路径里的斜杠误触）。 */
function detectToken(text: string, caret: number): PaletteState | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])([/@])([^\s/@]*)$/.exec(before);
  if (!match) return null;
  return {
    kind: match[2] === '/' ? 'command' : 'file',
    query: match[3],
    start: before.length - match[3].length - 1,
    end: caret,
  };
}

interface SlashCommand {
  id: string;
  hint: string;
  run: (actions: {
    newThread: () => Promise<void>;
    openTab: (tab: WorkbenchTab) => void;
    setSettingsOpen: (open: boolean) => void;
    setModelManagerOpen: (open: boolean) => void;
    pickWorkspace: () => Promise<void>;
  }) => void;
}

/** 每条命令都对应一个真实动作，不摆只做展示的入口。 */
const COMMANDS: SlashCommand[] = [
  { id: 'new', hint: '新建对话', run: (a) => void a.newThread() },
  { id: 'files', hint: '打开文件页签', run: (a) => a.openTab('files') },
  { id: 'review', hint: '查看并逐块审阅改动', run: (a) => a.openTab('review') },
  { id: 'browser', hint: '打开浏览器页签', run: (a) => a.openTab('browser') },
  { id: 'terminal', hint: '打开终端页签', run: (a) => a.openTab('terminal') },
  { id: 'model', hint: '管理模型列表', run: (a) => a.setModelManagerOpen(true) },
  { id: 'settings', hint: '打开设置', run: (a) => a.setSettingsOpen(true) },
  { id: 'workspace', hint: '绑定工作区目录', run: (a) => void a.pickWorkspace() },
];

export function Composer() {
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [fileRefs, setFileRefs] = useState<FileRef[]>([]);
  const [palette, setPalette] = useState<PaletteState | null>(null);
  const [paletteCursor, setPaletteCursor] = useState(0);
  const [paletteNotice, setPaletteNotice] = useState<string | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<Array<{ path: string; name: string }>>([]);
  const [workspaceState, setWorkspaceState] = useState<'idle' | 'loading' | 'ready' | 'none'>('idle');
  const [plusOpen, setPlusOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusRef = useRef<HTMLDivElement>(null);

  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const turns = useAppStore((state) => state.turns[state.activeThreadId ?? ''] ?? EMPTY_TURNS);
  const send = useAppStore((state) => state.send);
  const interrupt = useAppStore((state) => state.interrupt);
  const modelConfig = useAppStore((state) => state.modelConfig);
  const workspacePath = useAppStore((state) => state.workspacePath);
  const newThread = useAppStore((state) => state.newThread);
  const setTab = useAppStore((state) => state.setTab);
  const setPanelOpen = useAppStore((state) => state.setPanelOpen);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const setModelManagerOpen = useAppStore((state) => state.setModelManagerOpen);
  const pickWorkspace = useAppStore((state) => state.pickWorkspace);

  const usage = useAppStore((state) => (activeThreadId ? state.usage[activeThreadId] : undefined));
  const quote = useAppStore((state) => state.composerQuote);
  const clearQuote = useAppStore((state) => state.clearQuote);
  const focusToken = useAppStore((state) => state.composerFocusToken);
  const contextWindow = modelConfig?.contextWindow ?? 128000;
  const estimatedTokens = estimateTokens(
    turns
      .flatMap((turn) => turn.items)
      .map((item) =>
        item.type === 'message' || item.type === 'reasoning'
          ? item.text
          : item.type === 'command'
            ? `${item.command}${item.output}`
            : '',
      )
      .join('\n'),
  );
  const usedTokens = usage ? usage.inputTokens + usage.outputTokens : estimatedTokens;
  const contextPct = Math.min(100, Math.round((usedTokens / contextWindow) * 100));
  const running = turns[turns.length - 1]?.status === 'running';
  const workspaceName = workspacePath ? workspacePath.split(/[\\/]/).filter(Boolean).pop() : null;

  useEffect(() => {
    if (focusToken === 0) return;
    textareaRef.current?.focus();
  }, [focusToken]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 148)}px`;
  }, [value]);

  // 切换会话后旧的引用内容属于别的工作区，全部作废
  useEffect(() => {
    setFileRefs([]);
    setWorkspaceFiles([]);
    setWorkspaceState('idle');
    setPalette(null);
  }, [activeThreadId]);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!plusRef.current?.contains(event.target as Node)) setPlusOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [plusOpen]);

  const loadWorkspaceFiles = async () => {
    if (!activeThreadId || workspaceState === 'loading') return;
    setWorkspaceState('loading');
    const result = await bridge.workspace.files(activeThreadId);
    if (result.ok) {
      setWorkspaceFiles(result.files);
      setWorkspaceState('ready');
    } else {
      setWorkspaceFiles([]);
      setWorkspaceState('none');
    }
  };

  const syncPalette = (text: string, caret: number) => {
    const next = detectToken(text, caret);
    setPalette(next);
    setPaletteCursor(0);
    if (next) setPaletteNotice(null);
    if (next?.kind === 'file' && workspaceState === 'idle') void loadWorkspaceFiles();
  };

  const needle = palette?.query.trim().toLowerCase() ?? '';
  const commandMatches = palette?.kind === 'command'
    ? COMMANDS.filter((cmd) => !needle || cmd.id.includes(needle) || cmd.hint.includes(needle))
    : [];
  const fileMatches = palette?.kind === 'file'
    ? workspaceFiles
        .filter((file) => !needle || file.path.toLowerCase().includes(needle))
        .slice(0, 9)
    : [];
  const paletteCount = palette?.kind === 'command' ? commandMatches.length : fileMatches.length;

  const clearToken = (state: PaletteState) => {
    setValue((current) => current.slice(0, state.start) + current.slice(state.end));
  };

  const runCommand = (command: SlashCommand) => {
    if (palette) clearToken(palette);
    setPalette(null);
    command.run({
      newThread,
      openTab: (tab) => {
        setPanelOpen(true);
        setTab(tab);
      },
      setSettingsOpen,
      setModelManagerOpen,
      pickWorkspace,
    });
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const pickFile = async (file: { path: string; name: string }) => {
    if (!palette || !activeThreadId) return;
    if (fileRefs.length >= MAX_FILE_REFS) {
      setPaletteNotice(`最多引用 ${MAX_FILE_REFS} 个文件`);
      return;
    }
    if (fileRefs.some((ref) => ref.path === file.path)) {
      clearToken(palette);
      setPalette(null);
      return;
    }
    const result = await bridge.workspace.read(activeThreadId, file.path);
    if (!result.ok) {
      setPaletteNotice(result.error ?? '读取失败');
      return;
    }
    setFileRefs((current) => [
      ...current,
      { path: file.path, name: file.name, text: result.text ?? '', truncated: Boolean(result.truncated) },
    ]);
    clearToken(palette);
    setPalette(null);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const addImages = (files: File[]) => {
    const room = MAX_IMAGES - attachments.length;
    const images = files
      .filter((file) => /^image\/(png|jpeg|webp|gif)$/i.test(file.type))
      .slice(0, Math.max(0, room));
    if (!images.length && files.length) {
      setPaletteNotice('只支持 PNG / JPEG / WebP / GIF 图片');
      return;
    }
    for (const file of images) {
      if (file.size > MAX_IMAGE_BYTES) {
        setPaletteNotice(`${file.name} 超过 1 MiB，请先压缩`);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result ?? '');
        const comma = dataUrl.indexOf(',');
        if (comma < 0) return;
        setAttachments((current) =>
          current.length >= MAX_IMAGES
            ? current
            : [
                ...current,
                { mime: file.type, data: dataUrl.slice(comma + 1), name: file.name || '粘贴的图片' },
              ],
        );
      };
      reader.readAsDataURL(file);
    }
  };

  const insertAtToken = () => {
    setPlusOpen(false);
    const next = `${value}${value && !/\s$/.test(value) ? ' ' : ''}@`;
    setValue(next);
    setPalette({ kind: 'file', query: '', start: next.length - 1, end: next.length });
    setPaletteCursor(0);
    if (workspaceState === 'idle') void loadWorkspaceFiles();
    window.setTimeout(() => {
      const element = textareaRef.current;
      element?.focus();
      element?.setSelectionRange(next.length, next.length);
    }, 0);
  };

  const submit = () => {
    if (running) return;
    const question = value.trim();
    if (!question && !attachments.length && !fileRefs.length) return;

    const parts: string[] = [];
    // 引用以 Markdown 引用块拼在提问前：任何 provider 都能理解，不需要额外协议字段
    if (quote) {
      parts.push(
        quote.text
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
      );
    }
    for (const ref of fileRefs) {
      parts.push(
        `以下是工作区文件 ${ref.path} 的内容，请作为上下文参考：\n\`\`\`\n${ref.text}${
          ref.truncated ? '\n…（内容已截断）' : ''
        }\n\`\`\``,
      );
    }
    parts.push(question || '请分析我附带的内容。');
    void send(parts.join('\n\n'), attachments);
    setValue('');
    setAttachments([]);
    setFileRefs([]);
    setPalette(null);
    clearQuote();
  };

  const canSend = Boolean(value.trim()) || attachments.length > 0 || fileRefs.length > 0;

  return (
    <div className="shrink-0 bg-canvas px-4 pb-3 pt-2">
      <div className="mx-auto w-full max-w-[760px]">
        {/* 顶部只留上下文用量 + 运行态；目录选择移到输入框下方（对齐参考图底部那一排） */}
        <div className="mb-1.5 flex items-center gap-1.5">
          <span
            data-context-chip
            title={`${usage ? '上游返回的真实用量' : '按上下文粗估'}：${usedTokens} tokens / ${contextWindow}`}
            className="flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] border border-line bg-panel px-2"
          >
            <span className="relative h-1 w-8 overflow-hidden rounded-full bg-raised">
              <span
                className="absolute inset-y-0 left-0 rounded-full bg-ink/60"
                style={{ width: `${Math.max(contextPct, 2)}%` }}
              />
            </span>
            <span className="font-mono text-2xs text-faint">
              {usage ? '' : '≈'}
              {formatTokens(usedTokens)} / {formatTokens(contextWindow)}
            </span>
          </span>

          <span className="flex-1" />
          {running && (
            <span className="flex shrink-0 items-center gap-1.5 pr-0.5 text-2xs text-muted">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" aria-hidden />
              运行中
            </span>
          )}
        </div>

        <div className="relative rounded-[14px] border border-line bg-panel transition-colors focus-within:border-[color-mix(in_srgb,var(--accent)_42%,var(--line))]">
          {palette && (
            <div
              data-composer-palette={palette.kind}
              className="absolute bottom-full left-0 right-0 z-50 mb-1.5 overflow-hidden rounded-card border border-line bg-panel shadow-float"
            >
              <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5 text-2xs text-faint">
                <span>
                  {palette.kind === 'command' ? '命令 · ↑↓ 选择 · Enter 执行' : '工作区文件 · ↑↓ 选择 · Enter 引用'}
                </span>
                <button
                  type="button"
                  onClick={() => setPalette(null)}
                  className="text-faint transition-colors hover:text-ink"
                >
                  <X size={11} />
                </button>
              </div>
              {paletteNotice && (
                <p data-palette-notice className="border-b border-line px-2.5 py-1.5 text-2xs text-ink">
                  {paletteNotice}
                </p>
              )}
              {palette.kind === 'command' ? (
                <div className="max-h-56 overflow-y-auto py-1">
                  {commandMatches.length === 0 && (
                    <p className="px-2.5 py-2 text-2xs text-faint">没有匹配的命令</p>
                  )}
                  {commandMatches.map((command, index) => (
                    <button
                      key={command.id}
                      type="button"
                      data-slash-command={command.id}
                      onMouseEnter={() => setPaletteCursor(index)}
                      onClick={() => runCommand(command)}
                      className={cx(
                        'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs',
                        index === paletteCursor ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60',
                      )}
                    >
                      <span className="w-20 shrink-0 font-mono text-2xs text-ink">/{command.id}</span>
                      <span className="min-w-0 flex-1 truncate text-2xs text-faint">{command.hint}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="max-h-56 overflow-y-auto py-1">
                  {workspaceState !== 'ready' && (
                    <p className="px-2.5 py-2 text-2xs text-faint">
                      {workspaceState === 'loading' || workspaceState === 'idle'
                        ? '正在读取工作区文件…'
                        : '当前会话还没有绑定工作区，输入 /workspace 可绑定目录。'}
                    </p>
                  )}
                  {workspaceState === 'ready' && fileMatches.length === 0 && (
                    <p className="px-2.5 py-2 text-2xs text-faint">没有匹配的文件</p>
                  )}
                  {fileMatches.map((file, index) => (
                    <button
                      key={file.path}
                      type="button"
                      data-at-file={file.path}
                      onMouseEnter={() => setPaletteCursor(index)}
                      onClick={() => void pickFile(file)}
                      className={cx(
                        'flex w-full items-center gap-2 px-2.5 py-1.5 text-left',
                        index === paletteCursor ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60',
                      )}
                    >
                      <FileText size={11} className="shrink-0 text-faint" />
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs">{file.path}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {quote && (
            <div
              className="mx-2.5 mt-2.5 flex items-start gap-2 rounded-[8px] border border-line bg-canvas px-2 py-1.5"
              data-quote-chip
            >
              <CornerUpLeft size={11} className="mt-[3px] shrink-0 text-faint" />
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-2xs leading-4 text-muted line-clamp-3">
                {quote.text}
              </p>
              <button
                type="button"
                data-quote-clear
                onClick={clearQuote}
                aria-label="取消引用"
                className="shrink-0 text-faint transition-colors hover:text-ink"
              >
                <X size={11} />
              </button>
            </div>
          )}

          {(fileRefs.length > 0 || attachments.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-2.5 pt-2.5" data-composer-attachments>
              {fileRefs.map((ref) => (
                <span
                  key={ref.path}
                  data-file-ref={ref.path}
                  className="flex max-w-[220px] items-center gap-1 rounded-[6px] border border-line bg-canvas px-1.5 py-1 text-2xs text-ink"
                >
                  <FileText size={10} className="shrink-0 text-faint" />
                  <span className="min-w-0 truncate font-mono" title={ref.path}>
                    @{ref.name}
                  </span>
                  {ref.truncated && <span className="shrink-0 text-faint">截断</span>}
                  <button
                    type="button"
                    aria-label={`移除 ${ref.path}`}
                    onClick={() => setFileRefs((current) => current.filter((item) => item.path !== ref.path))}
                    className="shrink-0 text-faint transition-colors hover:text-ink"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              {attachments.map((image, index) => (
                <span
                  key={`${image.name}-${index}`}
                  data-image-ref={image.name}
                  className="flex items-center gap-1 rounded-[6px] border border-line bg-canvas px-1.5 py-1 text-2xs text-ink"
                >
                  <img
                    src={`data:${image.mime};base64,${image.data}`}
                    alt={image.name}
                    className="h-5 w-5 rounded object-cover"
                  />
                  <span className="max-w-[110px] truncate" title={image.name}>
                    {image.name}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除 ${image.name}`}
                    onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                    className="shrink-0 text-faint transition-colors hover:text-ink"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* 输入行：文字在左，发送/停止贴在右端（参考图里的 ↩ 位置） */}
          <div className="flex items-end gap-1.5 pl-3.5 pr-2 pt-2.5">
            <textarea
              ref={textareaRef}
              value={value}
              onChange={(event) => {
                const next = event.target.value;
                setValue(next);
                syncPalette(next, event.target.selectionStart);
              }}
              onClick={(event) =>
                syncPalette(event.currentTarget.value, event.currentTarget.selectionStart)
              }
              onKeyUp={(event) => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                  syncPalette(event.currentTarget.value, event.currentTarget.selectionStart);
                }
              }}
              onPaste={(event) => {
                const images = [...(event.clipboardData?.items ?? [])]
                  .filter((item) => item.type.startsWith('image/'))
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => Boolean(file));
                if (!images.length) return;
                event.preventDefault();
                addImages(images);
              }}
              onKeyDown={(event) => {
                if (palette) {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    if (paletteCount) setPaletteCursor((cursor) => (cursor + 1) % paletteCount);
                    return;
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    if (paletteCount) setPaletteCursor((cursor) => (cursor - 1 + paletteCount) % paletteCount);
                    return;
                  }
                  if (event.key === 'Enter' || event.key === 'Tab') {
                    event.preventDefault();
                    if (palette.kind === 'command') {
                      if (commandMatches[paletteCursor]) runCommand(commandMatches[paletteCursor]);
                    } else if (fileMatches[paletteCursor]) {
                      void pickFile(fileMatches[paletteCursor]);
                    }
                    return;
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setPalette(null);
                    return;
                  }
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  submit();
                }
              }}
              rows={1}
              placeholder={running ? '正在执行，点右侧停止…' : '今天想让我做什么？'}
              className="block max-h-[148px] min-h-[24px] w-full flex-1 resize-none bg-transparent py-0.5 text-[13px] leading-[1.65] text-ink outline-none placeholder:text-faint"
            />
            {running ? (
              <button
                type="button"
                onClick={() => void interrupt()}
                aria-label="停止"
                title="停止本轮"
                data-composer-stop
                className="mb-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-[7px] bg-raised text-ink transition-colors hover:bg-ink hover:text-canvas"
              >
                <Square size={10} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!canSend}
                aria-label="发送"
                className={cx(
                  'mb-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-[7px] transition-all',
                  canSend ? 'bg-accent text-canvas hover:opacity-90' : 'bg-raised text-faint',
                )}
              >
                <ArrowUp size={15} strokeWidth={2.4} />
              </button>
            )}
          </div>

          {/* 工具行：附件 + 右侧模型与思考强度 */}
          <div className="flex items-center gap-1 px-2 pb-1.5 pt-1">
            <div className="relative" ref={plusRef}>
              <button
                type="button"
                data-composer-plus
                aria-label="添加上下文"
                title="添加上下文"
                onClick={() => setPlusOpen((open) => !open)}
                className="grid h-7 w-7 place-items-center rounded-[6px] text-faint transition-colors hover:bg-raised hover:text-ink"
              >
                <Plus size={14} />
              </button>
              {plusOpen && (
                <div
                  data-plus-menu
                  className="absolute bottom-full left-0 z-50 mb-1 w-44 overflow-hidden rounded-card border border-line bg-panel py-1 shadow-float"
                >
                  <button
                    type="button"
                    data-plus-file
                    onClick={insertAtToken}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-2xs text-muted transition-colors hover:bg-raised hover:text-ink"
                  >
                    <Paperclip size={11} />
                    引用工作区文件
                    <span className="ml-auto font-mono text-faint">@</span>
                  </button>
                  <button
                    type="button"
                    data-plus-image
                    onClick={() => {
                      setPlusOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-2xs text-muted transition-colors hover:bg-raised hover:text-ink"
                  >
                    <ImagePlus size={11} />
                    添加图片
                  </button>
                </div>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              className="hidden"
              onChange={(event) => {
                addImages([...(event.target.files ?? [])]);
                event.target.value = '';
              }}
            />

            <span className="flex-1" />
            <ModelMenu />
            <EffortMenu />
          </div>
        </div>

        {/* 底部一排：目录选择 + 权限档位，形态对齐参考图（纯文字 + 图标 + 下拉箭头，无边框胶囊） */}
        <div className="mt-1.5 flex items-center gap-2 px-0.5" data-composer-footer>
          <OptionMenu
            value={workspacePath ? 'files' : 'pick'}
            options={[
              { value: 'pick', label: '选择目录…', hint: '' },
              ...(workspacePath ? [{ value: 'files', label: '在工作台查看文件', hint: '' }] : []),
            ]}
            onSelect={(next) => {
              if (next === 'pick') {
                void pickWorkspace();
                return;
              }
              setPanelOpen(true);
              setTab('files');
            }}
            dataTrigger="workspace-trigger"
            dataMenu="workspace-menu"
            dataOption={(value) => `workspace-${value}`}
            trigger={
              <span className="flex items-center gap-1.5" data-composer-workspace>
                <Folder size={11} className="shrink-0 text-faint" />
                <span className="max-w-[200px] truncate">{workspaceName ?? '选择目录'}</span>
              </span>
            }
            align="top"
            className="shrink-0"
          />
          <PermissionMenu />
        </div>

        {/* 提示只在没输入时露面，开始打字就淡出，不占视觉 */}
        <p
          className={cx(
            'mt-1.5 flex items-center gap-2.5 px-1 text-[10px] leading-4 text-faint transition-opacity duration-200',
            value || running ? 'opacity-0' : 'opacity-100',
          )}
        >
          <span>
            <kbd className="font-mono">Enter</kbd> 发送
          </span>
          <span>
            <kbd className="font-mono">Shift+Enter</kbd> 换行
          </span>
          <span>
            <kbd className="font-mono">/</kbd> 命令
          </span>
          <span>
            <kbd className="font-mono">@</kbd> 上下文
          </span>
        </p>
      </div>
    </div>
  );
}
