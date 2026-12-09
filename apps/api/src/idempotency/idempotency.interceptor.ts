import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import type { Request, Response } from "express";
import { Observable, from, of, throwError } from "rxjs";
import { catchError, mergeMap } from "rxjs/operators";
import { IDEMPOTENT_OPTIONS, IdempotentOptions } from "./idempotent.options";
import { IdempotencyService, RequestInProgressException, hashRequest } from "./idempotency.service";

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly disabled: boolean;

  constructor(
    private readonly service: IdempotencyService,
    private readonly reflector: Reflector,
    config: ConfigService
  ) {
    // Kill switch: IDEMPOTENCY_ENABLED=false makes the header ignored (the Order unique key remains as a backstop).
    this.disabled = config.get<string>("IDEMPOTENCY_ENABLED") === "false";
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") {
      return next.handle();
    }
    const options = this.reflector.get<IdempotentOptions>(IDEMPOTENT_OPTIONS, context.getHandler()) ?? {};
    const req = context.switchToHttp().getRequest<Request & { user?: { sub?: string } }>();
    const res = context.switchToHttp().getResponse<Response>();
    const header = req.headers["idempotency-key"];

    if (this.disabled || header === undefined) {
      if (options.required && !this.disabled) {
        throw new BadRequestException("Idempotency-Key header is required.");
      }
      return next.handle();
    }
    if (typeof header !== "string" || !KEY_PATTERN.test(header)) {
      throw new BadRequestException("Idempotency-Key must be 16-128 characters of letters, digits, '-' or '_' (a UUID is recommended).");
    }

    const scope = req.user?.sub ? `user:${req.user.sub}` : `ip:${req.ip}`;
    const path = (req.originalUrl ?? req.url).split("?")[0];
    const requestHash = hashRequest(req.method, path, req.body);

    return from(this.service.begin(scope, header, req.method, path, requestHash)).pipe(
      mergeMap((begin) => {
        if (begin.kind === "replay") {
          res.status(begin.status);
          res.setHeader("Idempotent-Replayed", "true");
          return of(begin.body);
        }
        return next.handle().pipe(
          // Only a failed handler releases the key. A failure to *record* success must not allow a second execution.
          catchError((error) => from(this.service.release(scope, header)).pipe(mergeMap(() => throwError(() => error)))),
          mergeMap((body) => from(this.service.complete(scope, header, res.statusCode, body).then(() => body)))
        );
      }),
      catchError((error) => {
        if (error instanceof RequestInProgressException) {
          res.setHeader("Retry-After", String(error.retryAfterSeconds));
        }
        return throwError(() => error);
      })
    );
  }
}
