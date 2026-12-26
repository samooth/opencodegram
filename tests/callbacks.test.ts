import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { handleCallback, CALLBACK_DISPATCH, PREFIXES } from "../src/callbacks.js";
import { SessionStore } from "../src/store.js";
import { rememberActivityReadPath } from "../src/transcriptmanager.js";
import { createTurnActivity, recordThought } from "../src/activity.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-cb-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeDeps() {
  const store = new SessionStore(join(root, "data"));
  const tg = {
    answerCallbackQuery: async () => {},
    sendRichMessage: async () => ({ message_id: 1 }),
    editRichMessage: async () => ({ message_id: 1 }),
    setMessageReaction: async () => {},
  } as any;
  const oc = { interrupt: async () => {}, client: { session: { list: async () => ({ data: [] }) } } } as any;
  const deps = {
    config: { OPENCODE_DIRECTORY: root, ADMIN_TELEGRAM_USER_ID: 1 },
    tg,
    oc,
    store,
    me: { id: 999, username: "bot" },
    topicsEnabled: false,
    sessions: { restoreActiveSession: async () => undefined, ensureActiveSession: async () => undefined, activateSession: async () => undefined, createNewSession: async () => undefined },
    status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
    panels: { sendPanel: async () => {}, showModels: async () => {}, showSessions: async () => {}, showCommands: async () => {} },
    files: { handleCallback: async () => false },
    settings: { get: () => ({}) },
    metrics: { inc: () => {}, recordError: () => {} },
    audit: () => {},
    pendingPermissions: new Map(),
    pendingForms: new Map(),
    pendingFormsById: new Map(),
    awaitingReason: new Map(),
    messageToSession: store.messageToSession,
    modelListByChat: new Map(),
    pendingModelByChat: new Map(),
    pendingEdits: new Map(),
  } as any;
  return deps;
}

describe("stats callbacks", () => {
  test("changing the period preserves the all-chats scope", async () => {
    const deps = makeDeps();
    let edited = "";
    deps.tg.editRichMessage = async (_c: number, _m: number, html: string) => { edited = html; return { message_id: 1 }; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "stats:period:30d:all" } as any;

    await handleCallback(deps, cq);

    expect(edited).toContain("todos los chats");
    expect(edited).toContain("30 días");
  });
});

describe("delete sessions callbacks", () => {
  test("pagination keeps the group filter", async () => {
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showDeleteSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_id: 5, message_thread_id: 3 }, data: "delsessions:page:1:g" } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[-100, 1, 5, 3, -100]]);
  });
});

describe("settings callback", () => {
  test("a route operator gets an explicit admin-only message instead of dead controls", async () => {
    const deps = makeDeps();
    deps.permissions = {
      isAdmin: () => false,
      canPrompt: () => true,
      isReadOnly: () => false,
      claimPendingUser: () => {},
      rememberUser: () => {},
    };
    const sent: string[] = [];
    let edited = 0;
    deps.tg.sendRichMessage = async (_c: number, html: string) => { sent.push(html); return { message_id: 1 }; };
    deps.tg.editRichMessage = async () => { edited++; return { message_id: 1 }; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "panel:settings" } as any;

    await handleCallback(deps, cq);

    expect(edited).toBe(0);
    expect(sent.some((html) => html.includes("Solo un admin"))).toBe(true);
  });
});

describe("64-byte callback references", () => {
  test("reject-with-reason buttons with long request ids recover the request id", async () => {
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const requestId = `req_${"r".repeat(100)}`;
    const data = fitCallbackValue("perm:rejectreason:", requestId);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);

    const deps = makeDeps();
    deps.pendingPermissions = new Map();
    deps.pendingPermissions.set(requestId, {
      chatId: 123, sessionId: "ses", decided: false, label: "x", resource: "y",
    } as any);
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(deps.awaitingReason.values().next().value).toBe(requestId);
  });

  test("repo buttons with long names recover the repository at click time", async () => {
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const longName = `repository-${"x".repeat(100)}`;
    const data = fitCallbackValue("repo:", longName);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);

    const deps = makeDeps();
    let directory: string | undefined;
    deps.sessions.createNewSession = async (_c: number, _d: boolean, _t: number | undefined, dir?: string) => { directory = dir; return undefined; };
    deps.panels.replaceWithPanel = undefined;
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(directory).toBe(longName);
  });

  test("MCP clicks use the directory that rendered the keyboard, not the currently active session", async () => {
    const { renderMcpList, mcpRouteKey } = await import("../src/mcp.js");
    const rendered = await renderMcpList(
      { client: { mcp: { list: async () => ({ data: [{ name: "files", status: "disconnected" }] }) } } } as any,
      "/repo-original",
      mcpRouteKey(123, undefined),
    );
    const data = rendered.keyboard
      .flat()
      .find((b) => b.callback_data.startsWith("mcp:connect:"))!.callback_data;

    const deps = makeDeps();
    deps.store.sessionsById.set("ses", { sessionId: "ses", directory: "/repo-other" } as any);
    deps.store.rememberActiveRoute(123, undefined, "ses");
    let locationDirectory: string | undefined;
    (deps.oc as any).client.mcp = {
      connect: async (args: { location: { directory: string } }) => { locationDirectory = args.location.directory; },
    };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(locationDirectory).toBe("/repo-original");
  });

  test("MCP buttons with long server names recover the server name", async () => {
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const longName = `mcp-${"s".repeat(100)}`;
    const data = fitCallbackValue("mcp:connect:", longName);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);

    const deps = makeDeps();
    let server: string | undefined;
    (deps.oc as any).client.mcp = {
      connect: async (args: { server: string }) => { server = args.server; },
    };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(server).toBe(longName);
  });

  test("variant buttons with long ids recover the selected variant", async () => {
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const longVariant = `variant-${"v".repeat(100)}`;
    const data = fitCallbackValue("variant:", longVariant);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);

    const deps = makeDeps();
    deps.store.sessionsById.set("ses_variant", { sessionId: "ses_variant" } as any);
    deps.store.rememberActiveRoute(123, undefined, "ses_variant");
    deps.pendingModelByChat = new Map();
    deps.panels.modelPanels = new Map();
    deps.panels.modelTargetSessionByScope = new Map();
    const routeScope = "123:0";
    deps.panels.userScope = () => routeScope;
    deps.pendingModelByChat.set(routeScope, { id: "m", providerID: "p" });
    let picked: string | undefined;
    deps.oc.switchModel = async (_sid: string, model: { variant?: string }) => { picked = model.variant; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(picked).toBe(longVariant);
  });
});

