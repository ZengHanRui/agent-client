/**
 * 受控 shell 工具。
 *
 * 这是本客户端唯一有副作用的执行入口，因此：
 *  - 权限层把它标成 `ask`（Plan / Explore / Ask 预设为 deny），执行前必须经用户批准；
 *  - cwd 固定为 `WORKSPACE_ROOT`，不接受调用方指定，避免越界；
 *  - 环境变量过滤掉名字里带 key / token / secret / password 的项，避免把模型密钥带进子进程；
 *  - 输出截断 20 KB、默认超时 30 s（上限 120 s），防止把上下文撑爆或挂死。
 */
import { spawn } from 'node:child_process';
import { env } from '../config/env.js';
import { registerTool } from './registry.js';
import { currentToolRuntime } from './runtime.js';

function workspaceDir(): string {
  return currentToolRuntime()?.workspaceDir ?? env.workspaceRoot;
}

const MAX_OUTPUT = 20_000;
const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;

interface RunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  cwd: string;
}

function safeEnv(): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/key|token|secret|password|credential/i.test(key)) continue;
    output[key] = value;
  }
  return output;
}

function run(command: string, timeoutMs: number): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const startedAt = Date.now();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(command, {
      shell: true,
      cwd: workspaceDir(),
      windowsHide: true,
      env: safeEnv(),
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    const collect = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (capturedBytes >= MAX_OUTPUT * 4) {
        truncated = true;
        return;
      }
      capturedBytes += chunk.length;
      (target === 'stdout' ? stdoutChunks : stderrChunks).push(chunk);
    };

    // Windows 控制台可能是 GBK/CP936：先按严格 UTF-8 解码，失败再退回 GBK，
    // 避免中文与符号变成一串 �。
    const decode = (chunks: Buffer[]): string => {
      const buffer = Buffer.concat(chunks);
      if (buffer.length === 0) return '';
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        try {
          return new TextDecoder('gbk').decode(buffer);
        } catch {
          return buffer.toString('utf8');
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => collect('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => collect('stderr', chunk));

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`命令启动失败：${error.message}`));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const rawStdout = decode(stdoutChunks);
      const rawStderr = decode(stderrChunks);
      const stdout = rawStdout.slice(0, MAX_OUTPUT);
      const stderr = rawStderr.slice(0, MAX_OUTPUT);
      if (rawStdout.length > MAX_OUTPUT || rawStderr.length > MAX_OUTPUT) {
        truncated = true;
      }
      resolve({
        exitCode: code,
        signal,
        stdout,
        stderr,
        truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
        cwd: workspaceDir(),
      });
    });
  });
}

registerTool({
  name: 'bash',
  description:
    '在工作区根目录执行 shell 命令（当前平台的默认 shell）。Windows 下实际是 cmd.exe：`date /t`、`dir` 等可用，PowerShell 专有语法（Get-Date、%变量%）会报「不是内部或外部命令」，需要写成 powershell -NoProfile -Command "..."。执行前会请求用户批准。用于运行测试、构建、git 等；读取/修改文件请优先用 read_file 与 edit_file。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的完整命令行' },
      timeout_ms: {
        type: 'number',
        description: `超时毫秒数，默认 ${DEFAULT_TIMEOUT}，上限 ${MAX_TIMEOUT}`,
      },
    },
    required: ['command'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (command.length === 0) throw new Error('command 不能为空');
    const requested = Number(args.timeout_ms ?? DEFAULT_TIMEOUT);
    const timeoutMs = Math.min(
      MAX_TIMEOUT,
      Math.max(1000, Number.isFinite(requested) ? requested : DEFAULT_TIMEOUT),
    );
    const result = await run(command, timeoutMs);
    return { command, ...result };
  },
});
