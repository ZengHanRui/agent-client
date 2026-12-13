/**
 * 跨对话桥接：读别的对话、向别的对话提问（AI 之间交流）。
 *
 * 为什么单独成模块：
 *   1. runtime.mjs 依赖 electron（经由 browser.mjs），纯 Node 下无法 import，
 *      放在里面就永远只能靠整机冒烟验证；
 *   2. 这里只依赖 model-provider（纯 Node），可以直接跑真实回归；
 *   3. 状态由调用方注入（`threads` 取线程数组），模块自己不留隐式状态。
 */
import { streamChat } from '../model-provider.mjs';

const READ_LIMIT_TURNS = 20;
const TRANSCRIPT_BUDGET = 12000;
const ASK_CONTEXT_TURNS = 12;

/** 目标可以是线程 id，也可以是标题关键词（大小写不敏感）。 */
export function resolveThread(threads, target) {
  const ref = String(target ?? '').trim();
  if (!ref) return { ok: false, error: '缺少目标对话' };
  const byId = threads.find((thread) => thread.id === ref);
  if (byId) return { ok: true, thread: byId };
  const needle = ref.toLowerCase();
  const matches = threads.filter((thread) =>
    String(thread.title ?? '').toLowerCase().includes(needle),
  );
  if (matches.length === 0) {
    const titles = threads
      .slice(0, 8)
      .map((thread) => `「${thread.title}」`)
      .join('、');
    return { ok: false, error: `找不到对话「${ref}」。现有对话：${titles || '（无）'}` };
  }
  if (matches.length > 1) {
    const list = matches
      .slice(0, 5)
      .map((thread) => `${thread.id}（${thread.title}）`)
      .join('、');
    return { ok: false, error: `「${ref}」匹配到 ${matches.length} 个对话，请用 id 指定：${list}` };
  }
  return { ok: true, thread: matches[0] };
}

/**
 * 把一段对话历史压成纯文本转录。
 * 只保留最近 limit 个用户回合（用户消息 + 其后的助手回复与工具摘要），
 * 总字数封顶 TRANSCRIPT_BUDGET（从尾部截取，最近的内容最有用）。
 */
export function threadTranscript(thread, limit = READ_LIMIT_TURNS) {
  const history = Array.isArray(thread?.history) ? thread.history : [];
  const userIndexes = [];
  history.forEach((entry, index) => {
    if (entry.role === 'user') userIndexes.push(index);
  });
  const startIndex = userIndexes.length > limit ? userIndexes[userIndexes.length - limit] : 0;
  const lines = [];
  for (const entry of history.slice(startIndex)) {
    if (entry.role === 'user') {
      lines.push(`用户：${String(entry.text ?? '').slice(0, 2000)}`);
      continue;
    }
    if (entry.role === 'assistant') {
      if (entry.text) lines.push(`助手：${String(entry.text).slice(0, 2000)}`);
      for (const call of entry.toolCalls ?? []) {
        lines.push(`助手调用工具：${call.name} ${JSON.stringify(call.input ?? {}).slice(0, 160)}`);
      }
      continue;
    }
    if (entry.role === 'tool') {
      lines.push(`工具结果（${entry.name ?? 'tool'}）：${String(entry.output ?? '').slice(0, 200)}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > TRANSCRIPT_BUDGET) {
    text = `…（更早的内容已省略）\n${text.slice(-TRANSCRIPT_BUDGET)}`;
  }
  return text || '（这个对话还没有正文）';
}

/** 单条用户消息按 provider 协议成形（不依赖 runtime 的历史转换）。 */
function userMessage(kind, text) {
  if (kind === 'anthropic') return [{ role: 'user', content: [{ type: 'text', text }] }];
  return [{ role: 'user', content: text }];
}

/**
 * @param {{
 *   threads: () => Array<object>,
 *   fallbackConfig?: () => object | null,
 * }} deps
 */
export function createThreadBridge({ threads, fallbackConfig = () => null }) {
  return {
    list: () =>
      threads().map((thread) => ({
        id: thread.id,
        title: thread.title || '未命名线程',
        turns: (thread.history ?? []).filter((entry) => entry.role === 'user').length,
        updatedAt: thread.updatedAt ?? '—',
        workspace: thread.workspace ?? null,
      })),

    resolve: (target) => resolveThread(threads(), target),

    read: (threadId, limit = READ_LIMIT_TURNS) => {
      const thread = threads().find((item) => item.id === threadId);
      if (!thread) return { ok: false, error: '对话不存在' };
      return {
        ok: true,
        output: `【对话：${thread.title || thread.id}】\n${threadTranscript(thread, limit)}`,
      };
    },

    ask: async (threadId, question, { signal, config: passedConfig } = {}) => {
      const thread = threads().find((item) => item.id === threadId);
      if (!thread) return { ok: false, error: '对话不存在' };
      const config = passedConfig ?? fallbackConfig();
      if (!config) return { ok: false, error: '当前没有可用的模型配置，无法与其他对话交流' };
      const context = threadTranscript(thread, ASK_CONTEXT_TURNS);
      const controller = new AbortController();
      let answer = '';
      try {
        await streamChat(
          config,
          {
            system: [
              '你在代表另一个对话里的助手回答提问。只依据给出的对话记录作答；',
              '记录里没有的信息直接说不知道，不要编造。回答用中文，简洁、就事论事。',
            ].join(''),
            messages: userMessage(
              config.kind,
              `【对话记录：${thread.title || thread.id}】\n${context}\n\n【对方的问题】${question}`,
            ),
            signal,
            controller,
          },
          {
            onText: (chunk) => {
              answer += chunk;
            },
            onReasoning: () => {},
            onUsage: () => {},
            onRetry: () => {},
          },
        );
      } catch (error) {
        return {
          ok: false,
          error: `对方对话回答失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const text = answer.trim();
      return {
        ok: true,
        output: `【来自对话「${thread.title || thread.id}」的助手】\n${text || '（它没有给出正文回答）'}`,
      };
    },
  };
}
