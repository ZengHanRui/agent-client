export interface SseFrame {
  event: string;
  data: string;
}

/** 按 `\n\n` 切帧，同时保留 `event:` 名（Anthropic 依赖事件名区分类型）。 */
export async function* parseSseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const eventLine = lines.find((line) => line.startsWith('event:'));
        const dataLines = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) {
          yield {
            event: eventLine ? eventLine.slice(6).trim() : 'message',
            data: dataLines.join('\n'),
          };
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const lines = buffer.split('\n');
      const eventLine = lines.find((line) => line.startsWith('event:'));
      const dataLines = lines
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length > 0) {
        yield {
          event: eventLine ? eventLine.slice(6).trim() : 'message',
          data: dataLines.join('\n'),
        };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** OpenAI 兼容协议只关心 data 字段。 */
export async function* parseUpstreamSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string, void, unknown> {
  for await (const frame of parseSseFrames(body)) {
    yield frame.data;
  }
}

/** Ollama 原生 /api/chat 返回 NDJSON（每行一个 JSON），不是 SSE。 */
export async function* parseNdjson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          try {
            yield JSON.parse(line) as unknown;
          } catch {
            /* 忽略残行 */
          }
        }
        newline = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail.length > 0) {
      try {
        yield JSON.parse(tail) as unknown;
      } catch {
        /* 忽略残行 */
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function mapHttpError(status: number, hint: string): {
  code:
    | 'PROVIDER_AUTH'
    | 'PROVIDER_RATE_LIMIT'
    | 'PROVIDER_TIMEOUT'
    | 'UPSTREAM_ERROR'
    | 'INVALID_CONFIG';
  message: string;
  retryable: boolean;
} {
  if (status === 401 || status === 403) {
    return { code: 'PROVIDER_AUTH', message: '上游拒绝认证，请检查 API Key', retryable: false };
  }
  if (status === 429) {
    return { code: 'PROVIDER_RATE_LIMIT', message: '上游限流，请稍后重试', retryable: true };
  }
  if (status === 408 || status === 504) {
    return { code: 'PROVIDER_TIMEOUT', message: '上游超时', retryable: true };
  }
  if (status >= 500) {
    return { code: 'UPSTREAM_ERROR', message: `上游服务异常 (HTTP ${status})`, retryable: true };
  }
  return {
    code: 'INVALID_CONFIG',
    message: `上游请求被拒绝 (HTTP ${status}): ${hint.slice(0, 160)}`,
    retryable: false,
  };
}

export async function readErrorText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return '';
  }
}

/** 区分「超时」「用户中止」「连接中断」。 */
export function classifyAbort(signal: AbortSignal): {
  code: 'PROVIDER_TIMEOUT' | 'ABORTED' | 'UPSTREAM_ERROR';
  message: string;
  retryable: boolean;
} {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message === 'UPSTREAM_TIMEOUT') {
    return {
      code: 'PROVIDER_TIMEOUT',
      message: '上游在超时时间内未返回，请检查 Base URL 或稍后重试',
      retryable: true,
    };
  }
  if (signal.aborted) {
    return { code: 'ABORTED', message: '请求已中止', retryable: false };
  }
  return {
    code: 'UPSTREAM_ERROR',
    message: '上游连接中断或返回了无法解析的数据',
    retryable: true,
  };
}