describe("callback protocol", () => {
  test("every dispatch prefix is declared once and sorted for longest match", () => {
    expect([...PREFIXES].sort()).toEqual(Object.keys(CALLBACK_DISPATCH).sort());
    expect(PREFIXES).toEqual([...PREFIXES].sort((a, b) => b.length - a.length));
  });
});

describe("target picker", () => {
  test("selecting a session keeps it for the next prompt", async () => {
    const deps = makeDeps();
    deps.pendingTargetByRoute = new Map();
    const s = { sessionId: "ses_target", topicTitle: "Zigai", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    const edited: string[] = [];
    deps.tg.editRichMessage = async (_c: number, _m: number, html: string) => { edited.push(html); return { message_id: 5 }; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "target:ses_target" } as any;
    await handleCallback(deps, cq);
    expect(deps.pendingTargetByRoute.get(deps.store.routeKey(123, undefined))?.sessionId).toBe("ses_target");
    expect(edited[0]).toContain("Zigai");
  });
});

describe("edits toggle", () => {
  test("an unrelated setting does not collapse the user's activity details", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_activity", statusFinished: true, activityExpanded: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    deps.settings.set = () => ({ showThinking: false, showShell: false, showTools: false, thinkingExpanded: false, toolsExpanded: false });
    deps.status.publishCard = async () => {};
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "set:showResourceUsage:true" } as any;

    await handleCallback(deps, cq);

    expect(s.activityExpanded).toBe(true);
  });

  test("block:edits flips the inline section and refreshes the card", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_edits", statusFinished: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "block:edits:ses_edits" } as any;
    await handleCallback(deps, cq);
    expect(s.editsCollapsed).toBe(true);
    expect(published).toBe(1);
  });

  test("block:thought toggles one thought and republishes the card", async () => {
    const deps = makeDeps();
    const activity = createTurnActivity();
    const first = recordThought(activity, "primer pensamiento", { at: 1000 });
    const second = recordThought(activity, "segundo pensamiento", { at: 2000 });
    const s = { sessionId: "ses_thought", statusFinished: false, activity, activityExpanded: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let refreshed = 0;
    deps.status.updateStatus = async () => { refreshed++; };
    const makeCq = () => ({ id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: `block:thought:ses_thought:${first}` }) as any;

    await handleCallback(deps, makeCq());
    expect(activity.thoughtExpanded.get(first)).toBe(true);
    expect(activity.thoughtExpanded.get(second)).toBeUndefined();
    expect(refreshed).toBe(1);

    await handleCallback(deps, makeCq());
    expect(activity.thoughtExpanded.get(first)).toBe(false);
    expect(refreshed).toBe(2);
  });

  test("block:thought closes only the tapped thought when the card is globally expanded", async () => {
    const deps = makeDeps();
    const activity = createTurnActivity();
    const first = recordThought(activity, "primer pensamiento", { at: 1000 });
    const second = recordThought(activity, "segundo pensamiento", { at: 2000 });
    const s = { sessionId: "ses_thought", statusFinished: true, activity, activityExpanded: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: `block:thought:ses_thought:${first}` } as any;

    await handleCallback(deps, cq);
    expect(activity.thoughtExpanded.get(first)).toBe(false);
    expect(activity.thoughtExpanded.get(second)).toBeUndefined();
    expect(s.activityExpanded).toBe(true);
    expect(published).toBe(1);
  });

  test("block:thought ignores a stale or unknown entry id", async () => {
    const deps = makeDeps();
    const activity = createTurnActivity();
    recordThought(activity, "primer pensamiento", { at: 1000 });
    const s = { sessionId: "ses_thought", statusFinished: true, activity } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "block:thought:ses_thought:99" } as any;

    await handleCallback(deps, cq);
    expect(activity.thoughtExpanded.size).toBe(0);
    expect(published).toBe(0);
  });
});

describe("use: session picker", () => {
  test("the prompt queued behind the picker uses the canonical prompt funnel", async () => {
    const deps = makeDeps();
    const { notePromptSent, dispatchRetry, isAutoRetryScheduled, resetAutoRetryForTests } = await import("../src/autoretry.js");
    const chatId = 123;
    const threadId = 7;
    const sid = "ses_pending_prompt";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, lastFinalMessageId: "msg_old" } as any;
    deps.store.sessionsById.set(sid, s);
    deps.sessions.activateSession = async () => s;
    deps.sessions.syncTopicTitle = async () => {};
    deps.pendingGroupPrompts = new Map([[deps.store.routeKey(chatId, threadId), { text: "prompt en espera", at: Date.now() }]]);
    const prompts: unknown[] = [];
    deps.oc.prompt = async (...args: unknown[]) => { prompts.push(args); };
    notePromptSent(sid, "old");
    dispatchRetry(sid, 60_000, async () => {});
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: chatId }, message_id: 5, message_thread_id: threadId }, data: `use:${sid}` } as any;

    await handleCallback(deps, cq);

    expect(prompts).toEqual([[sid, "prompt en espera", undefined]]);
    expect(deps.pendingGroupPrompts.size).toBe(0);
    expect(deps.store.deliveryBySession.get(sid)).toEqual({ chatId, threadId });
    expect(deps.store.lastPromptBySession.get(sid)).toBe("prompt en espera");
    expect(s.lastFinalMessageId).toBeUndefined();
    expect(isAutoRetryScheduled(sid)).toBe(false);
    resetAutoRetryForTests();
  });

  test("does not publish a second empty card after connecting", async () => {
    const deps = makeDeps();
    let published = 0;
    let shown = 0;
    const sent: any[] = [];
    let refloated = 0;
    const cs = { sessionId: "ses_connect", buffer: "", toolCallDetails: [], stopped: false } as any;
    deps.sessions.activateSession = async () => cs;
    deps.sessions.syncTopicTitle = async () => {};
    deps.store.routeKey = () => "123";
    deps.pendingGroupPrompts = new Map();
    deps.transcript = { refloat: async () => { refloated++; } };
    deps.status.publishCard = async () => { published++; };
    deps.panels.showStatus = async () => { shown++; };
    deps.tg.sendRichMessage = async (...args: any[]) => { sent.push(args); return { message_id: 9 }; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "use:ses_connect" } as any;
    await handleCallback(deps, cq);
    expect(refloated).toBe(1);
    expect(published).toBe(0);
    expect(sent).toHaveLength(0);
    expect(shown).toBe(1);
  });
});

