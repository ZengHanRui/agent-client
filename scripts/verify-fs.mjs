/**
 * 工作区文件工具的端到端验证（纯 Node，无第三方依赖）。
 * 前置：后端 :3001 与 `npm run mock:upstream` :3999 已在运行。
 * 用法：npm run verify:fs
 *
 * 覆盖：read_file / write_file / edit_file / glob_files / grep_files
 *       + 路径越界拒绝 + 真机磁盘校验 + 清理。
 * 每个用例独立建会话：mock 一旦在历史里看到工具结果就不再发起调用，
 * 复用会话会让第二个用例失效。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
import { runWithSettingsGuard } from './lib/settings-guard.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const MOCK = process.env.MOCK_BASE ?? 'http://127.0.0.1:3999/v1';
const DEMO_FILE = join(ROOT, 'mock-write-demo.txt');

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function json(path, init) {
  const response = await fetch(`${BASE}${path}`, init);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, payload };
}

function post(path, body) {
  return json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 读取并解析 SSE 帧；返回事件数组。 */
async function readSse(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE 请求失败: HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const eventLine = frame.split('\n').find((line) => line.startsWith('event:'));
      const dataLines = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (eventLine && dataLines.length > 0) {
        try {
          events.push({
            event: eventLine.slice(6).trim(),
            data: JSON.parse(dataLines.join('\n')),
          });
        } catch {
          /* 忽略无法解析的帧 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { status: response.status, events };
}

const sessions = [];

/** 新建会话 → 发一轮消息 → 返回该轮的 SSE 事件。 */
async function runTurn(content) {
  const created = await post('/api/sessions', {});
  const sessionId = created.payload?.id;
  if (typeof sessionId !== 'string') throw new Error('创建会话失败');
  sessions.push(sessionId);
  const idResult = await json('/api/chat/request-id');
  const { status, events } = await readSse('/api/chat/stream', {
    sessionId,
    content,
    fileIds: [],
    clientRequestId: idResult.payload?.clientRequestId,
  });
  return { status, events, sessionId };
}

function toolResult(events, toolName) {
  return events.find(
    (event) =>
      event.event === 'tool' &&
      event.data?.phase === 'result' &&
      event.data?.toolName === toolName,
  );
}

function toolError(events, toolName) {
  return events.find(
    (event) =>
      event.event === 'tool' &&
      event.data?.phase === 'error' &&
      event.data?.toolName === toolName,
  );
}

function toolEvents(events) {
  return events.filter((event) => event.event === 'tool');
}

async function main() {
  console.log('== 工作区文件工具验证 ==\n');

  console.log('[0] 准备：指向本地 mock 上游');
  {
    const put = await json('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: MOCK,
        model: 'mock-model',
      }),
    });
    check('PUT /api/settings 成功', put.status === 200, JSON.stringify(put.payload));
    rmSync(DEMO_FILE, { force: true });
  }

  console.log('[1] read_file：读真实文件并带行号');
  {
    const { events } = await runTurn('请调用 read_file 读取文件 README.md');
    const result = toolResult(events, 'read_file');
    check('read_file 执行成功', Boolean(result), JSON.stringify(toolEvents(events)));
    const content = String(result?.data?.result?.content ?? '');
    check('返回内容含 README 正文', content.includes('AGENT 客户端'));
    check('内容带行号前缀', /^\s*\d+→/m.test(content));
    check('返回 totalLines > 0', Number(result?.data?.result?.totalLines) > 0);
  }

  console.log('[2] write_file：真的落盘');
  {
    const { events } = await runTurn('请调用 write_file 写入文件');
    const result = toolResult(events, 'write_file');
    check('write_file 执行成功', Boolean(result), JSON.stringify(toolEvents(events)));
    check('返回 created=true', result?.data?.result?.created === true);
    check('磁盘上文件已创建', existsSync(DEMO_FILE));
    const text = existsSync(DEMO_FILE) ? readFileSync(DEMO_FILE, 'utf8') : '';
    check('磁盘内容与工具写入一致', text.includes('written by mock agent'));
  }

  console.log('[3] edit_file：精确替换');
  {
    const { events } = await runTurn('请调用 edit_file 编辑文件替换内容');
    const result = toolResult(events, 'edit_file');
    check('edit_file 执行成功', Boolean(result), JSON.stringify(toolEvents(events)));
    check('替换次数为 1', result?.data?.result?.replacements === 1);
    const text = existsSync(DEMO_FILE) ? readFileSync(DEMO_FILE, 'utf8') : '';
    check('磁盘内容已替换为新文本', text.includes('mock coding agent'));
    check('旧文本已不存在', !text.includes('written by mock agent'));
  }

  console.log('[4] glob_files：按模式查找');
  {
    const { events } = await runTurn('请调用 glob_files 列出文件');
    const result = toolResult(events, 'glob_files');
    check('glob_files 执行成功', Boolean(result), JSON.stringify(toolEvents(events)));
    const files = result?.data?.result?.files ?? [];
    check('返回文件列表非空', Array.isArray(files) && files.length > 0);
    check('命中 README.md', files.includes('README.md'));
  }

  console.log('[5] grep_files：内容检索');
  {
    const { events } = await runTurn('请调用 grep_files 搜索代码');
    const result = toolResult(events, 'grep_files');
    check('grep_files 执行成功', Boolean(result), JSON.stringify(toolEvents(events)));
    check('至少一条命中', Number(result?.data?.result?.count) > 0);
    const matches = result?.data?.result?.matches ?? [];
    check(
      '命中项含 path/line/text',
      Array.isArray(matches) &&
        matches.every(
          (item) =>
            typeof item?.path === 'string' &&
            Number(item?.line) > 0 &&
            typeof item?.text === 'string',
        ),
    );
  }

  console.log('[6] 安全边界：越界路径必须拒绝');
  {
    const { events } = await runTurn('请调用 read_file 测试越界读取');
    const error = toolError(events, 'read_file');
    check('越界读取返回 tool error', Boolean(error), JSON.stringify(toolEvents(events)));
    check(
      '错误信息说明路径越界',
      String(error?.data?.error ?? '').includes('路径越界'),
      String(error?.data?.error ?? ''),
    );
    check('没有返回任何文件内容', !toolResult(events, 'read_file'));
  }

  console.log('[7] 清理');
  {
    rmSync(DEMO_FILE, { force: true });
    check('演示文件已删除', !existsSync(DEMO_FILE));
    for (const sessionId of sessions) {
      await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    }
    const list = await json('/api/sessions');
    const leftovers = (list.payload ?? []).filter((item) => sessions.includes(item.id));
    check('验证会话已清理', leftovers.length === 0);
  }

  console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
  if (failed > 0) process.exitCode = 1;
}

runWithSettingsGuard(main).catch((error) => {
  rmSync(DEMO_FILE, { force: true });
  console.error('[verify-fs] 执行异常:', error);
  process.exitCode = 1;
});
