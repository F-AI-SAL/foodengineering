import { SetMetadata, UseInterceptors, applyDecorators } from "@nestjs/common";
import { IdempotencyInterceptor } from "./idempotency.interceptor";
import { IDEMPOTENT_OPTIONS, IdempotentOptions } from "./idempotent.options";

/** Makes a POST handler safe to retry: same Idempotency-Key + same body returns the original response. */
export const Idempotent = (options: IdempotentOptions = {}) =>
  applyDecorators(SetMetadata(IDEMPOTENT_OPTIONS, options), UseInterceptors(IdempotencyInterceptor));
