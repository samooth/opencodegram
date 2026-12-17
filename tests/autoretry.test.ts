import { afterEach, describe, expect, test } from "bun:test";
import {
  cancelAutoRetry,
  decideRetry,
  dispatchRetry,
  isAutoRetryScheduled,
  notePromptSent,
  noteTurnCompleted,
  parseResetHint,
  resetAutoRetryForTests,
  updateRetryPrompt,
} from "../src/autoretry.js";
import type { Config } from "../src/config.js";

const cfg = (overrides: Partial<Config> = {}): Config => overrides as unknown as Config;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => resetAutoRetryForTests());

describe("auto retry", () => {
  test("does not retry prompts unknown to this process", () => {
    expect(decideRetry("ses_restart", "hola", cfg())).toEqual({ action: "none" });
  });

  test("does not retry a stale prompt for the session", () => {
    notePromptSent("ses_1", "nuevo prompt");
    expect(decideRetry("ses_1", "prompt viejo", cfg())).toEqual({ action: "none" });
  });

  test("updateRetryPrompt syncs the tracked prompt without creating state", () => {
    // No state yet: updateRetryPrompt must not create one (stale guard).
    updateRetryPrompt("ses_unknown", "cualquier cosa");
    expect(decideRetry("ses_unknown", "cualquier cosa", cfg())).toEqual({ action: "none" });
  });

  test("updateRetryPrompt makes retry use the latest prompt", () => {
    notePromptSent("ses_1", "prompt antiguo");
    updateRetryPrompt("ses_1", "prompt nuevo");
    const decision = decideRetry("ses_1", "prompt nuevo", cfg({ RETRY_BACKOFF_BASE_MS: 1000 }));
    expect(decision).toMatchObject({ action: "retry", attempt: 1 });
  });

  test("schedules the first retry with the base backoff", () => {
    notePromptSent("ses_1", "hola");
    const decision = decideRetry("ses_1", "hola", cfg({ RETRY_BACKOFF_BASE_MS: 1000 }));
    expect(decision).toEqual({ action: "retry", attempt: 1, delay: 1000, maxAttempts: 3 });
  });

  test("does not stack retries while one is waiting", async () => {
    notePromptSent("ses_1", "hola");
    expect(decideRetry("ses_1", "hola", cfg()).action).toBe("retry");
    dispatchRetry("ses_1", 60_000, async () => {});
    expect(isAutoRetryScheduled("ses_1")).toBe(true);
    expect(decideRetry("ses_1", "hola", cfg())).toEqual({ action: "wait" });
    cancelAutoRetry("ses_1");
  });

  test("gives up after the configured number of attempts", async () => {
    notePromptSent("ses_1", "hola");
    const config = cfg({ RETRY_BACKOFF_BASE_MS: 0, AUTO_RETRY_MAX_ATTEMPTS: 2 });
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(decideRetry("ses_1", "hola", config)).toMatchObject({ action: "retry", attempt });
      dispatchRetry("ses_1", 0, async () => {});
      await tick();
    }
    expect(decideRetry("ses_1", "hola", config)).toEqual({ action: "exhausted", attempts: 2, maxAttempts: 2 });
  });

  test("a completed turn clears the retry state", async () => {
    let calls = 0;
    notePromptSent("ses_1", "hola");
    expect(decideRetry("ses_1", "hola", cfg()).action).toBe("retry");
    dispatchRetry("ses_1", 10, async () => { calls++; });
    noteTurnCompleted("ses_1");
    await tick(25);
    expect(calls).toBe(0);
    expect(decideRetry("ses_1", "hola", cfg())).toEqual({ action: "none" });
  });

  test("a new prompt replaces and cancels the previous retry", async () => {
    let calls = 0;
    notePromptSent("ses_1", "hola");
    expect(decideRetry("ses_1", "hola", cfg()).action).toBe("retry");
    dispatchRetry("ses_1", 10, async () => { calls++; });
    notePromptSent("ses_1", "otra cosa");
    await tick(25);
    expect(calls).toBe(0);
    expect(decideRetry("ses_1", "otra cosa", cfg())).toMatchObject({ action: "retry", attempt: 1 });
    expect(decideRetry("ses_1", "hola", cfg())).toEqual({ action: "none" });
  });

  test("expires prompts older than the max age", async () => {
    notePromptSent("ses_1", "hola");
    await tick(10);
    const decision = decideRetry("ses_1", "hola", cfg({ AUTO_RETRY_MAX_AGE_MS: 5 }));
    expect(decision).toEqual({ action: "none" });
  });
});

describe("rate-limit reset hints", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");

  test("reads relative durations", () => {
    expect(parseResetHint("Rate limit reached. Please try again in 2m 30s.", now)?.delayMs).toBe(150_000);
    expect(parseResetHint("429 Too Many Requests: retry after 45", now)?.delayMs).toBe(45_000);
    expect(parseResetHint("quota exceeded; resets in 90 minutes", now)?.delayMs).toBe(90 * 60_000);
    expect(parseResetHint("Retry-After: 30", now)?.delayMs).toBe(30_000);
  });

  test("reads absolute reset times", () => {
    expect(parseResetHint("limit hit, resets at 2026-12-17T12:30:00Z", now)).toMatchObject({ delayMs: 30 * 60_000, at: Date.parse("2026-12-17T12:30:00Z") });
    // A local clock time later today, and one already past (tomorrow).
    const base = new Date(2026, 11, 17, 12, 0).getTime();
    expect(parseResetHint("reset at 13:15", base)?.delayMs).toBe(75 * 60_000);
    expect(parseResetHint("reset at 11:00", base)?.delayMs).toBe(23 * 60 * 60_000);
    // 12-hour clock with AM/PM, as the provider writes it.
    const evening = new Date(2026, 11, 17, 22, 0).getTime();
    expect(parseResetHint("You've used today's free messages. They reset at 11:13 PM.", evening)?.delayMs).toBe(73 * 60_000);
    expect(parseResetHint("reset at 12:05 AM", evening)?.delayMs).toBe(125 * 60_000);
  });

  test("no hint when the message carries no time", () => {
    expect(parseResetHint("rate limit exceeded", now)).toBeUndefined();
    expect(parseResetHint("", now)).toBeUndefined();
  });

  test("a reset later than the backoff wins, clamped to the max", () => {
    notePromptSent("ses_reset", "prompt");
    const first = decideRetry("ses_reset", "prompt", cfg({ RETRY_BACKOFF_BASE_MS: 1000, RETRY_BACKOFF_MAX_MS: 600_000 }), 120_000);
    expect(first).toMatchObject({ action: "retry", delay: 120_000 });
    cancelAutoRetry("ses_reset");
    notePromptSent("ses_reset", "prompt");
    const capped = decideRetry("ses_reset", "prompt", cfg({ RETRY_BACKOFF_BASE_MS: 1000, RETRY_BACKOFF_MAX_MS: 60_000 }), 3_600_000);
    expect(capped).toMatchObject({ action: "retry", delay: 60_000 });
  });
});
