/**
 * Mock Codex app-server 的场景引擎。
 * 同时供 Node 版 app-server（stdio JSON-RPC）和浏览器 fallback 使用，
 * 保证「桌面端」与「纯网页预览」看到的是同一套线程/回合/事件流。
 */

export const PROJECTS = [
  {
    id: 'agent-client',
    name: 'agent-client',
    path: '~/Downloads/AGENT-Client-Web-Source',
    mode: 'local',
    branch: 'main',
  },
  {
    id: 'codex-shell',
    name: 'codex-shell',
    path: '~/work/codex-shell',
    mode: 'worktree',
    branch: 'feat/workbench-tabs',
  },
  {
    id: 'handbook',
    name: 'engineering-handbook',
    path: '~/work/handbook',
    mode: 'cloud',
    branch: 'main',
  },
];

export const THREADS = [
  {
    id: 'thr_01J8K3M2QX',
    projectId: 'agent-client',
    title: '桌面端三栏骨架',
    preview: 'Electron 主进程已接 app-server，先跑通事件流',
    mode: 'local',
    branch: 'main',
    updatedAt: '刚刚',
    group: '今天',
    status: 'running',
    autoStart: true,
    demoPrompt: '把设置页的密钥存储改成系统钥匙串，并补一组回归测试',
  },
  {
    id: 'thr_01J8JZP4RA',
    projectId: 'agent-client',
    title: '设置页密钥迁移到 safeStorage',
    preview: '保留一次性明文迁移，降级路径要写清楚',
    mode: 'local',
    branch: 'main',
    updatedAt: '12 分钟前',
    group: '今天',
    status: 'idle',
  },
  {
    id: 'thr_01J8JX7T5C',
    projectId: 'codex-shell',
    title: '右侧工作台五标签',
    preview: '文件 / 侧边聊天 / 审阅 / 终端 / 浏览器',
    mode: 'worktree',
    branch: 'feat/workbench-tabs',
    updatedAt: '1 小时前',
    group: '今天',
    status: 'idle',
  },
  {
    id: 'thr_01J8HW2N9D',
    projectId: 'codex-shell',
    title: '审查 PR #482：会话重放',
    preview: '重放时不要重复触发工具调用',
    mode: 'worktree',
    branch: 'feat/thread-replay',
    updatedAt: '昨天 18:42',
    group: '昨天',
    status: 'idle',
  },
  {
    id: 'thr_01J8GK6V1E',
    projectId: 'handbook',
    title: '整理发布说明 v0.4',
    preview: '把权限模型和多 Agent 编排写进同一节',
    mode: 'cloud',
    branch: 'main',
    updatedAt: '昨天 11:20',
    group: '昨天',
    status: 'idle',
  },
  {
    id: 'thr_01J8F1Q8BF',
    projectId: 'agent-client',
    title: '把重试策略抽成插件',
    preview: 'retry 作为核心插件挂在 turn 生命周期上',
    mode: 'local',
    branch: 'main',
    updatedAt: '周二',
    group: '更早',
    status: 'idle',
  },
];

/** t2 的静态历史，用来验证切换线程时的回填（thread/read）。 */
const SEEDED_TURNS = {
  thr_01J8JZP4RA: [
    {
      id: 'turn_seed_01',
      prompt: '现在的 API Key 是明文存在 SQLite 里吗？',
      status: 'complete',
      startedAt: '2026-11-20T09:12:00.000Z',
      completedAt: '2026-11-20T09:12:14.000Z',
      items: [
        {
          id: 'item_seed_r1',
          type: 'reasoning',
          status: 'complete',
          text: '先看 settings 仓储层的读写路径，确认字段与落库方式，再回答是否存在明文。',
        },
        {
          id: 'item_seed_m1',
          type: 'message',
          status: 'complete',
          text:
            '是。当前 `settings.api_key` 以明文写进 SQLite，接口只做回显脱敏（`hasApiKey` + `keyTail`），磁盘上仍是原文。\n\n如果要改，建议优先接 Electron `safeStorage`，并保留一次性迁移。',
        },
      ],
    },
  ],
};

