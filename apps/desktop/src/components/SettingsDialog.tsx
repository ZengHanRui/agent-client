import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Folder,
  Info,
  KeyRound,
  Monitor,
  Moon,
  Plug,
  Puzzle,
  SlidersHorizontal,
  Sun,
  X,
} from 'lucide-react';
import { useAppStore, type SettingsSection } from '../store/useAppStore';
import desktopPkg from '../../package.json';
import type { PermissionMode, ReasoningEffort } from '../types';
import { ProviderEditor, ProviderList } from './ProviderPanel';
import { EFFORT_OPTIONS, PERMISSION_OPTIONS, OptionMenu } from './ComposerMenus';
import { cx } from '../lib/utils';

/**
 * 设置面板：**左导航 + 右详情**两栏（不再是单列长卡片）。
 *
 * 左栏：分区导航；「模型接入」分区下再列出提供商（选中项高亮）。
 * 右栏：当前分区/当前提供商的详情，独立滚动。
 * 原则不变：只放点了真会生效的控件，不摆假开关。
 */

type SectionId = SettingsSection;

const SECTIONS: Array<{ id: SectionId; label: string; icon: typeof KeyRound }> = [
  { id: 'model', label: '模型接入', icon: KeyRound },
  { id: 'params', label: '对话参数', icon: SlidersHorizontal },
  { id: 'mcp', label: 'MCP 服务器', icon: Plug },
  { id: 'plugins', label: '插件 · DSH', icon: Puzzle },
  { id: 'workspace', label: '工作区', icon: Folder },
  { id: 'appearance', label: '外观', icon: Sun },
  { id: 'status', label: '连接', icon: Monitor },
  { id: 'about', label: '关于', icon: Info },
];

