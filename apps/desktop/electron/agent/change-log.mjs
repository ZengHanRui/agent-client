/**
 * 变更记录：为「逐 hunk 接受/拒绝 + 回滚」提供真实数据。
 *
 * 记录的是每次 write_file / edit_file 的 before/after 全文与 LCS 编辑脚本，
 * 而不是只留一段 diff 文本——后者无法可靠地把某个 hunk 撤回去。
 *
 * 安全约束（比功能更重要）：
 *  - 写回前必须确认目标仍在工作区内，且符号链接解析后没有逃逸。
 *  - 写回前必须确认磁盘内容与本记录上次写出的 currentText 完全一致；
 *    用户在编辑器里另改过、或文件被外部工具动过，一律拒绝覆盖，避免回滚变成数据丢失。
 *  - 同一文件产生新改动时，旧记录标为 superseded，禁止再用旧记录覆盖新内容。
 *  - 只读记录（超大文件 / 重启后没有编辑脚本）明确拒绝决策，不假装能回滚。
 */
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { rebuildText } from './diff.mjs';

const FILE_NAME = 'agent-changes.json';
const MAX_RECORDS = 40;
/** 单条记录可持久化的 before+after 字符上限，超过只留 diff 供查看 */
const MAX_PERSIST_CHARS = 1_500_000;

let dataDir = '';
/** @type {Array<Record<string, any>>} 最新在前 */
let records = [];
let seq = 0;

const ok = (change) => ({ ok: true, change });
const fail = (error) => ({ ok: false, error });

export function initChangeLog(dir) {
  dataDir = dir;
  records = [];
  seq = 0;
  try {
    const parsed = JSON.parse(readFileSync(join(dir, FILE_NAME), 'utf8'));
    if (!Array.isArray(parsed?.records)) return;
    records = parsed.records.map((item) => ({
      ...item,
      // 重启后没有编辑脚本的记录只能看，不能决策
      readonly: !Array.isArray(item.ops) || item.ops.length === 0,
      state: !Array.isArray(item.ops) || item.ops.length === 0 ? 'readonly' : item.state,
    }));
    seq = Number(parsed.seq) || records.length;
  } catch {
    // 首次启动 / 文件损坏：从空记录开始，不阻断应用
  }
}

function persist() {
  if (!dataDir) return;
  try {
    const toSave = records.map((record) => {
      if (record.persistable) return record;
      const { ops, beforeText, afterText, currentText, ...rest } = record;
      return { ...rest, readonly: true, state: 'readonly' };
    });
    writeFileSync(join(dataDir, FILE_NAME), JSON.stringify({ seq, records: toSave }), 'utf8');
  } catch (error) {
    process.stderr.write(`[change-log] 持久化失败：${String(error)}\n`);
  }
}

function publicView(record) {
  const decisions = record.decisions ?? {};
  return {
    id: record.id,
    path: record.path,
    threadId: record.threadId ?? '',
    tool: record.tool,
    createdAt: record.createdAt,
    additions: record.additions,
    deletions: record.deletions,
    diff: record.diff,
    truncated: Boolean(record.truncated),
    state: record.state,
    readonly: Boolean(record.readonly),
    // 不把 beforeText / afterText / ops 下发到渲染层
    hunks: (record.hunks ?? []).map((hunk) => ({
      id: hunk.id,
      header: hunk.header,
      lines: hunk.lines,
      decision: decisions[hunk.id] ?? 'accept',
    })),
  };
}

export function listChanges() {
  return records.map(publicView);
}

/** 由 tools.mjs 在每次成功写入后调用。change 来自 computeChange()。 */
export function recordChange({
  workspace, path, absPath, beforeText, afterText, change,
  threadId = '', tool = 'write_file',
}) {
  if (!change?.hunks?.length) return null;
  for (const record of records) {
    if (record.absPath === absPath && !['superseded', 'rolledback'].includes(record.state)) {
      record.state = 'superseded';
    }
  }
  seq += 1;
  const persistable = beforeText.length + afterText.length <= MAX_PERSIST_CHARS;
  const record = {
    id: `chg_${seq}`,
    path,
    absPath,
    workspace,
    threadId,
    tool,
    createdAt: new Date().toISOString(),
    additions: change.additions,
    deletions: change.deletions,
    diff: change.diff,
    truncated: Boolean(change.truncated),
    hunks: change.hunks,
    ops: change.ops,
    beforeText,
    afterText,
    beforeNewline: change.beforeNewline,
    afterNewline: change.afterNewline,
    currentText: afterText,
    decisions: Object.fromEntries(change.hunks.map((hunk) => [hunk.id, 'accept'])),
    state: 'pending',
    readonly: false,
    persistable,
  };
  records.unshift(record);
  if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;
  persist();
  return record.id;
}

