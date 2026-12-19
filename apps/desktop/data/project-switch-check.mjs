/**
 * 项目切换回归：点项目不能凭空造会话，删掉的会话不能「复活」。
 *
 * 复现的 bug（用户截图）：
 *   1. 每次切换项目，侧栏就多一条「未命名线程 / 还没有消息」；
 *   2. 删掉这条会话后再切一次项目，它又回来了（其实是又新建了一条一模一样的）。
 * 根因：`selectProject` 在该项目下没有线程时会自动 `thread/start` 建一条。
 *
 * 用法：node --import tsx data/project-switch-check.mjs
 *      （store 在模块初始化时读 localStorage，需要先塞最小 DOM 桩）
 */
globalThis.localStorage = {
  store: new Map(),
  getItem(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  },
  setItem(key, value) {
    this.store.set(key, String(value));
  },
};
globalThis.document = { documentElement: { dataset: {}, style: {} } };
globalThis.window = globalThis;

const { useAppStore } = await import('../src/store/useAppStore.ts');

let pass = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const baseThreads = () => [
  { id: 't1', projectId: 'agent-client', title: 'A1', updatedAtMs: 100 },
  { id: 't2', projectId: 'agent-client', title: 'A2', updatedAtMs: 200 },
  { id: 't3', projectId: 'codex-shell', title: 'B1', updatedAtMs: 300 },
];

// 应用本身现在只有一个默认项目（local）；这里用三项目夹具验证「多项目」时的切换/过滤规则
const fixtureProjects = [
  { id: 'agent-client', name: 'agent-client', path: '', mode: 'local', branch: 'main' },
  { id: 'codex-shell', name: 'codex-shell', path: '', mode: 'local', branch: 'main' },
  { id: 'handbook', name: 'handbook', path: '', mode: 'local', branch: 'main' },
];

function seed() {
  useAppStore.setState({
    threads: baseThreads(),
    activeThreadId: 't2',
    activeProjectId: 'agent-client',
    turns: {},
    notice: null,
    projects: fixtureProjects,
  });
}

// ── 1. 切到有对话的项目：选中最近一条，不新增 ────────────────────────────────
seed();
await useAppStore.getState().selectProject('codex-shell', '');
let state = useAppStore.getState();
check('切到有对话的项目：线程总数不变', state.threads.length === 3, `实际 ${state.threads.length}`);
check('切到有对话的项目：选中了那条对话', state.activeThreadId === 't3', String(state.activeThreadId));

// ── 2. 切到没有对话的项目：不新建线程 ───────────────────────────────────────
seed();
useAppStore.setState({
  threads: baseThreads().filter((t) => t.projectId !== 'handbook'),
});
const before = useAppStore.getState().threads.length;
await useAppStore.getState().selectProject('handbook', '');
state = useAppStore.getState();
check('切到空项目：线程总数不变（不自动建）', state.threads.length === before, `${before} → ${state.threads.length}`);
check('切到空项目：当前线程被清空', state.activeThreadId === null, String(state.activeThreadId));
check('切到空项目：有明确提示而不是静默', /还没有对话/.test(state.notice ?? ''), String(state.notice));

// ── 3. 删掉会话后再切项目：不能复活 ─────────────────────────────────────────
seed();
useAppStore.setState({ threads: baseThreads().filter((t) => t.projectId !== 'handbook') });
await useAppStore.getState().selectProject('handbook', '');
await useAppStore.getState().selectProject('agent-client', '');
await useAppStore.getState().selectProject('handbook', '');
state = useAppStore.getState();
check(
  '删/空项目反复切换：不会多出会话',
  state.threads.length === 3,
  `实际 ${state.threads.length}（${state.threads.map((t) => t.id).join(',')}）`,
);
check('没有产生「未命名线程」', !state.threads.some((t) => t.title === '未命名线程'), JSON.stringify(state.threads.map((t) => t.title)));

// ── 4. 同一项目连点两次：幂等 ───────────────────────────────────────────────
seed();
await useAppStore.getState().selectProject('codex-shell', '');
await useAppStore.getState().selectProject('codex-shell', '');
state = useAppStore.getState();
check('同一项目连点两次：线程数不变', state.threads.length === 3, String(state.threads.length));
check('同一项目连点两次：仍选中同一条', state.activeThreadId === 't3', String(state.activeThreadId));

// ── 5. 选中别的项目的线程时，项目高亮跟着走 ─────────────────────────────────
seed();
await useAppStore.getState().selectThread('t3');
state = useAppStore.getState();
check('点线程 → 项目高亮对齐到该线程所属项目', state.activeProjectId === 'codex-shell', String(state.activeProjectId));

// ── 6. 侧栏按项目过滤（filterThreadsByProject）──────────────────────────────
{
  const { filterThreadsByProject } = await import('../src/lib/threadFilter.ts');
  const projects = fixtureProjects;
  const threads = [
    ...baseThreads(),
    { id: 't4', projectId: 'handbook', title: 'C1', updatedAtMs: 400 },
    { id: 't5', projectId: 'local', title: '历史线程', updatedAtMs: 500 },
  ];
  const ids = (list) => list.map((t) => t.id).join(',');

  check(
    '当前项目=agent-client：只留本项目的 + 未知项目的历史线程',
    ids(filterThreadsByProject(threads, projects, 'agent-client')) === 't1,t2,t5',
    ids(filterThreadsByProject(threads, projects, 'agent-client')),
  );
  check(
    '当前项目=codex-shell：只剩 codex-shell 的 + 历史线程',
    ids(filterThreadsByProject(threads, projects, 'codex-shell')) === 't3,t5',
    ids(filterThreadsByProject(threads, projects, 'codex-shell')),
  );
  check(
    '当前项目=handbook：只剩 handbook 的 + 历史线程',
    ids(filterThreadsByProject(threads, projects, 'handbook')) === 't4,t5',
    ids(filterThreadsByProject(threads, projects, 'handbook')),
  );
  check(
    '别的项目的会话不会串进来',
    !filterThreadsByProject(threads, projects, 'handbook').some((t) => t.projectId === 'agent-client'),
    '仍然出现 agent-client 的会话',
  );

  // 删掉当前项目的最后一条会话：不能跳到别的项目去（侧栏按项目过滤后尤其明显）
  useAppStore.setState({
    threads: [
      { id: 'h1', projectId: 'handbook', title: 'H1', updatedAtMs: 10 },
      { id: 'a1', projectId: 'agent-client', title: 'A1', updatedAtMs: 20 },
    ],
    activeThreadId: 'h1',
    activeProjectId: 'handbook',
    turns: {},
    projects,
  });
  await useAppStore.getState().deleteThreads(['h1']);
  state = useAppStore.getState();
  check('删当前项目最后一条：activeThreadId 置空', state.activeThreadId === null, String(state.activeThreadId));
  check('删当前项目最后一条：项目高亮不变', state.activeProjectId === 'handbook', String(state.activeProjectId));
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('PROJECT_SWITCH_OK');
