import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/store.js";
import { handleMessage } from "../src/messages.js";
import { createFileBrowser } from "../src/filebrowser.js";
import { createSessionManager } from "../src/sessions.js";
import { shortSessionId } from "../src/util.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";
let root: string;
beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-msg-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeHarness(opts: { session?: ChatSession; getFileFails?: boolean } = {}) {
  const store = new SessionStore(join(root, "data"));
  const sends: string[] = [];
  const sentOpts: any[] = [];
  const prompts: Array<{ text: string; files?: unknown }> = [];
  const tg = {
    sendRichMessage: async (_chatId: number, html: string, opts?: any) => { sends.push(html); sentOpts.push(opts); return { message_id: 1 }; },
    setMessageReaction: async () => {},
    sendChatAction: async () => {},
    getFile: async () => { if (opts.getFileFails) throw new Error("no file"); return { file_path: "x/y.ogg", file_size: 10 }; },
  } as any;
  const oc = { prompt: async (_sid: string, text: string, files?: unknown) => { prompts.push({ text, files }); } } as any;
  const session = opts.session;
  const deps = {
    config: { ADMIN_TELEGRAM_USER_ID: 42 },
    tg,
    oc,
    store,
    me: { id: 999, username: "bot" },
    sessions: {
      restoreActiveSession: async () => session,
      resolveSessionForRetry: async () => session,
      ensureActiveSession: async () => session,
      activateSession: async () => session,
      createNewSession: async () => session,
    },
    status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
    panels: { showStatus: async () => {}, showSessions: async () => {} },
    files: {},
    settings: { get: () => ({ voiceTranscription: false, autoArtifacts: false }) },
    metrics: { inc: () => {}, recordError: () => {} },
    audit: () => {},
    pendingPermissions: new Map(),
    pendingForms: new Map(),
    pendingFormsById: new Map(),
    pendingTargetByRoute: new Map(),
    awaitingReason: new Map(),
    messageToSession: store.messageToSession,
    modelListByChat: new Map(),
    pendingModelByChat: new Map(),
    pendingEdits: new Map(),
  } as any;
  return { deps, sends, sentOpts, prompts };
}

function makeSession(): ChatSession {
  return {
    sessionId: "ses_test", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, targetChatId: -100,
  } as ChatSession;
}

const GROUP = -100123;

function msg(overrides: Record<string, unknown> = {}) {
  return {
    message_id: 10,
    from: { id: 42, username: "admin" },
    chat: { id: GROUP, type: "supergroup" },
    date: Math.floor(Date.now() / 1000),
    ...overrides,
  } as any;
}

const photo = { photo: [{ file_id: "f1", file_unique_id: "u1", width: 10, height: 10 }] };

/** Telegram file downloads go through fetch; never hit the network in tests. */
async function withFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("hello", { status: 200, headers: { "content-length": "5" } })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("group reply-to-session routing", () => {
  test("reply to a session message routes to that session, not the currently active one", async () => {
    const store = new SessionStore(join(root, "data"));
    const chatId = -100123;
    const threadId = 1;
    const sessionA: ChatSession = { ...makeSession(), sessionId: "ses_A", targetChatId: chatId };
    const sessionB: ChatSession = { ...makeSession(), sessionId: "ses_B", targetChatId: chatId };
    store.sessionsById.set(sessionA.sessionId, sessionA);
    store.sessionsById.set(sessionB.sessionId, sessionB);
    // The replied message is not in the explicit map, but its header names session A.
    store.rememberActiveRoute(chatId, threadId, sessionB.sessionId);

    const prompts: string[] = [];
    const tg = {
      sendRichMessage: async () => ({ message_id: 9999 }),
      setMessageReaction: async () => {},
      sendChatAction: async () => {},
      editForumTopic: async () => {},
      createForumTopic: async () => ({ message_thread_id: threadId }),
      getDefaultTopicIconEmojiId: async () => undefined,
    } as any;
    const oc = {
      client: { session: { get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, directory: "/tmp", title: sessionID }) } },
      prompt: async (sessionId: string) => { prompts.push(sessionId); },
      contextWindow: async () => undefined,
    } as any;
    const sessions = createSessionManager({ config: {} as any, tg, oc, store, topicsEnabled: false, finishStatus: async () => {} });
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 42 },
      tg,
      oc,
      store,
      sessions,
      me: { id: 999, username: "bot" },
      status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
      panels: { showStatus: async () => {}, showSessions: async () => {} },
      files: {},
      settings: { get: () => ({}) },
      metrics: { inc: () => {}, recordError: () => {} },
      audit: () => {},
      pendingPermissions: new Map(),
      pendingForms: new Map(),
      pendingFormsById: new Map(),
      pendingTargetByRoute: new Map(),
      awaitingReason: new Map(),
      pendingGroupPrompts: new Map(),
      pendingConfirmations: new Map(),
      messageToSession: store.messageToSession,
      modelListByChat: new Map(),
      pendingModelByChat: new Map(),
      pendingEdits: new Map(),
    } as any;

    await handleMessage(deps, {
      message_id: 222,
      from: { id: 42, username: "admin" },
      chat: { id: chatId, type: "supergroup" },
      message_thread_id: threadId,
      date: Math.floor(Date.now() / 1000),
      text: "hola",
      reply_to_message: {
        message_id: 111,
        from: { id: 999 },
        text: `<code>ID: ${shortSessionId(sessionA.sessionId)}</code>`,
      },
    } as any);

    expect(prompts).toEqual([sessionA.sessionId]);
  });
});

