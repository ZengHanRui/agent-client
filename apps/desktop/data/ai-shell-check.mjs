/**
 * AI 持久 shell（ai-shell.mjs）与危险命令拦截（shell-guard.mjs）回归。
 *
 * 覆盖：一次性执行、cwd 持久、env 持久、退出码、管道、超时杀进程树并自动重启、
 * 中止、exit 后自动重拉、未配置二进制回落 null、危险命令拦截/放行用例。
 * 用法：node data/ai-shell-check.mjs
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeAiShell,
  closeAllAiShells,
  configureAiShell,
  runAiShellCommand,
} from '../electron/agent/ai-shell.mjs';
import { checkDangerousCommand, normalizeSegments } from '../electron/agent/shell-guard.mjs';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(DESKTOP, 'native', 'bin', 'agentshell.exe');
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'aishell-check-')));
const isWin = process.platform === 'win32';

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

configureAiShell(BIN);

const base = { threadId: 'main', workspace: work };

// 1) 一次性执行
{
  const r = await runAiShellCommand({ ...base, command: 'echo hello' });
  check('echo：exitCode 0 / ok:true', r?.ok === true && r?.exitCode === 0, JSON.stringify(r));
  check('echo：stdout 正确', r?.stdout === 'hello\n', JSON.stringify(r?.stdout));
  check('echo：返回 cwd 与 shell 标记', typeof r?.cwd === 'string' && r.cwd.length > 0 && r?.shell === 'agentshell', JSON.stringify(r));
  check('echo：timedOut false', r?.timedOut === false && typeof r?.elapsedMs === 'number', JSON.stringify(r));
}

// 1b) 空命令 / 纯注释：不输出 JSON，直接按空操作返回（不能挂到超时）
{
  const e1 = await runAiShellCommand({ ...base, command: '', timeoutMs: 3000 });
  const e2 = await runAiShellCommand({ ...base, command: '  # comment only', timeoutMs: 3000 });
  check('空命令/纯注释立即返回 ok:true', e1?.ok === true && e1?.exitCode === 0 && e2?.ok === true && e2?.exitCode === 0, JSON.stringify([e1, e2]));
}

// 2) cwd 持久
{
  const sub = join(work, 'sub');
  mkdirSync(sub, { recursive: true });
  const cd = await runAiShellCommand({ ...base, command: 'cd sub' });
  check('cd 子目录成功', cd?.ok === true && cd?.exitCode === 0, JSON.stringify(cd));
  const pwd = await runAiShellCommand({ ...base, command: 'pwd' });
  const printed = String(pwd?.stdout ?? '').trim().replace(/\\/g, '/').toLowerCase();
  check('cwd 持久：pwd 输出是子目录', pwd?.ok === true && printed === sub.replace(/\\/g, '/').toLowerCase(), JSON.stringify(pwd));
}

// 3) env 持久
{
  const exp = await runAiShellCommand({ ...base, command: 'export AI_X=42' });
  check('export 成功', exp?.ok === true, JSON.stringify(exp));
  const echo = await runAiShellCommand({ ...base, command: 'echo $AI_X' });
  check('env 持久：echo $AI_X 输出 42', echo?.ok === true && echo?.stdout === '42\n', JSON.stringify(echo));
}

// 4) 退出码
{
  const r = await runAiShellCommand({ ...base, command: 'exit 5' });
  check('exit 5 → exitCode 5 且 ok:false', r?.exitCode === 5 && r?.ok === false, JSON.stringify(r));
  const after = await runAiShellCommand({ ...base, command: 'echo still-alive' });
  check('exit 5 后会话仍在', after?.ok === true && after?.stdout === 'still-alive\n', JSON.stringify(after));
}

// 5) 管道
{
  const pipe = isWin ? 'echo alpha | findstr alpha' : 'echo alpha | grep alpha';
  const r = await runAiShellCommand({ ...base, command: pipe });
  check('管道输出包含 alpha', r?.ok === true && String(r?.stdout ?? '').includes('alpha'), JSON.stringify(r));
}

// 6) 超时：杀整棵进程树、删除会话，下一条自动重启会话
{
  const slow = isWin ? 'ping -n 6 127.0.0.1' : 'sleep 5';
  const started = Date.now();
  const r = await runAiShellCommand({ ...base, command: slow, timeoutMs: 700 });
  const elapsed = Date.now() - started;
  check('超时：timedOut:true / exitCode 124 / ok:false', r?.timedOut === true && r?.exitCode === 124 && r?.ok === false, JSON.stringify(r));
  check('超时：error 提示超时', typeof r?.error === 'string' && r.error.includes('超时'), JSON.stringify(r?.error));
  check('超时：按 timeoutMs 及时返回', elapsed < 4000, `${elapsed}ms`);
  const next = await runAiShellCommand({ ...base, command: 'echo after-timeout', timeoutMs: 5000 });
  check('超时后会话自动重启：echo after-timeout 正常', next?.ok === true && next?.stdout === 'after-timeout\n', JSON.stringify(next));
}

// 7) 中止
{
  const slow = isWin ? 'ping -n 6 127.0.0.1' : 'sleep 5';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  const r = await runAiShellCommand({ ...base, command: slow, timeoutMs: 10000, signal: controller.signal });
  clearTimeout(timer);
  check('中止：exitCode 130 / ok:false / error 已中止', r?.exitCode === 130 && r?.ok === false && r?.error === '已中止', JSON.stringify(r));
  const next = await runAiShellCommand({ ...base, command: 'echo after-abort', timeoutMs: 5000 });
  check('中止后仍能执行命令', next?.ok === true && next?.stdout === 'after-abort\n', JSON.stringify(next));
}

// 8) exit 导致会话退出 → 下一条自动重拉
{
  const r = await runAiShellCommand({ ...base, command: 'exit', timeoutMs: 5000 });
  check('exit 返回响应', r !== null && typeof r === 'object' && r.shell === 'agentshell', JSON.stringify(r));
  const next = await runAiShellCommand({ ...base, command: 'echo after-exit', timeoutMs: 5000 });
  check('exit 后下一条仍能执行（自动重拉）', next?.ok === true && next?.stdout === 'after-exit\n', JSON.stringify(next));
}

// 9) 关闭单线程会话
{
  closeAiShell('main');
  const next = await runAiShellCommand({ ...base, command: 'echo fresh-session', timeoutMs: 5000 });
  check('closeAiShell 后下一条重建会话', next?.ok === true && next?.stdout === 'fresh-session\n', JSON.stringify(next));
}

// 10) 未配置二进制 → null（不抛异常）
{
  closeAllAiShells();
  configureAiShell(null);
  const r1 = await runAiShellCommand({ ...base, command: 'echo x' });
  check('未配置二进制返回 null', r1 === null, String(r1));
  configureAiShell(join(DESKTOP, 'native', 'bin', 'not-exists-xyz.exe'));
  const r2 = await runAiShellCommand({ ...base, command: 'echo x' });
  check('二进制不存在返回 null', r2 === null, String(r2));
}

// 11) 危险命令拦截
{
  check('normalizeSegments 切段', normalizeSegments('echo a && rm -rf /; shutdown').length === 3, JSON.stringify(normalizeSegments('echo a && rm -rf /; shutdown')));
  const blocked = [
    'format C:',
    'format c: /q /y',
    'diskpart',
    'mkfs.ext4 /dev/sdb1',
    'fdisk /dev/sda',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'echo x > /dev/sda',
    'shutdown /s /t 0',
    'sudo reboot',
    'poweroff',
    'halt',
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~',
    'del /s /q C:\\',
    'del /f /s /q %systemroot%',
    'rd /s /q C:\\',
    'rmdir /s /q c:\\windows',
    'Remove-Item -Recurse -Force C:\\',
    'reg delete HKLM\\Software\\Foo /f',
    'reg delete HKEY_LOCAL_MACHINE\\SYSTEM /f',
    'reg delete HKCR\\.txt /f',
    'bcdedit /set {default} recoveryenabled no',
    'cipher /w:C:',
    'takeown /r C:\\',
    'icacls C:\\ /grant Everyone:F',
    'vssadmin delete shadows /all /quiet',
    'wevtutil cl System',
    ':(){ :|:& };:',
    'cmd /c "format C:"',
    'echo ok && shutdown /s',
    'echo ok; rm -rf /',
    'sudo rm -rf /',
    '& shutdown -h now',
  ];
  for (const cmd of blocked) {
    const r = checkDangerousCommand(cmd);
    check(`拦截：${cmd}`, r !== null && typeof r?.reason === 'string' && r.reason.length > 0, JSON.stringify(r));
  }
  const allowed = [
    'echo hello',
    'git status',
    'git commit -m "fix shutdown handling"',
    'npm run build',
    'node scripts/test.mjs',
    'python -m pytest',
    'rm file.txt',
    'rm -rf build',
    'rm -rf ./dist',
    'rm -rf /tmp/my-app',
    'del temp.txt',
    'rd empty-dir',
    'rmdir empty-dir',
    'taskkill /PID 1234 /F',
    'echo "rm -rf /"',
    'grep "shutdown" file.txt',
    'reg query HKLM\\Software',
    'reg delete HKCU\\Software\\Foo /f',
    'mkdir newdir && cd newdir',
    'dd if=input.bin of=output.bin',
    'icacls C:\\Users\\me\\project /grant me:F',
    'takeown /f somefile.txt',
    'cipher /e myfile.txt',
    'echo hi > out.txt',
    'npm install && npm test',
  ];
  for (const cmd of allowed) {
    const r = checkDangerousCommand(cmd);
    check(`放行：${cmd}`, r === null, JSON.stringify(r));
  }
}

closeAllAiShells();
try {
  rmSync(work, { recursive: true, force: true });
} catch {
  // 临时目录清理失败不影响结果
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('AI_SHELL_OK');
