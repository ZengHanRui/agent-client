/**
 * 内置 Rust shell（native/agentshell）回归。
 *
 * 覆盖：一次性执行 JSON 契约、管道、cd 持久（--serve）、重定向、通配、退出码、超时、type 文件。
 * 用法：node data/shell-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(DESKTOP, 'native', 'bin', 'agentshell.exe');
const work = mkdtempSync(join(tmpdir(), 'agentshell-check-'));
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

function runOne(command, { cwd = work, timeout = 15000 } = {}) {
  const out = spawnSync(BIN, ['-c', command, '--cwd', cwd, '--timeout-ms', '8000'], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  const line = String(out.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    return JSON.parse(line);
  } catch {
    return { parseError: true, raw: String(out.stdout ?? '').slice(0, 200), stderr: String(out.stderr ?? '').slice(0, 200) };
  }
}

// 1) 基本契约
{
  const r = runOne('echo hello');
  check('一次性执行输出 JSON 且 ok:true', r.ok === true && r.exitCode === 0, JSON.stringify(r));
  check('echo 输出正确', r.stdout === 'hello\n', JSON.stringify(r.stdout));
  check('返回 cwd', typeof r.cwd === 'string' && r.cwd.length > 0, String(r.cwd));
}

// 2) 管道（内建 echo → 外部 findstr / tr 均可；这里用 findstr，Windows 一定有）
{
  const r = runOne('echo alpha | findstr alpha');
  check('管道把 stdout 传给下一段', r.ok === true && r.stdout.includes('alpha'), JSON.stringify(r));
}

// 3) 退出码 + 逻辑链接
{
  const r = runOne('exit 3');
  check('exit 3 → exitCode 3', r.exitCode === 3, JSON.stringify(r));
  const r2 = runOne('false || echo fallback');
  check('false || echo fallback 输出 fallback', r2.ok === true && r2.stdout === 'fallback\n', JSON.stringify(r2));
  const r3 = runOne('true && echo yes');
  check('true && echo yes 输出 yes', r3.ok === true && r3.stdout === 'yes\n', JSON.stringify(r3));
}

// 4) 重定向 + 通配
{
  const r = runOne('echo a > out.txt && echo b >> out.txt');
  check('重定向写文件', r.ok === true, JSON.stringify(r));
  check('文件内容为 a+b', readFileSync(join(work, 'out.txt'), 'utf8').replace(/\r/g, '') === 'a\nb\n');
  const g = runOne('echo *.txt');
  check('通配 * 展开', g.ok === true && g.stdout.includes('out.txt'), JSON.stringify(g));
}

// 5) type 打印文件内容（cmd 语义）+ 管道
{
  writeFileSync(join(work, 'hello.txt'), 'line-one\nline-two\n', 'utf8');
  const r = runOne('type hello.txt');
  check('type <文件> 打印内容', r.ok === true && r.stdout.includes('line-one') && r.exitCode === 0, JSON.stringify(r));
  const r2 = runOne('type hello.txt | findstr two');
  check('type <文件> 可进管道', r2.ok === true && r2.stdout.includes('line-two'), JSON.stringify(r2));
}

// 6) 变量 / export / 前缀赋值
{
  const r = runOne('export FOO=bar && echo $FOO');
  check('export + $VAR 展开', r.ok === true && r.stdout === 'bar\n', JSON.stringify(r));
  const r2 = runOne('echo $NOPE_XYZ');
  check('未定义变量展开为空', r2.ok === true && r2.stdout === '\n', JSON.stringify(r2));
}

// 7) --serve：cwd 跨命令保持 + 每条一行 JSON
{
  const child = spawnSync(BIN, ['--serve', '--cwd', work, '--timeout-ms', '5000'], {
    input: 'pwd\ncd ..\npwd\nexit\n',
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  const lines = String(child.stdout ?? '')
    .trim()
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    });
  check('--serve 每条命令一行 JSON', lines.length >= 3 && lines.every(Boolean), `lines=${lines.length}`);
  const firstCwd = lines[0]?.cwd ?? '';
  const secondCwd = lines[1]?.cwd ?? '';
  // tmpdir() 可能是 8.3 短路径（ADMINI~1），而 shell 的 pwd 返回长路径：realpath 展开后再比较
  const norm = (value) => resolve(String(value ?? '')).toLowerCase();
  const longWork = realpathSync.native(work);
  check(
    '--serve cd 改变后续命令 cwd',
    norm(firstCwd) === norm(longWork) && norm(secondCwd) === norm(resolve(longWork, '..')),
    `${firstCwd} → ${secondCwd}（期望 ${longWork}）`,
  );
}

// 8) 超时：杀掉子进程并返回 timedOut/124
{
  const slow = isWin ? 'ping -n 6 127.0.0.1' : 'sleep 5';
  const out = spawnSync(BIN, ['-c', slow, '--cwd', work, '--timeout-ms', '700'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  let r = null;
  try {
    r = JSON.parse(String(out.stdout ?? '').trim().split('\n').pop() ?? '');
  } catch {
    r = null;
  }
  check('超时返回 timedOut:true / exitCode:124', r?.timedOut === true && r?.exitCode === 124, JSON.stringify(r));
}

// 9) mkdir 内建：`mkdir -p a/b` 必须递归创建，不能把 -p 当成目录名（旧行为是回落系统命令解释器）
{
  const mk = mkdtempSync(join(tmpdir(), 'agentshell-mkdir-'));
  const r = runOne('mkdir -p hostboost/src && mkdir -p hostboost/src', { cwd: mk });
  check('mkdir -p 递归创建且重复执行不报错', r?.exitCode === 0, JSON.stringify(r).slice(0, 200));
  check(
    'mkdir -p 不产生 -p 目录',
    existsSync(join(mk, 'hostboost', 'src')) && !existsSync(join(mk, '-p')),
    JSON.stringify(existsSync(join(mk, '-p'))),
  );
  const r2 = runOne('mkdir hostboost', { cwd: mk });
  check(
    'mkdir 已存在目录报错退出 1',
    r2?.exitCode === 1 && /File exists/.test(String(r2?.stderr ?? '')),
    JSON.stringify(r2).slice(0, 200),
  );
  rmSync(mk, { recursive: true, force: true });
}

// 10) 未知参数退出码 2（无参数是交互 REPL，不算错误）
{
  const out = spawnSync(BIN, ['--definitely-unknown-flag'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  check('未知参数退出码 2', out.status === 2, `status=${out.status}`);
}

rmSync(work, { recursive: true, force: true });

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('AGENTSHELL_OK');