describe("form cancellation", () => {
  test("cancel closes the Telegram form AND cancels it in OpenCode", async () => {
    const deps = makeDeps();
    const cancelled: Array<{ sessionId: string; formId: string }> = [];
    deps.oc.cancelForm = async (sessionId: string, formId: string) => { cancelled.push({ sessionId, formId }); };
    deps.pendingForms.set(77, {
      formId: "form_1", sessionId: "ses_x", chatId: 123, title: "Prueba",
      fields: [], answers: {}, submitted: false,
    } as any);
    deps.pendingFormsById.set("form_1", 77);
    const cq = { id: "f1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "forms:cancel" } as any;
    await handleCallback(deps, cq);
    expect(cancelled).toEqual([{ sessionId: "ses_x", formId: "form_1" }]);
    expect(deps.pendingForms.has(77)).toBe(false);
    expect(deps.pendingFormsById.has("form_1")).toBe(false);
  });
});

describe("handleCallback", () => {
  test("handles panel:home without throwing", async () => {
    const deps = makeDeps();
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "panel:home" } as any;
    await handleCallback(deps, cq);
    expect(true).toBe(true);
  });

  test("repo picker and selection edit the same message", async () => {
    mkdirSync(join(root, "project"));
    const deps = makeDeps();
    const sent: any[] = [];
    const edited: any[] = [];
    deps.config.REPOS_DIRECTORY = root;
    deps.tg.sendRichMessage = async (...args: any[]) => { sent.push(args); return { message_id: 1 }; };
    deps.tg.editRichMessage = async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; };
    deps.panels.renderPanel = async () => ({ html: "<b>Panel</b>", keyboard: [] }) as any;
    deps.sessions.createNewSession = async () => ({}) as any;
    const cq = (id: string, data: string) => ({ id, from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any);
    await handleCallback(deps, cq("1", "panel:new"));
    expect(sent).toHaveLength(0);
    expect(edited[0][2]).toContain("Elige el repositorio");
    await handleCallback(deps, cq("2", "repo:project"));
    expect(sent).toHaveLength(0);
    expect(edited[1][2]).toContain("Panel");
  });

  test("new:confirm asks which repository to use instead of creating immediately", async () => {
    mkdirSync(join(root, "project"));
    const deps = makeDeps();
    const edited: any[] = [];
    const sent: any[] = [];
    let created = 0;
    deps.config.REPOS_DIRECTORY = root;
    deps.tg.editRichMessage = async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; };
    deps.tg.sendRichMessage = async (...args: any[]) => { sent.push(args); return { message_id: 1 }; };
    deps.sessions.createNewSession = async () => { created++; return undefined; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "new:confirm" } as any;

    await handleCallback(deps, cq);

    expect(created).toBe(0);
    const picker = edited.find((args) => String(args[2]).includes("Elige el repositorio")) ?? sent.find((args) => String(args[1]).includes("Elige el repositorio"));
    expect(picker).toBeDefined();
    expect(JSON.stringify(picker)).toContain("repo:project");
  });

  test("handles fs: callback delegation", async () => {
    const deps = makeDeps();
    deps.files.handleCallback = async () => true;
    const cq = { id: "2", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "fs:r" } as any;
    await handleCallback(deps, cq);
    expect(true).toBe(true);
  });

  test("handles unknown callback gracefully", async () => {
    const deps = makeDeps();
    const cq = { id: "3", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "totally:unknown" } as any;
    await handleCallback(deps, cq);
    expect(true).toBe(true);
  });

  test("activity toggle flips the session flag and refreshes the card", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_toggle", activityExpanded: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let refreshes = 0;
    deps.status.updateStatus = async () => { refreshes++; };
    const cq = { id: "4", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "activity:ses_toggle" } as any;
    await handleCallback(deps, cq);
    expect(s.activityExpanded).toBe(true);
    expect(refreshes).toBe(1);
  });

  test("resources toggle flips the flag and refreshes the card", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_res", resourcesCollapsed: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let refreshes = 0;
    deps.status.updateStatus = async () => { refreshes++; };
    const cq = { id: "9", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "resources:ses_res" } as any;
    await handleCallback(deps, cq);
    expect(s.resourcesCollapsed).toBe(true);
    expect(refreshes).toBe(1);
  });

  test("preset: applies a style bundle and refreshes /settings", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(join(root, "data"));
    deps.settings = settings;
    const edits: Array<{ html: string; opts: any }> = [];
    deps.tg.editRichMessage = async (_chatId: number, _messageId: number, html: string, opts: any) => { edits.push({ html, opts }); return { message_id: 1 }; };
    const cq = { id: "15", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "preset:minimal" } as any;
    await handleCallback(deps, cq);
    expect(settings.get(123).cardPreset).toBe("minimal");
    expect(settings.get(123).showThinking).toBe(false);
    // Compact view: preset label visible, no long settings description, back button present.
    expect(edits[0].html).toContain("Minimal");
    expect(edits[0].html).not.toContain("<blockquote");
    const data = edits[0].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(data).toContain("settings:back");
  });

  test("panel:stop closes the turn instead of only republishing the card", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_stop", stopped: false, transcriptMessageId: 77, statusMessageId: 77 } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    deps.store.rememberMessageSession(123, 77, s.sessionId);
    let finished = 0;
    deps.status.finishStatus = async () => { finished++; };
    const cq = { id: "10", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "panel:stop" } as any;
    await handleCallback(deps, cq);
    expect(s.stopped).toBe(true);
    expect(finished).toBe(1);
  });

  test("panel:stop targets the session attached to this card, not the active tab", async () => {
    const deps = makeDeps();
    const active = { sessionId: "ses_active_stop", stopped: false } as any;
    const card = { sessionId: "ses_card_stop", stopped: false, transcriptMessageId: 77, statusMessageId: 77 } as any;
    deps.store.sessionsById.set(active.sessionId, active);
    deps.store.sessionsById.set(card.sessionId, card);
    deps.store.rememberActiveRoute(123, undefined, active.sessionId);
    deps.store.rememberMessageSession(123, 77, card.sessionId);
    const interrupted: string[] = [];
    deps.oc.interrupt = async (sessionId: string) => { interrupted.push(sessionId); };
    deps.status.finishStatus = async () => {};
    const cq = { id: "10", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "panel:stop" } as any;

    await handleCallback(deps, cq);

    expect(interrupted).toEqual(["ses_card_stop"]);
    expect(card.stopped).toBe(true);
    expect(active.stopped).toBe(false);
  });

  test("expired edit snapshots answer with a clear alert", async () => {
    const deps = makeDeps();
    const answers: Array<{ text?: string; opts?: { show_alert?: boolean } }> = [];
    deps.tg.answerCallbackQuery = async (_id: string, text?: string, opts?: { show_alert?: boolean }) => { answers.push({ text, opts }); };
    deps.status.showEditDetail = async () => false;
    const cq = { id: "11", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "edit:0" } as any;
    await handleCallback(deps, cq);
    expect(answers[0]?.text).toContain("ya no está disponible");
    expect(answers[0]?.opts?.show_alert).toBe(true);
  });

  test("copy:answer sends the text with a native copy button in private", async () => {
    const deps = makeDeps();
    const sent: Array<{ html: string; opts: any }> = [];
    deps.tg.sendRichMessage = async (_chatId: number, html: string, opts: any) => { sent.push({ html, opts }); return { message_id: 1 }; };
    const s = { sessionId: "ses_copy", lastFinalText: "texto para copiar" } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    const cq = { id: "12", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "copy:answer:ses_copy" } as any;
    await handleCallback(deps, cq);
    expect(sent[0]?.html).toContain("texto para copiar");
    const button = sent[0]?.opts?.reply_markup?.inline_keyboard?.[0]?.[0];
    expect(button?.copy_text).toEqual({ text: "texto para copiar" });
  });

  test("copy:answer falls back to a group-friendly block without copy_text", async () => {
    const deps = makeDeps();
    const sent: Array<{ html: string; opts: any }> = [];
    deps.tg.sendRichMessage = async (_chatId: number, html: string, opts: any) => { sent.push({ html, opts }); return { message_id: 1 }; };
    const s = { sessionId: "ses_copy_group", lastFinalText: "texto para copiar" } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    const cq = { id: "13", from: { id: 1 }, message: { chat: { id: -100 }, message_id: 5 }, data: "copy:answer:ses_copy_group" } as any;
    await handleCallback(deps, cq);
    expect(sent[0]?.html).toContain("Mantén pulsado");
    expect(sent[0]?.opts?.reply_markup).toBeUndefined();
  });

  test("copy:command sends the last shell command", async () => {
    const deps = makeDeps();
    const sent: Array<{ html: string; opts: any }> = [];
    deps.tg.sendRichMessage = async (_chatId: number, html: string, opts: any) => { sent.push({ html, opts }); return { message_id: 1 }; };
    const s = {
      sessionId: "ses_copy_cmd",
      toolCallDetails: [{ id: "1", name: "bash", status: "success", input: JSON.stringify({ command: "bun test" }) }],
    } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    const cq = { id: "14", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "copy:command:ses_copy_cmd" } as any;
    await handleCallback(deps, cq);
    expect(sent[0]?.html).toContain("🖥 Comando");
    expect(sent[0]?.html).toContain("bun test");
    expect(sent[0]?.opts?.reply_markup?.inline_keyboard?.[0]?.[0]?.copy_text).toEqual({ text: "bun test" });
  });

  test("activity toggle also refreshes a finished card", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_toggle_done", activityExpanded: false, statusFinished: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    let publishes = 0;
    deps.status.publishCard = async () => { publishes++; };
    const cq = { id: "5", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "activity:ses_toggle_done" } as any;
    await handleCallback(deps, cq);
    expect(s.activityExpanded).toBe(true);
    expect(publishes).toBe(1);
  });

  test("edit button opens a dedicated diff view without overwriting the card", async () => {
    const deps = makeDeps();
    deps.store.rememberPendingEdits(123, 77, "ses_edit", [{
      id: "e1", name: "edit", status: "success",
      input: JSON.stringify({ filePath: "/workspace/src/x.ts", oldString: "a", newString: "b" }),
    }]);
    let detail = 0;
    deps.status.showEditDetail = async () => { detail++; return true; };
    const cq = { id: "7", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "edit:0" } as any;
    await handleCallback(deps, cq);
    expect(detail).toBe(1);
  });

  test("readfile button opens what the tool read", async () => {
    const deps = makeDeps();
    rememberActivityReadPath("ses_read:0", "README.md");
    const opened: string[] = [];
    deps.files.showFile = async (_chat: number, _thread: unknown, path: string) => { opened.push(path); };
    const cq = { id: "8", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "readfile:ses_read:0" } as any;
    await handleCallback(deps, cq);
    expect(opened).toEqual(["README.md"]);
  });

  test("editfile button opens the edited file in the file browser", async () => {
    const deps = makeDeps();
    const s = {
      sessionId: "ses_file", directory: "/workspace",
      toolCallDetails: [{
        id: "e1", name: "edit", status: "success",
        input: JSON.stringify({ filePath: "/workspace/src/x.ts", oldString: "a", newString: "b" }),
      }],
    } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberPendingEdits(123, 77, s.sessionId, s.toolCallDetails);
    const opened: string[] = [];
    deps.files.showFile = async (_chat: number, _thread: unknown, path: string) => { opened.push(path); };
    const cq = { id: "6", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "editfile:0" } as any;
    await handleCallback(deps, cq);
    expect(opened).toEqual(["/workspace/src/x.ts"]);
  });

  test("panel:settings edits the existing message with buttons only", async () => {
    const deps = makeDeps();
    const edits: Array<{ html: string; opts: any }> = [];
    let sends = 0;
    deps.tg.editRichMessage = async (_chatId: number, _messageId: number, html: string, opts: any) => { edits.push({ html, opts }); return { message_id: 5 }; };
    deps.tg.sendRichMessage = async () => { sends++; return { message_id: 9 }; };
    const cq = { id: "st1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "panel:settings" } as any;
    await handleCallback(deps, cq);
    expect(edits).toHaveLength(1);
    expect(sends).toBe(0);
    expect(edits[0].html).not.toContain("<blockquote");
    const data = edits[0].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(data).toContain("settings:back");
  });

  test("settings:back restores the panel in the same message", async () => {
    const deps = makeDeps();
    deps.panels.renderPanel = async () => ({ html: "<b>OpenCodegram</b>", keyboard: [[{ text: "🏠", callback_data: "panel:home" }]] });
    const edits: string[] = [];
    deps.tg.editRichMessage = async (_chatId: number, _messageId: number, html: string) => { edits.push(html); return { message_id: 5 }; };
    const cq = { id: "st2", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "settings:back" } as any;
    await handleCallback(deps, cq);
    expect(edits).toEqual(["<b>OpenCodegram</b>"]);
  });

  test("settings:cat opens a section in place and set/cycle stay in that section", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(join(root, "data"));
    deps.settings = settings;
    const edits: Array<{ html: string; opts: any }> = [];
    deps.tg.editRichMessage = async (_chatId: number, _messageId: number, html: string, opts: any) => { edits.push({ html, opts }); return { message_id: 5 }; };
    let sends = 0;
    deps.tg.sendRichMessage = async () => { sends++; return { message_id: 9 }; };

    await handleCallback(deps, { id: "s1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "settings:cat:card" } as any);
    expect(sends).toBe(0);
    const cardButtons = edits[0].opts.reply_markup.inline_keyboard.flat();
    const cardData = cardButtons.map((b: any) => b.callback_data);
    expect(cardData).toContain("settings:home");
    const themeButton = cardButtons.find((b: any) => b.callback_data === "cycle:card:cardTheme");
    expect(themeButton).toBeDefined();

    await handleCallback(deps, { id: "s2", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: themeButton.callback_data } as any);
    expect(settings.get(123).cardTheme).toBe("light");
    const afterData = edits[1].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(afterData).toContain("cycle:card:cardTheme");
    expect(afterData).toContain("settings:home");

    await handleCallback(deps, { id: "s3", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "settings:home" } as any);
    const homeData = edits[2].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(homeData).toContain("settings:cat:card");
  });

  test("perm:always works for a thread operator", async () => {
    const deps = makeDeps();
    deps.config.ALLOWED_TELEGRAM_USER_IDS = "2";
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.rememberUser(2, "oper");
    perms.addUser("123:0", 2, "operator");
    deps.permissions = perms;
    deps.pendingPermissions.set("req1", { chatId: 123, sessionId: "ses_p", messageId: 5, decided: false, label: "tool", resource: "x" } as any);
    let decision: string | undefined;
    deps.oc.replyPermission = async (_sid: string, _rid: string, d: string) => { decision = d; };
    const answers: string[] = [];
    deps.tg.answerCallbackQuery = async (_id: string, text?: string) => { answers.push(text ?? ""); };
    const cq = { id: "p1", from: { id: 2, username: "oper" }, message: { chat: { id: 123 }, message_id: 5 }, data: "perm:always:req1" } as any;
    await handleCallback(deps, cq);
    expect(decision).toBe("always");
    expect(answers[0]).toContain("Always");
  });

  test("settings:back from a card restores the card buttons in the same message", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_back", statusFinished: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberMessageSession(123, 77, s.sessionId);
    let publishes = 0;
    let sends = 0;
    deps.status.publishCard = async () => { publishes++; };
    deps.tg.sendRichMessage = async () => { sends++; return { message_id: 9 }; };
    const cq = { id: "st4", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 77 }, data: "settings:back" } as any;
    await handleCallback(deps, cq);
    expect(publishes).toBe(1);
    expect(sends).toBe(0);
  });

  test("toggling a detail setting expands the active card immediately", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(join(root, "data"));
    settings.set(123, "showThinking", false);
    settings.set(123, "showShell", false);
    settings.set(123, "showTools", false);
    settings.set(123, "toolsExpanded", true);
    deps.settings = settings;
    const s = { sessionId: "ses_detail", activityExpanded: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    let publishes = 0;
    deps.status.publishCard = async () => { publishes++; };
    const cq = { id: "st3", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "set:showTools:true" } as any;
    await handleCallback(deps, cq);
    expect(s.activityExpanded).toBe(true);
    expect(publishes).toBe(1);
  });

  test("db:info renders the SQLite panel in the same message", async () => {
    const deps = makeDeps();
    const edits: Array<{ html: string; markup: any }> = [];
    deps.tg.editRichMessage = async (_chatId: number, _messageId: number, html: string, opts: any) => {
      edits.push({ html, markup: opts.reply_markup });
      return { message_id: 5 };
    };
    const cq = { id: "db1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "db:info" } as any;
    await handleCallback(deps, cq);
    expect(edits).toHaveLength(1);
    expect(edits[0].html).toContain("Base de datos");
    expect(edits[0].html).toContain("SQLite");
    const data = edits[0].markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(data).toContain("db:refresh");
    expect(data).toContain("db:vacuum");
  });

  test("botcmd: runs bot commands from an inline button", async () => {
    const deps = makeDeps();
    let called = 0;
    deps.panels.showCommands = async () => { called++; };
    const cq = { id: "bc1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "botcmd:commands" } as any;
    await handleCallback(deps, cq);
    expect(called).toBe(1);
  });

  test("botcmd: refuses dangerous commands", async () => {
    const deps = makeDeps();
    const answers: string[] = [];
    deps.tg.answerCallbackQuery = async (_id: string, text?: string) => { answers.push(text ?? ""); };
    const cq = { id: "bc2", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "botcmd:delete" } as any;
    await handleCallback(deps, cq);
    expect(answers[0]).toContain("Escribe el comando manualmente");
  });

  test("db:vacuum is denied to non-admins", async () => {
    const deps = makeDeps();
    deps.config.ALLOWED_TELEGRAM_USER_IDS = "2";
    const answers: string[] = [];
    let edits = 0;
    deps.tg.answerCallbackQuery = async (_id: string, text?: string) => { answers.push(text ?? ""); };
    deps.tg.editRichMessage = async () => { edits++; return { message_id: 5 }; };
    const cq = { id: "db2", from: { id: 2 }, message: { chat: { id: 123 }, message_id: 5 }, data: "db:vacuum" } as any;
    await handleCallback(deps, cq);
    expect(answers[0]).toContain("Solo admin");
    expect(edits).toBe(0);
  });

  test("agent switching restores but never creates a session", async () => {
    const deps = makeDeps();
    let restored = 0;
    let ensureCreated = 0;
    let switched = 0;
    deps.sessions.restoreActiveSession = async () => { restored++; return undefined; };
    deps.sessions.ensureActiveSession = async () => { ensureCreated++; return undefined; };
    deps.oc.switchAgent = async () => { switched++; };
    const cq = { id: "a1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "agent:build" } as any;

    await handleCallback(deps, cq);

    expect(restored).toBe(1);
    expect(ensureCreated).toBe(0);
    expect(switched).toBe(0);
  });

  test("retry uses canonical startPrompt retry reset", async () => {
    const deps = makeDeps();
    const chatId = 123;
    const sid = "ses_retry";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: true } as any;
    deps.store.sessionsById.set(sid, s);
    deps.store.rememberLastPrompt(sid, "repite esto");
    deps.sessions.resolveSessionForRetry = async () => s;
    const prompts: unknown[] = [];
    deps.oc.prompt = async (...args: unknown[]) => { prompts.push(args); };
    const { notePromptSent, dispatchRetry, isAutoRetryScheduled, resetAutoRetryForTests } = await import("../src/autoretry.js");
    resetAutoRetryForTests();
    notePromptSent(sid, "old");
    dispatchRetry(sid, 60_000, async () => {});
    expect(isAutoRetryScheduled(sid)).toBe(true);
    const cq = { id: "retry1", from: { id: 1 }, message: { chat: { id: chatId }, message_id: 50, message_thread_id: 7 }, data: `retry:${sid}` } as any;

    await handleCallback(deps, cq);

    expect(prompts).toEqual([[sid, "repite esto", undefined]]);
    expect(isAutoRetryScheduled(sid)).toBe(false);
    expect(deps.store.lastPromptBySession.get(sid)).toBe("repite esto");
    const { hasPendingUserPrompt } = await import("../src/events.js");
    expect(hasPendingUserPrompt(sid)).toBe(true);
    resetAutoRetryForTests();
  });

  test("custom reply buttons use canonical startPrompt bookkeeping", async () => {
    const deps = makeDeps();
    const chatId = 123;
    const sid = "ses_button";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    deps.store.sessionsById.set(sid, s);
    deps.store.rememberActiveRoute(chatId, 7, sid);
    deps.store.setCustomButtons(chatId, [{ label: "Tests", text: "Run tests" }]);
    const prompts: unknown[] = [];
    deps.oc.prompt = async (...args: unknown[]) => { prompts.push(args); };
    const cq = { id: "btn1", from: { id: 1 }, message: { chat: { id: chatId }, message_id: 50, message_thread_id: 7 }, data: "btn:0" } as any;

    await handleCallback(deps, cq);

    expect(prompts).toEqual([[sid, "Run tests", undefined]]);
    expect(deps.store.lastPromptBySession.get(sid)).toBe("Run tests");
    expect(deps.store.deliveryBySession.get(sid)).toEqual({ chatId, threadId: 7 });
    expect(deps.store.lastChatBySession.get(sid)).toBe(chatId);
    expect(deps.store.chatBySession.get(sid)).toBe(chatId);
    expect(s.targetChatId).toBe(chatId);
    expect(s.targetThreadId).toBe(7);
    expect(s.promptStartTime).toBeGreaterThan(0);
    expect(s.stopped).toBe(false);
  });

  test("panel:bg targets the session attached to this card", async () => {
    const deps = makeDeps();
    const chatId = 123;
    const active = { sessionId: "ses_active", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    const cardSession = { sessionId: "ses_card", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    deps.store.sessionsById.set(active.sessionId, active);
    deps.store.sessionsById.set(cardSession.sessionId, cardSession);
    deps.store.rememberActiveRoute(chatId, 7, active.sessionId);
    deps.store.messageToSession.set(`${chatId}:50`, cardSession.sessionId);
    const backgrounded: string[] = [];
    deps.oc.background = async (sessionId: string) => { backgrounded.push(sessionId); };
    const cq = { id: "bg1", from: { id: 1 }, message: { chat: { id: chatId }, message_id: 50, message_thread_id: 7 }, data: "panel:bg" } as any;

    await handleCallback(deps, cq);

    expect(backgrounded).toEqual([cardSession.sessionId]);
  });
});

describe("model and settings callbacks", () => {
  test("a model button resolves the target session and offers its variants", async () => {
    const deps = makeDeps();
    deps.store.sessionsById.set("ses_model", { sessionId: "ses_model" } as any);
    deps.store.rememberActiveRoute(123, undefined, "ses_model");
    deps.pendingModelByChat = new Map();
    deps.panels.modelPanels = new Map();
    deps.panels.modelTargetSessionByScope = new Map();
    deps.panels.userScope = () => "123:0";
    deps.modelListByChat = new Map([
      ["123:0", [{ id: "m1", providerID: "p1", name: "Model 1", variants: ["low", "high"] }]],
    ]);
    let edited = "";
    let editedOpts: any;
    deps.tg.editRichMessage = async (_c: number, _m: number, html: string, opts: any) => {
      edited = html;
      editedOpts = opts;
      return { message_id: 5 };
    };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "model:0" } as any;

    await handleCallback(deps, cq);

    expect(edited).toContain("Model 1");
    const data: string[] = editedOpts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(data.some((d) => d.startsWith("variant:"))).toBe(true);
    expect(data).toContain("modelcancel");
  });

  test("cycle:previewLines advances the value and refreshes the settings card", async () => {
    const { SettingsStore } = await import("../src/settings.js");
    const deps = makeDeps();
    const settings = new SettingsStore(join(root, "settings"));
    deps.settings = settings as any;
    let editedOpts: any;
    deps.tg.editRichMessage = async (_c: number, _m: number, _html: string, opts: any) => {
      editedOpts = opts;
      return { message_id: 5 };
    };
    const before = settings.get(123).previewLines;
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "cycle:previewLines" } as any;

    await handleCallback(deps, cq);

    const presets = [20, 40, 80, 160];
    const expected = presets[(presets.indexOf(before) + 1) % presets.length] ?? presets[0];
    expect(settings.get(123).previewLines).toBe(expected);
    const labels: string[] = editedOpts.reply_markup.inline_keyboard.flat().map((b: any) => b.text);
    expect(labels.some((text) => text.includes(String(expected)))).toBe(true);
  });
});