let seq = 0;
export function nextId(prefix) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36).padStart(2, '0')}`;
}

export function listThreads() {
  return THREADS.map((thread) => ({ ...thread }));
}

export function readThread(threadId) {
  const turns = SEEDED_TURNS[threadId] ?? [];
  return { threadId, turns: structuredClone(turns) };
}

export function getThread(threadId) {
  return THREADS.find((thread) => thread.id === threadId) ?? null;
}

export function createThread({ projectId = 'agent-client', title = '新线程' } = {}) {
  const project = PROJECTS.find((p) => p.id === projectId) ?? PROJECTS[0];
  const thread = {
    id: nextId('thr'),
    projectId: project.id,
    title,
    preview: '还没有消息',
    mode: project.mode,
    branch: project.branch,
    updatedAt: '刚刚',
    group: '今天',
    status: 'idle',
  };
  THREADS.unshift(thread);
  return { ...thread };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chunkText(text, size) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

function buildScript(prompt) {
  const reasoning = [
    '先定位密钥的读写路径：设置服务、仓储层、启动迁移三处。',
    '当前实现是明文列 + 接口脱敏，磁盘上没有加密，需要换成系统钥匙串。',
    '迁移要幂等：首次启动把明文搬进 safeStorage，成功后清空原列，失败则保留原值。',
    '还要覆盖 safeStorage 不可用的 Linux 场景，降级到加密文件而不是直接失败。',
  ];

  const command = 'rg -n "apiKey|safeStorage|keychain" apps/server/src -S';
  const commandOutput = [
    'apps/server/src/services/settings.ts:42  const nextKey = input.apiKey ?? current.apiKey',
    'apps/server/src/services/settings.ts:78  export function readApiKey(): string {',
    'apps/server/src/db/repositories/settings.ts:43  apiKey: row.api_key,',
    'apps/server/src/config/env.ts:18  API_KEY: z.string().optional(),',
    '',
    '4 matches / 3 files',
  ].join('\n');

  const diff = [
    '@@ -38,9 +38,21 @@ export function updateSettings(input: SettingsInput) {',
    '-  const nextKey = input.apiKey ?? current.apiKey;',
    '-  writeSetting("api_key", nextKey);',
    '+  const nextKey = input.apiKey ?? current.apiKey;',
    '+  if (nextKey) await secretStore.set("provider.apiKey", nextKey);',
    '+  writeSetting("api_key", "");',
    ' }',
    '+',
    '+export interface SecretStore {',
    '+  get(id: string): Promise<string | null>;',
    '+  set(id: string, value: string): Promise<void>;',
    '+  delete(id: string): Promise<void>;',
    '+}',
  ].join('\n');

  const finalMessage = [
    '已经把这轮的改动落到 `settings.ts`，要点如下。',
    '',
    '**改动**',
    '- 新增 `SecretStore` 接口，桌面端优先走 `safeStorage`，不可用时降级到加密文件。',
    '- 首次启动执行一次性迁移：把 `settings.api_key` 的明文搬进钥匙串，成功后清空原列。',
    '- 失败不破坏旧值，迁移状态写入 `app_meta`，避免每次启动重复尝试。',
    '- 补了 6 条回归断言：迁移、幂等、降级、Key 轮换、清除、脱敏回显。',
    '',
    '```ts',
    'export interface SecretStore {',
    '  get(id: string): Promise<string | null>;',
    '  set(id: string, value: string): Promise<void>;',
    '  delete(id: string): Promise<void>;',
    '}',
    '```',
    '',
    `这轮输入是「${prompt}」。下一步可以把 \`SecretStore\` 抽成独立插件，`,
    '挂到权限模型的 `ask` 分支上：读取密钥算敏感操作，应该逐次确认。',
  ].join('\n');

  return { reasoning, command, commandOutput, diff, finalMessage };
}

/**
 * 执行一轮模拟回合，按 Codex app-server 的通知形状回调 emit。
 * @param {{
 *  threadId: string;
 *  turnId: string;
 *  prompt: string;
 *  emit: (method: string, params: unknown) => void;
 *  speed?: number;
 *  shouldAbort?: () => boolean;
 * }} options
 */
