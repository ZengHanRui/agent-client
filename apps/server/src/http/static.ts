import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';

/**
 * 静态托管（保留能力，当前默认空转）：若存在 `apps/web/dist` 就挂到 Fastify 上。
 *
 * 历史：这套托管原本服务于网页版（单进程同时提供页面与 /api）。
 * 2026-11-28 网页版已移除（归档在 `_archive/web-2026-11-28/`），目录不存在时
 * `hasWebBuild()` 返回 false，兜底处理器直接放行 → `/` 走统一 JSON 404，不会崩。
 * 保留代码是为了将来若给桌面端配一个本地 Web 调试页，可直接复用同一套路径穿越防护。
 * 不引入 @fastify/static，纯 Node 内置模块，依赖树保持最小。
 */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

export type StaticFallback = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<boolean> | boolean;

/** 网页构建产物目录（源码包解压后执行 npm run build 即会生成）。 */
export function webDistDir(): string {
  return resolve(env.repoRoot, 'apps', 'web', 'dist');
}

export function hasWebBuild(distDir: string = webDistDir()): boolean {
  return existsSync(join(distDir, 'index.html'));
}

/**
 * 返回一个 404 兜底处理器：命中静态资源时直接发送并返回 true，
 * 未命中则交给调用方走统一 JSON 错误体。
 */
export function createStaticFallback(
  distDir: string = webDistDir(),
): StaticFallback {
  const enabled = hasWebBuild(distDir);
  const indexPath = join(distDir, 'index.html');

  return async function staticFallback(request, reply) {
    if (!enabled) return false;
    if (request.method !== 'GET' && request.method !== 'HEAD') return false;

    const rawPath = (request.url.split('?')[0] ?? '/').split('#')[0] || '/';
    // /api/* 必须保持 JSON 404，不能被 SPA 的 index.html 掩盖
    if (rawPath === '/api' || rawPath.startsWith('/api/')) return false;

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return false;
    }
    if (decoded.includes('\0')) return false;
    // 显式拒绝任何 .. 段，再叠加下面的 resolve 前缀校验（双保险）
    if (decoded.split('/').includes('..')) return false;

    // 解析后必须仍在 dist 目录内，彻底挡住 ../ 路径穿越
    const rel = decoded.startsWith('/') ? decoded : `/${decoded}`;
    const candidate = resolve(distDir, `.${rel}`);
    if (candidate !== distDir && !candidate.startsWith(distDir + sep)) return false;

    let filePath = candidate;
    try {
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        // 带扩展名的资源缺失时如实 404；无扩展名才按 SPA 回退到 index.html
        if (extname(decoded)) return false;
        filePath = indexPath;
      }
    } catch {
      return false;
    }

    const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    let body: Buffer;
    try {
      body = readFileSync(filePath);
    } catch {
      return false;
    }

    reply.header(
      'cache-control',
      filePath === indexPath ? 'no-cache' : 'public, max-age=3600',
    );
    reply.type(type);
    // Fastify 会自动为 HEAD 省略响应体
    await reply.status(200).send(body);
    return true;
  };
}
