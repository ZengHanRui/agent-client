import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 1024 * 1024;
const MAX_BACKUPS = 3;

/** @type {string | null} */
let logFile = null;

/** 把任意参数格式化成一行可读文本（Error 取 stack，对象尽量 JSON 化）。 */
function formatArg(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 超过 1MB 就滚动：main.log -> main.log.1 -> ...，最多保留 3 份历史。 */
function rotateIfNeeded() {
  if (!logFile) return;
  try {
    if (statSync(logFile).size < MAX_BYTES) return;
  } catch {
    return; // 文件还不存在，无需滚动
  }
  try {
    rmSync(`${logFile}.${MAX_BACKUPS}`, { force: true });
    for (let i = MAX_BACKUPS - 1; i >= 1; i -= 1) {
      try {
        renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
      } catch {
        /* 该历史文件不存在 */
      }
    }
    renameSync(logFile, `${logFile}.1`);
  } catch {
    /* 滚动失败不能影响主流程，继续追加写入 */
  }
}

/**
 * 初始化主进程日志目录（通常是 userData/logs）。
 * 返回日志文件路径；目录创建失败时返回 null，后续 logMain 只输出到 console。
 */
export function initMainLog(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    logFile = join(dir, 'main.log');
    return logFile;
  } catch {
    logFile = null;
    return null;
  }
}

/** 写一行主进程日志到 main.log（超限自动滚动），同时照常输出到 console。 */
export function logMain(level, ...args) {
  const text = args.map(formatArg).join(' ');
  const line = `${new Date().toISOString()} [${level}] ${text}\n`;
  if (level === 'error') console.error(line.trimEnd());
  else if (level === 'warn') console.warn(line.trimEnd());
  else console.log(line.trimEnd());
  if (!logFile) return;
  try {
    rotateIfNeeded();
    appendFileSync(logFile, line);
  } catch {
    /* 日志写不进去也不能再抛 */
  }
}
