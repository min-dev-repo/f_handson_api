import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as retryModule from "./retry.js";
import { HttpError, NetworkError, retry, type RetryOptions } from "./retry.js";

const MAX_ATTEMPTS = 100;
const DEFAULT_MAX_DELAY_MS = 30_000;

type Step<T> = { error: unknown } | { value: T };

/** fn that follows a script of outcomes and records the fake-clock time of each call. */
function scripted<T = string>(...steps: Step<T>[]) {
  const calls: number[] = [];
  const fn = vi.fn(async (): Promise<T> => {
    calls.push(Date.now());
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error("scripted() needs at least one step");
    if ("error" in step) throw step.error;
    return step.value;
  });
  const delays = () => calls.slice(1).map((t, i) => t - (calls[i] ?? 0));
  return { fn, calls, delays };
}

const fail = (error: unknown): Step<never> => ({ error });
const ok = <T>(value: T): Step<T> => ({ value });
const http = (status: number, retryAfterMs?: number) =>
  new HttpError(`HTTP ${status}`, status, retryAfterMs);

/** Run all timers and resolve with the rejection reason; fails if the promise resolves. */
async function runToError(p: Promise<unknown>): Promise<unknown> {
  const caught = p.then(
    (v) => {
      throw new Error(`expected rejection, got ${String(v)}`);
    },
    (e: unknown) => e,
  );
  await vi.runAllTimersAsync();
  return caught;
}

/** Run all timers and resolve with the value; rethrows a rejection. */
async function runToValue<T>(p: Promise<T>): Promise<T> {
  const settled = p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.runAllTimersAsync();
  const r = await settled;
  if (!r.ok) throw r.error;
  return r.value;
}

function expectAbortError(err: unknown, cause?: unknown) {
  expect(err).toBeInstanceOf(DOMException);
  expect((err as DOMException).name).toBe("AbortError");
  if (arguments.length > 1) expect((err as Error).cause).toBe(cause);
}

const listenerCount = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

/** Spies on AbortSignal.any; returns the total abort listeners on the signals retry() derived. */
function watchDerivedListeners() {
  const spy = vi.spyOn(AbortSignal, "any");
  return () =>
    spy.mock.results.reduce((n, r) => n + (r.type === "return" ? listenerCount(r.value) : 0), 0);
}

/** Records how a promise settles without awaiting it. */
function track<T>(p: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  p.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const base: RetryOptions = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.5 };

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  const pendingTimers = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(pendingTimers, "timers leaked").toBe(0);
});

describe("error classes", () => {
  it("HttpError exposes name, status, and retryAfterMs", () => {
    const err = new HttpError("busy", 503, 1200);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("HttpError");
    expect(err.message).toBe("busy");
    expect(err.status).toBe(503);
    expect(err.retryAfterMs).toBe(1200);
    expect(new HttpError("x", 500).retryAfterMs).toBeUndefined();
  });

  it("NetworkError exposes name and preserves cause", () => {
    const cause = new Error("ECONNRESET");
    const err = new NetworkError("socket closed", { cause });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("NetworkError");
    expect(err.cause).toBe(cause);
  });

  it("exports only the public API", () => {
    expect(Object.keys(retryModule).sort()).toEqual(["HttpError", "NetworkError", "retry"]);
  });
});