describe("per-session stop from the status router", () => {
  test("sstop: stops only the targeted session, not the active tab", async () => {
    const deps = makeDeps();
    const interrupted: string[] = [];
    deps.oc.interrupt = async (sid: string) => { interrupted.push(sid); };
    const finished: string[] = [];
    deps.status.finishStatus = async (_chatId: number, s: any) => { finished.push(s.sessionId); };
    deps.store.sessionsById.set("ses_target", { sessionId: "ses_target", stopped: false } as any);
    deps.store.sessionsById.set("ses_active", { sessionId: "ses_active", stopped: false } as any);
    deps.store.rememberActiveRoute(123, undefined, "ses_active");
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "sstop:ses_target" } as any;

    await handleCallback(deps, cq);

    expect(interrupted).toEqual(["ses_target"]);
    expect(finished).toEqual(["ses_target"]);
    expect(deps.store.sessionsById.get("ses_target")!.stopped).toBe(true);
    expect(deps.store.sessionsById.get("ses_active")!.stopped).toBe(false);
  });
});

describe("repository picker pagination", () => {
  test("repopage: edits the same message with the next page", async () => {
    for (let i = 0; i < 20; i++) mkdirSync(join(root, `repo-${String(i).padStart(2, "0")}-long-name`));
    const deps = makeDeps();
    const edited: any[] = [];
    deps.config.REPOS_DIRECTORY = root;
    deps.tg.editRichMessage = async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; };
    const cq = (data: string) => ({ id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any);

    await handleCallback(deps, cq("panel:new"));
    const page0 = edited[0][3].reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(page0.filter((d: string) => d.startsWith("repo:"))).toHaveLength(8);
    expect(page0).toContain("repopage:1");

    await handleCallback(deps, cq("repopage:1"));
    const page1 = edited[1][3].reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(page1.filter((d: string) => d.startsWith("repo:"))).toHaveLength(8);
    expect(page1).toContain("repopage:0");
    expect(page1).toContain("repopage:2");
    // A different slice, not the same buttons again.
    expect(page1.filter((d: string) => d.startsWith("repo:"))).not.toEqual(page0.filter((d: string) => d.startsWith("repo:")));
  });
});

