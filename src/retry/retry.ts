const MAX_ATTEMPTS = 100;
const DEFAULT_MAX_DELAY_MS = 30_000;
/** Largest delay setTimeout honours; larger values fire almost immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface RetryOptions {
  /** Total number of calls to fn, including the first. Integer in [1, MAX_ATTEMPTS]. */
  maxAttempts: number;
  baseDelayMs: number;
  /** Upper bound for every wait. Defaults to DEFAULT_MAX_DELAY_MS. */
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** Source of jitter; must return a number in [0, 1). Defaults to Math.random. */
  random?: () => number;
}

export class HttpError extends Error {
  override name = "HttpError";

  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class NetworkError extends Error {
  override name = "NetworkError";
}

interface ResolvedOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  signal: AbortSignal | undefined;
  random: () => number;
}

function requireNumber(name: string, value: unknown): number {
  if (typeof value !== "number") {
    throw new TypeError(`${name} must be a number`);
  }
  return value;
}

function resolveOptions(fn: unknown, options: unknown): ResolvedOptions {
  if (typeof fn !== "function") {
    throw new TypeError("fn must be a function");
  }
  if (typeof options !== "object" || options === null) {
    throw new TypeError("options must be an object");
  }
  const raw = options as Record<keyof RetryOptions, unknown>;

  const maxAttempts = requireNumber("maxAttempts", raw.maxAttempts);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be an integer in [1, ${MAX_ATTEMPTS}]`);
  }

  const baseDelayMs = requireNumber("baseDelayMs", raw.baseDelayMs);
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError("baseDelayMs must be a finite number >= 0");
  }

  const maxDelayMs =
    raw.maxDelayMs === undefined ? DEFAULT_MAX_DELAY_MS : requireNumber("maxDelayMs", raw.maxDelayMs);
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`maxDelayMs must be a finite number in [0, ${MAX_TIMER_DELAY_MS}]`);
  }
  if (baseDelayMs > maxDelayMs) {
    throw new RangeError("baseDelayMs must not exceed maxDelayMs");
  }

  const { signal } = raw;
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError("signal must be an AbortSignal");
  }

  const random = raw.random === undefined ? Math.random : raw.random;
  if (typeof random !== "function") {
    throw new TypeError("random must be a function");
  }

  return { maxAttempts, baseDelayMs, maxDelayMs, signal, random: random as () => number };
}

function isRetryable(err: unknown): boolean {
  if (err instanceof HttpError) {
    const { status } = err;
    return Number.isInteger(status) && (status === 429 || (status >= 500 && status <= 599));
  }
  return err instanceof NetworkError;
}

function delayFor(attempt: number, err: unknown, opts: ResolvedOptions): number {
  // retryAfterMs is server-controlled, so anything that is not a finite non-negative
  // number is ignored rather than allowed to reach setTimeout.
  const retryAfterMs = (err as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, opts.maxDelayMs);
  }

  const cap = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
  // Called detached so the callback cannot reach (and mutate) the resolved options via `this`.
  const { random } = opts;
  const r: unknown = random();
  if (typeof r !== "number") {
    // An async random() may hand back a rejected promise; handle it so it cannot crash the process.
    Promise.resolve(r).catch(() => undefined);
    throw new RangeError("random() must return a number in [0, 1)");
  }
  if (!Number.isFinite(r) || r < 0 || r >= 1) {
    throw new RangeError("random() must return a number in [0, 1)");
  }
  return Math.floor(r * cap);
}

function abortError(signal: AbortSignal): DOMException {
  const err = new DOMException("The operation was aborted", "AbortError");
  // Matches native `cause`: own, writable, non-enumerable. The DOMException options form is untyped in @types/node.
  Object.defineProperty(err, "cause", { value: signal.reason, writable: true, configurable: true });
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

/**
 * Waits ms, rejecting with AbortError as soon as signal aborts. `listenOn` is a private
 * signal that follows `signal`: other listeners on the caller's signal cannot stop its
 * event, and synthetic "abort" events dispatched on the caller's signal never reach it.
 */
function sleep(ms: number, signal: AbortSignal | undefined, listenOn: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal === undefined || listenOn === undefined) {
      setTimeout(resolve, ms);
      return;
    }
    const onAbort = () => {
      if (!signal.aborted) return;
      listenOn.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      listenOn.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    listenOn.addEventListener("abort", onAbort);
  });
}

/**
 * Calls fn until it succeeds, fails with a non-retryable error, or maxAttempts is reached.
 * Retries only HttpError 429/5xx and NetworkError, waiting with capped exponential backoff
 * and full jitter, or the error's retryAfterMs when present.
 */
export async function retry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const opts = resolveOptions(fn, options);
  const { signal } = opts;
  throwIfAborted(signal);
  const listenOn = signal === undefined ? undefined : AbortSignal.any([signal]);

  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    try {
      return await fn();
    } catch (err) {
      throwIfAborted(signal);
      if (!isRetryable(err) || attempt + 1 >= opts.maxAttempts) {
        throw err;
      }
      const ms = delayFor(attempt, err, opts);
      // random() runs user code and may have aborted the signal.
      throwIfAborted(signal);
      await sleep(ms, signal, listenOn);
    }
  }
}