describe("input validation (fail-closed)", () => {
  const invalid: [string, Record<string, unknown>, ErrorConstructor | RangeErrorConstructor | TypeErrorConstructor][] = [
    ["maxAttempts = 0", { maxAttempts: 0 }, RangeError],
    ["maxAttempts = -1", { maxAttempts: -1 }, RangeError],
    ["maxAttempts = 2.5", { maxAttempts: 2.5 }, RangeError],
    ["maxAttempts = NaN", { maxAttempts: NaN }, RangeError],
    ["maxAttempts = Infinity", { maxAttempts: Infinity }, RangeError],
    ["maxAttempts = MAX_ATTEMPTS + 1", { maxAttempts: 101 }, RangeError],
    ["maxAttempts = '3'", { maxAttempts: "3" }, TypeError],
    ["maxAttempts missing", { maxAttempts: undefined }, TypeError],
    ["baseDelayMs = -1", { baseDelayMs: -1 }, RangeError],
    ["baseDelayMs = NaN", { baseDelayMs: NaN }, RangeError],
    ["baseDelayMs = Infinity", { baseDelayMs: Infinity }, RangeError],
    ["baseDelayMs = '100'", { baseDelayMs: "100" }, TypeError],
    ["baseDelayMs missing", { baseDelayMs: undefined }, TypeError],
    ["maxDelayMs = -1", { maxDelayMs: -1 }, RangeError],
    ["maxDelayMs = NaN", { maxDelayMs: NaN }, RangeError],
    ["maxDelayMs = Infinity", { maxDelayMs: Infinity }, RangeError],
    ["maxDelayMs = MAX_TIMER_DELAY_MS + 1", { maxDelayMs: 2_147_483_648 }, RangeError],
    ["maxDelayMs = '1000'", { maxDelayMs: "1000" }, TypeError],
    ["maxDelayMs = null", { maxDelayMs: null }, TypeError],
    ["baseDelayMs > maxDelayMs", { baseDelayMs: 1001, maxDelayMs: 1000 }, RangeError],
    ["baseDelayMs > default maxDelayMs", { baseDelayMs: 30_001, maxDelayMs: undefined }, RangeError],
    ["signal = {}", { signal: {} }, TypeError],
    ["signal = null", { signal: null }, TypeError],
    ["signal = 'abort'", { signal: "abort" }, TypeError],
    ["random = 0.5", { random: 0.5 }, TypeError],
    ["random = null", { random: null }, TypeError],
  ];

  it.each(invalid)("rejects %s without calling fn", async (_label, override, ErrorClass) => {
    const { fn } = scripted(ok("v"));
    const options = { ...base, ...override } as unknown as RetryOptions;
    const err = await runToError(retry(fn, options));
    expect(err).toBeInstanceOf(ErrorClass);
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 42],
    ["a string", "opts"],
  ])("rejects options = %s with TypeError", async (_label, options) => {
    const { fn } = scripted(ok("v"));
    const err = await runToError(retry(fn, options as unknown as RetryOptions));
    expect(err).toBeInstanceOf(TypeError);
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ["null", null],
    ["a promise", Promise.resolve(1)],
    ["a string", "fn"],
  ])("rejects fn = %s with TypeError", async (_label, fn) => {
    const err = await runToError(retry(fn as unknown as () => Promise<unknown>, base));
    expect(err).toBeInstanceOf(TypeError);
  });

  it("validates options even when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fn } = scripted(ok("v"));
    const options = { ...base, maxAttempts: 0, signal: controller.signal };
    const err = await runToError(retry(fn, options));
    expect(err).toBeInstanceOf(RangeError);
  });

  it.each([
    ["maxAttempts = 1", { maxAttempts: 1 }],
    ["maxAttempts = MAX_ATTEMPTS", { maxAttempts: 100 }],
    ["baseDelayMs = 0", { baseDelayMs: 0 }],
    ["baseDelayMs = maxDelayMs", { baseDelayMs: 1000, maxDelayMs: 1000 }],
    ["maxDelayMs = 0 with baseDelayMs = 0", { baseDelayMs: 0, maxDelayMs: 0 }],
    ["maxDelayMs = MAX_TIMER_DELAY_MS", { maxDelayMs: 2_147_483_647 }],
    ["maxDelayMs = undefined", { maxDelayMs: undefined }],
    ["random omitted", { random: undefined }],
    ["signal = undefined", { signal: undefined }],
  ])("accepts boundary value %s", async (_label, override) => {
    const { fn } = scripted(ok("v"));
    const options = { ...base, ...override } as unknown as RetryOptions;
    await expect(runToValue(retry(fn, options))).resolves.toBe("v");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-number from random with RangeError and stops retrying", async () => {
    const { fn } = scripted(fail(http(503)));
    const random = (() => "0.5") as unknown as () => number;
    const err = await runToError(retry(fn, { ...base, random }));
    expect(err).toBeInstanceOf(RangeError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("handles a rejected promise from an async random() and rejects with RangeError", async () => {
    let handled: unknown;
    const random = (() => {
      const result = Promise.reject(new Error("rng failed"));
      handled = vi.spyOn(result, "then");
      return result;
    }) as unknown as () => number;
    const { fn } = scripted(fail(http(503)));
    const err = await runToError(retry(fn, { ...base, random }));
    expect(err).toBeInstanceOf(RangeError);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(handled).toHaveBeenCalled();
  });

  it.each([
    ["1", 1],
    ["-0.1", -0.1],
    ["1.5", 1.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
  ])("rejects random() = %s with RangeError and stops retrying", async (_label, value) => {
    const { fn } = scripted(fail(http(503)));
    const err = await runToError(retry(fn, { ...base, random: () => value }));
    expect(err).toBeInstanceOf(RangeError);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("retry classification", () => {
  it.each([400, 401, 403, 404, 409, 422, 428, 430, 499])(
    "fails fast on HTTP %i with no delay",
    async (status) => {
      const err = http(status);
      const { fn } = scripted(fail(err), ok("v"));
      const p = retry(fn, base);
      const caught = p.catch((e: unknown) => e);
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      expect(await caught).toBe(err);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(Date.now()).toBe(0);
    },
  );

  it.each([429, 500, 502, 503, 504, 599])("retries HTTP %i", async (status) => {
    const { fn } = scripted(fail(http(status)), ok("v"));
    await expect(runToValue(retry(fn, base))).resolves.toBe("v");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["1xx", 100],
    ["2xx", 200],
    ["3xx", 302],
    ["600", 600],
    ["negative", -500],
    ["fractional 5xx", 503.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
  ])("does not retry HttpError with %s status", async (_label, status) => {
    const err = http(status);
    const { fn } = scripted(fail(err), ok("v"));
    expect(await runToError(retry(fn, base))).toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries NetworkError", async () => {
    const { fn } = scripted(fail(new NetworkError("reset")), ok("v"));
    await expect(runToValue(retry(fn, base))).resolves.toBe("v");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["plain Error", new Error("boom")],
    ["TypeError", new TypeError("x is not a function")],
    ["AbortError from fn", new DOMException("aborted", "AbortError")],
    ["duck-typed 503 object", Object.assign(new Error("fake"), { status: 503 })],
    ["thrown string", "oops"],
    ["thrown undefined", undefined],
    ["thrown null", null],
  ])("does not retry %s and rethrows it unchanged", async (_label, thrown) => {
    const { fn } = scripted(fail(thrown), ok("v"));
    expect(await runToError(retry(fn, base))).toBe(thrown);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("treats a synchronous throw from fn like a rejection", async () => {
    const err = http(503);
    let calls = 0;
    const fn = () => {
      calls++;
      if (calls === 1) throw err;
      return Promise.resolve("v");
    };
    await expect(runToValue(retry(fn, base))).resolves.toBe("v");
    expect(calls).toBe(2);
  });
});

describe("attempt counting", () => {
  it("returns the first success without scheduling any timer", async () => {
    const { fn } = scripted(ok("v"));
    await expect(retry(fn, base)).resolves.toBe("v");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("returns success after N - 1 retryable failures", async () => {
    const { fn } = scripted(fail(http(503)), fail(new NetworkError("x")), ok("v"));
    await expect(runToValue(retry(fn, base))).resolves.toBe("v");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("throws the last error after exhausting maxAttempts, with no wait after the final attempt", async () => {
    const errors = [http(500), http(502), http(503)];
    const { fn, calls } = scripted(...errors.map(fail));
    const err = await runToError(retry(fn, base));
    expect(err).toBe(errors[2]);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(Date.now()).toBe(calls[2]);
  });

  it("makes exactly one call when maxAttempts = 1", async () => {
    const err = http(503);
    const { fn } = scripted(fail(err));
    expect(await runToError(retry(fn, { ...base, maxAttempts: 1 }))).toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(0);
  });

  it("makes exactly MAX_ATTEMPTS calls when maxAttempts = MAX_ATTEMPTS", async () => {
    const { fn } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, maxAttempts: MAX_ATTEMPTS, random: () => 0 }));
    expect(fn).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it("does not call random after the final attempt", async () => {
    const random = vi.fn(() => 0.5);
    const { fn } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, random }));
    expect(random).toHaveBeenCalledTimes(2);
  });

  it("calls random without exposing retry's internal options as this", async () => {
    const receivers: unknown[] = [];
    const random = function (this: unknown) {
      receivers.push(this);
      if (typeof this === "object" && this !== null) Object.assign(this, { maxAttempts: 10 });
      return 0;
    };
    const { fn } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, maxAttempts: 2, random }));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(receivers).toEqual([undefined]);
  });
});

describe("exponential backoff with full jitter", () => {
  it("waits floor(random * min(maxDelayMs, baseDelayMs * 2^attempt))", async () => {
    const { fn, delays } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, maxAttempts: 6 }));
    // caps: 100, 200, 400, 800, min(1600, 1000) = 1000
    expect(delays()).toEqual([50, 100, 200, 400, 500]);
  });

  it("does not retry 1 ms before the computed delay and retries exactly at it", async () => {
    const { fn } = scripted(fail(http(503)), ok("v"));
    const p = retry(fn, base);
    await vi.advanceTimersByTimeAsync(49);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    await expect(p).resolves.toBe("v");
  });

  it("applies each random value to its own attempt's cap", async () => {
    const values = [0, 0.999999, 0.25];
    const random = vi.fn(() => values.shift() ?? 0);
    const { fn, delays } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, maxAttempts: 4, random }));
    expect(delays()).toEqual([0, 199, 100]);
    expect(random).toHaveBeenCalledTimes(3);
  });

  it("waits on a 0 ms timer when random() = 0 instead of retrying synchronously", async () => {
    const { fn } = scripted(fail(http(503)), ok("v"));
    const p = retry(fn, { ...base, random: () => 0 });
    await flushMicrotasks();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(2);
    await expect(p).resolves.toBe("v");
    expect(Date.now()).toBe(0);
  });

  it("stays strictly below the cap when random() approaches 1", async () => {
    const { fn, delays } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, maxAttempts: 6, random: () => 0.999999 }));
    expect(delays()).toEqual([99, 199, 399, 799, 999]);
  });

  it("never exceeds maxDelayMs for high attempt numbers", async () => {
    const { fn, delays } = scripted(fail(http(503)));
    const options = { maxAttempts: MAX_ATTEMPTS, baseDelayMs: 1, maxDelayMs: 1000, random: () => 0.999999 };
    await runToError(retry(fn, options));
    const d = delays();
    expect(d).toHaveLength(MAX_ATTEMPTS - 1);
    expect(d.slice(0, 11)).toEqual([0, 1, 3, 7, 15, 31, 63, 127, 255, 511, 999]);
    expect(d.slice(10).every((x) => x === 999)).toBe(true);
  });

  it("never waits when baseDelayMs = 0", async () => {
    const { fn, delays } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, baseDelayMs: 0, maxAttempts: 5, random: () => 0.999999 }));
    expect(delays()).toEqual([0, 0, 0, 0]);
  });

  it("uses DEFAULT_MAX_DELAY_MS as the cap when maxDelayMs is omitted", async () => {
    const { fn, delays } = scripted(fail(http(503)));
    const options = { maxAttempts: 3, baseDelayMs: 20_000, random: () => 0.999999 };
    await runToError(retry(fn, options));
    // caps: 20_000, min(40_000, 30_000)
    expect(delays()).toEqual([19_999, 29_999]);
  });

  it("uses Math.random when random is omitted", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const { fn, delays } = scripted(fail(http(503)));
    await runToError(retry(fn, { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 }));
    expect(delays()).toEqual([25, 50]);
  });
});