function find(id) {
  return records.find((record) => record.id === id) ?? null;
}

/** 校验目标仍在工作区内（含符号链接祖先 realpath），且磁盘内容未被外部改动。 */
function guard(record) {
  if (!record) return fail('找不到这条变更记录');
  if (record.readonly) return fail('这条记录缺少编辑脚本（文件过大或应用重启后已归档），只能查看，不能撤销');
  if (record.state === 'superseded') return fail('该文件后来又有新改动，这条旧记录已失效');
  const root = resolve(record.workspace);
  const target = resolve(record.absPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return fail('目标路径已不在会话工作区内，拒绝写回');
  }
  let ancestor = dirname(target);
  while (ancestor && !existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  try {
    const realRoot = existsSync(root) ? realpathSync(root) : root;
    const realAncestor = existsSync(ancestor) ? realpathSync(ancestor) : ancestor;
    const relReal = relative(realRoot, realAncestor);
    if (relReal.startsWith('..') || isAbsolute(relReal)) {
      return fail('父目录解析后位于工作区之外（疑似符号链接），拒绝写回');
    }
  } catch {
    return fail('无法解析目标目录的真实路径，拒绝写回');
  }
  let disk = '';
  if (existsSync(target)) {
    if (!statSync(target).isFile()) return fail('目标不是普通文件，拒绝写回');
    disk = readFileSync(target, 'utf8');
  } else if (record.currentText !== '') {
    return fail('文件已被删除，拒绝自动重建；如需恢复请手动操作');
  }
  if (disk !== record.currentText) {
    return fail('文件在审阅期间被外部修改，为避免覆盖你的改动已阻止写回');
  }
  return { ok: true, target };
}

function writeBack(record, target, nextText, decisions, state) {
  writeFileSync(target, nextText, 'utf8');
  record.currentText = nextText;
  record.decisions = decisions;
  record.state = state;
  persist();
  return ok(publicView(record));
}

/** 全部接受后这条记录不再需要审阅：从列表移除并落盘，审阅页随之清空。 */
function dropRecord(id) {
  records = records.filter((item) => item.id !== id);
  persist();
}

/**
 * 按 hunk 决策重建文件；未提交的 hunk 保持「接受」（文件当前就是全接受状态）。
 *
 * 重建留在 JS：实测 0.3–1.7ms（V8 的 join 本身就很快），走原生 IPC 反而要 2–8ms
 * （ops 序列化 + 大文本 JSON 转义），所以这里不搬。
 */
export function decideHunks(id, incoming = {}) {
  const record = find(id);
  const checked = guard(record);
  if (!checked.ok) return checked;
  const valid = new Set((record.hunks ?? []).map((hunk) => hunk.id));
  const decisions = { ...record.decisions };
  for (const [key, value] of Object.entries(incoming ?? {})) {
    if (!valid.has(key)) continue;
    if (value !== 'accept' && value !== 'reject') continue;
    decisions[key] = value;
  }
  const nextText = rebuildText(record.ops, decisions, {
    beforeNewline: record.beforeNewline,
    afterNewline: record.afterNewline,
  });
  const rejected = Object.values(decisions).filter((value) => value === 'reject').length;
  const state = rejected === 0 ? 'accepted' : rejected === valid.size ? 'rolledback' : 'partial';
  const result = writeBack(record, checked.target, nextText, decisions, state);
  // 逐 hunk 也全部接受 = 全部接受：同样从审阅列表移除
  if (result.ok && state === 'accepted') dropRecord(id);
  return result;
}

/** 整文件回滚到本次改动之前。 */
export function rollbackChange(id) {
  const record = find(id);
  const checked = guard(record);
  if (!checked.ok) return checked;
  const decisions = Object.fromEntries((record.hunks ?? []).map((hunk) => [hunk.id, 'reject']));
  return writeBack(record, checked.target, record.beforeText, decisions, 'rolledback');
}

/** 全盘接受：写回改动后的原文。 */
export function acceptAll(id) {
  const record = find(id);
  const checked = guard(record);
  if (!checked.ok) return checked;
  const decisions = Object.fromEntries((record.hunks ?? []).map((hunk) => [hunk.id, 'accept']));
  const result = writeBack(record, checked.target, record.afterText, decisions, 'accepted');
  // 全部接受后从审阅列表清空（用户要求：接受完就不该还留在列表里）
  if (result.ok) dropRecord(id);
  return result;
}

export function clearFinished() {
  records = records.filter((record) => record.state === 'pending' || record.state === 'partial');
  persist();
  return records.length;
}
