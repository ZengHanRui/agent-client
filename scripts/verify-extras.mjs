/**
 * 定时任务 + 资料库的端到端验证（纯 Node，无第三方依赖）。
 * 前置：后端 :3001 与 `npm run mock:upstream` :3999 已在运行。
 * 用法：npm run verify:extras
 *
 * 覆盖：创建/列表/立即执行/停用/参数校验/删除；
 *       全局文件上传（session_id 为 NULL）/内容预览/删除。
 */
import { runWithSettingsGuard } from './lib/settings-guard.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const MOCK = process.env.MOCK_BASE ?? 'http://127.0.0.1:3999/v1';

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

function send(path, method, body) {
  return json(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function main() {
  console.log('== 定时任务 / 资料库验证 ==\n');

  console.log('[0] 准备');
  {
    const put = await send('/api/settings', 'PUT', {
      baseUrl: MOCK,
      model: 'mock-model',
    });
    check('设置指向本地 mock', put.status === 200);
  }

  let taskId;
  let createdSessionId;

  console.log('[1] 创建定时任务');
  {
    const created = await send('/api/schedules', 'POST', {
      name: '验证任务',
      prompt: '请调用 echo 工具回显 hello',
      kind: 'interval',
      value: '60',
      agentId: 'auto',
      enabled: true,
    });
    check('POST /api/schedules 返回 200', created.status === 200, JSON.stringify(created.payload));
    taskId = created.payload?.id;
    check('返回 UUID', typeof taskId === 'string' && taskId.length === 36);
    check('kind=interval', created.payload?.kind === 'interval');
    check('已计算 nextRunAt', typeof created.payload?.nextRunAt === 'string');
    check('enabled=true', created.payload?.enabled === true);
    check('runCount 初始为 0', created.payload?.runCount === 0);
  }

  console.log('[2] 参数校验');
  {
    const bad = await send('/api/schedules', 'POST', {
      name: '非法任务',
      prompt: 'x',
      kind: 'daily',
      value: '25:00',
    });
    check('非法 daily 时间返回 400', bad.status === 400, JSON.stringify(bad.payload));
    check('错误码为 INVALID_REQUEST', bad.payload?.error?.code === 'INVALID_REQUEST');
    // 回归失败时也不要留下脏数据
    if (bad.status === 200 && bad.payload?.id) {
      await json(`/api/schedules/${bad.payload.id}`, { method: 'DELETE' });
    }
  }

  console.log('[3] 立即执行（无头 runChat）');
  {
    const run = await send(`/api/schedules/${taskId}/run`, 'POST', {});
    check('POST /run 返回 200', run.status === 200, JSON.stringify(run.payload));
    check('执行状态 success', run.payload?.status === 'success', JSON.stringify(run.payload));
    createdSessionId = run.payload?.sessionId;
    check('返回写入的会话 ID', typeof createdSessionId === 'string');

    const messages = await json(`/api/sessions/${createdSessionId}/messages`);
    check('会话里有两轮消息', messages.payload?.length === 2, JSON.stringify(messages.payload));
    check('user 消息是任务指令', messages.payload?.[0]?.content === '请调用 echo 工具回显 hello');
    check('assistant 已完成', messages.payload?.[1]?.status === 'complete');

    const toolCalls = await json(`/api/sessions/${createdSessionId}/tool-calls`);
    check(
      '工具链路跑通（echo 有记录）',
      Array.isArray(toolCalls.payload) &&
        toolCalls.payload.some((call) => call.toolName === 'echo'),
      JSON.stringify(toolCalls.payload),
    );
  }

  console.log('[4] 列表与统计');
  {
    const list = await json('/api/schedules');
    const mine = (list.payload ?? []).find((item) => item.id === taskId);
    check('列表包含新任务', Boolean(mine));
    check('lastStatus=success', mine?.lastStatus === 'success');
    check('runCount 已自增', mine?.runCount === 1);
    check('nextRunAt 已推进', typeof mine?.nextRunAt === 'string');
  }

  console.log('[5] 停用');
  {
    const patched = await send(`/api/schedules/${taskId}`, 'PATCH', { enabled: false });
    check('PATCH 返回 200', patched.status === 200);
    check('enabled=false', patched.payload?.enabled === false);
    check('停用后 nextRunAt 置空', patched.payload?.nextRunAt === null);
  }

  console.log('[6] 资料库：全局文件上传 / 预览 / 删除');
  let fileId;
  {
    const content = '# 资料库\n\n这是一段用于验证的文本。';
    const uploaded = await send('/api/files', 'POST', {
      name: 'lib-note.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from(content, 'utf8').toString('base64'),
    });
    check('上传返回 200', uploaded.status === 200, JSON.stringify(uploaded.payload));
    fileId = uploaded.payload?.id;
    check('全局文件 sessionId 为 null', uploaded.payload?.sessionId === null);
    check('已提取文本', uploaded.payload?.hasExtractedText === true);

    const all = await json('/api/files');
    check(
      'GET /api/files 包含该文件',
      (all.payload ?? []).some((item) => item.id === fileId),
    );

    const preview = await json(`/api/files/${fileId}/content`);
    check('内容预览包含正文', String(preview.payload?.text ?? '').includes('资料库'));

    const removed = await json(`/api/files/${fileId}`, { method: 'DELETE' });
    check('删除文件成功', removed.payload?.ok === true);
  }

  console.log('[7] 清理');
  {
    const removed = await json(`/api/schedules/${taskId}`, { method: 'DELETE' });
    check('删除定时任务成功', removed.payload?.ok === true);
    if (createdSessionId) {
      await json(`/api/sessions/${createdSessionId}`, { method: 'DELETE' });
      const after = await json(`/api/sessions/${createdSessionId}/messages`);
      check('任务产生的会话已清理', after.status === 404);
    }
  }

  console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
  if (failed > 0) process.exitCode = 1;
}

runWithSettingsGuard(main).catch((error) => {
  console.error('[verify-extras] 执行异常:', error);
  process.exitCode = 1;
});
