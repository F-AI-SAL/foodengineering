export interface JobInput {
  type: string;
  payload: Record<string, unknown>;
  queue?: string;
  /** Enqueueing the same key twice is a no-op, which makes the producer (e.g. an outbox relay) safely retryable. */
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export interface ClaimedJob {
  id: string;
  queue: string;
  type: string;
  payload: Record<string, any>;
  /** Counts this run: 1 on the first execution. */
  attempts: number;
  maxAttempts: number;
}

export interface JobHandlerOptions {
  /** Replace the stored payload with `{}` once the job succeeds (bodies may carry links or personal data). */
  scrubOnSuccess?: boolean;
}

export type JobHandler = (job: ClaimedJob) => Promise<void>;

/** Throw from a handler to retry later WITHOUT consuming an attempt (e.g. a kill switch is off). */
export class DeferJob extends Error {
  constructor(readonly delayMs: number, reason = "deferred") {
    super(reason);
    this.name = "DeferJob";
  }
}

/** Throw from a handler when retrying cannot help (invalid payload): the job goes straight to `dead`. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}