describe("group media gating", () => {
  test("ignores a photo without an explicit mention", async () => {
    const { deps, sends, prompts } = makeHarness({ session: makeSession() });
    await handleMessage(deps, msg(photo));
    expect(sends.length).toBe(0);
    expect(prompts.length).toBe(0);
  });

  test("ignores a photo replying to the bot without a mention", async () => {
    const { deps, sends, prompts } = makeHarness({ session: makeSession() });
    await handleMessage(deps, msg({ ...photo, reply_to_message: { message_id: 5, from: { id: 999 } } }));
    expect(sends.length).toBe(0);
    expect(prompts.length).toBe(0);
  });

  test("ignores plain text without mention or reply", async () => {
    const { deps, sends, prompts } = makeHarness({ session: makeSession() });
    await handleMessage(deps, msg({ text: "hola grupo" }));
    expect(sends.length).toBe(0);
    expect(prompts.length).toBe(0);
  });

  test("tagging the bot routes to the last session that responded", async () => {
    const sessionA: ChatSession = { ...makeSession(), sessionId: "ses_A", targetChatId: GROUP };
    const sessionB: ChatSession = { ...makeSession(), sessionId: "ses_B", targetChatId: GROUP };
    const { deps, prompts } = makeHarness({ session: sessionB });
    const dispatched: string[] = [];
    (deps.oc as any).prompt = async (sessionId: string, text: string, files?: unknown) => { dispatched.push(sessionId); };
    deps.store.sessionsById.set(sessionA.sessionId, sessionA);
    deps.store.sessionsById.set(sessionB.sessionId, sessionB);
    deps.store.rememberActiveRoute(GROUP, undefined, sessionB.sessionId);
    deps.store.rememberLastInteracted(GROUP, undefined, sessionA.sessionId);
    deps.sessions.restoreActiveSession = async () => sessionB;
    deps.sessions.ensureActiveSession = async () => sessionB;
    deps.sessions.activateSession = async (_chatId: number, sessionId: string) => deps.store.findSessionById(sessionId);

    await handleMessage(deps, msg({ text: "@bot hola" }));

    expect(prompts.length).toBe(0);
    expect(dispatched).toEqual([sessionA.sessionId]);
  });

  test("processes a mention and sends the prompt", async () => {
    const s = makeSession();
    const { deps, prompts } = makeHarness({ session: s });
    await handleMessage(deps, msg({ text: "@bot hola" }));
    expect(prompts.length).toBe(1);
    expect(prompts[0].text).toContain("hola");
  });

  test("processes a command in a group", async () => {
    const s = makeSession();
    const { deps } = makeHarness({ session: s });
    let called = false;
    deps.panels.showStatus = async () => { called = true; };
    await handleMessage(deps, msg({ text: "/status" }));
    expect(called).toBe(true);
  });

  test("ignores a command addressed to another bot", async () => {
    const s = makeSession();
    const { deps } = makeHarness({ session: s });
    let called = false;
    deps.panels.showStatus = async () => { called = true; };
    await handleMessage(deps, msg({ text: "/status@other_bot" }));
    expect(called).toBe(false);
  });

  test("ignores a document without mention or reply", async () => {
    const s = makeSession();
    const { deps, sends, prompts } = makeHarness({ session: s });
    await handleMessage(deps, msg({ document: { file_id: "d1", file_unique_id: "du1", file_name: "nota.txt" } }));
    expect(sends.length).toBe(0);
    expect(prompts.length).toBe(0);
  });

  test("processes a document replying to the bot without a mention", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps, prompts } = makeHarness({ session: s });
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(GROUP, undefined, s.sessionId);
    const document = { file_id: "d2", file_unique_id: "du2", file_name: "nota.txt" };
    await withFetch(() => handleMessage(deps, msg({ document, reply_to_message: { message_id: 5, from: { id: 999 } } })));
    expect(prompts.length).toBe(1);
    // Bot-local attachments are sent as real file attachments; no server-side
    // session-directory copy or extra "read this file" prompt rewriting is needed.
    expect(Array.isArray(prompts[0].files)).toBe(true);
    expect((prompts[0].files as unknown[]).length).toBe(1);
    expect(String(prompts[0].text)).not.toContain("Archivos adjuntos");
  });

  test("a targeted session receives the next prompt", async () => {
    const target = makeSession();
    target.sessionId = "ses_target";
    const active = makeSession();
    const { deps, prompts } = makeHarness({ session: active });
    deps.store.sessionsById.set(active.sessionId, active);
    deps.store.rememberActiveRoute(GROUP, undefined, active.sessionId);
    deps.store.sessionsById.set(target.sessionId, target);
    deps.pendingTargetByRoute.set(deps.store.routeKey(GROUP, undefined), {
      chatId: GROUP, sessionId: target.sessionId, at: Date.now(),
    });
    const activated: string[] = [];
    deps.sessions.activateSession = async (_chat: number, sid: string) => { activated.push(sid); return target; };
    const message = msg({ text: "@bot sigue con esto" });
    await withFetch(() => handleMessage(deps, message));
    expect(activated).toEqual([target.sessionId]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].text).toContain("sigue con esto");
    expect(deps.pendingTargetByRoute.size).toBe(0);
  });

  test("a failed transcription is reported and the ogg is never sent to OpenCode", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps, sends, prompts } = makeHarness({ session: s });
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(GROUP, undefined, s.sessionId);
    deps.settings.get = () => ({ voiceTranscription: true, autoArtifacts: false });
    deps.config.VOICE_TRANSCRIBER = "/no/such/whisper-cli";
    const voice = { voice: { file_id: "v1", file_unique_id: "vu1", duration: 1 } };
    await withFetch(() => handleMessage(deps, msg({ voice, reply_to_message: { message_id: 5, from: { id: 999 } } })));
    expect(prompts.length).toBe(0);
    expect(sends.some((h) => h.includes("No pude transcribir"))).toBe(true);
    expect(sends.some((h) => /ogg|Analiza este archivo|Analyze this file/i.test(h))).toBe(false);
  });

  test("records transcription latency metrics even when transcription fails", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps } = makeHarness({ session: s });
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(GROUP, undefined, s.sessionId);
    deps.settings.get = () => ({ voiceTranscription: true, autoArtifacts: false });
    deps.config.VOICE_TRANSCRIBER = "/no/such/whisper-cli";
    const recorded: Array<{ name: string; amount: number }> = [];
    deps.metrics = { inc: (name: string, amount = 1) => recorded.push({ name, amount }), recordError: () => {} };
    const voice = { voice: { file_id: "v1", file_unique_id: "vu1", duration: 1 } };
    await withFetch(() => handleMessage(deps, msg({ voice, reply_to_message: { message_id: 5, from: { id: 999 } } })));
    expect(recorded.some((m) => m.name === "transcribe_ms")).toBe(true);
    expect(recorded.some((m) => m.name === "transcribe_errors")).toBe(true);
  });

  test("processes a voice note replying to the bot without a mention", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps, prompts } = makeHarness({ session: s });
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(GROUP, undefined, s.sessionId);
    const voice = { voice: { file_id: "v1", file_unique_id: "vu1", duration: 1 } };
    await withFetch(() => handleMessage(deps, msg({ voice, reply_to_message: { message_id: 5, from: { id: 999 } } })));
    expect(prompts.length).toBe(1);
    expect((prompts[0].files as unknown[]).length).toBe(1);
  });

  test("processes a photo with a caption mention", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps, prompts } = makeHarness({ session: s });
    await withFetch(() => handleMessage(deps, msg({ ...photo, caption: "@bot mira esto" })));
    expect(prompts.length).toBe(1);
    expect((prompts[0].files as unknown[]).length).toBe(1);
  });

  test("processes media in a private chat without a mention", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    const { deps, prompts } = makeHarness({ session: s });
    await withFetch(() => handleMessage(deps, msg({ ...photo, chat: { id: 42, type: "private" } })));
    expect(prompts.length).toBe(1);
    expect((prompts[0].files as unknown[]).length).toBe(1);
  });
});

