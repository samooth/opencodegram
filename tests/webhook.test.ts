import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createWebhookServer } from "../src/webhook.js";
import { drainPolledUpdates } from "../src/updates.js";
import { SessionStore } from "../src/store.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;
let server: ReturnType<typeof createWebhookServer> | undefined;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-webhook-")); });
afterEach(() => {
  server?.stop();
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

function makeDeps(answer: () => Promise<void>) {
  const store = new SessionStore(join(root, "data"));
  return {
    config: {
      WEBHOOK_PORT: 0,
      WEBHOOK_PATH: "/hook",
      WEBHOOK_SECRET: "secret",
      ADMIN_TELEGRAM_USER_ID: 1,
      ALLOWED_TELEGRAM_USER_IDS: "1",
    },
    tg: {
      answerCallbackQuery: answer,
      sendRichMessage: async () => ({ message_id: 1 }),
      editRichMessage: async () => ({ message_id: 1 }),
    },
    oc: { interrupt: async () => {}, client: { session: { list: async () => ({ data: [] }) } } },
    store,
    me: { id: 999, username: "bot" },
    sessions: { restoreActiveSession: async () => undefined, ensureActiveSession: async () => undefined, activateSession: async () => undefined, createNewSession: async () => undefined },
    status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
    panels: { sendPanel: async () => {}, showModels: async () => {}, showSessions: async () => {}, showCommands: async () => {} },
    files: { handleCallback: async () => false },
    settings: { get: () => ({}) },
    permissions: { isAdmin: () => true, canPrompt: () => true, isReadOnly: () => false, claimPendingUser: () => {}, rememberUser: () => {} },
    pendingPermissions: new Map(),
    pendingForms: new Map(),
    pendingFormsById: new Map(),
    awaitingReason: new Map(),
    pendingGroupPrompts: new Map(),
    messageToSession: store.messageToSession,
    modelListByChat: new Map(),
    pendingModelByChat: new Map(),
    pendingEdits: new Map(),
  } as any;
}

async function waitForPort(webhook: ReturnType<typeof createWebhookServer>): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const port = webhook.port();
    if (port) return port;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("webhook did not start");
}

describe("webhook dispatch", () => {
  test("sends updates through the serialized dispatcher and drains on shutdown", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const deps = makeDeps(async () => { started = true; await gate; });
    server = createWebhookServer(deps);
    const port = await waitForPort(server);

    const response = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret" },
      body: JSON.stringify({
        update_id: 1,
        callback_query: {
          id: "cb1",
          from: { id: 1, username: "admin" },
          message: { chat: { id: 123 }, message_id: 5 },
          data: "panel:bg",
        },
      }),
    });
    expect(response.status).toBe(200);
    for (let i = 0; i < 100 && !started; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toBe(true);

    let drained = false;
    const draining = drainPolledUpdates().then(() => { drained = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(drained).toBe(false);

    release();
    await draining;
    expect(drained).toBe(true);
  });

  test("a multibyte secret header is rejected with 403 instead of crashing", async () => {
    const deps = makeDeps(async () => {});
    server = createWebhookServer(deps);
    const port = await waitForPort(server);

    // Same UTF-16 length as "secret" but a different UTF-8 byte length: the
    // old comparison fed timingSafeEqual mismatched buffers and threw inside
    // the request listener.
    const response = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "ññññññ" },
      body: JSON.stringify({ update_id: 9 }),
    });

    expect(response.status).toBe(403);
  });
});
