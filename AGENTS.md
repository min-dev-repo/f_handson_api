# AGENTS.md

## Tech stack
- TypeScript 6 (ESM, `"type": "module"`), strict mode with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`
- Node.js types only; there is no build output (`noEmit`)
- Vitest 5 for tests (`src/**/*.test.ts`)
- ESLint 10 with `typescript-eslint` strict config
- Package manager: pnpm (`pnpm-lock.yaml`)

## Layout
- `src/retry/retry.ts`: `retry(fn, options)` and `HttpError`
- Tests live next to the source as `*.test.ts`
- `README.md`: task requirements (Korean). It is the source of truth for retry behavior.

## Verification (all must pass before you report done)
```sh
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint .
pnpm test        # vitest run
```

## Scope rules (minimal diff)
- Change only what the task requires. Do not reformat, rename, or reorganize unrelated code.
- Keep the public API (`retry`, `RetryOptions`, `HttpError`) backward compatible unless the task says otherwise.
- Do not add runtime dependencies. Ask before adding dev dependencies.
- Do not loosen `tsconfig.json` or ESLint rules to make checks pass.
- Do not edit `.github/workflows/` unless asked.

## Testing requirements
- Tests must be deterministic: use `vi.useFakeTimers()` and an injected `random` function. No real waiting.
- Cover these edge cases for retry changes:
  - Retries happen only for network errors, HTTP 429, and 5xx.
  - Other 4xx errors fail fast with no retry and no delay.
  - Success on the first attempt, success after N retries, and exhausting `maxAttempts` (the last error is thrown).
  - Backoff is `baseDelayMs * 2^attempt`, capped at `maxDelayMs`, with Full Jitter (`random() = 0` and `random()` close to 1).
  - `retryAfterMs` takes priority over backoff and is still capped at `maxDelayMs`.
  - Abort before the first call, abort during a wait (rejects with `AbortError` right away), and no pending timers after abort (`vi.getTimerCount() === 0`).
  - Boundary values: `maxAttempts` of 0 or 1, `baseDelayMs` of 0, and `maxDelayMs` left undefined.
- When you fix a bug, add a test that fails before the fix.

## Git
- Never commit or push automatically. Leave changes uncommitted for the user to review, unless the user explicitly asks you to commit or push.
