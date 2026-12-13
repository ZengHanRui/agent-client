import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import {
  ErrorResponseSchema,
  type ErrorCode,
  type ErrorResponse,
} from '@agent/shared';
import { redact, redactUrl } from '../security/redact.js';

/** 业务主动抛出的错误，携带统一错误码与 HTTP 状态。 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details?: unknown;
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus = 400,
    details?: unknown,
    retryable = false,
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.retryable = retryable;
  }
}

export function buildErrorBody(
  code: ErrorCode,
  message: string,
  details?: unknown,
  retryable?: boolean,
): ErrorResponse {
  return ErrorResponseSchema.parse({
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details: redact(details) }),
      ...(retryable === undefined ? {} : { retryable }),
    },
  });
}

function hasFastifyValidation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { validation?: unknown }).validation !== undefined
  );
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(async (error, request, reply) => {
    let code: ErrorCode = 'INTERNAL_ERROR';
    let httpStatus = 500;
    let message = '服务内部错误';
    let details: unknown;
    let retryable = false;

    if (error instanceof AppError) {
      code = error.code;
      httpStatus = error.httpStatus;
      message = error.message;
      details = error.details;
      retryable = error.retryable;
    } else if (error instanceof ZodError) {
      code = 'INVALID_REQUEST';
      httpStatus = 400;
      message = '请求参数校验失败';
      details = error.flatten();
    } else if (hasFastifyValidation(error)) {
      code = 'INVALID_REQUEST';
      httpStatus = 400;
      message = '请求参数校验失败';
      details = (error as { validation: unknown }).validation;
    } else {
      message =
        error instanceof Error ? error.message : '未知错误（已隐藏细节）';
      details = undefined;
    }

    // 只记录脱敏后的摘要，绝不把原始 error.stack / 上游响应体打进日志。
    request.log.error(
      {
        code,
        httpStatus,
        method: request.method,
        url: redactUrl(request.url),
        message: redact(message),
      },
      'request failed',
    );

    await reply
      .status(httpStatus)
      .send(buildErrorBody(code, message, details, retryable));
  });
}

export type NotFoundFallback = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<boolean> | boolean;

/**
 * 统一 404：优先交给网页静态托管（生产模式一个进程同时提供网页 + API），
 * 未命中再返回标准 JSON 错误体。/api/* 永远不会被 SPA 页面掩盖。
 */
export function registerNotFoundHandler(
  app: FastifyInstance,
  fallback?: NotFoundFallback,
): void {
  app.setNotFoundHandler(async (request, reply) => {
    if (fallback && (await fallback(request, reply))) return;
    const path = request.url.split('?')[0] ?? request.url;
    await reply
      .status(404)
      .send(
        buildErrorBody(
          'NOT_FOUND',
          `路由不存在: ${request.method} ${path}`,
          undefined,
          false,
        ),
      );
  });
}
