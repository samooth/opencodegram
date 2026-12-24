import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createPanels } from "../src/panels.js";
import { createTranscriptManager } from "../src/transcriptmanager.js";
import { buildLastTurnCard, digestKeyboard } from "../src/syncview.js";
import { SessionStore } from "../src/store.js";
import type { ChatSession } from "../src/types.js";
import type { BotDeps, SendFn } from "../src/context.js";

const TEST_ROOT = "/tmp/opencode";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(TEST_ROOT, "ocg-p0-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("P0 panels and cards follow each chat's locale", () => {
  function makePanels(getLocale: (chatId: number) => "es" | "en", sessions: any[], models: any[] = [], activeSession?: ChatSession) {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    const tg = {
      sendRichMessage: async (...args: any[]) => { sent.push(args); return { message_id: 1 }; },
      editRichMessage: async (...args: any[]) => { sent.push(args); return { message_id: 1 }; },
      answerCallbackQuery: async () => {},
    } as any;
    const oc = {
      listCommands: async () => [],
      listSessionsCached: async () => sessions,
      client: {
        session: { list: async () => ({ data: sessions }) },
        model: { list: async () => ({ data: models }) },
        agent: { list: async () => ({ data: [] }) },
      },
      serverInfo: async () => ({ version: "2.6.3" }),
    } as any;
    const panels = createPanels({
      tg,
      oc,
      config: { OPENCODE_DIRECTORY: root } as any,
      getActiveSession: (chatId: number, threadId?: number) => activeSession ?? store.getActiveSession(chatId, threadId),
      getActiveSessions: store.getActiveSessions,
      getActiveSessionsForChat: store.getActiveSessionsForChat,
      modelListByChat: new Map(),
      routeKey: store.routeKey,
      chatBySession: store.chatBySession,
      deliveryBySession: store.deliveryBySession,
      getSessionStatus: () => undefined,
      metrics: { inc: () => {}, recordError: () => {} } as any,
      getLocale,
    });
    const htmlOf = (call: any[]) => (typeof call[1] === "number" ? call[2] : call[1]);
    return { panels, sent, htmlOf };
  }

  test("renderPanel localizes table headers and buttons without mixing English into Spanish", async () => {
    const active = {
      sessionId: "ses_panel", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false,
      model: { providerID: "prov", id: "m1" }, directory: "/repos/demo",
    } as ChatSession;
    const { panels } = makePanels((chatId) => (chatId === 200 ? "en" : "es"), [], [], active);
    const es = await panels.renderPanel(100);
    expect(es.html).toContain("<b>Sesión</b>");
    expect(es.html).toContain("<b>Modelo</b>");
    expect(es.html).toContain("<b>Directorio</b>");
    expect(es.html).not.toContain("<b>Session</b>");
    expect(es.keyboard.flat().some((b: any) => b.text === "⚙️ Ajustes")).toBe(true);
    expect(es.keyboard.flat().some((b: any) => b.text === "📁 Archivos")).toBe(true);

    const en = await panels.renderPanel(200);
    expect(en.html).toContain("<b>Session</b>");
    expect(en.html).toContain("<b>Model</b>");
    expect(en.html).toContain("<b>Directory</b>");
    expect(en.keyboard.flat().some((b: any) => b.text === "⚙️ Settings")).toBe(true);
    expect(en.keyboard.flat().some((b: any) => b.text === "📁 Files")).toBe(true);
    expect(en.keyboard.flat().some((b: any) => b.text === "➕ New")).toBe(true);
  });

  test("delete-session list and model browser use the chat locale and localized pagination", async () => {
    const sessions = [
      { id: "ses_a", title: "uno", directory: "/repos/alpha" },
      { id: "ses_b", title: "dos", directory: "/repos/alpha" },
    ];
    const models = [
      { id: "m1", providerID: "alpha", name: "Model One" },
      { id: "m2", providerID: "alpha", name: "Model Two" },
    ];
    const { panels, sent, htmlOf } = makePanels((chatId) => (chatId === 200 ? "en" : "es"), sessions, models);

    await panels.showDeleteSessions(100, 0);
    const esDelete = htmlOf(sent[sent.length - 1]);
    expect(esDelete).toContain("Borrar sesiones");
    expect(esDelete).toContain("<th>Título</th>");
    expect(esDelete).toContain("<th>Carpeta</th>");
    expect(esDelete).toContain("1-2 de 2");
    expect(esDelete).not.toContain(" of ");
    expect(esDelete).not.toContain("<th>Title</th>");

    await panels.showDeleteSessions(200, 0);
    const enDelete = htmlOf(sent[sent.length - 1]);
    expect(enDelete).toContain("Delete sessions");
    expect(enDelete).toContain("<th>Title</th>");
    expect(enDelete).toContain("<th>Folder</th>");
    expect(enDelete).toContain("1-2 of 2");

    await panels.showModels(100, 0);
    const esProviders = htmlOf(sent[sent.length - 1]);
    expect(esProviders).toContain("<b>Proveedores</b>");
    expect(esProviders).toContain("1-1 de 1");
    expect(esProviders).not.toContain("<b>Providers</b>");
    expect(esProviders).not.toContain(" of ");

    await panels.showModels(200, 0);
    const enProviders = htmlOf(sent[sent.length - 1]);
    expect(enProviders).toContain("<b>Providers</b>");
    expect(enProviders).toContain("1-1 of 1");

    // Render a provider's model list in both locales.
    await panels.showModels(100, 0, undefined, undefined, "alpha");
    const esModels = htmlOf(sent[sent.length - 1]);
    expect(esModels).toContain("Modelos de alpha");
    expect(esModels).toContain("<th>Modelo</th>");
    expect(esModels).toContain("<th>Variantes</th>");
    expect(esModels).not.toContain("Models for");
    expect(esModels).not.toContain(" of ");

    await panels.showModels(200, 0, undefined, undefined, "alpha");
    const enModels = htmlOf(sent[sent.length - 1]);
    expect(enModels).toContain("Models for alpha");
    expect(enModels).toContain("<th>Model</th>");
    expect(enModels).toContain("<th>Variants</th>");
  });

  test("syncview card and keyboard use the requested locale", () => {
    const s = { sessionId: "ses_x", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as ChatSession;
    const es = buildLastTurnCard(s, [], { sessionId: "ses_x", locale: "es" })[0];
    expect(es.html).toContain("Sin respuesta todavía");
    expect(es.keyboard?.flat().some((b) => b.text === "🔗 Abrir sesión")).toBe(true);

    const en = buildLastTurnCard(s, [], { sessionId: "ses_x", locale: "en" })[0];
    expect(en.html).toContain("No answer yet in this session.");
    expect(en.html).not.toContain("Sin respuesta todavía");
    expect(en.keyboard?.flat().some((b) => b.text === "🔗 Open session")).toBe(true);
    expect(en.keyboard?.flat().some((b) => b.text === "📊 Status")).toBe(true);
    expect(digestKeyboard("ses_x", "en").flat().some((b) => b.text === "📂 Sessions")).toBe(true);
    expect(digestKeyboard("ses_x", "es").flat().some((b) => b.text === "📂 Sesiones")).toBe(true);
    expect(digestKeyboard("ses_x", "es").flat().find((b) => b.text === "📂 Sesiones")?.callback_data).toBe("panel:sessions:ses_x");
  });

  test("transcript footer uses labeled buttons in the session chat's locale", () => {
    const store = new SessionStore(join(root, "data"));
    const tg = { editMessageReplyMarkup: async () => ({}), sendRichMessage: async () => ({ message_id: 1 }), editRichMessage: async () => ({ message_id: 1 }) } as any;
    const transcript = createTranscriptManager({
      tg,
      store,
      threadOptsFor: () => ({}),
      getLocale: (chatId) => (chatId === 200 ? "en" : "es"),
    });
    const s = { sessionId: "ses_x", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, lastFinalText: "hola" } as ChatSession;
    store.chatBySession.set(s.sessionId, 200);
    const en = transcript.cardKeyboard(200, s, 0, 1).flat();
    const footer = en.find((b: any) => b.callback_data === "panel:settings");
    expect(footer?.text).toBe("⚙️ Settings");
    expect(en.some((b: any) => b.callback_data === `panel:ms:${s.sessionId}` && b.text === "🧠 Model")).toBe(true);
    expect(en.some((b: any) => b.callback_data === `resources:${s.sessionId}` && b.text.includes("Resources"))).toBe(true);
    expect(en.some((b: any) => b.callback_data === `panel:ms:${s.sessionId}` && b.text === "🧠")).toBe(false);

    store.chatBySession.set(s.sessionId, 100);
    const es = transcript.cardKeyboard(100, s, 0, 1).flat();
    expect(es.find((b: any) => b.callback_data === "panel:settings")?.text).toBe("⚙️ Ajustes");
    expect(es.some((b: any) => b.callback_data === `panel:ms:${s.sessionId}` && b.text === "🧠 Modelo")).toBe(true);
  });
});