describe("callback latency", () => {
  const cq = (data: string) => ({ id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any);
  const race = async (promise: Promise<unknown>, ms = 300): Promise<string> =>
    Promise.race([promise.then(() => "done"), new Promise<string>((r) => setTimeout(() => r("timeout"), ms))]);

  test("use: does not wait for the topic title sync", async () => {
    const deps = makeDeps();
    deps.store.sessionsById.set("ses_use", { sessionId: "ses_use", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any);
    deps.store.rememberActiveRoute(123, undefined, "ses_use");
    deps.sessions.activateSession = async () => deps.store.findSessionById("ses_use");
    deps.sessions.syncTopicTitle = () => new Promise<void>(() => {});
    deps.panels.showStatus = async () => {};

    expect(await race(handleCallback(deps, cq("use:ses_use")))).toBe("done");
  });

  test("connect: fetches the context while the session is still activating", async () => {
    const deps = makeDeps();
    let releaseActivate!: () => void;
    let contextStarted = false;
    deps.sessions.activateSession = () => new Promise((resolve) => { releaseActivate = () => resolve(deps.store.findSessionById("ses_conn")); });
    deps.oc.context = async () => { contextStarted = true; return []; };

    const pending = handleCallback(deps, cq("connect:ses_conn"));
    await new Promise((r) => setTimeout(r, 30));
    expect(contextStarted).toBe(true);
    releaseActivate();
    await pending;
  });
});

describe("linking several sessions in one group topic", () => {
  test("using a session that already lives in this topic keeps its card", async () => {
    const deps = makeDeps();
    const refloated: string[] = [];
    deps.transcript = { refloat: async (_c: number, cs: any) => { refloated.push(cs.sessionId); } };
    deps.sessions.syncTopicTitle = async () => {};
    deps.panels.showStatus = async () => {};
    deps.sessions.activateSession = async (_c: number, sid: string) => deps.store.sessionsById.get(sid);
    const a = { sessionId: "ses_a", targetThreadId: 10, threadId: 10, transcriptMessageId: 111, statusMessageId: 111 } as any;
    deps.store.sessionsById.set("ses_a", a);
    deps.store.rememberActiveRoute(-100, 10, "ses_a");
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_thread_id: 10, message_id: 5 }, data: "use:ses_a" } as any;

    await handleCallback(deps, cq);

    expect(refloated).toEqual([]);
    expect(a.transcriptMessageId).toBe(111);
    expect(a.statusMessageId).toBe(111);
  });

  test("using a session from another topic still separates its card", async () => {
    const deps = makeDeps();
    const refloated: string[] = [];
    let cleared = false;
    deps.transcript = { refloat: async (_c: number, cs: any) => { refloated.push(cs.sessionId); cleared = cs.transcriptMessageId === undefined; } };
    deps.sessions.syncTopicTitle = async () => {};
    deps.panels.showStatus = async () => {};
    deps.sessions.activateSession = async (_c: number, sid: string) => deps.store.sessionsById.get(sid);
    const b = { sessionId: "ses_b", targetThreadId: 20, threadId: 20, transcriptMessageId: 222, statusMessageId: 222 } as any;
    deps.store.sessionsById.set("ses_b", b);
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_thread_id: 10, message_id: 5 }, data: "use:ses_b" } as any;

    await handleCallback(deps, cq);

    expect(refloated).toEqual(["ses_b"]);
    // The card was refloated (kept as history) and its ids cleared for a fresh one.
    expect(cleared).toBe(false);
    expect(b.transcriptMessageId).toBeUndefined();
    expect(b.statusMessageId).toBeUndefined();
  });
});