describe("permissions by @username", () => {
  test("a pending @username grant authorizes that user's next prompt", async () => {
    const session = makeSession();
    const { deps, prompts } = makeHarness({ session });
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    const route = `${GROUP}:0`;
    perms.addUserByUsername(route, "@nuevo", "operator");
    deps.permissions = perms;

    await handleMessage(deps, msg({ from: { id: 555, username: "Nuevo" }, text: "@bot hola" }));

    expect(prompts).toHaveLength(1);
    expect(perms.get(route).allowedUsers).toContain(555);
    expect(perms.listPendingUsers(route)).toEqual([]);
  });

  test("an unrelated @username stays unauthorized", async () => {
    const session = makeSession();
    const { deps, prompts } = makeHarness({ session });
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.addUserByUsername(`${GROUP}:0`, "@nuevo", "operator");
    deps.permissions = perms;

    await handleMessage(deps, msg({ from: { id: 777, username: "intruso" }, text: "@bot hola" }));

    expect(prompts).toHaveLength(0);
    expect(perms.get(`${GROUP}:0`).allowedUsers).toEqual([]);
  });

  test("the role captured from the permission prompt is case-insensitive", async () => {
    const { deps } = makeHarness({ session: makeSession() });
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    deps.permissions = perms;
    deps.awaitingPermissionAdd = new Map([["42:0", { chatId: 42, threadId: undefined, at: Date.now(), requestedBy: 42 }]]);

    await handleMessage(deps, msg({ chat: { id: 42, type: "private" }, from: { id: 42, username: "admin" }, text: "futuro ADMIN" }));

    expect(perms.listPendingUsers("42:0")).toEqual([{ username: "futuro", role: "admin" }]);
  });
});

