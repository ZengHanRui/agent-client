import type { ServerResponse } from 'node:http';

export function encodeFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** 单通道 SSE 写入器：立即 flush、周期心跳、可关闭。 */
export class SseWriter {
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly raw: ServerResponse) {
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    raw.flushHeaders();
    raw.write(': connected\n\n');
    this.timer = setInterval(() => {
      if (!this.closed) raw.write(': ping\n\n');
    }, 15_000);
    this.timer.unref?.();
  }

  send(event: string, data: unknown): void {
    if (this.closed) return;
    this.raw.write(encodeFrame(event, data));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.raw.end();
  }
}