describe("P0 localized commands and threads", () => {
  function makeCmdDeps(locale: "es" | "en", extra: Record<string, unknown> = {}) {
    const store = new SessionStore(join(root, "data"));
    const deps = {
      config: { OPENCODE_DIRECTORY: root },
      tg: { sendRichMessage: async () => ({ message_id: 1 }), editRichMessage: async () => ({ message_id: 1 }) },
      oc: {},
      store,
      sessions: { restoreActiveSession: async () => undefined },
      panels: {},
      files: {},
      settings: {
        get: () => ({ locale, onboardingStep: 0, cardPreset: "balanced", displayMode: "flexible" }),
        set: () => ({ locale, onboardingStep: 1, cardPreset: "balanced", displayMode: "flexible" }),
      },
      ...extra,
    } as unknown as BotDeps;
    return { deps, store };
  }

  test("/start tips and /usage follow the chat locale", async () => {
    const { cmd_start } = await import("../src/commands/misc.js");
    const sessionsMod = await import("../src/commands/sessions.js");
    const esStart: string[] = [];
    const es = makeCmdDeps("es");
    await cmd_start(es.deps, 100, undefined, "/start", async (html) => { esStart.push(html); });
    expect(esStart[0]).toContain("Bienvenido a opencodegram");

    const enStart: string[] = [];
    const en = makeCmdDeps("en");
    await cmd_start(en.deps, 200, undefined, "/start", async (html) => { enStart.push(html); });
    expect(enStart[0]).toContain("Welcome to opencodegram");
    expect(enStart[0]).not.toContain("Bienvenido");

    const stats = {
      sessions: 2,
      prompts: 5,
      steps: 9,
      tokens: { input: 100, output: 20, reasoning: 5 },
      cost: 0.1234,
      tools: { totals: { calls: 4, succeeded: 3, failed: 1 } },
    };
    (en.deps.oc as any).client = { session: { stats: async () => stats } };
    const enUsage: string[] = [];
    await sessionsMod.cmd_usage(en.deps, 200, undefined, "/usage", async (html) => { enUsage.push(html); });
    expect(enUsage[0]).toContain("Usage");
    expect(enUsage[0]).toContain("Sessions: 2");
    expect(enUsage[0]).toContain("Tools: 4");

    (es.deps.oc as any).client = { session: { stats: async () => stats } };
    const esUsage: string[] = [];
    await sessionsMod.cmd_usage(es.deps, 100, undefined, "/usage", async (html) => { esUsage.push(html); });
    expect(esUsage[0]).toContain("Uso");
    expect(esUsage[0]).toContain("Sesiones: 2");
    expect(esUsage[0]).not.toContain("Sessions:");
  });

  test("/sync renders its card in the chat locale", async () => {
    const { cmd_sync } = await import("../src/commands/sessions.js");
    const store = new SessionStore(join(root, "data"));
    const session = { sessionId: "ses_sync", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, directory: root } as ChatSession;
    store.sessionsById.set(session.sessionId, session);
    const sent: string[] = [];
    const deps = {
      config: { OPENCODE_DIRECTORY: root },
      tg: {},
      oc: { context: async () => [] },
      store,
      sessions: { restoreActiveSession: async () => session },
      panels: {},
      files: {},
      settings: { get: () => ({ locale: "en" }) },
    } as unknown as BotDeps;
    await cmd_sync(deps, 200, undefined, "/sync", (async (html: string) => { sent.push(html); }) as SendFn);
    expect(sent[0]).toContain("No answer yet in this session.");
    expect(sent[0]).not.toContain("Sin respuesta todavía");
  });
});

