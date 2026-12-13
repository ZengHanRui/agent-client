/**
 * 冒烟用的最小 MCP 服务器（stdio，按行 JSON-RPC）。
 *
 * 只实现 initialize / tools/list / tools/call，工具为 echo_text。
 * 仅用于验证桌面端 MCP 客户端链路，不参与打包。
 */
import { createInterface } from 'node:readline';

const TOOLS = [
  {
    name: 'echo_text',
    description: '回显传入的文本',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
];

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } });

createInterface({ input: process.stdin }).on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return;
  }
  if (frame.method === undefined) return; // 客户端回执，忽略
  const { id, method, params } = frame;

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock-mcp', version: '0.0.1' },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    if (params?.name !== 'echo_text') {
      replyError(id, `未知工具：${params?.name}`);
      return;
    }
    reply(id, {
      content: [{ type: 'text', text: String(params?.arguments?.text ?? '') }],
      isError: false,
    });
    return;
  }
  replyError(id, `未实现的方法：${method}`);
});
