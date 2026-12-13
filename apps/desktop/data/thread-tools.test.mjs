/**
 * 跨对话能力回归（真实代码路径：tools.runTool + thread-bridge + model-provider.streamChat）。
 *
 * 验证：
 *   1. list_threads 列出两个对话
 *   2. read_thread 按标题关键词读到正文
 *   3. 读当前对话被拒绝（避免自我递归）
 *   4. 找不到 / 标题歧义给出可操作报错
 *   5. ask_thread 把上下文带给另一个对话并取回回答（本地 mock 上游）
 *   6. 重试间隔固定 1000ms
 *
 * 用法：node data/thread-tools.test.mjs
 */
import { createServer } from 'node:http';
import { runTool, setThreadBridge } from '../electron/agent/tools.mjs';
import { createThreadBridge } from '../electron/agent/thread-bridge.mjs';
import { retryDelayMsForTest } from '../electron/model-provider.mjs';

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`[${ok ? 'OK' : 'FAIL'}] ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
};

const threads = [
  {
    id: 'thr_a',
    title: '项目甲的架构讨论',
    history: [
      { role: 'user', text: '我们决定用事件总线拆模块吗？' },
      { role: 'assistant', text: '是，决定用事件总线，理由是模块间不直接依赖。' },
    ],
  },
  {
    id: 'thr_b',
    title: '项目乙的部署问题',
    history: [{ role: 'user', text: '部署脚本在哪里？' }],
  },
];
setThreadBridge(createThreadBridge({ threads: () => threads }));

// 1) 列表
const listed = await runTool('list_threads', {}, { workspace: '' });
check(
  'list_threads 列出两个对话',
  listed.ok && listed.output.includes('thr_a') && listed.output.includes('thr_b'),
  listed.ok ? undefined : listed,
);

// 2) 按标题读取
const read = await runTool('read_thread', { target: '架构讨论' }, { workspace: '', threadId: 'thr_b' });
check(
  'read_thread 按标题读到正文',
  read.ok && read.output.includes('事件总线') && read.output.includes('项目甲的架构讨论'),
  read.ok ? { len: read.output.length } : read,
);

// 3) 读当前对话被拒绝
const selfRead = await runTool('read_thread', { target: 'thr_a' }, { workspace: '', threadId: 'thr_a' });
check('读当前对话被拒绝', !selfRead.ok && /当前对话/.test(selfRead.error ?? ''), selfRead);

// 4) 找不到目标
const missing = await runTool('read_thread', { target: '不存在的标题xyz' }, { workspace: '' });
check('找不到目标时给出可用对话', !missing.ok && /找不到对话/.test(missing.error ?? ''), missing);

// 5) ask_thread：本地 SSE 上游，真实 streamChat
let upstreamSawContext = false;
const server = createServer((req, res) => {
  if (!req.url?.includes('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    upstreamSawContext = body.includes('事件总线') && body.includes('为什么不用直接调用');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: upstreamSawContext ? '答复：用事件总线是对的。' : '答复：没看到历史。' } }],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const asked = await runTool(
  'ask_thread',
  { target: '项目甲', question: '为什么不用直接调用？' },
  {
    workspace: '',
    threadId: 'thr_b',
    config: {
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'mock-model',
      apiKey: 'test-key',
    },
  },
);
check('ask_thread 取回另一个对话的回答', asked.ok && asked.output.includes('用事件总线是对的'), asked.ok ? { output: asked.output } : asked);
check('上游确实收到了对方对话的历史', upstreamSawContext);

// 6) 重试间隔
check('重试间隔固定 1000ms', retryDelayMsForTest() === 1000, { delay: retryDelayMsForTest() });

server.close();

const failed = checks.filter((item) => !item.ok).length;
console.log(failed === 0 ? 'THREAD_TOOLS_TEST_OK' : `THREAD_TOOLS_TEST_FAILED ${failed}`);
process.exit(failed === 0 ? 0 : 1);
