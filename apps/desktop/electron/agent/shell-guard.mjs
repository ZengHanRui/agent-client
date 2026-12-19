/**
 * 危险命令静态拦截（AI 的 run_command 在真正执行前过一遍）。
 *
 * 原则是「宁可漏报不要误杀」：只拦截明显灾难性的操作（格式化磁盘、关机、
 * 递归删盘符根或系统目录、删 HKLM/HKCR 注册表、破坏引导/清日志、fork bomb），
 * git/npm/node/python/删单个文件/taskkill 指定进程等正常开发命令必须放行。
 * 任何拿不准的写法一律不拦。
 */

const SYSTEM_ROOTS = new Set([
  '/etc', '/usr', '/bin', '/sbin', '/boot', '/lib', '/lib64', '/var',
  '/home', '/opt', '/root', '/dev', '/proc', '/sys',
  '/system', '/library', '/applications', '/users',
]);

/** 判断一个路径参数是否指向盘符根、家目录或系统目录（递归删除这些才会造成灾难）。 */
function isCatastrophicPath(raw) {
  const t = String(raw ?? '').trim().replace(/["']/g, '').replace(/\\/g, '/').toLowerCase();
  if (!t) return false;
  // POSIX 根 / 与 /*
  if (/^\/\*?$/.test(t)) return true;
  // 家目录（~ / $HOME / ${HOME} / %USERPROFILE%），允许尾部 /* 或 /
  if (/^~\/?\*?$/.test(t)) return true;
  if (/^\$\{?home\}?\/?\*?$/.test(t)) return true;
  if (/^%userprofile%\/?\*?$/.test(t)) return true;
  // 系统目录本身及其顶层（允许尾部 / 或 /*）
  const trimmed = t.replace(/\/+$/, '');
  if (SYSTEM_ROOTS.has(trimmed) || SYSTEM_ROOTS.has(trimmed.replace(/\/\*$/, ''))) return true;
  // Windows 盘符根：c: / c:\ / c:/ / c:\* / c:/*
  if (/^[a-z]:\/?\*?$/.test(t)) return true;
  // Windows 系统目录及任意子路径
  if (/^%systemroot%(\/.*)?$/.test(t)) return true;
  if (/^%windir%(\/.*)?$/.test(t)) return true;
  if (/^[a-z]:\/(windows|winnt)(\/.*)?$/.test(t)) return true;
  if (/^[a-z]:\/program files( \(x86\))?\/?\*?$/.test(t)) return true;
  // 用户/程序数据根目录本身（子目录如 c:/users/me/project 放行）
  if (/^[a-z]:\/(users|programdata)\/?\*?$/.test(t)) return true;
  return false;
}

function commandName(clean) {
  const first = clean.split(/\s+/)[0] ?? '';
  return first.replace(/^.*[\\/]/, '').replace(/\.(exe|com|bat|cmd)$/, '');
}

/**
 * 把命令按 ; && || | 和换行切成段（尊重引号，避免把 echo "a; shutdown" 拆开误杀）。
 * 单个 & 也当分隔符；2>&1 / &> 拆出的碎片不会命中危险规则。
 */
export function normalizeSegments(command) {
  const text = String(command ?? '');
  const segments = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '&') {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

function checkSegment(segment, depth = 0) {
  let s = segment.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[&(\s]+/, '');
  let wrapped = false;
  // 反复剥离 sudo 与 cmd /c、powershell -Command 包装
  for (let i = 0; i < 4; i += 1) {
    const before = s;
    s = s.replace(/^sudo\s+/, '');
    const cmdWrap = s.match(/^(?:cmd(?:\.exe)?)\s+\/[ck]\s+(.*)$/);
    const psWrap = s.match(/^(?:powershell|pwsh)(?:\.exe)?\s+(?:-command|-c)\s+(.*)$/);
    const wrappedRest = cmdWrap ?? psWrap;
    if (wrappedRest) {
      wrapped = true;
      s = wrappedRest[1].trim();
      if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
        s = s.slice(1, -1).trim();
      }
    }
    if (s === before) break;
  }
  if (!s) return null;

  const clean = s.replace(/["']/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const tokens = clean.split(' ');
  const name = commandName(clean);

  // 磁盘格式化 / 分区
  if (name === 'format' && /(?:^|\s)[a-z]:/.test(clean)) {
    return '格式化磁盘（format）会清空整个分区，已拦截';
  }
  if (name === 'diskpart') return '磁盘分区工具（diskpart）可能破坏磁盘，已拦截';
  if (name === 'mkfs' || name.startsWith('mkfs.')) return '格式化文件系统（mkfs）会清空分区，已拦截';
  if (name === 'fdisk' || name === 'sfdisk') return '分区工具（fdisk）可能破坏磁盘，已拦截';
  if (name === 'dd' && /\bof=\/dev\//.test(clean)) return 'dd 直接写入设备会覆盖磁盘数据，已拦截';
  if (/(?:^|\s|\d)>{1,2}\s*\/dev\/(?:sd|hd|nvme|vd|xvd|disk)/.test(clean)) {
    return '重定向写入块设备会破坏磁盘，已拦截';
  }

  // 系统关机 / 重启
  if (['shutdown', 'reboot', 'poweroff', 'halt'].includes(name)) {
    return `系统关机/重启命令（${name}）已拦截`;
  }

  // 注册表破坏
  if (
    name === 'reg'
    && /\bdelete\b/.test(clean)
    && /\b(?:hklm|hkcr|hkey_local_machine|hkey_classes_root)\b/.test(clean)
  ) {
    return '删除 HKLM/HKCR 注册表项会破坏系统配置，已拦截';
  }

  // 系统完整性 / 引导 / 日志
  if (name === 'bcdedit') return '修改引导配置（bcdedit）可能导致系统无法启动，已拦截';
  if (name === 'cipher' && /(?:^|\s)\/w(?::|\s|$)/.test(clean)) return 'cipher /w 会擦除磁盘空闲空间，已拦截';
  if (name === 'takeown' && /(?:^|\s)\/r(?:\s|$)/.test(clean) && tokens.some(isCatastrophicPath)) {
    return 'takeown /r 夺取系统目录所有权会破坏系统，已拦截';
  }
  if (
    name === 'icacls'
    && /(?:^|\s)\/grant(?::|\s|$)/.test(clean)
    && tokens.some(isCatastrophicPath)
  ) {
    return 'icacls 修改系统目录权限会破坏系统，已拦截';
  }
  if (name === 'vssadmin' && /\bdelete\s+shadows\b/.test(clean)) {
    return '删除卷影副本（vssadmin delete shadows）会破坏系统还原，已拦截';
  }
  if (name === 'wevtutil' && /\bcl\b/.test(clean)) return '清除系统事件日志（wevtutil cl）已拦截';

  // 递归删除盘符根 / 系统目录
  if (name === 'rm') {
    const recursive = tokens.some((t) => /^-[a-z]*r[a-z]*$/.test(t) || t === '--recursive');
    if (recursive && tokens.slice(1).some(isCatastrophicPath)) {
      return '递归删除根目录或系统目录（rm -rf）已拦截';
    }
  }
  if (['del', 'erase', 'rd', 'rmdir'].includes(name)) {
    const recursive = /(?:^|\s)\/s(?:\s|$)/.test(clean) || tokens.includes('-recurse');
    const targets = tokens.slice(1).filter((t) => !t.startsWith('/') && !t.startsWith('-'));
    if (recursive && targets.some(isCatastrophicPath)) {
      return `递归删除系统目录（${name} /s）已拦截`;
    }
  }
  if (name === 'remove-item' || name === 'ri') {
    const recursive = tokens.some((t) => t === '-recurse' || t === '-r' || t === '--recurse');
    if (recursive && tokens.slice(1).some(isCatastrophicPath)) {
      return 'PowerShell 递归删除系统目录（Remove-Item -Recurse）已拦截';
    }
  }

  // cmd /c "a && b" 这种整体被引号包住的包装：拆开后继续检查内层
  if (wrapped && depth < 3 && /[;|&]/.test(s)) {
    for (const sub of normalizeSegments(s)) {
      const reason = checkSegment(sub, depth + 1);
      if (reason) return reason;
    }
  }
  return null;
}

/** 命中返回 { reason }（中文说明），否则返回 null。 */
export function checkDangerousCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const compact = command.toLowerCase().replace(/\s+/g, ' ');
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*&[^}]*\}\s*;\s*:/.test(compact)) {
    return { reason: 'fork bomb 会耗尽系统进程，已拦截' };
  }
  for (const segment of normalizeSegments(command)) {
    const reason = checkSegment(segment);
    if (reason) return { reason };
  }
  return null;
}