describe("new session from the sessions folder", () => {
  test("creates the session in the folder directory", async () => {
    const deps = makeDeps();
    const created: Array<string | undefined> = [];
    deps.sessions.createNewSession = async (_c: number, _s: boolean, _t: number | undefined, dir: string) => { created.push(dir); };
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const data = `sessions:new:${fitCallbackValue("snew:", "/ai/repos/2026/otro-repo")}`;
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(created).toEqual(["/ai/repos/2026/otro-repo"]);
  });

  test("reports a rejected directory instead of failing silently", async () => {
    const deps = makeDeps();
    deps.sessions.createNewSession = async () => { throw new Error("fuera del directorio permitido"); };
    const sent: string[] = [];
    deps.tg.sendRichMessage = async (_c: number, html: string) => { sent.push(html); return { message_id: 1 }; };
    const { fitCallbackValue } = await import("../src/callback-data.js");
    const data = `sessions:new:${fitCallbackValue("snew:", "/etc")}`;
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(sent.some((html) => html.includes("fuera del directorio permitido"))).toBe(true);
  });
});

describe("settings repaint the card", () => {
  test("a collapse setting refreshes the card flags immediately", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    deps.settings = new SettingsStore(join(root, "data"));
    const s = {
      sessionId: "ses_flags",
      reasoningCollapsed: true, reasoningDoneCollapsed: true,
      thoughtsCollapsed: true, thoughtsDoneCollapsed: true,
      shellCollapsed: true, shellDoneCollapsed: true,
    } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "set:thinkingExpanded:true" } as any;

    await handleCallback(deps, cq);

    expect(s.reasoningCollapsed).toBe(false);
    expect(s.reasoningDoneCollapsed).toBe(false);
    // Keys this setting does not own stay untouched.
    expect(s.shellCollapsed).toBe(true);
    expect(published).toBe(1);
  });

  test("a cycled setting also repaints the card", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    deps.settings = new SettingsStore(join(root, "data"));
    const s = { sessionId: "ses_cycle", shellCollapsed: true, shellDoneCollapsed: true } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "cycle:card:cardVerbosity" } as any;

    await handleCallback(deps, cq);

    expect(deps.settings.get(123).cardVerbosity).toBe("high");
    // A cycle that does not own collapse flags still repaints the card.
    expect(s.shellCollapsed).toBe(true);
    expect(published).toBe(1);
  });

  test("applying a preset syncs the card flags too", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    deps.settings = new SettingsStore(join(root, "data"));
    const s = { sessionId: "ses_preset", shellCollapsed: true, shellDoneCollapsed: true, activityExpanded: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    let published = 0;
    deps.status.publishCard = async () => { published++; };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "preset:terminal" } as any;

    await handleCallback(deps, cq);

    expect(s.shellCollapsed).toBe(false);
    expect(s.shellDoneCollapsed).toBe(false);
    expect(s.activityExpanded).toBe(true);
    expect(published).toBe(1);
  });
});

