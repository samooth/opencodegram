import type { Config } from "./config.js";

/**
 * State for automatic retries after a rate-limit failure.
 *
 * A retry is only allowed for a prompt that this process actually sent
 * (`notePromptSent`). This prevents replaying prompts restored from disk after
 * a restart, which used to resend old user messages.
 *
 * Every prompt gets at most `AUTO_RETRY_MAX_ATTEMPTS` retries and a retry is
 * abandoned once the prompt is older than `AUTO_RETRY_MAX_AGE_MS`.
 */
export type RetryState = {
  prompt: string;
  attempts: number;
  lastActivityAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** True while a retry prompt has been dispatched and its outcome is unknown. */
  dispatched: boolean;
};

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_AGE_MS = 30 * 60_000;

const states = new Map<string, RetryState>();

/** Record that this process sent `prompt`; resets any previous retry. */
export function notePromptSent(sessionId: string, prompt: string): void {
  const previous = states.get(sessionId);
  if (previous?.timer) clearTimeout(previous.timer);
  states.set(sessionId, {
    prompt,
    attempts: 0,
    lastActivityAt: Date.now(),
    dispatched: false,
  });
}

/** Keep the tracked prompt in sync with the latest prompt sent for a session. */
export function updateRetryPrompt(sessionId: string, prompt: string): void {
  // Only sync an existing tracked prompt; never create state for a prompt that
  // this process did not send (e.g. restored from disk), so stale prompts are
  // still never retried.
  const state = states.get(sessionId);
  if (state) {
    state.prompt = prompt;
    state.lastActivityAt = Date.now();
  }
}

/** The turn produced a final answer: stop tracking retries for it. */
export function noteTurnCompleted(sessionId: string): void {
  const state = states.get(sessionId);
  if (state?.timer) clearTimeout(state.timer);
  states.delete(sessionId);
}

/** Cancel a scheduled retry (new prompt, stop, delete, ...). */
export function cancelAutoRetry(sessionId: string): void {
  noteTurnCompleted(sessionId);
}

export function isAutoRetryScheduled(sessionId: string): boolean {
  return states.get(sessionId)?.timer !== undefined;
}

export type RetryDecision =
  | { action: "none" }
  | { action: "wait" }
  | { action: "retry"; attempt: number; delay: number; maxAttempts: number }
  | { action: "exhausted"; attempts: number; maxAttempts: number };

export type FailureKind = "rate-limit" | "quota" | "provider" | "network" | "permanent" | "unknown";

export type FailureInfo = {
  kind: FailureKind;
  retryable: boolean;
  /** Short Spanish label for the error card. */
  label: string;
  /** One-line actionable hint shown under the error. */
  hint: string;
  /** OpenCode already announced its own retry/backoff. */
  ocAlreadyRetrying: boolean;
};

/**
 * Classify an execution failure. Rate limits, transient provider errors and
 * network hiccups are retryable; auth/model/context errors are deterministic
 * and must not be replayed. Unknown errors stay non-retryable on purpose:
 * retrying a broken prompt only multiplies the damage.
 */
export function classifyFailure(message: string): FailureInfo {
  const msg = message ?? "";
  const ocAlreadyRetrying = /retr(y|ying)|backoff|will retry|retrying in/i.test(msg);
  const permanent = /invalid api key|unauthori[sz]ed|forbidden|401|403|404|not found|does not exist|context (length|window)|maximum context|token limit|invalid request|bad request|\b400\b/i.test(msg);
  // Provider credits / billing quota (e.g. OpenRouter 402 "requires more
  // credits"): retrying with the SAME model is useless — the user must switch
  // model or top up. Keep it non-retryable but give an actionable hint.
  const quota = /more credits|insufficient (credit|fund|balance)|out of credit|billing|quota|\b402\b|upgrade to a paid|free tier|credit limit|no credits|requires credits/i.test(msg);
  const rateLimit = /rate[\s-]?limit|too many requests|\b429\b|usage limit|limit (exceeded|reached)|free tier|too many/i.test(msg);
  const network = /econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|network error|connection (reset|refused|closed)/i.test(msg);
  const provider = /provider returned error|provider error|overloaded|internal server error|bad gateway|service unavailable|gateway timeout|upstream|temporarily unavailable|try again later|server error|\b50[0234]\b/i.test(msg);
  if (quota) {
    return {
      kind: "quota",
      retryable: false,
      label: "💳 Créditos del proveedor agotados",
      hint: "El modelo actual necesita créditos. Cambia a un modelo gratuito o recarga la cuenta del proveedor.",
      ocAlreadyRetrying,
    };
  }
  if (rateLimit) {
    return {
      kind: "rate-limit",
      retryable: true,
      label: "⏳ Límite o cuota del proveedor",
      hint: "El modelo está saturado o alcanzaste la cuota. Reintento con espera; si persiste, cambia de modelo.",
      ocAlreadyRetrying,
    };
  }
  if (permanent) {
    return {
      kind: "permanent",
      retryable: false,
      label: "⛔ Error no recuperable",
      hint: "Revisa el modelo, la clave del proveedor o el contexto de la sesión antes de reintentar.",
      ocAlreadyRetrying,
    };
  }
  if (network) {
    return {
      kind: "network",
      retryable: true,
      label: "🌐 Error de red",
      hint: "No se pudo contactar con el proveedor. Reintento automáticamente.",
      ocAlreadyRetrying,
    };
  }
  if (provider) {
    return {
      kind: "provider",
      retryable: true,
      label: "🔌 Error temporal del proveedor",
      hint: "El proveedor devolvió un error transitorio. Reintento con espera; si persiste, cambia de modelo.",
      ocAlreadyRetrying,
    };
  }
  return {
    kind: "unknown",
    retryable: false,
    label: "❌ Error del turno",
    hint: "El turno no se pudo completar. Revisa el detalle o reintenta manualmente.",
    ocAlreadyRetrying,
  };
}

