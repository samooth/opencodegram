import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dispatchPolledUpdate, drainPolledUpdates, processUpdate, requestStopPolling, startPolling } from "../src/updates.js";
import { flushJsonMirrors } from "../src/db.js";
import { SessionStore } from "../src/store.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-updates-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("processUpdate", () => {
  test("does not throw on an update with no message", async () => {
    const store = new SessionStore(join(root, "data"));
    const deps = {
      config: {},
      tg: { setMessageReaction: async () => {}, sendChatAction: async () => {}, sendRichMessage: async () => ({ message_id: 1 }) },
      oc: { interrupt: async () => {} },
      store,
      me: { id: 1, username: "bot" },
      sessions: { restoreActiveSession: async () => undefined, ensureActiveSession: async () => undefined, activateSession: async () => undefined, createNewSession: async () => undefined },
      status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
      metrics: { inc: () => {}, recordError: () => {} },
      audit: () => {},
      settings: { get: () => ({}) },
      panels: {},
      files: {},
      pendingPermissions: new Map(),
      pendingForms: new Map(),
      pendingFormsById: new Map(),
      awaitingReason: new Map(),
      messageToSession: store.messageToSession,
      modelListByChat: new Map(),
      pendingModelByChat: new Map(),
      pendingEdits: new Map(),
    } as any;
    await processUpdate(deps, { update_id: 1 } as any);
    expect(true).toBe(true);
  });

  test("a slow callback never blocks the polling loop", async () => {
    const store = new SessionStore(join(root, "data"));
    const deps = {
      config: {},
      store,
      tg: { answerCallbackQuery: async () => {} },
      files: { handleCallback: () => new Promise<void>(() => {}) },
    } as any;
    const update = {
      update_id: 2,
      callback_query: {
        id: "cb1",
        from: { id: 1 },
        message: { chat: { id: 7 }, message_id: 9 },
        data: "read:ses_x",
      },
    } as any;
    // Callback updates are handed off, never awaited by the poller.
    expect(dispatchPolledUpdate(deps, update)).toBeUndefined();
  });
});

describe("polling offset persistence", () => {
  test("an older update settling last never moves the persisted offset backwards", async () => {
    const store = new SessionStore(join(root, "data"));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let polls = 0;
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1, ALLOWED_TELEGRAM_USER_IDS: "1" },
      store,
      me: { id: 42, username: "bot" },
      metrics: { inc: () => {}, recordError: () => {} },
      settings: { get: () => ({}) },
      oc: {},
      sessions: { createNewSession: async () => undefined },
      panels: { showModels: async () => {}, sendPanel: async () => {}, providerListByChat: new Map(), selectedProviderByChat: new Map() },
      tg: {
        getUpdates: async () => {
          polls++;
          if (polls === 1) {
            // Same batch: the slow chat (update 1) settles after the fast one.
            return [
              { update_id: 1, callback_query: { id: "cb-slow", from: { id: 1 }, message: { chat: { id: 111 }, message_id: 1 }, data: "slow" } },
              { update_id: 2, callback_query: { id: "cb-fast", from: { id: 1 }, message: { chat: { id: 222 }, message_id: 2 }, data: "fast" } },
            ];
          }
          // Yield to the event loop: an instantly-resolved poll would spin on
          // microtasks and starve the timers this test waits on.
          await new Promise((resolve) => setTimeout(resolve, 10));
          return [];
        },
        answerCallbackQuery: async () => {},
      },
      files: {
        handleCallback: async (cq: { data?: string }) => {
          if (cq.data === "slow") await slowGate;
          return true;
        },
      },
      permissions: { isAdmin: () => true, canPrompt: () => true, isReadOnly: () => false, claimPendingUser: () => {}, rememberUser: () => {} },
      pendingPermissions: new Map(),
      pendingForms: new Map(),
      pendingFormsById: new Map(),
      awaitingReason: new Map(),
      messageToSession: store.messageToSession,
      modelListByChat: new Map(),
      pendingModelByChat: new Map(),
      pendingEdits: new Map(),
    } as any;

    const offsetFile = join(store.dataDir, "telegram_offset.json");
    const savedOffset = (): number => {
      try { return Number(JSON.parse(readFileSync(offsetFile, "utf8")).offset); } catch { return -1; }
    };

    const polling = startPolling(deps);
    // The loop waits 3 s before the first getUpdates (stale-connection guard).
    for (let i = 0; i < 300 && polls === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(polls).toBeGreaterThan(0);
    // The fast chat settles first and persists offset 3. The JSON mirror is
    // written with a short delay, so force it to disk while waiting (under
    // load the timer alone could exceed a tight wait and flake).
    for (let i = 0; i < 500; i++) {
      flushJsonMirrors();
      if (savedOffset() === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(savedOffset()).toBe(3);
    // The older update (offset 2) settles afterwards: it must not regress.
    releaseSlow();
    await drainPolledUpdates();
    requestStopPolling();
    await polling;
    expect(savedOffset()).toBe(3);
  }, 20000);
});