describe("per-session collapse preferences", () => {
  test("toggling a card section remembers the choice for that session", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_shell", statusFinished: true, shellCollapsed: false, shellDoneCollapsed: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.status.publishCard = async () => {};
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "block:shell:ses_shell" } as any;

    await handleCallback(deps, cq);

    expect(s.shellCollapsed).toBe(true);
    expect(deps.store.getSessionCollapse("ses_shell")?.shellCollapsed).toBe(true);
  });

  test("the activity toggle is also remembered per session", async () => {
    const deps = makeDeps();
    const s = { sessionId: "ses_act", activityExpanded: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.status.updateStatus = async () => {};
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "activity:ses_act" } as any;

    await handleCallback(deps, cq);

    expect(s.activityExpanded).toBe(true);
    expect(deps.store.getSessionCollapse("ses_act")?.activityExpanded).toBe(true);
  });

  test("changing a collapse setting clears the active session override", async () => {
    const deps = makeDeps();
    const { SettingsStore } = await import("../src/settings.js");
    deps.settings = new SettingsStore(join(root, "data"));
    const s = { sessionId: "ses_reset", statusFinished: true, reasoningCollapsed: false, reasoningDoneCollapsed: false } as any;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(123, undefined, s.sessionId);
    deps.store.setSessionCollapse(s.sessionId, { reasoningCollapsed: false, reasoningDoneCollapsed: false });
    deps.status.publishCard = async () => {};
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "set:thinkingExpanded:false" } as any;

    await handleCallback(deps, cq);

    expect(s.reasoningCollapsed).toBe(true);
    expect(deps.store.getSessionCollapse(s.sessionId)).toBeUndefined();
  });
});

