import { afterEach, describe, expect, test } from "bun:test";
import { TelegramClient } from "../src/telegram.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

/** Record when each Telegram request actually starts. */
function stubFetch(times: number[]) {
  globalThis.fetch = (async () => {
    times.push(Date.now());
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

describe("per-chat outbound gate", () => {
  test("spaces consecutive calls to the same chat", async () => {
    const times: number[] = [];
    stubFetch(times);
    const tg = new TelegramClient("t", 30);
    await Promise.all([tg.sendRichMessage(987650001, "a"), tg.sendRichMessage(987650001, "b")]);
    expect(times.length).toBe(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(25);
  });

  test("does not serialize different chats", async () => {
    const times: number[] = [];
    stubFetch(times);
    const tg = new TelegramClient("t", 200);
    await Promise.all([tg.sendRichMessage(987650002, "a"), tg.sendRichMessage(987650003, "b")]);
    expect(times.length).toBe(2);
    expect(Math.abs(times[1] - times[0])).toBeLessThan(100);
  });
});