/** The provider told us when its rate limit resets. */
export type ResetHint = { delayMs: number; at: number };

const UNIT_MS: Record<string, number> = {
  ms: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

/** Sum every "<n> <unit>" in a text ("2m 30s" → 150000); undefined if none. */
function durationMs(text: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)\s*(ms|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|s|m|h|d)\b/gi;
  let total = 0;
  let found = false;
  for (const m of text.matchAll(re)) {
    const unit = UNIT_MS[m[2].toLowerCase()];
    if (!unit) continue;
    total += Number(m[1]) * unit;
    found = true;
  }
  return found ? total : undefined;
}

/**
 * When a provider rate limit resets, from its error message. Understands an
 * ISO instant ("resets at 2026-12-17T12:30:00Z"), a local clock time ("reset
 * at 13:15"), relative durations ("try again in 2m 30s") and a bare
 * "retry after 45" (HTTP Retry-After is seconds).
 */
export function parseResetHint(message: string, now = Date.now()): ResetHint | undefined {
  const msg = message ?? "";
  const iso = msg.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (iso) {
    const at = Date.parse(iso[1]);
    if (Number.isFinite(at)) return { at, delayMs: Math.max(0, at - now) };
  }
  const clock = msg.match(/\bresets?\s+at\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/i);
  if (clock) {
    let hour = Number(clock[1]);
    const meridiem = (clock[4] ?? "").toLowerCase().replace(/\./g, "");
    if (meridiem) hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
    const d = new Date(now);
    d.setHours(hour, Number(clock[2]), Number(clock[3] ?? 0), 0);
    let at = d.getTime();
    if (at <= now) at += 86_400_000; // already past today: tomorrow
    return { at, delayMs: at - now };
  }
  // Relative durations only when a rate-limit word introduces them.
  const durationRe = /(\d+(?:\.\d+)?\s*(?:ms|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|s|m|h|d)\b(?:\s*\d+(?:\.\d+)?\s*(?:ms|secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|s|m|h|d)\b)*)/gi;
  for (const m of msg.matchAll(durationRe)) {
    const before = msg.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (!/(retry|reset|again|wait|available|limit|quota)/i.test(before)) continue;
    const ms = durationMs(m[1]);
    if (ms !== undefined) return { at: now + ms, delayMs: ms };
  }
  const bare = msg.match(/retry[\s-]*after[:\s]+(\d+)(?![\d.]*\s*(?:ms|s|m|h|d)\b)/i);
  if (bare) {
    const ms = Number(bare[1]) * 1000;
    return { at: now + ms, delayMs: ms };
  }
  return undefined;
}

/**
 * Decide what to do after a rate-limit failure.
 *
 * `none` also covers stale or unknown prompts (for example, prompts restored
 * from disk after a restart), which must never be retried.
 */
export function decideRetry(sessionId: string, prompt: string, config?: Config, resetDelayMs?: number): RetryDecision {
  const state = states.get(sessionId);
  if (!state || state.prompt !== prompt) return { action: "none" };

  const maxAge = config?.AUTO_RETRY_MAX_AGE_MS ?? DEFAULT_MAX_AGE_MS;
  if (Date.now() - state.lastActivityAt > maxAge) {
    cancelAutoRetry(sessionId);
    return { action: "none" };
  }

  const maxAttempts = config?.AUTO_RETRY_MAX_ATTEMPTS ?? DEFAULT_MAX_ATTEMPTS;

  // A retry is already waiting for its backoff window: ignore duplicate
  // failure events for the same turn instead of stacking timers.
  if (state.timer) return { action: "wait" };

  // The dispatched retry prompt failed; the next attempt is allowed.
  if (state.dispatched) state.dispatched = false;

  if (state.attempts >= maxAttempts) {
    return { action: "exhausted", attempts: state.attempts, maxAttempts };
  }

  const base = config?.RETRY_BACKOFF_BASE_MS ?? 60_000;
  const max = config?.RETRY_BACKOFF_MAX_MS ?? 900_000;
  const factor = config?.RETRY_BACKOFF_FACTOR ?? 2;
  const attempt = state.attempts + 1;
  // The provider's reset time is a floor: retrying earlier only burns attempts.
  const backoff = Math.min(base * Math.pow(factor, state.attempts), max);
  const delay = Math.min(Math.max(backoff, resetDelayMs ?? 0), max);

  state.attempts = attempt;
  state.lastActivityAt = Date.now();

  return { action: "retry", attempt, delay, maxAttempts };
}

/**
 * Schedule `run` after `delay`. The runner should only dispatch the prompt
 * (not await the whole turn); completion is detected by `noteTurnCompleted`.
 */
export function dispatchRetry(sessionId: string, delay: number, run: () => Promise<void>): void {
  const state = states.get(sessionId);
  if (!state) return;
  state.timer = setTimeout(async () => {
    state.timer = undefined;
    state.dispatched = true;
    state.lastActivityAt = Date.now();
    try {
      await run();
    } catch (err) {
      state.dispatched = false;
      console.error("[autoretry] prompt dispatch failed", sessionId, err);
    }
  }, delay);
}

/** Test helper: forget all retry state. */
export function resetAutoRetryForTests(): void {
  for (const state of states.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  states.clear();
}
