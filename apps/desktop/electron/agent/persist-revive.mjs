/**
 * 会话状态加载时的修复（纯函数、不依赖 electron，方便单测）。
 *
 * 两件事：
 *  1. 上次退出时没来得及收尾的回合（status=running / item=in_progress）归位成 complete ——
 *     重开后没有进程会再推进它，不归位界面会永远显示「生成中」；
 *  2. 旧版本落盘的数据回填：turn.items 缺用户消息项、助手消息 text 为空（正文只进了 history），
 *     按 history 顺序把正文补回去，老会话重开也能看到气泡。
 */
/**
 * 上次退出时如果有回合还没收尾（客户端被关/崩溃），磁盘里会留下 status=running 的 turn。
 * 重开后没有进程会再推进它，必须归位成 complete，否则界面会永远显示「生成中」。
 */
export function reviveState(threads) {
  for (const thread of threads) {
    if (thread.status === 'running') thread.status = 'idle';
    // 旧版本落盘时：turn.items 里没有用户消息项、助手消息 text 为空（正文只进了 history）。
    // 重开时按 history 顺序回填，老会话也能正常显示气泡与正文。
    const assistantTexts = (thread.history ?? [])
      .filter((entry) => entry?.role === 'assistant' && String(entry.text ?? '').trim())
      .map((entry) => String(entry.text));
    let cursor = 0;
    for (const turn of thread.turns ?? []) {
      if (turn.status === 'running' || turn.status === 'in_progress') turn.status = 'complete';
      for (const item of turn.items ?? []) {
        if (item.status === 'in_progress') item.status = 'complete';
      }
      const items = Array.isArray(turn.items) ? turn.items : [];
      if (turn.prompt && !items.some((item) => item.type === 'message' && item.role === 'user')) {
        items.unshift({ id: `${turn.id}_user`, type: 'message', role: 'user', text: turn.prompt, status: 'complete' });
      }
      for (const item of items) {
        if (item.type === 'message' && item.role === 'assistant' && !String(item.text ?? '').trim()) {
          if (cursor < assistantTexts.length) {
            item.text = assistantTexts[cursor];
            cursor += 1;
          }
        }
      }
      turn.items = items;
    }
  }
  return threads;
}

