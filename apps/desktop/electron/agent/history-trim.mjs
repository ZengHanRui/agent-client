/**
 * 发给模型前的历史裁剪（纯函数，不依赖 electron，方便单测）。
 *
 * 为什么不能「按单条 entry 从尾部累计预算」：
 *  1. `assistant(toolCalls)` 与紧随其后的 `tool` 结果必须**同进同出**。从尾部按单条截断
 *     会在中间切一刀：留下 tool 结果却丢掉它的 assistant，或反之。OpenAI / Anthropic
 *     会直接判 400（tool_call_id 找不到对应调用），表现为「长会话突然报错、重试无效」。
 *  2. 单条消息可能远超预算：`write_file` 的 toolCalls 里带着整份文件正文（实测 35KB >
 *     24000 预算）。以前先保留最后一条（tool 结果），再往前看到 35KB 的 assistant 就
 *     `break`，然后剥掉「孤儿 tool」，整段历史变成空数组 —— 下一次请求直接
 *     `HTTP 400 · field Messages invalid, should be greater than 0`，回合在文件刚写完
 *     就失败，用户看起来像「AI 不能创建文件」。
 *  3. 当前回合（最后一条 user 消息及其之后的所有内容）无条件保留：模型必须看得到自己
 *     刚调过什么工具、拿到了什么结果；否则重试/继续时会丢失上下文从头再来。
 */
export const HISTORY_CHAR_BUDGET = 24000;

const sizeOf = (entry) => JSON.stringify(entry).length;

/**
 * @param {Array<Record<string, any>>} history 中立历史（role: user / assistant / tool）
 * @returns {Array<Record<string, any>>} 裁剪后的历史；保证工具调用与结果成对、且非空（历史非空时）
 */
export function trimHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return [];

  // 1) 组装原子单元：普通消息各自成单元；assistant(toolCalls) 把紧随其后的 tool 结果吸进来
  const units = [];
  let current = null;
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.role === 'tool') {
      // 孤立的 tool 结果（旧数据 / 中断残留）直接丢弃：它没有对应的 assistant 调用，发给上游必 400
      if (current && current.assistantToolCalls) {
        current.entries.push(entry);
        current.size += sizeOf(entry);
      }
      continue;
    }
    const assistantToolCalls =
      entry.role === 'assistant' && Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0;
    current = { entries: [entry], size: sizeOf(entry), assistantToolCalls };
    units.push(current);
  }

  // 2) 丢掉「不完整」的工具单元：末尾悬挂的 assistant(toolCalls)（结果还没回填），
  //    或 toolCalls 里某个 id 没有对应 tool 结果 —— 两种都会被上游判 400
  const complete = units.filter((unit) => {
    if (!unit.assistantToolCalls) return true;
    const calls = unit.entries[0].toolCalls ?? [];
    const provided = new Set(
      unit.entries.filter((entry) => entry.role === 'tool').map((entry) => entry.id),
    );
    return calls.every((call) => provided.has(call.id));
  });
  if (complete.length === 0) {
    // 兜底：所有单元都不完整时，至少把最后一条 user 消息带上，绝不发空 messages（上游会 400）
    const lastUser = [...history].reverse().find((entry) => entry?.role === 'user');
    return lastUser ? [lastUser] : [];
  }

  // 3) 找最后一条 user 消息所在单元：当前回合（它及之后所有单元）无条件保留
  let lastUserUnit = -1;
  for (let i = complete.length - 1; i >= 0; i -= 1) {
    if (complete[i].entries.some((entry) => entry.role === 'user')) {
      lastUserUnit = i;
      break;
    }
  }
  const tailStart = lastUserUnit >= 0 ? lastUserUnit : complete.length - 1;

  // 4) 当前回合全保留；更早的单元按预算从新到旧保留，超预算的整单元丢弃（配对始终完整）
  const keptUnits = complete.slice(tailStart);
  let total = keptUnits.reduce((sum, unit) => sum + unit.size, 0);
  for (let i = tailStart - 1; i >= 0; i -= 1) {
    if (total + complete[i].size > HISTORY_CHAR_BUDGET) break;
    total += complete[i].size;
    keptUnits.unshift(complete[i]);
  }
  return keptUnits.flatMap((unit) => unit.entries);
}
