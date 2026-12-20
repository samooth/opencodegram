import { describe, expect, test } from "bun:test";
import { startEventLoop } from "../src/events.js";

describe("event stream reconnect", () => {
  test("backs off, notifies the admin once and reports recovery", async () => {
    const notices: string[] = [];
    const metrics: string[] = [];
    let calls = 0;
    const oc = {
      events: async function* () {
        calls++;
        if (calls < 5) throw new Error("opencode down");
        yield { type: "test.ping", data: {} };
        // Hold the stream open so the loop does not fail again mid-test.
        await new Promise(() => {});
      },
    };
    const deps = {
      tg: {
        sendRichMessage: async (_chatId: number, html: string) => { notices.push(html); return { message_id: 1 }; },
      },
      oc,
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      settings: { get: () => ({ locale: "es" }) },
      metrics: { inc: (name: string) => metrics.push(name) },
      store: {},
    } as never;
    const controller = new AbortController();
    startEventLoop(deps, { retryBaseMs: 1, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 60));
    controller.abort();

    expect(notices.length).toBe(2);
    expect(notices[0]).toContain("OpenCode");
    expect(notices[1]).toContain("OpenCode");
    expect(metrics).toContain("opencode_stream_disconnects");
    expect(metrics).toContain("opencode_stream_reconnects");
  });
});