describe("P0 single-message progress flows", () => {
  async function runFlow(command: string) {
    const store = new SessionStore(join(root, "data"));
    const session = { sessionId: "ses_flow", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, directory: root } as ChatSession;
    store.sessionsById.set(session.sessionId, session);
    const sent: string[] = [];
    const edits: Array<{ chatId: number; messageId: number; html: string }> = [];
    const work: string[] = [];
    const deps = {
      config: { OPENCODE_DIRECTORY: root, ADMIN_TELEGRAM_USER_ID: 1 },
      tg: {
        editRichMessage: async (chatId: number, messageId: number, html: string) => {
          edits.push({ chatId, messageId, html });
          return { message_id: messageId };
        },
        sendRichMessage: async () => ({ message_id: 1 }),
      },
      oc: {
        forkSession: async () => { await new Promise((r) => setTimeout(r, 5)); work.push("fork"); return { id: "ses_forked" }; },
        archiveSession: async (_id: string, archived: boolean) => { await new Promise((r) => setTimeout(r, 5)); work.push(`archive:${archived}`); },
        deleteSession: async () => { await new Promise((r) => setTimeout(r, 5)); work.push("delete"); },
      },
      store,
      sessions: {
        restoreActiveSession: async () => session,
        activateSession: async (_chatId: number, id: string) => { work.push(`activate:${id}`); return { ...session, sessionId: id }; },
      },
      panels: { sendPanel: async () => { work.push("panel"); } },
      files: {},
      settings: { get: () => ({ locale: "es" }) },
    } as unknown as BotDeps;
    const send: SendFn = async (html: string) => {
      sent.push(html);
      return { message_id: 77 };
    };
    const mod = await import("../src/commands/sessions.js");
    const fn = command === "/fork" ? mod.cmd_fork : command === "/archive" ? mod.cmd_archive : command === "/unarchive" ? mod.cmd_unarchive : mod.cmd_delete;
    await fn(deps, 100, 7, command, send, 1);
    return { sent, edits, work, store, session };
  }

  test("/fork awaits the fork, activates the new session and edits the progress message", async () => {
    const { sent, edits, work } = await runFlow("/fork");
    expect(work).toEqual(["fork", "activate:ses_forked"]);
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe(77);
    expect(edits[0].html).toContain("ses_forked");
    expect(sent[0]).toContain("Forkeando");
  });

  test("/archive awaits the archive and edits the progress message", async () => {
    const { sent, edits, work } = await runFlow("/archive");
    expect(work).toEqual(["archive:true"]);
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe(77);
    expect(edits[0].html).toContain("archivada");
  });

  test("/unarchive awaits the unarchive and edits the progress message", async () => {
    const { sent, edits, work } = await runFlow("/unarchive");
    expect(work).toEqual(["archive:false"]);
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0].html).toContain("desarchivada");
  });

  test("/delete confirm awaits deletion, forgets the session and edits the progress message", async () => {
    const { sent, edits, work, store, session } = await runFlow("/delete confirm");
    expect(work).toEqual(["delete"]);
    expect(store.findSessionById(session.sessionId)).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0].html).toContain("eliminada");
  });

  test("a failed flow edits the progress message with the error", async () => {
    const store = new SessionStore(join(root, "data"));
    const session = { sessionId: "ses_err", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as ChatSession;
    store.sessionsById.set(session.sessionId, session);
    const sent: string[] = [];
    const edits: string[] = [];
    const deps = {
      config: {},
      tg: { editRichMessage: async (_c: number, _m: number, html: string) => { edits.push(html); return { message_id: 77 }; } },
      oc: { archiveSession: async () => { throw new Error("boom"); } },
      store,
      sessions: { restoreActiveSession: async () => session },
      panels: {},
      files: {},
      settings: { get: () => ({ locale: "es" }) },
    } as unknown as BotDeps;
    const { cmd_archive } = await import("../src/commands/sessions.js");
    await cmd_archive(deps, 100, undefined, "/archive", async (html: string) => { sent.push(html); return { message_id: 77 }; });
    expect(sent).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain("boom");
  });
});
