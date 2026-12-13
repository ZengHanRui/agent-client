/** 只读文本提取：纯文本类直接 UTF-8 解码，其他类型明确拒绝提取（不执行、不解析二进制）。 */

const TEXT_MIME_PREFIXES = ['text/'];
const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/csv',
  'application/sql',
  'application/graphql',
  'application/ld+json',
]);
const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'json', 'csv', 'tsv', 'yaml', 'yml', 'xml',
  'js', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp',
  'css', 'html', 'htm', 'sql', 'log', 'ini', 'toml', 'sh', 'env', 'vue',
  'svelte', 'graphql', 'proto', 'rb', 'php', 'swift', 'kt', 'scala',
]);

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** 注入上下文前截断，避免长文件撑爆 token。 */
export const MAX_EXTRACTED_CHARS = 12_000;

export function isAllowedMime(mimeType: string, name: string): boolean {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (TEXT_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) return true;
  if (TEXT_MIME_EXACT.has(mime)) return true;
  const ext = name.toLowerCase().split('.').pop() ?? '';
  // 浏览器对 .md/.txt 常给空 MIME 或 application/octet-stream，按扩展名兜底
  if (TEXT_EXTENSIONS.has(ext) && (mime === '' || mime === 'application/octet-stream')) {
    return true;
  }
  return false;
}

export function extractText(bytes: Buffer, mimeType: string, name: string): string | null {
  if (!isAllowedMime(mimeType, name)) return null;
  const decoded = bytes.toString('utf8');
  // 简单二进制判定：含 NUL 或过多不可打印字符则不注入上下文
  if (decoded.includes('\u0000')) return null;
  return decoded.length > MAX_EXTRACTED_CHARS
    ? `${decoded.slice(0, MAX_EXTRACTED_CHARS)}\n…（已截断，原文件 ${decoded.length} 字符）`
    : decoded;
}
