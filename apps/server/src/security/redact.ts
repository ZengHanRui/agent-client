const SENSITIVE_KEY =
  /^(?:api[_-]?key|authorization|auth|token|access[_-]?token|secret|password|passwd|cookie|set-cookie|x-api-key)$/i;

const MAX_DEPTH = 6;

function redactString(value: string): string {
  return value
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(
      /((?:api[_-]?key|token|authorization|password)\s*[=:]\s*)([^\s&,;"']+)/gi,
      '$1***',
    );
}

/** 递归脱敏任意对象，用于日志、错误 details 与上游响应回显。 */
export function redact(input: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[redacted:depth]';
  if (typeof input === 'string') return redactString(input);
  if (Array.isArray(input)) {
    return input.map((item) => redact(item, depth + 1));
  }
  if (input !== null && typeof input === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      input as Record<string, unknown>,
    )) {
      output[key] = SENSITIVE_KEY.test(key) ? '***' : redact(value, depth + 1);
    }
    return output;
  }
  return input;
}

/** URL 的 query 里若带 key/token，日志中替换为 ***。 */
export function redactUrl(url: string): string {
  return url.replace(
    /([?&](?:api[_-]?key|key|token|authorization)=)[^&#]*/gi,
    '$1***',
  );
}