describe("sessions callbacks", () => {
  test("the Sessions button of a session opens its repo first", async () => {
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "panel:sessions:ses_x" } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[123, 0, undefined, undefined, undefined, undefined, { sessionId: "ses_x" }]]);
  });

  test("a long session id in the Sessions button survives Telegram's 64-byte limit", async () => {
    const { sessionsCallback } = await import("../src/callback-data.js");
    const longId = `ses_${"s".repeat(90)}`;
    const data = sessionsCallback(longId);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);

    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(calls[0][6]).toEqual({ sessionId: longId });
  });

  test("without a session context the button still opens the repo list", async () => {
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data: "panel:sessions" } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[123, 0, undefined, undefined]]);
  });

  test("folder callbacks carry the folder name and mode, not a shifting index", async () => {
    const { folderCallbackToken } = await import("../src/callback-data.js");
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = {
      id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_id: 5, message_thread_id: 3 },
      data: `sessions:folder:group:${folderCallbackToken("proyecto-beta")}`,
    } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[-100, 0, 5, 3, -100, undefined, { folder: "proyecto-beta" }]]);
  });

  test("paging a folder keeps its name and mode", async () => {
    const { folderCallbackToken } = await import("../src/callback-data.js");
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = {
      id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_id: 5, message_thread_id: 3 },
      data: `sessions:fpage:2:running:${folderCallbackToken("proyecto-beta")}`,
    } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[-100, 2, 5, 3, undefined, true, { folder: "proyecto-beta" }]]);
  });

  test("a long folder name still fits Telegram's callback limit", async () => {
    const { folderCallbackToken } = await import("../src/callback-data.js");
    const longName = `repo-${"z".repeat(90)}`;
    const token = folderCallbackToken(longName);
    const data = `sessions:folder:all:${token}`;
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: 123 }, message_id: 5 }, data } as any;

    await handleCallback(deps, cq);

    expect(calls[0][6]).toEqual({ folder: longName });
  });

  test("folder pagination keeps the group filter", async () => {
    const deps = makeDeps();
    const calls: unknown[][] = [];
    deps.panels.showSessions = async (...args: unknown[]) => { calls.push(args); };
    const cq = { id: "1", from: { id: 1 }, message: { chat: { id: -100 }, message_id: 5, message_thread_id: 3 }, data: "sessions:page:1:group" } as any;

    await handleCallback(deps, cq);

    expect(calls).toEqual([[-100, 1, 5, 3, -100]]);
  });
});
