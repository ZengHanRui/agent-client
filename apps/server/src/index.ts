import { buildApp } from './app.js';
import { env } from './config/env.js';
import { closeDb } from './db/client.js';
import { hasWebBuild } from './http/static.js';
import { prefetchAwesomeFeed } from './plugins/awesomeFeed.js';
import { startScheduler, stopScheduler } from './schedules/scheduler.js';

const app = await buildApp();

try {
  await app.listen({ port: env.port, host: env.host });
  console.log(
    `[agent-client] server ready at http://${env.host}:${env.port} (storage=${env.secretStore}, schema=${env.schemaVersion})`,
  );
  console.log(`[agent-client] database: ${env.dbPath}`);
  console.log(
    hasWebBuild()
      ? `[agent-client] web: http://${env.host}:${env.port}/ （单进程托管网页 + API）`
      : '[agent-client] web: 尚未构建，请先 npm run build；开发时可用 npm run dev 走 Vite :5173',
  );
  startScheduler();
  console.log('[agent-client] scheduler: 每 10s 检查一次定时任务');
  // 预热插件市场社区源：有新鲜磁盘缓存只读盘，否则后台拉取，不阻塞启动
  prefetchAwesomeFeed();
} catch (error) {
  app.log.error(
    { message: error instanceof Error ? error.message : 'unknown' },
    'server failed to start',
  );
  process.exit(1);
}

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    void (async () => {
      stopScheduler();
      await app.close();
      closeDb();
      console.log(`[agent-client] closed on ${signal}`);
      process.exit(0);
    })();
  });
}
