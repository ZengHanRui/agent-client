/**
 * 文件工具回归：write_file / edit_file / read_file 的参数别名、未绑定工作区的可读报错、新建文件与子目录自动创建。
 *
 * 复现过的 bug：AI 用 file_path / contents / old_string 这类参数名时工具直接失败；
 * 新会话未绑定工作目录时只回一句「会话未绑定有效工作区」，模型不知道该让用户做什么。
 *
 * 用法：node data/file-tools-check.mjs
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '../electron/agent/tools.mjs';

const work = mkdtempSync(join(tmpdir(), 'file-tools-check-'));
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

const ctx = { workspace: work, permissionMode: 'auto', threadId: 'check-thread', approve: async () => ({ verdict: 'allow' }) };

// 1) 标准参数名 + 自动建父目录
{
  const r = await runTool('write_file', { path: 'sub/dir/a.txt', content: 'one\ntwo\n' }, ctx);
  check('write_file 标准参数写入并自动建父目录', r.ok === true && existsSync(join(work, 'sub', 'dir', 'a.txt')), JSON.stringify(r).slice(0, 120));
  check('文件内容正确', readFileSync(join(work, 'sub', 'dir', 'a.txt'), 'utf8') === 'one\ntwo\n');
}
// 2) 别名参数：file_path / contents
{
  const r = await runTool('write_file', { file_path: 'alias.md', contents: '# hi' }, ctx);
  check('write_file 接受 file_path + contents', r.ok === true && readFileSync(join(work, 'alias.md'), 'utf8') === '# hi', JSON.stringify(r).slice(0, 120));
}
// 3) 别名参数：old_string / new_string
{
  const r = await runTool('edit_file', { file_path: 'alias.md', old_string: '# hi', new_string: '# hello' }, ctx);
  check('edit_file 接受 file_path + old_string/new_string', r.ok === true && readFileSync(join(work, 'alias.md'), 'utf8') === '# hello', JSON.stringify(r).slice(0, 120));
}
// 4) read_file 别名
{
  const r = await runTool('read_file', { file_path: 'alias.md' }, ctx);
  check('read_file 接受 file_path', r.ok === true && String(r.output).includes('# hello'), JSON.stringify(r).slice(0, 120));
}
// 5) 绝对路径仍被拒绝
{
  const r = await runTool('write_file', { path: 'C:/Windows/Temp/x.txt', content: 'x' }, ctx);
  check('绝对路径被拒绝', r.ok === false, JSON.stringify(r).slice(0, 120));
}
// 6) 未绑定工作区：可读提示（让模型知道该请用户选目录）
{
  const r = await runTool('write_file', { path: 'a.md', content: 'x' }, { workspace: '', permissionMode: 'auto' });
  check('未绑定工作区给出「选择目录」提示', r.ok === false && String(r.error).includes('选择目录'), JSON.stringify(r));
}
// 7) 工作目录不存在：可读提示
{
  const r = await runTool('write_file', { path: 'a.md', content: 'x' }, { workspace: join(work, 'not-exist'), permissionMode: 'auto' });
  check('工作目录不存在给出可读提示', r.ok === false && String(r.error).includes('不存在'), JSON.stringify(r));
}
// 8) Plan 档位拒绝写入
{
  const r = await runTool('write_file', { path: 'p.md', content: 'x' }, { workspace: work, permissionMode: 'plan' });
  check('Plan 档位拒绝写入', r.ok === false && String(r.error).includes('Plan'), JSON.stringify(r).slice(0, 120));
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('FILE_TOOLS_OK');
