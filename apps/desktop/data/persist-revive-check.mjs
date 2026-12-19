/**
 * 会话持久化修复回归：旧数据回填 + 异常退出状态归位。
 *
 * 复现过的问题：
 *  - 旧版本落盘的 turn.items 里没有用户消息项、助手消息 text 为空（正文只进 history）→ 重开后气泡空白；
 *  - 客户端在回合进行中被关掉，磁盘留下 status=running 的 turn → 重开后永远显示「生成中」。
 *
 * 用法：node data/persist-revive-check.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviveState } from '../electron/agent/persist-revive.mjs';

const dir = mkdtempSync(join(tmpdir(), 'persist-revive-'));
const statePath = join(dir, 'agent-state.json');
writeFileSync(
  statePath,
  JSON.stringify(
    {
      threads: [
        {
          id: 'thr_old',
          projectId: 'local',
          title: '你好',
          status: 'running',
          workspace: null,
          createdAt: '2026-12-19T09:55:42.810Z',
          updatedAt: '2026-12-19T09:56:22.293Z',
          turns: [
            {
              id: 'turn_old',
              prompt: '你好',
              status: 'running',
              startedAt: '2026-12-19T09:56:10.654Z',
              items: [
                { id: 'turn_old_r1', type: 'reasoning', text: '', status: 'in_progress' },
                { id: 'turn_old_m1', type: 'message', role: 'assistant', text: '', status: 'in_progress' },
              ],
            },
          ],
          history: [
            { role: 'user', text: '你好' },
            { role: 'assistant', text: '你好！这是旧版本落盘的助手回复正文。' },
          ],
        },
      ],
    },
    null,
    2,
  ),
  'utf8',
);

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

const raw = JSON.parse(readFileSync(statePath, 'utf8'));
const threads = reviveState(raw.threads);
const thread = threads[0];
const turn = thread.turns[0] ?? {};
const items = turn.items ?? [];
const userItem = items.find((it) => it.type === 'message' && it.role === 'user');
const assistant = items.find((it) => it.type === 'message' && it.role === 'assistant');
const reasoning = items.find((it) => it.type === 'reasoning');

check('旧 running turn 归位为 complete', turn.status === 'complete', JSON.stringify(turn.status));
check('旧 in_progress item 归位为 complete', items.every((it) => it.status === 'complete'), JSON.stringify(items.map((it) => it.status)));
check('补齐用户消息气泡', Boolean(userItem) && userItem.text === '你好', JSON.stringify(userItem));
check('助手正文从 history 回填', assistant?.text === '你好！这是旧版本落盘的助手回复正文。', JSON.stringify(assistant?.text));
check('reasoning item 保留', Boolean(reasoning));
check('线程 status 归位为 idle', thread.status === 'idle', JSON.stringify(thread.status));
check('用户气泡排在助手之前', items.findIndex((it) => it.role === 'user') < items.findIndex((it) => it.role === 'assistant'));

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('PERSIST_REVIVE_OK');
