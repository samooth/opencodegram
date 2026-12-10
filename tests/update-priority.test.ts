import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dispatchPolledUpdate, processUpdate } from "../src/updates.js";
import { SessionStore } from "../src/store.js";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import { CALLBACK_ACK_WATCHDOG_MS } from "../src/constants.js";

const TEST_ROOT = "/tmp/opencode";
let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-priority-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const hang = <T>(): Promise<T> => new Promise<T>(() => {});

function makeDeps(overrides: Record<string, unknown> = {}) {
  const store = new SessionStore(join(root, "data"));
  const acks: string[] = [];
  return {
    acks,
    deps: {
      config: { ADMIN_TELEGRAM_USER_ID: 1, OPENCODE_DIRECTORY: root },
      store,
      tg: {
        answerCallbackQuery: async (id: string) => { acks.push(id); return true; },
        sendRichMessage: async () => ({ message_id: 1 }),
        sendChatAction: async () => true,
        setMessageReaction: async () => true,
        editRichMessage: async () => ({ message_id: 1 }),
      },
      oc: {},
      me: { id: 999, username: "bot" },
      sessions: {
        restoreActiveSession: () => hang(),
        ensureActiveSession: () => hang(),
        activateSession: async () => undefined,
        createNewSession: async () => undefined,
      },
      status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
      settings: { get: () => ({ ...DEFAULT_SETTINGS }) },
      metrics: { inc: () => {}, recordError: () => {} },
      audit: () => {},
      panels: {},
      files: { handleCallback: async () => true },
      pendingPermissions: new Map(),
      pendingForms: new Map(),
      pendingFormsById: new Map(),
      awaitingReason: new Map(),
      messageToSession: store.messageToSession,
      modelListByChat: new Map(),
      pendingModelByChat: new Map(),
      pendingEdits: new Map(),
      ...overrides,
    } as any,
  };
}

const messageUpdate = (chatId: number) => ({ update_id: 1, message: { message_id: 1, chat: { id: chatId, type: "private" }, from: { id: 1 }, text: "hola", date: 0 } }) as any;
const callbackUpdate = (chatId: number, id = "cb1") => ({ update_id: 2, callback_query: { id, from: { id: 1 }, message: { message_id: 9, chat: { id: chatId } }, data: "read:ses_x" } }) as any;

describe("callback priority", () => {
  test("a callback is not stuck behind a slow message on the same route", async () => {
    let callbackRan = false;
    const { deps } = makeDeps({ files: { handleCallback: async () => { callbackRan = true; return true; } } });

    // The message handler hangs on its first session lookup.
    dispatchPolledUpdate(deps, messageUpdate(41));
    dispatchPolledUpdate(deps, callbackUpdate(41));
    await new Promise((r) => setTimeout(r, 50));

    expect(callbackRan).toBe(true);
  });

  test("a callback that takes too long still gets answered once", async () => {
    const { deps, acks } = makeDeps({ files: { handleCallback: () => hang() } });

    await Promise.race([
      processUpdate(deps, callbackUpdate(42, "cb-slow")),
      new Promise((r) => setTimeout(r, CALLBACK_ACK_WATCHDOG_MS + 300)),
    ]);

    expect(acks).toContain("cb-slow");
  });
});