export function SettingsDialog() {
  const open = useAppStore((state) => state.settingsOpen);
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const theme = useAppStore((state) => state.theme);
  const setTheme = useAppStore((state) => state.setTheme);
  const uiScale = useAppStore((state) => state.uiScale);
  const setUiScale = useAppStore((state) => state.setUiScale);
  const connection = useAppStore((state) => state.connection);
  const threads = useAppStore((state) => state.threads);
  const alwaysOnTop = useAppStore((state) => state.alwaysOnTop);
  const floating = useAppStore((state) => state.floating);
  const error = useAppStore((state) => state.error);
  const modelConfig = useAppStore((state) => state.modelConfig);
  const saveModelConfig = useAppStore((state) => state.saveModelConfig);
  const mcpServers = useAppStore((state) => state.mcpServers);
  const loadMcp = useAppStore((state) => state.loadMcp);
  const addMcpServer = useAppStore((state) => state.addMcpServer);
  const removeMcpServer = useAppStore((state) => state.removeMcpServer);
  const toggleMcpServer = useAppStore((state) => state.toggleMcpServer);
  const connectMcpServer = useAppStore((state) => state.connectMcpServer);
  const workspacePath = useAppStore((state) => state.workspacePath);
  const pickWorkspace = useAppStore((state) => state.pickWorkspace);
  const providers = modelConfig?.providers ?? [];

  const [section, setSection] = useState<SectionId>('model');
  const settingsSection = useAppStore((state) => state.settingsSection);
  const plugins = useAppStore((state) => state.plugins);
  const pluginBusyId = useAppStore((state) => state.pluginBusyId);
  const loadPlugins = useAppStore((state) => state.loadPlugins);
  const togglePlugin = useAppStore((state) => state.togglePlugin);
  const connectPlugin = useAppStore((state) => state.connectPlugin);
  /** 右栏正在编辑的提供商；'' = 新增。默认落在当前生效的那家。 */
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [contextWindow, setContextWindow] = useState('128000');
  const [effort, setEffort] = useState<ReasoningEffort>('auto');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('build');
  const [busy, setBusy] = useState<'save' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [mcpName, setMcpName] = useState('');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);
  const backdropPressed = useRef(false);

  useEffect(() => {
    if (!open) return;
    void loadMcp();
    void loadPlugins();
  }, [open, loadMcp, loadPlugins]);

  useEffect(() => {
    if (!open || !modelConfig) return;
    setContextWindow(String(modelConfig.contextWindow));
    setEffort(modelConfig.reasoningEffort);
    setPermissionMode(modelConfig.permissionMode ?? 'build');
    setNotice(null);
  }, [open, modelConfig]);

  // 每次打开：落到 store 指定的分区（侧栏「能力」入口会直接带分区进来）
  useEffect(() => {
    if (!open) return;
    setSection(settingsSection);
    setSelectedProviderId(modelConfig?.activeProviderId ?? '');
    // 只在打开瞬间对齐一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, settingsSection]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const connectionLabel =
    connection === 'ready' ? 'mock 已连接' : connection === 'error' ? '连接失败' : '连接中';

  const selected = providers.find((item) => item.id === selectedProviderId) ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(event) => {
        backdropPressed.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropPressed.current && event.target === event.currentTarget) setOpen(false);
        backdropPressed.current = false;
      }}
      data-settings-dialog
    >
      <div
        className="flex h-[min(760px,88vh)] w-[min(1000px,94vw)] flex-col overflow-hidden rounded-panel border border-line bg-panel shadow-float"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex h-11 shrink-0 items-center border-b border-line px-4">
          <span className="text-sm font-medium text-ink">设置</span>
          <span className="ml-2 text-2xs text-faint">本地单用户 · 无云同步</span>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="关闭设置"
            data-settings-close
            className="ml-auto grid h-6 w-6 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* 左栏：分区导航 +（模型接入时的）提供商列表 */}
          <aside className="flex w-[260px] shrink-0 flex-col border-r border-line bg-canvas">
            <nav className="shrink-0 px-2 py-2">
              {SECTIONS.map(({ id, label, icon: Icon }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    data-settings-section={id}
                    onClick={() => {
                      setSection(id);
                      setNotice(null);
                    }}
                    className={cx(
                      'mb-0.5 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                      active
                        ? 'bg-raised text-ink'
                        : 'text-muted hover:bg-raised/60 hover:text-ink',
                    )}
                  >
                    <Icon size={12} className={active ? 'text-ink' : 'text-faint'} />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {active && <span className="h-1 w-1 rounded-full bg-accent" />}
                  </button>
                );
              })}
            </nav>

            {section === 'model' && (
              <div className="mt-1 flex min-h-0 flex-1 flex-col border-t border-line">
                <ProviderList
                  selectedId={selectedProviderId}
                  onSelect={(id) => setSelectedProviderId(id)}
                  onNew={() => setSelectedProviderId('')}
                />
              </div>
            )}
          </aside>

          {/* 右栏：详情，独立滚动 */}
          <main className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {section === 'model' && (
              <ProviderEditor
                providerId={selectedProviderId}
                onSelect={(id) => setSelectedProviderId(id)}
                onDeleted={() => setSelectedProviderId(modelConfig?.activeProviderId ?? '')}
              />
            )}

            {section === 'params' && (
              <div className="max-w-[560px] space-y-3">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">对话参数</h3>
                <div className="space-y-2 rounded-card border border-line bg-canvas px-3 py-2.5">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="text-2xs text-faint">上下文窗口</span>
                      <input
                        value={contextWindow}
                        onChange={(event) => setContextWindow(event.target.value)}
                        inputMode="numeric"
                        data-model-window
                        className="mt-1 w-full rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-ring"
                      />
                    </label>
                    <div>
                      <span className="text-2xs text-faint">思考强度</span>
                      <div className="mt-1 rounded-md border border-line bg-canvas">
                        <OptionMenu
                          value={effort}
                          options={EFFORT_OPTIONS}
                          onSelect={setEffort}
                          align="bottom"
                          dataMenu="settings-effort-menu"
                          dataTrigger="settings-effort-trigger"
                          trigger={
                            <span className="text-xs text-ink">
                              {EFFORT_OPTIONS.find((option) => option.value === effort)?.label ?? '自动'}
                            </span>
                          }
                        />
                      </div>
                    </div>
                  </div>

                  <div>
                    <span className="text-2xs text-faint">权限档位 · 决定 Agent 能否改文件、执行命令</span>
                    <div className="mt-1 rounded-md border border-line bg-canvas">
                      <OptionMenu
                        value={permissionMode}
                        options={PERMISSION_OPTIONS}
                        onSelect={setPermissionMode}
                        align="bottom"
                        dataMenu="settings-permission-menu"
                        dataTrigger="settings-permission-trigger"
                        trigger={
                          <span className="text-xs text-ink">
                            {PERMISSION_OPTIONS.find((option) => option.value === permissionMode)?.label ??
                              '构建'}
                          </span>
                        }
                      />
                    </div>
                    <p className="mt-1 text-2xs leading-4 text-faint">
                      计划＝只读；构建＝写文件与命令逐次确认；自动＝不再询问（路径沙箱与超时仍生效）。
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      data-model-save
                      disabled={busy !== null}
                      onClick={async () => {
                        setBusy('save');
                        setNotice(null);
                        try {
                          const next = await saveModelConfig({
                            reasoningEffort: effort,
                            permissionMode,
                            contextWindow: Number(contextWindow) || modelConfig?.contextWindow,
                          });
                          setNotice({
                            tone: 'ok',
                            text: next.realReady
                              ? '已保存，对话将使用当前提供商的模型'
                              : '已保存，但当前提供商缺模型名或密钥，暂时仍用 Mock',
                          });
                        } catch (error) {
                          setNotice({
                            tone: 'err',
                            text: error instanceof Error ? error.message : String(error),
                          });
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="rounded-md bg-accent px-2.5 py-1.5 text-2xs font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {busy === 'save' ? '保存中…' : '保存'}
                    </button>
                    <span className="ml-auto flex items-center gap-1.5 text-2xs text-faint">
                      <span
                        className={cx(
                          'h-1.5 w-1.5 rounded-full',
                          modelConfig?.realReady ? 'bg-ink' : 'bg-ink/30',
                        )}
                      />
                      {modelConfig?.realReady ? '模型已就绪' : '当前为 Mock'}
                    </span>
                  </div>

                  {notice && (
                    <p
                      data-model-notice
                      className={cx(
                        'text-2xs leading-4',
                        notice.tone === 'err' ? 'text-ink' : 'text-muted',
                      )}
                    >
                      {notice.tone === 'err' ? '✕ ' : '✓ '}
                      {notice.text}
                    </p>
                  )}
                </div>
              </div>
            )}

            {section === 'plugins' && (
              <div className="max-w-[640px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">插件 · DSH</h3>
                <p className="mt-1 text-2xs leading-4 text-faint">
                  只读声明，不执行第三方代码。声明了 MCP 入口（<code className="font-mono">mcp.command</code>
                  ）的插件可以「接入」，接入后它的工具才会真正进入对话；没有入口的插件只能作为声明展示。
                </p>

                {plugins.length === 0 && (
                  <div className="mt-2 rounded-card border border-line bg-canvas px-3 py-2.5" data-plugin-empty>
                    <p className="text-2xs leading-4 text-faint">
                      没有发现插件。把带 <code className="font-mono">plugin.json</code> /
                      <code className="font-mono"> dsh-plugin.json</code> /
                      <code className="font-mono"> manifest.json</code> 的目录放到仓库的{' '}
                      <code className="font-mono">plugins/</code> 或
                      <code className="font-mono"> %APPDATA%\@agent\desktop\plugins</code> 后重开本页。
                    </p>
                  </div>
                )}

                <div className="mt-2 space-y-1.5" data-plugin-list>
                  {plugins.map((plugin) => (
                    <div
                      key={plugin.id}
                      data-plugin={plugin.id}
                      data-plugin-enabled={plugin.enabled ? 'true' : 'false'}
                      className="rounded-card border border-line bg-canvas px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={cx(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            plugin.enabled ? 'bg-ink' : 'bg-ink/20',
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-ink">{plugin.name}</span>
                        <span className="shrink-0 font-mono text-2xs text-faint">v{plugin.version}</span>
                        <button
                          type="button"
                          data-plugin-toggle={plugin.id}
                          disabled={pluginBusyId === plugin.id}
                          onClick={() => void togglePlugin(plugin.id, !plugin.enabled)}
                          className={cx(
                            'shrink-0 rounded border px-1.5 py-0.5 text-2xs transition-colors disabled:opacity-40',
                            plugin.enabled
                              ? 'border-line text-muted hover:border-ink/40 hover:text-ink'
                              : 'border-line bg-panel text-faint hover:text-ink',
                          )}
                        >
                          {plugin.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          data-plugin-connect={plugin.id}
                          disabled={!plugin.enabled || !plugin.mcp || pluginBusyId === plugin.id}
                          onClick={() => void connectPlugin(plugin.id)}
                          title={
                            plugin.mcp
                              ? `接入 MCP：${plugin.mcp.command} ${plugin.mcp.args.join(' ')}`.trim()
                              : '该插件没有声明 MCP 入口，无法接入工具'
                          }
                          className="shrink-0 rounded border border-line bg-panel px-1.5 py-0.5 text-2xs text-ink transition-colors hover:border-ink/40 disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          {pluginBusyId === plugin.id ? '处理中…' : '接入'}
                        </button>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-3.5 text-2xs text-faint">
                        <span className="font-mono">{plugin.id}</span>
                        <span>·</span>
                        <span>api {plugin.apiVersion}</span>
                        <span>·</span>
                        <span>{plugin.toolCount} 个工具</span>
                        <span>·</span>
                        <span className="font-mono">{plugin.manifest}</span>
                        {plugin.mcp ? (
                          <>
                            <span>·</span>
                            <span className="text-muted">MCP 入口就绪</span>
                          </>
                        ) : (
                          <>
                            <span>·</span>
                            <span>仅声明</span>
                          </>
                        )}
                      </div>

                      {plugin.description && (
                        <p className="mt-1 line-clamp-2 pl-3.5 text-2xs leading-4 text-muted">
                          {plugin.description}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {section === 'mcp' && (
              <div className="max-w-[620px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">MCP 服务器</h3>
                <div className="mt-2 rounded-card border border-line bg-canvas px-3 py-2.5" data-mcp-section>
                  {mcpServers.length === 0 && (
                    <p className="text-2xs leading-4 text-faint">
                      还没有 MCP 服务器。填一条 stdio 命令（如 <code className="font-mono">npx</code> +
                      <code className="font-mono"> -y @modelcontextprotocol/server-filesystem D://work</code>），
                      连接后它的工具会直接进入对话可用工具。
                    </p>
                  )}

                  {mcpServers.map((server) => {
                    const runtime = server.runtime;
                    const status = runtime?.status ?? 'idle';
                    return (
                      <div
                        key={server.id}
                        data-mcp-server={server.id}
                        className="mb-1.5 flex items-center gap-2 rounded border border-line bg-panel px-2 py-1.5"
                      >
                        <span
                          className={cx(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            status === 'ready' ? 'bg-ink' : status === 'error' ? 'bg-ink/30' : 'bg-ink/15',
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-ink" title={server.description ?? ''}>
                          {server.name}
                          {server.builtin && <span className="ml-1.5 rounded border border-line px-1 text-2xs text-faint">内置</span>}
                        </span>
                        <span className="shrink-0 font-mono text-2xs text-faint">
                          {status === 'ready'
                            ? `${runtime?.tools.length ?? 0} 个工具`
                            : status === 'error'
                              ? '连接失败'
                              : status === 'starting'
                                ? '启动中…'
                                : server.enabled
                                  ? '未连接'
                                  : '已停用'}
                        </span>
                        <button
                          type="button"
                          data-mcp-connect={server.id}
                          onClick={() => {
                            void connectMcpServer(server.id).then((result) => {
                              setMcpNotice(result.ok ? `${server.name} 已连接` : result.error ?? '连接失败');
                            });
                          }}
                          className="shrink-0 rounded border border-line bg-canvas px-2 py-0.5 text-2xs text-ink transition-colors hover:border-ink/40"
                        >
                          连接
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleMcpServer(server.id, !server.enabled)}
                          className="shrink-0 text-2xs text-faint transition-colors hover:text-ink"
                        >
                          {server.enabled ? '停用' : '启用'}
                        </button>
                        {!server.builtin && (
                          <button
                            type="button"
                            data-mcp-remove={server.id}
                            onClick={() => void removeMcpServer(server.id)}
                            className="shrink-0 text-2xs text-faint transition-colors hover:text-ink"
                          >
                            删除
                          </button>
                        )}
                      </div>
                    );
                  })}

                  <div className="mt-2 grid grid-cols-[1fr_1.4fr] gap-1.5">
                    <input
                      value={mcpName}
                      onChange={(event) => setMcpName(event.target.value)}
                      placeholder="名称（可空）"
                      data-mcp-name
                      className="rounded-md border border-line bg-panel px-2 py-1.5 text-xs text-ink focus-ring"
                    />
                    <input
                      value={mcpCommand}
                      onChange={(event) => setMcpCommand(event.target.value)}
                      placeholder="命令，如 npx"
                      data-mcp-command
                      className="rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-ring"
                    />
                  </div>
                  <input
                    value={mcpArgs}
                    onChange={(event) => setMcpArgs(event.target.value)}
                    placeholder="参数，空格分隔，如 -y @modelcontextprotocol/server-filesystem D://work"
                    data-mcp-args
                    className="mt-1.5 w-full rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-ring"
                  />
                  <div className="mt-1.5 flex items-center gap-2">
                    <button
                      type="button"
                      data-mcp-add
                      disabled={!mcpCommand.trim()}
                      onClick={async () => {
                        const result = await addMcpServer({
                          name: mcpName.trim() || undefined,
                          command: mcpCommand.trim(),
                          args: mcpArgs.trim(),
                        });
                        if (result.ok) {
                          setMcpName('');
                          setMcpCommand('');
                          setMcpArgs('');
                          setMcpNotice('已添加，自动启动中…');
                        } else {
                          setMcpNotice(result.error ?? '添加失败');
                        }
                      }}
                      className="rounded-md bg-accent px-2.5 py-1.5 text-2xs font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      添加服务器
                    </button>
                    {mcpNotice && <span className="text-2xs text-faint">{mcpNotice}</span>}
                  </div>

                  <p className="mt-2 border-t border-line pt-2 text-2xs leading-4 text-faint">
                    仅支持 stdio 传输；工具以 <code className="font-mono">mcp__&lt;服务器&gt;__&lt;工具&gt;</code>
                    暴露，模型可直接调用。已启用的服务器随客户端启动自动连接，退出客户端时一并关闭。
                  </p>
                </div>
              </div>
            )}

            {section === 'workspace' && (
              <div className="max-w-[560px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">工作区</h3>
                <div className="mt-2 rounded-card border border-line bg-canvas px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-2xs text-muted"
                      data-workspace-path
                    >
                      {workspacePath ?? '未绑定'}
                    </span>
                    <button
                      type="button"
                      data-workspace-pick
                      onClick={() => void pickWorkspace()}
                      className="shrink-0 rounded-md border border-line bg-panel px-2 py-1 text-2xs text-ink transition-colors hover:border-ink/40"
                    >
                      选择目录
                    </button>
                  </div>
                  <p className="mt-2 text-2xs leading-4 text-faint">
                    Agent 的文件读写与命令都在这个目录内进行；越界路径会被拒绝。
                  </p>
                </div>
              </div>
            )}

            {section === 'appearance' && (
              <div className="max-w-[560px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">外观</h3>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: 'light' as const, label: '浅色', hint: '白底近黑字', icon: Sun },
                      { id: 'dark' as const, label: '深色', hint: '近黑底近白字', icon: Moon },
                    ] as const
                  ).map(({ id, label, hint, icon: Icon }) => {
                    const active = theme === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setTheme(id)}
                        className={cx(
                          'flex items-center gap-2.5 rounded-card border px-3 py-2.5 text-left transition-colors',
                          active ? 'border-ink/60 bg-raised' : 'border-line bg-canvas hover:border-ink/30',
                        )}
                      >
                        <Icon size={15} className={active ? 'text-ink' : 'text-faint'} />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs text-ink">{label}</span>
                          <span className="block text-2xs text-faint">{hint}</span>
                        </span>
                        {active && <Check size={13} className="text-ink" />}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-xs leading-5 text-muted">
                  只有黑白两套，界面不含任何彩色；偏好存在本地 localStorage。
                </p>

                <div className="mt-5 rounded-card border border-line bg-canvas px-3 py-2.5" data-ui-scale-section>
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-ink">文字大小</span>
                    <span className="font-mono text-2xs text-muted" data-ui-scale-value>
                      {Math.round(uiScale * 100)}%
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-4 gap-1.5">
                    {(
                      [
                        { value: 0.9, label: '小' },
                        { value: 1, label: '标准' },
                        { value: 1.15, label: '大' },
                        { value: 1.3, label: '特大' },
                      ] as const
                    ).map((item) => {
                      const active = Math.abs(uiScale - item.value) < 0.01;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          data-ui-scale={item.value}
                          onClick={() => void setUiScale(item.value)}
                          className={cx(
                            'rounded-card border px-2 py-1.5 text-xs transition-colors',
                            active
                              ? 'border-ink/60 bg-raised text-ink'
                              : 'border-line bg-canvas text-muted hover:border-ink/30 hover:text-ink',
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2 text-xs leading-5 text-muted">
                    调整整个界面与文字大小，立即生效并保存，重启后保持。
                  </p>
                </div>
              </div>
            )}

            {section === 'status' && (
              <div className="max-w-[560px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">连接</h3>
                <div className="mt-2 rounded-card border border-line bg-canvas px-3 py-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted">Mock app-server</span>
                    <span className="flex items-center gap-1.5 text-ink">
                      <span
                        className={cx(
                          'h-1.5 w-1.5 rounded-full',
                          connection === 'ready' ? 'bg-ink' : 'bg-ink/30',
                        )}
                      />
                      {connectionLabel}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-xs">
                    <span className="text-muted">线程数</span>
                    <span className="font-mono text-ink">{threads.length}</span>
                  </div>
                  {connection === 'error' && error && (
                    <p className="mt-2 border-t border-line pt-2 font-mono text-2xs leading-4 text-faint">
                      {error}
                    </p>
                  )}
                  <div className="mt-2 space-y-1.5 border-t border-line pt-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-muted">始终置顶</span>
                      <span className="text-ink">{alwaysOnTop ? '开' : '关'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted">浮动小窗</span>
                      <span className="text-ink">{floating ? '开' : '关'}</span>
                    </div>
                  </div>
                  <p className="mt-2 text-2xs leading-4 text-faint">
                    置顶/浮窗在顶栏用图钉、方框按钮切换；浮动窗固定 460×660，退出时还原原尺寸。
                  </p>
                </div>
              </div>
            )}

            {section === 'about' && (
              <div className="max-w-[560px]">
                <h3 className="text-2xs uppercase tracking-[0.14em] text-faint">关于</h3>
                <div className="mt-2 space-y-1.5 rounded-card border border-line bg-canvas px-3 py-2.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-muted">版本</span>
                    <span className="font-mono text-ink" data-app-version>
                      {desktopPkg.version}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted">平台</span>
                    <span className="flex items-center gap-1.5 text-ink">
                      <Monitor size={11} className="text-faint" />
                      {navigator.platform || 'desktop'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-muted">当前提供商</span>
                    <span className="min-w-0 truncate font-mono text-ink">
                      {selected?.name ?? modelConfig?.activeProviderId ?? '未配置'}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </main>
        </div>

        <div className="flex h-12 shrink-0 items-center gap-2 border-t border-line px-4">
          <button
            type="button"
            onClick={() =>
              setTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
            }
            className="rounded-md border border-line bg-canvas px-2.5 py-1.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink"
          >
            跟随系统外观
          </button>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-md bg-accent px-3 py-1.5 text-2xs font-medium text-canvas transition-opacity hover:opacity-90"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
