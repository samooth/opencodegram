import { describe, expect, test } from "bun:test";
import { handleCallback } from "../src/callbacks.js";
import { handleMessage } from "../src/messages.js";
import { SessionStore } from "../src/store.js";

const root = "/tmp/opencode";

function makeDeps() {
  const store = new SessionStore(`${root}/ocg-permission-reason-${Math.random().toString(36).slice(2)}`);
  const replies: unknown[][] = [];
  const deps = {
    config: { OPENCODE_DIRECTORY: root, ADMIN_TELEGRAM_USER_ID: 1 },
    tg: {
      answerCallbackQuery: async () => {},
      sendRichMessage: async () => ({ message_id: 1 }),
      editRichMessage: async () => ({ message_id: 1 }),
      setMessageReaction: async () => {},
      sendChatAction: async () => {},
    },
    oc: { replyPermission: async (...args: unknown[]) => { replies.push(args); } },
    store,
    me: { id: 999, username: "bot" },
    pendingPermissions: new Map(),
    pendingForms: new Map(),
    pendingFormsById: new Map(),
    pendingConfirmations: new Map(),
    awaitingReason: new Map(),
    awaitingPermissionAdd: new Map(),
    pendingGroupPrompts: new Map(),
    pendingTargetByRoute: new Map(),
    pendingModelByChat: new Map(),
    pendingEdits: new Map(),
    modelListByChat: new Map(),
    sessions: { restoreActiveSession: async () => undefined, ensureActiveSession: async () => undefined, activateSession: async () => undefined, createNewSession: async () => undefined },
    panels: { sendPanel: async () => {}, showModels: async () => {}, showSessions: async () => {}, showCommands: async () => {}, providerListByChat: new Map(), selectedProviderByChat: new Map(), renderPanel: async () => ({ html: "", keyboard: [] }) },
    files: { handleCallback: async () => false },
    settings: { get: () => ({}) },
    metrics: { inc: () => {}, recordError: () => {} },
    audit: () => {},
    sessionTrace: () => {},
  } as any;
  return { deps, replies, store };
}

function permissionCq(fromId: number, data: string) {
  return {
    id: `cb-${Math.random()}`,
    from: { id: fromId, username: `user${fromId}` },
    message: { chat: { id: 123, type: "supergroup" }, message_id: 50, message_thread_id: 7 },
    data,
  } as any;
}

function message(fromId: number, text: string) {
  return {
    message_id: 51,
    from: { id: fromId, username: `user${fromId}` },
    chat: { id: 123, type: "supergroup" },
    message_thread_id: 7,
    date: Math.floor(Date.now() / 1000),
    text,
  } as any;
}

function seedPending(deps: any, requestedBy = 1) {
  deps.pendingPermissions.set("req1", {
    chatId: 123,
    threadId: 7,
    sessionId: "ses1",
    messageId: 50,
    decided: false,
    label: "bash",
    resource: "rm file",
    requestedBy,
    createdAt: Date.now(),
  });
}

describe("reject permission with reason", () => {
  test("the requester's reason is sent to OpenCode as rejection message", async () => {
    const { deps, replies } = makeDeps();
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(1, "No es seguro borrar ese fichero"));

    expect(replies).toEqual([["ses1", "req1", "reject", "No es seguro borrar ese fichero"]]);
    expect(deps.pendingPermissions.has("req1")).toBe(false);
    expect(deps.awaitingReason.size).toBe(0);
  });

  test("another authorized user cannot consume the requester's pending reason", async () => {
    const { deps, replies } = makeDeps();
    deps.config.ALLOWED_TELEGRAM_USER_IDS = "1,2";
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(2, "No era yo quien debía responder"));

    expect(replies).toEqual([]);
    expect(deps.pendingPermissions.has("req1")).toBe(true);
    expect((deps.pendingPermissions.get("req1") as { decided: boolean }).decided).toBe(false);
    expect(deps.awaitingReason.size).toBe(1);
  });

  test("a slash command is not swallowed as a rejection reason", async () => {
    const { deps, replies } = makeDeps();
    let statusShown = false;
    deps.panels.showStatus = async () => { statusShown = true; };
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(1, "/status"));

    expect(statusShown).toBe(true);
    expect(replies).toEqual([]);
    expect(deps.pendingPermissions.has("req1")).toBe(true);
    expect(deps.awaitingReason.size).toBe(1);
  });

  test("the requester can cancel a pending rejection reason with /cancel", async () => {
    const { deps, replies } = makeDeps();
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(1, "/cancel"));

    expect(replies).toEqual([["ses1", "req1", "reject", undefined]]);
    expect(deps.pendingPermissions.has("req1")).toBe(false);
    expect(deps.awaitingReason.size).toBe(0);
  });

  test("reason timeout rejects permission instead of merely dropping capture", async () => {
    const { deps, replies } = makeDeps();
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    const { schedulePermissionReasonTimeout } = await import("../src/permission-reason.js");
    schedulePermissionReasonTimeout(deps, "req1", 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(replies).toEqual([["ses1", "req1", "reject", undefined]]);
    expect(deps.pendingPermissions.has("req1")).toBe(false);
    expect(deps.awaitingReason.size).toBe(0);
  });

  test("another authorized user cannot cancel the requester's pending reason", async () => {
    const { deps, replies } = makeDeps();
    const sent: string[] = [];
    deps.config.ALLOWED_TELEGRAM_USER_IDS = "1,2";
    deps.tg.sendRichMessage = async (_chatId: number, html: string) => { sent.push(html); return { message_id: 1 }; };
    seedPending(deps, 1);

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(2, "/cancel"));

    expect(replies).toEqual([]);
    expect(deps.pendingPermissions.has("req1")).toBe(true);
    expect(deps.awaitingReason.size).toBe(1);
    expect(sent.some((html) => html.includes("Solo puede cancelarlo quien lo abrió"))).toBe(true);
  });

  test("OpenCode reply failure keeps permission pending and retryable", async () => {
    const { deps } = makeDeps();
    seedPending(deps, 1);
    deps.oc.replyPermission = async () => { throw new Error("OpenCode unavailable"); };

    await handleCallback(deps, permissionCq(1, "perm:rejectreason:req1"));
    await handleMessage(deps, message(1, "No es seguro"));

    const info = deps.pendingPermissions.get("req1") as { decided: boolean } | undefined;
    expect(info).toBeDefined();
    expect(info?.decided).toBe(false);
    expect(deps.awaitingReason.size).toBe(1);
  });

  test("OpenCodeBridge forwards rejection message to permission.reply", async () => {
    const { OpenCodeBridge } = await import("../src/opencode.js");
    const bridge = new OpenCodeBridge("http://127.0.0.1:1");
    let captured: unknown;
    (bridge as unknown as { client: unknown }).client = { permission: { reply: async (input: unknown) => { captured = input; } } };

    await bridge.replyPermission("ses1", "req1", "reject", "No es seguro");

    expect(captured).toEqual({ sessionID: "ses1", requestID: "req1", decision: "reject", message: "No es seguro" });
  });
});
