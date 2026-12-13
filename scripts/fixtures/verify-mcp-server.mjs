process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let req; try { req = JSON.parse(line); } catch { continue; }
    if (typeof req.id !== 'number') continue;
    let result = {};
    if (req.method === 'initialize') result = { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'verify-mcp', version: '1.0.0' } };
    else if (req.method === 'tools/list') result = { tools: [{ name: 'verify_echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] };
    else if (req.method === 'tools/call') result = { content: [{ type: 'text', text: 'MCP_OK:' + String(req.params?.arguments?.text ?? '') }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  }
});
