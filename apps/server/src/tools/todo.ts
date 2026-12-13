/**
 * 多步任务清单：`todo_write` 让模型把计划显式写出来，前端实时渲染进度。
 * 与 Claude Code / Cursor 的 Todo 语义一致：模型每完成一步就重写整份清单。
 *
 * 单进程内存存储，按会话隔离；进程重启或会话删除后自然失效。
 */
import type { TodoItem, TodoStatus } from '@agent/shared';
import { registerTool } from './registry.js';
import { currentToolRuntime } from './runtime.js';

const MAX_ITEMS = 50;
const MAX_CONTENT = 500;
const STATUSES = new Set<TodoStatus>(['pending', 'in_progress', 'completed']);

const store = new Map<string, TodoItem[]>();

function sessionKey(): string {
  return currentToolRuntime()?.sessionId ?? 'default';
}

export function listTodos(sessionId: string): TodoItem[] {
  return store.get(sessionId) ?? [];
}

export function clearTodos(sessionId: string): void {
  store.delete(sessionId);
}

registerTool({
  name: 'todo_write',
  description:
    '维护当前任务的多步清单。每完成一步就重写整份清单（不是追加）：传入完整的 items 数组。用于让用户看到进度。',
  parameters: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: `完整任务列表，最多 ${MAX_ITEMS} 项`,
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '任务描述，一句话' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
              description: '当前状态；同一时刻建议只有一项 in_progress',
            },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['items'],
  },
  execute(args: Record<string, unknown>): unknown {
    if (!Array.isArray(args.items)) throw new Error('items 必须是数组');
    if (args.items.length > MAX_ITEMS) {
      throw new Error(`items 最多 ${MAX_ITEMS} 项，当前 ${args.items.length} 项`);
    }
    const items: TodoItem[] = [];
    for (const [index, raw] of args.items.entries()) {
      if (typeof raw !== 'object' || raw === null) {
        throw new Error(`第 ${index + 1} 项不是对象`);
      }
      const record = raw as Record<string, unknown>;
      const content = typeof record.content === 'string' ? record.content.trim() : '';
      if (content.length === 0) throw new Error(`第 ${index + 1} 项缺少 content`);
      const status = String(record.status ?? 'pending') as TodoStatus;
      if (!STATUSES.has(status)) {
        throw new Error(`第 ${index + 1} 项 status 非法：${status}`);
      }
      items.push({
        id: `t${index + 1}`,
        content: content.slice(0, MAX_CONTENT),
        status,
      });
    }
    store.set(sessionKey(), items);
    const done = items.filter((item) => item.status === 'completed').length;
    return { items, total: items.length, completed: done };
  },
});
