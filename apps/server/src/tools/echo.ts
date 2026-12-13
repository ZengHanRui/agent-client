import { registerTool } from './registry.js';

registerTool({
  name: 'echo',
  description:
    '回显传入的文本，用于验证 Agent 的工具调用链路。当用户要求「调用工具」「echo」「回显」时使用。',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '要回显的文本' },
    },
    required: ['text'],
  },
  execute(args: Record<string, unknown>): unknown {
    const text = typeof args.text === 'string' ? args.text : String(args.text ?? '');
    return { echoed: text, length: text.length, at: new Date().toISOString() };
  },
});