describe("per-chat locale auto-detection", () => {
  test("detects once per chat, never overrides a manual choice, and does not leak across chats", async () => {
    const { deps } = makeHarness();
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(join(root, "settings"));
    deps.settings = settings;
    const chatA = -100111;
    const chatB = -100222;

    // First message in A: English -> auto-detect English.
    await handleMessage(deps, msg({ chat: { id: chatA, type: "supergroup" }, from: { id: 42, username: "admin", language_code: "en" }, text: "hola" }));
    expect(settings.get(chatA).locale).toBe("en");
    // Chat B is isolated and starts in the default Spanish.
    expect(settings.get(chatB).locale).toBe("es");

    // B's first message (Spanish) locks Spanish; a later English member does not flip it.
    await handleMessage(deps, msg({ chat: { id: chatB, type: "supergroup" }, from: { id: 42, username: "admin", language_code: "es" }, text: "hola" }));
    await handleMessage(deps, msg({ chat: { id: chatB, type: "supergroup" }, from: { id: 42, username: "admin", language_code: "en" }, text: "hola" }));
    expect(settings.get(chatB).locale).toBe("es");

    // A manual choice in A wins over later detections.
    settings.set(chatA, "locale", "es");
    await handleMessage(deps, msg({ chat: { id: chatA, type: "supergroup" }, from: { id: 42, username: "admin", language_code: "en" }, text: "hola" }));
    expect(settings.get(chatA).locale).toBe("es");
  });
});

describe("file browser end-to-end", () => {
  test("/ls in a group lists the session directory through the real browser", async () => {
    const s = { ...makeSession(), directory: root } as ChatSession;
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# hello\n");
    writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
    const { deps, sends, sentOpts } = makeHarness({ session: s });
    deps.config.OPENCODE_DIRECTORY = root;
    deps.store.sessionsById.set(s.sessionId, s);
    deps.store.rememberActiveRoute(GROUP, undefined, s.sessionId);
    deps.files = createFileBrowser({
      tg: deps.tg,
      config: deps.config,
      getActiveSession: () => s,
    });

    await handleMessage(deps, msg({ text: "/ls" }));

    const index = sends.findIndex((html) => html.includes("README.md"));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(sends[index]).toContain("<b>src</b>");
    // The listing is navigable: entries expose fs: callback buttons.
    const buttons = (sentOpts[index]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((b: { callback_data?: string }) => (b.callback_data ?? "").startsWith("fs:"))).toBe(true);
  });
});
