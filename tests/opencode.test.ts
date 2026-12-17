import { describe, expect, test } from "bun:test";
import { OpenCodeBridge } from "../src/opencode.js";

describe("session list cache", () => {
  test("reads every page so old repositories do not disappear", async () => {
    const calls: Array<{ limit?: number; cursor?: string }> = [];
    const pages: Record<string, Array<{ id: string }>> = {
      "": [{ id: "ses_1" }, { id: "ses_2" }],
      "page2": [{ id: "ses_3" }],
    };
    const bridge = new OpenCodeBridge("http://127.0.0.1:1");
    (bridge as any).client = {
      session: {
        list: async (args: { limit?: number; cursor?: string }) => {
          calls.push(args);
          const key = args.cursor ?? "";
          return { data: pages[key] ?? [], cursor: { next: key === "" ? "page2" : null } };
        },
      },
    };
    const list = await bridge.listSessionsCached() as Array<{ id: string }>;
    expect(list.map((s) => s.id)).toEqual(["ses_1", "ses_2", "ses_3"]);
    // The first page asks for far more than the old 100.
    expect(calls[0].limit).toBeGreaterThanOrEqual(500);
    // Stops once the server has no more pages.
    expect(calls).toHaveLength(2);
  });

  test("stops on an empty page even if the cursor keeps going", async () => {
    const bridge = new OpenCodeBridge("http://127.0.0.1:1");
    let calls = 0;
    (bridge as any).client = {
      session: { list: async () => { calls++; return calls === 1 ? { data: [{ id: "ses_1" }], cursor: { next: "x" } } : { data: [], cursor: { next: "y" } }; } },
    };
    const list = await bridge.listSessionsCached() as Array<{ id: string }>;
    expect(list.map((s) => s.id)).toEqual(["ses_1"]);
    expect(calls).toBe(2);
  });
});
