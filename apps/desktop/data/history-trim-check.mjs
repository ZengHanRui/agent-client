/**
 * 历史裁剪（history-trim.mjs）回归。
 *
 * 复现的真实事故：用户让 AI 用 C++ 写工具，write_file 成功落盘 17KB 源码后，
 * 下一轮请求被上游判 `HTTP 400 · field Messages invalid, should be greater than 0`。
 * 根因是旧 trimHistory 按单条 entry 从尾部截断：write_file 的 assistant(toolCalls)
 * 单条 35KB 超过 24000 预算被截掉，只留下它的 tool 结果，再剥掉孤儿 tool 后整段历史为空。
 * 这里锁住：非空、工具调用与结果成对、当前回合无条件保留、旧回合按预算整单元裁剪。
 *
 * 用法：node data/history-trim-check.mjs
 */
import { HISTORY_CHAR_BUDGET, trimHistory } from '../electron/agent/history-trim.mjs';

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

/** 校验发出去的历史对 OpenAI / Anthropic 合法：tool 结果与 assistant.toolCalls 严格成对。 */
function pairsValid(entries) {
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.role === 'tool') {
      let j = i - 1;
      while (j >= 0 && entries[j].role === 'tool') j -= 1;
      const owner = entries[j];
      if (!owner || owner.role !== 'assistant' || !owner.toolCalls?.some((call) => call.id === entry.id)) {
        return `第 ${i} 条 tool(${entry.id}) 找不到对应 assistant 调用`;
      }
    }
    if (entry.role === 'assistant' && entry.toolCalls?.length) {
      const following = [];
      for (let k = i + 1; k < entries.length && entries[k].role === 'tool'; k += 1) following.push(entries[k].id);
      for (const call of entry.toolCalls) {
        if (!following.includes(call.id)) return `assistant 调用的 ${call.id} 没有 tool 结果`;
      }
    }
  }
  return '';
}

// ── 1) 复现事故：最后一条 assistant(write_file) 单条 35KB，远超预算 ─────────
{
  const bigContent = 'int main() {\n  return 0;\n}\n'.repeat(1200); // ~37KB
  const history = [
    { role: 'user', text: '帮我做一个工具' },
    { role: 'assistant', text: '先看环境', toolCalls: [{ id: 'call_1', name: 'run_command', input: { command: 'g++ --version' } }] },
    { role: 'tool', id: 'call_1', name: 'run_command', output: 'g++ 15.2.0' },
    { role: 'user', text: '要有c++' },
    { role: 'assistant', text: '好的', toolCalls: [{ id: 'call_2', name: 'run_command', input: { command: 'where g++' } }] },
    { role: 'tool', id: 'call_2', name: 'run_command', output: 'g++.exe' },
    {
      role: 'assistant',
      text: '现在写主程序',
      toolCalls: [{ id: 'call_3', name: 'write_file', input: { path: 'hostboost/hostboost.cpp', content: bigContent } }],
    },
    { role: 'tool', id: 'call_3', name: 'write_file', output: '已写入 hostboost\\hostboost.cpp（+490 −0）' },
  ];
  const kept = trimHistory(history);
  check('大 write_file 之后历史非空（旧实现返回 [] → HTTP 400）', kept.length > 0, `len=${kept.length}`);
  check('当前回合的 assistant(write_file) 被保留', kept.some((e) => e.role === 'assistant' && e.toolCalls?.some((c) => c.name === 'write_file')));
  check('write_file 的 tool 结果被保留', kept.some((e) => e.role === 'tool' && e.id === 'call_3'));
  check('最后一条是 tool 结果（模型能看到写入成功）', kept[kept.length - 1]?.role === 'tool');
  check('最后一条 user 消息在保留范围内', kept.some((e) => e.role === 'user' && e.text === '要有c++'));
  check('工具调用与结果成对合法', pairsValid(kept) === '', pairsValid(kept));
  check('更早的回合被预算裁掉（单条 37KB 的单元不拖累）', !kept.some((e) => e.id === 'call_1'));
}

// ── 2) 旧回合按整单元裁剪，绝不在 assistant/tool 中间切开 ─────────────────
{
  const history = [];
  for (let i = 0; i < 30; i += 1) {
    history.push({ role: 'user', text: `问题 ${i}` });
    history.push({ role: 'assistant', text: '', toolCalls: [{ id: `c${i}`, name: 'run_command', input: { command: 'echo hi' } }] });
    history.push({ role: 'tool', id: `c${i}`, name: 'run_command', output: 'x'.repeat(1500) });
    history.push({ role: 'assistant', text: `回答 ${i}` });
  }
  const kept = trimHistory(history);
  const total = kept.reduce((sum, e) => sum + JSON.stringify(e).length, 0);
  check('长历史被裁剪到预算内（当前回合单条较大时允许略超）', total <= HISTORY_CHAR_BUDGET + 2500, `total=${total}`);
  check('长历史工具调用成对合法', pairsValid(kept) === '', pairsValid(kept));
  check('长历史保留最后一条 user 及其后的内容', kept[kept.length - 1]?.role === 'assistant' && kept[kept.length - 1]?.text === '回答 29');
  check('长历史不以 tool 开头', kept[0]?.role !== 'tool', JSON.stringify(kept[0]).slice(0, 80));
}

// ── 3) 孤立 tool 结果（旧数据 / 中断残留）直接丢弃 ─────────────────────────
{
  const history = [
    { role: 'tool', id: 'ghost', name: 'run_command', output: 'orphan' },
    { role: 'user', text: '你好' },
    { role: 'assistant', text: '你好！' },
  ];
  const kept = trimHistory(history);
  check('孤立 tool 结果被丢弃', !kept.some((e) => e.role === 'tool'));
  check('孤立 tool 之后的历史仍可用', kept.length === 2 && pairsValid(kept) === '');
}

// ── 4) 末尾悬挂的 assistant(toolCalls)（结果未回填）不能发给上游 ──────────
{
  const history = [
    { role: 'user', text: '跑个命令' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'run_command', input: { command: 'echo hi' } }] },
  ];
  const kept = trimHistory(history);
  check('悬挂 toolCalls 被丢弃且不产生空 messages', kept.length === 1 && kept[0].role === 'user', JSON.stringify(kept));
  check('悬挂场景配对合法', pairsValid(kept) === '');
}

// ── 5) 部分 tool 结果缺失（多工具调用只回来一半）整单元丢弃 ───────────────
{
  const history = [
    { role: 'user', text: '两个命令' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'a', name: 'run_command', input: { command: 'echo a' } },
        { id: 'b', name: 'run_command', input: { command: 'echo b' } },
      ],
    },
    { role: 'tool', id: 'a', name: 'run_command', output: 'a' },
  ];
  const kept = trimHistory(history);
  check('半截工具回合整单元丢弃', kept.length === 1 && kept[0].role === 'user', JSON.stringify(kept));
}

// ── 6) 边界：空历史 / 全是 user ───────────────────────────────────────────
{
  check('空历史返回空数组', trimHistory([]).length === 0);
  check('非数组返回空数组', trimHistory(null).length === 0);
  const users = [
    { role: 'user', text: 'a'.repeat(30000) },
    { role: 'user', text: 'b' },
  ];
  const kept = trimHistory(users);
  check('全是 user 时至少保留最后一条', kept.length >= 1 && kept[kept.length - 1].text === 'b');
  const single = trimHistory([{ role: 'user', text: '超长'.repeat(20000) }]);
  check('单条超大 user 消息不会被裁空', single.length === 1);
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('HISTORY_TRIM_OK');