export async function runTurn({ threadId, turnId, prompt, emit, speed = 1, shouldAbort = () => false }) {
  const startedAt = new Date().toISOString();
  const script = buildScript(prompt);
  const wait = (ms) => sleep(Math.max(4, Math.round(ms / speed)));
  const aborted = () => shouldAbort();
  let outputChars = 0;
  let inputChars = prompt.length;

  emit('turn/started', {
    threadId,
    turn: { id: turnId, status: 'in_progress', startedAt },
  });

  // ── 1. reasoning ──
  const reasoningId = nextId('item');
  emit('item/started', {
    threadId,
    turnId,
    item: {
      id: reasoningId,
      type: 'reasoning',
      status: 'in_progress',
      text: '',
      startedAt: new Date().toISOString(),
    },
  });
  for (const line of script.reasoning) {
    if (aborted()) break;
    for (const piece of chunkText(line, 9)) {
      if (aborted()) break;
      emit('item/delta', { threadId, turnId, itemId: reasoningId, delta: { text: piece } });
      outputChars += piece.length;
      await wait(26);
    }
    emit('item/delta', { threadId, turnId, itemId: reasoningId, delta: { text: '\n' } });
    await wait(120);
  }
  emit('item/completed', {
    threadId,
    turnId,
    item: {
      id: reasoningId,
      type: 'reasoning',
      status: 'complete',
      text: script.reasoning.join('\n'),
      startedAt,
      completedAt: new Date().toISOString(),
    },
  });
  await wait(220);

  // ── 2. command ──
  const commandId = nextId('item');
  emit('item/started', {
    threadId,
    turnId,
    item: {
      id: commandId,
      type: 'command',
      status: 'in_progress',
      command: script.command,
      cwd: '~/Downloads/AGENT-Client-Web-Source',
      output: '',
      startedAt: new Date().toISOString(),
    },
  });
  await wait(320);
  for (const line of script.commandOutput.split('\n')) {
    if (aborted()) break;
    const piece = `${line}\n`;
    emit('item/delta', { threadId, turnId, itemId: commandId, delta: { output: piece } });
    outputChars += piece.length;
    await wait(48);
  }
  emit('item/completed', {
    threadId,
    turnId,
    item: {
      id: commandId,
      type: 'command',
      status: aborted() ? 'interrupted' : 'complete',
      command: script.command,
      cwd: '~/Downloads/AGENT-Client-Web-Source',
      output: script.commandOutput,
      exitCode: 0,
      durationMs: 1840,
      startedAt,
      completedAt: new Date().toISOString(),
    },
  });
  await wait(200);

  // ── 3. file change ──
  const changeId = nextId('item');
  emit('item/started', {
    threadId,
    turnId,
    item: {
      id: changeId,
      type: 'file_change',
      status: 'in_progress',
      path: 'apps/server/src/services/settings.ts',
      additions: 0,
      deletions: 0,
      startedAt: new Date().toISOString(),
    },
  });
  await wait(760);
  emit('item/completed', {
    threadId,
    turnId,
    item: {
      id: changeId,
      type: 'file_change',
      status: aborted() ? 'interrupted' : 'complete',
      path: 'apps/server/src/services/settings.ts',
      additions: 38,
      deletions: 11,
      diff: script.diff,
      startedAt,
      completedAt: new Date().toISOString(),
    },
  });
  await wait(260);

  // ── 4. 最终消息 ──
  const messageId = nextId('item');
  emit('item/started', {
    threadId,
    turnId,
    item: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      status: 'in_progress',
      text: '',
      startedAt: new Date().toISOString(),
    },
  });
  const pieces = script.finalMessage.match(/[\s\S]{1,6}/g) ?? [];
  for (const piece of pieces) {
    if (aborted()) break;
    emit('item/delta', { threadId, turnId, itemId: messageId, delta: { text: piece } });
    outputChars += piece.length;
    await wait(22);
  }
  emit('item/completed', {
    threadId,
    turnId,
    item: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      status: aborted() ? 'interrupted' : 'complete',
      text: script.finalMessage,
      startedAt,
      completedAt: new Date().toISOString(),
    },
  });

  const usage = {
    inputTokens: Math.max(1200, Math.round(inputChars * 1.35)),
    outputTokens: Math.max(180, Math.round(outputChars * 1.1)),
    cachedInputTokens: 512,
  };
  emit('turn/completed', {
    threadId,
    turn: {
      id: turnId,
      status: aborted() ? 'interrupted' : 'complete',
      startedAt,
      completedAt: new Date().toISOString(),
      usage,
    },
  });
  emit('thread/tokenUsage/updated', { threadId, usage });
  return { aborted: aborted(), usage };
}