describe("Retry-After", () => {
  it("waits exactly retryAfterMs and skips jitter", async () => {
    const random = vi.fn(() => 0.5);
    const { fn } = scripted(fail(http(429, 250)), ok("v"));
    const p = retry(fn, { ...base, random });
    await vi.advanceTimersByTimeAsync(249);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    await expect(p).resolves.toBe("v");
    expect(random).not.toHaveBeenCalled();
  });

  it("clamps retryAfterMs to maxDelayMs", async () => {
    const { fn, delays } = scripted(fail(http(503, 5000)), ok("v"));
    await runToValue(retry(fn, base));
    expect(delays()).toEqual([1000]);
  });

  it("accepts retryAfterMs equal to maxDelayMs", async () => {
    const { fn, delays } = scripted(fail(http(503, 1000)), ok("v"));
    await runToValue(retry(fn, base));
    expect(delays()).toEqual([1000]);
  });

  it("clamps retryAfterMs to the default maxDelayMs", async () => {
    const { fn, delays } = scripted(fail(http(429, 10 * 60_000)), ok("v"));
    await runToValue(retry(fn, { maxAttempts: 2, baseDelayMs: 100 }));
    expect(delays()).toEqual([DEFAULT_MAX_DELAY_MS]);
  });

  it("retries immediately when retryAfterMs = 0", async () => {
    const { fn, delays } = scripted(fail(http(429, 0)), ok("v"));
    await runToValue(retry(fn, base));
    expect(delays()).toEqual([0]);
  });

  it("takes priority over backoff on later attempts too", async () => {
    const { fn, delays } = scripted(fail(http(503)), fail(http(429, 30)), fail(http(503)), ok("v"));
    await runToValue(retry(fn, { ...base, maxAttempts: 4 }));
    expect(delays()).toEqual([50, 30, 200]);
  });

  it.each([
    ["negative", -1],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["a string", "250"],
  ])("ignores %s retryAfterMs and falls back to backoff", async (_label, retryAfterMs) => {
    const err = new HttpError("busy", 503, retryAfterMs as number);
    const { fn, delays } = scripted(fail(err), ok("v"));
    await runToValue(retry(fn, base));
    expect(delays()).toEqual([50]);
  });

  it("does not make a non-retryable status retryable", async () => {
    const err = http(404, 10);
    const { fn } = scripted(fail(err), ok("v"));
    expect(await runToError(retry(fn, base))).toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("honours retryAfterMs on a NetworkError", async () => {
    const err = Object.assign(new NetworkError("reset"), { retryAfterMs: 70 });
    const { fn, delays } = scripted(fail(err), ok("v"));
    await runToValue(retry(fn, base));
    expect(delays()).toEqual([70]);
  });
});

describe("cancellation", () => {
  it("rejects with AbortError without calling fn when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fn } = scripted(ok("v"));
    const err = await runToError(retry(fn, { ...base, signal: controller.signal }));
    expectAbortError(err, controller.signal.reason);
    expect(fn).not.toHaveBeenCalled();
    expect(listenerCount(controller.signal)).toBe(0);
  });

  it("rejects immediately when aborted during a wait and clears the timer", async () => {
    const listening = watchDerivedListeners();
    const controller = new AbortController();
    const { fn } = scripted(fail(http(503)), ok("v"));
    const p = retry(fn, { ...base, signal: controller.signal });
    const caught = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(vi.getTimerCount()).toBe(1);
    expect(listening()).toBe(1);
    expect(listenerCount(controller.signal)).toBe(0);

    controller.abort();
    const err = await caught;

    expectAbortError(err, controller.signal.reason);
    expect(Date.now()).toBe(10);
    expect(vi.getTimerCount()).toBe(0);
    expect(listening()).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("aborts 1 ms before the retry would fire", async () => {
    const controller = new AbortController();
    const { fn } = scripted(fail(http(503)), ok("v"));
    const caught = retry(fn, { ...base, signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(49);
    controller.abort();
    expectAbortError(await caught);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("aborts during a Retry-After wait", async () => {
    const controller = new AbortController();
    const { fn } = scripted(fail(http(429, 800)), ok("v"));
    const caught = retry(fn, { ...base, signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(400);
    controller.abort();
    expectAbortError(await caught);
    expect(vi.getTimerCount()).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("uses the custom abort reason as the AbortError cause", async () => {
    const controller = new AbortController();
    const reason = new Error("user navigated away");
    const { fn } = scripted(fail(http(503)), ok("v"));
    const caught = retry(fn, { ...base, signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    expectAbortError(await caught, reason);
  });

  it("does not retry when aborted while fn is running and fn then fails", async () => {
    const controller = new AbortController();
    let rejectCall: (e: unknown) => void = () => undefined;
    const fn = vi.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectCall = reject;
        }),
    );
    const caught = retry(fn, { ...base, signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    rejectCall(http(503));
    expectAbortError(await caught, controller.signal.reason);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns AbortError rather than a non-retryable error when aborted while fn is running", async () => {
    const controller = new AbortController();
    let rejectCall: (e: unknown) => void = () => undefined;
    const fn = () =>
      new Promise<string>((_resolve, reject) => {
        rejectCall = reject;
      });
    const caught = retry(fn, { ...base, signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    rejectCall(http(404));
    expectAbortError(await caught);
  });

  it("returns the value when aborted while fn is running and fn then succeeds", async () => {
    const controller = new AbortController();
    let resolveCall: (v: string) => void = () => undefined;
    const fn = () =>
      new Promise<string>((resolve) => {
        resolveCall = resolve;
      });
    const p = retry(fn, { ...base, signal: controller.signal });
    controller.abort();
    resolveCall("v");
    await expect(p).resolves.toBe("v");
  });

  it("removes its listener after a completed wait and after success", async () => {
    const listening = watchDerivedListeners();
    const controller = new AbortController();
    const { fn } = scripted(fail(http(503)), ok("v"));
    const p = retry(fn, { ...base, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(listening()).toBe(1);
    await expect(runToValue(p)).resolves.toBe("v");
    expect(listening()).toBe(0);
    expect(listenerCount(controller.signal)).toBe(0);
  });

  it("removes its listener after exhausting attempts", async () => {
    const listening = watchDerivedListeners();
    const controller = new AbortController();
    const { fn } = scripted(fail(http(503)));
    await runToError(retry(fn, { ...base, signal: controller.signal }));
    expect(listening()).toBe(0);
    expect(listenerCount(controller.signal)).toBe(0);
  });

  it("ignores an abort that happens after retry settles", async () => {
    const controller = new AbortController();
    const { fn } = scripted(ok("v"));
    await expect(retry(fn, { ...base, signal: controller.signal })).resolves.toBe("v");
    expect(() => controller.abort()).not.toThrow();
  });

  it("keeps concurrent retries on one signal independent", async () => {
    const listening = watchDerivedListeners();
    const controller = new AbortController();
    const a = scripted(fail(http(503)), ok("a"));
    const b = scripted(fail(http(503)), ok("b"));
    const pa = retry(a.fn, { ...base, signal: controller.signal, random: () => 0.1 });
    const pb = retry(b.fn, { ...base, signal: controller.signal, random: () => 0.9 });
    const caughtB = pb.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    await expect(pa).resolves.toBe("a");
    expect(listening()).toBe(1);
    controller.abort();
    expectAbortError(await caughtB);
    expect(listening()).toBe(0);
    expect(listenerCount(controller.signal)).toBe(0);
    expect(b.fn).toHaveBeenCalledTimes(1);
  });

  it("does not start a wait when random() aborts the signal", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted from random");
    const random = () => {
      controller.abort(reason);
      return 0.5;
    };
    const { fn } = scripted(fail(http(503)), ok("v"));
    const state = track(retry(fn, { ...base, signal: controller.signal, random }));
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expectAbortError(state.error, reason);
    expect(vi.getTimerCount()).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("still cancels the wait when an earlier abort listener stops immediate propagation", async () => {
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
    const { fn } = scripted(fail(http(503)), ok("v"));
    const state = track(retry(fn, { ...base, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expectAbortError(state.error, controller.signal.reason);
    expect(Date.now()).toBe(10);
    expect(vi.getTimerCount()).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("ignores a synthetic abort event on a signal that is not aborted", async () => {
    const controller = new AbortController();
    const { fn } = scripted(fail(http(503)), ok("v"));
    const state = track(retry(fn, { ...base, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.signal.dispatchEvent(new Event("abort"));
    await flushMicrotasks();
    expect(state.settled).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(40);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(state.value).toBe("v");
  });
});
