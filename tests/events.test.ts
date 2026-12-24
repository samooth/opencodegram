import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { handleEvent, noteTelegramPrompt } from "../src/events.js";
import { wantsSeparateAnswer } from "../src/settings.js";
import { SessionStore } from "../src/store.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-events-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeDeps() {
  const store = new SessionStore(join(root, "data"));
  const sent: string[] = [];
  const tg = {
    sent,
    sendRichMessage: async (_chatId: number, text: string) => { sent.push(text); return { message_id: 1 }; },
    sendRichMessageMarkdown: async () => ({ message_id: 2 }),
    editRichMessage: async () => ({ message_id: 3 }),
    setMessageReaction: async () => {},
  } as any;
  const oc = {
    prompt: async () => {},
    client: { session: { message: { get: async () => ({}) }, get: async () => ({}) } },
    interrupt: async () => {},
  } as any;
  const settings = { get: () => ({ autoArtifacts: false, voiceTranscription: false }) } as any;
  const deps = {
    tg,
    oc,
    store,
    pendingPermissions: new Map(),
    pendingForms: new Map(),
    pendingFormsById: new Map(),
    settings,
    messageToSession: store.messageToSession,
    flushDraft: async () => {},
    updateStatus: async () => {},
    finishStatus: async () => {},
    syncTopicTitle: async () => {},
  } as any;
  return { deps, store };
}

describe("event dispatcher isolation", () => {
  test("a hung handler for one session does not block another session", async () => {
    const { deps, store } = makeDeps();
    const { createEventDispatcher } = await import("../src/events.js");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const handled: string[] = [];
    deps.finishStatus = async (_chatId: number, s: any) => {
      handled.push(s.sessionId);
      if (s.sessionId === "ses_hung") await gate;
    };
    const a = { sessionId: "ses_hung", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, statusMessageId: 11 } as any;
    const b = { sessionId: "ses_other", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, statusMessageId: 12 } as any;
    for (const s of [a, b]) {
      store.sessionsById.set(s.sessionId, s);
      store.rememberDelivery(s.sessionId, 123);
    }
    const dispatch = createEventDispatcher(deps);
    dispatch({ type: "session.idle", data: { sessionID: a.sessionId } });
    dispatch({ type: "session.idle", data: { sessionID: b.sessionId } });

    for (let i = 0; i < 50 && !handled.includes(b.sessionId); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(handled).toContain("ses_other");
    release();
    for (let i = 0; i < 50 && !handled.includes(a.sessionId); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(handled).toContain("ses_hung");
  });
});

describe("subagent thread inheritance", () => {
  test("an already known child also inherits the parent topic", async () => {
    const { deps, store } = makeDeps();
    const parent = { sessionId: "ses_parent2", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    store.sessionsById.set(parent.sessionId, parent);
    store.rememberDelivery(parent.sessionId, -100, 555);
    const child = { sessionId: "ses_child_known", parentId: parent.sessionId, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    store.sessionsById.set(child.sessionId, child);
    await handleEvent({ type: "session.idle", data: { sessionID: child.sessionId } }, deps);
    expect(store.resolveThreadId(child.sessionId)).toBe(555);
    expect(child.targetThreadId).toBe(555);
  });

  test("a child session is delivered to the parent topic without taking its route", async () => {
    const { deps, store } = makeDeps();
    const parent = { sessionId: "ses_parent", topicTitle: "Padre", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    store.sessionsById.set(parent.sessionId, parent);
    store.rememberDelivery(parent.sessionId, -100, 777);
    store.rememberActiveRoute(-100, 777, parent.sessionId);
    deps.oc.client.session.get = async () => ({ data: { id: "ses_child_thread", parentID: parent.sessionId, title: "Hijo" } });
    await handleEvent({ type: "session.idle", data: { sessionID: "ses_child_thread" } }, deps);
    expect(store.resolveChatId("ses_child_thread")).toBe(-100);
    expect(store.resolveThreadId("ses_child_thread")).toBe(777);
    expect(store.findSessionById("ses_child_thread")?.targetThreadId).toBe(777);
    expect(store.getActiveSession(-100, 777)?.sessionId).toBe(parent.sessionId);
  });
});

describe("compaction notices", () => {
  test("start and end share one message instead of sending two", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_compact_once";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    store.sessionsById.set(sid, s);
    store.chatBySession.set(sid, 100);
    const sent: string[] = [];
    const edits: Array<{ id: number; html: string }> = [];
    deps.tg.sendRichMessage = async (_c: number, html: string) => { sent.push(html); return { message_id: 500 + sent.length }; };
    deps.tg.editRichMessage = async (_c: number, id: number, html: string) => { edits.push({ id, html }); return {}; };
    await handleEvent({ type: "session.compaction.started", data: { sessionID: sid } }, deps);
    await handleEvent({ type: "session.compaction.ended", data: { sessionID: sid, text: "resumen" } }, deps);
    expect(sent.length).toBe(1);
    expect(edits.length).toBe(1);
    expect(edits[0].id).toBe(501);
    expect(edits[0].html).toContain("Compactación completada");
    expect(edits[0].html).toContain("resumen");
    expect(s.compactionMessageId).toBeUndefined();
  });

  test("a live status card absorbs the notice without opening a message", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_compact_live";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, statusMessageId: 42 } as any;
    store.sessionsById.set(sid, s);
    store.chatBySession.set(sid, 100);
    let sent = 0;
    let updated = 0;
    deps.tg.sendRichMessage = async () => { sent++; return { message_id: 1 }; };
    deps.updateStatus = async () => { updated++; };
    await handleEvent({ type: "session.compaction.started", data: { sessionID: sid } }, deps);
    await handleEvent({ type: "session.compaction.ended", data: { sessionID: sid, text: "x" } }, deps);
    expect(sent).toBe(0);
    expect(updated).toBeGreaterThanOrEqual(2);
  });
});

describe("retry notices", () => {
  test("retry-scheduled notice carries the session header", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_retry_notice";
    const s = { sessionId: sid, topicTitle: "CyberSec", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any;
    store.sessionsById.set(sid, s);
    store.chatBySession.set(sid, 100);
    const sent: string[] = [];
    const sentOpts: any[] = [];
    deps.tg.sendRichMessage = async (_chatId: number, html: string, opts?: any) => { sent.push(html); sentOpts.push(opts); return { message_id: 1 }; };
    await handleEvent({
      type: "session.retry.scheduled",
      data: { sessionID: s.sessionId, attempt: 2, delay: 60000, reason: "provider returned error 503" },
    }, deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("CyberSec");
    expect(sent[0]).toMatch(/ID: [0-9a-f]{6}\b/);
    expect(sent[0]).toContain("🔌 Error temporal del proveedor");
    expect(sent[0]).toContain("Reintento 2 programado");
    expect(sentOpts[0]).toEqual({});
  });

  test("deletes the retry error card when the retry succeeds", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_retry_ok";
    store.sessionsById.set(sid, { sessionId: sid, topicTitle: "Retry", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false } as any);
    store.chatBySession.set(sid, 100);
    const sent: string[] = [];
    const deleted: number[] = [];
    deps.tg.sendRichMessage = async (_chatId: number, html: string) => { sent.push(html); return { message_id: 42 }; };
    deps.tg.deleteMessage = async (_chatId: number, messageId: number) => { deleted.push(messageId); return true; };
    await handleEvent({ type: "session.retry.scheduled", data: { sessionID: sid, attempt: 1, delay: 1000, reason: "provider error" } }, deps);
    sent.length = 0;
    await handleEvent({ type: "session.execution.succeeded", data: { sessionID: sid } }, deps);
    expect(deleted).toEqual([42]);
    expect(sent).toHaveLength(0);
  });

  test("retry notice goes to the bound topic even when the session is not in memory", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_retry_topic";
    store.rememberDelivery(sid, 100, 777);
    const sentOpts: any[] = [];
    deps.tg.sendRichMessage = async (_chatId: number, _html: string, opts?: any) => { sentOpts.push(opts); return { message_id: 1 }; };
    await handleEvent({
      type: "session.retry.scheduled",
      data: { sessionID: sid, attempt: 1, delay: 1000, reason: "provider returned error 503" },
    }, deps);
    expect(sentOpts[0]).toEqual({ message_thread_id: 777 });
  });
});

describe("handleEvent", () => {
  test("captures todos from the todowrite tool (OpenCode 2.3.0 has no todo.updated)", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_todo", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 100,
    } as any;
    store.sessionsById.set("ses_todo", session);
    store.chatBySession.set("ses_todo", 100);

    await handleEvent({
      type: "session.tool.called",
      data: {
        sessionID: "ses_todo", id: "call_1", name: "todowrite",
        input: { todos: [
          { content: "Preparar", status: "completed" },
          { content: "Revisar", status: "in_progress" },
          { content: "Terminar", status: "pending" },
        ] },
      },
    }, deps);
    expect(store.getTodos("ses_todo")).toEqual([
      { content: "Preparar", status: "completed", priority: "medium" },
      { content: "Revisar", status: "in_progress", priority: "medium" },
      { content: "Terminar", status: "pending", priority: "medium" },
    ]);

    // Real OpenCode 2.3.0 omits `name` on tool.success and puts the items in
    // metadata.todos — the checklist must still update.
    await handleEvent({
      type: "session.tool.success",
      data: {
        sessionID: "ses_todo", id: "call_1",
        metadata: { todos: [
          { content: "Preparar", status: "completed" },
          { content: "Revisar", status: "completed" },
          { content: "Terminar", status: "completed" },
        ] },
      },
    }, deps);
    expect(store.getTodos("ses_todo").every((t) => t.status === "completed")).toBe(true);
  });

  test("an empty todo list clears the checklist", async () => {
    const { deps, store } = makeDeps();
    store.rememberTodos("ses_clear", [{ content: "Viejo", status: "pending", priority: "medium" }]);
    await handleEvent({
      type: "session.tool.called",
      data: { sessionID: "ses_clear", id: "c1", name: "todowrite", input: { todos: [] } },
    }, deps);
    expect(store.getTodos("ses_clear")).toEqual([]);
  });

  test("keeps supporting the legacy todo.updated event", async () => {
    const { deps, store } = makeDeps();
    await handleEvent({
      type: "todo.updated",
      data: { sessionID: "ses_legacy", todos: [{ content: "Viejo", status: "in_progress", priority: "high" }] },
    }, deps);
    expect(store.getTodos("ses_legacy")).toEqual([{ content: "Viejo", status: "in_progress", priority: "high" }]);
  });

  test("coalesces text deltas into a single updateStatus call", async () => {
    const { deps, store } = makeDeps();
    let updates = 0;
    deps.updateStatus = async () => { updates++; };
    const session = {
      sessionId: "ses_delta", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 100,
    } as any;
    store.sessionsById.set("ses_delta", session);
    store.chatBySession.set("ses_delta", 100);
    for (let i = 0; i < 5; i++) {
      await handleEvent({ type: "session.text.delta", data: { sessionID: "ses_delta", delta: "x" } }, deps);
    }
    await new Promise((r) => setTimeout(r, 3100)); // STREAM_FLUSH_MS + margin
    expect(session.buffer).toBe("xxxxx");
    expect(updates).toBe(1);
  });

  test("does not throw on session.text.started without in-memory session", async () => {
    const { deps } = makeDeps();
    await handleEvent({ type: "session.text.started", data: { sessionID: "ses_unknown" } }, deps);
    expect(true).toBe(true);
  });

  test("does not throw on permission.asked with missing fields", async () => {
    const { deps } = makeDeps();
    await handleEvent({ type: "permission.asked", data: {} }, deps);
    expect(true).toBe(true);
  });

  test("does not throw on session.idle", async () => {
    const { deps } = makeDeps();
    await handleEvent({ type: "session.idle", data: { sessionID: "ses_unknown" } }, deps);
    expect(true).toBe(true);
  });

  test("does not throw on unknown event type", async () => {
    const { deps } = makeDeps();
    await handleEvent({ type: "foo.bar", data: {} }, deps);
    expect(true).toBe(true);
  });

  test("stores a provider failure on the session before closing the card", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_fail", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 100, statusFinished: false,
    } as any;
    store.sessionsById.set("ses_fail", session);
    store.chatBySession.set("ses_fail", 100);
    let finished = 0;
    deps.finishStatus = async (_chatId: number, s: any) => { finished++; expect(s.lastTurnError).toContain("provider exploded"); };
    await handleEvent({ type: "session.execution.failed", data: { sessionID: "ses_fail", error: { message: "provider exploded" } } }, deps);
    expect(session.lastTurnError).toContain("provider exploded");
    expect(finished).toBe(1);
  });

  test("does not auto-retry a prompt restored from disk", async () => {
    const { deps, store } = makeDeps();
    store.rememberLastChat("ses_old", 123);
    store.rememberLastPrompt("ses_old", "prompt viejo");
    let prompts = 0;
    deps.oc.prompt = async () => { prompts++; };
    await handleEvent(
      { type: "session.execution.failed", data: { sessionID: "ses_old", error: { message: "rate limit exceeded" } } },
      deps,
    );
    expect(prompts).toBe(0);
    expect(deps.tg.sent.some((text: string) => text.includes("rate limit exceeded"))).toBe(true);
  });
});

describe("text.ended final delivery", () => {
  test("delivers one final answer per turn even with multiple text.ended parts", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_parts",
      buffer: "respuesta completa",
      reasoningBuffer: "",
      toolCalls: [],
      toolCallDetails: [],
      stopped: false,
      targetChatId: 100,
      promptStartTime: 1000,
      statusFinished: false,
    } as any;
    store.sessionsById.set("ses_parts", session);
    store.chatBySession.set("ses_parts", 100);
    store.lastPromptBySession.set("ses_parts", "haz algo");
    noteTelegramPrompt("ses_parts", "haz algo");

    const sent = (deps.tg as any).sent as string[];
    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_parts", assistantMessageID: "msg_a", text: "parte 1" } }, deps);
    const afterFirst = sent.length;
    expect(afterFirst).toBeGreaterThan(0);
    expect(session.lastFinalDeliveredPromptStart).toBe(1000);

    // A second text.ended part of the SAME assistant message (same msg id,
    // different partial text) must be ignored — one final answer per message.
    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_parts", assistantMessageID: "msg_a", text: "parte 2" } }, deps);
    expect(sent.length).toBe(afterFirst);

    // A new user prompt + new assistant message is allowed to deliver again.
    noteTelegramPrompt("ses_parts", "otra pregunta");
    session.promptStartTime = 2000;
    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_parts", assistantMessageID: "msg_c", text: "nueva respuesta" } }, deps);
    expect(sent.length).toBeGreaterThan(afterFirst);
  });
});

describe("one message per turn", () => {
  test("does not send a second answer message when the turn has a card", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_one_msg",
      buffer: "respuesta final del turno",
      reasoningBuffer: "",
      toolCalls: [],
      toolCallDetails: [],
      stopped: false,
      targetChatId: 100,
      promptStartTime: 1000,
      statusFinished: false,
      transcriptMessageId: 500,
    } as any;
    store.sessionsById.set("ses_one_msg", session);
    store.chatBySession.set("ses_one_msg", 100);
    store.lastPromptBySession.set("ses_one_msg", "haz algo");
    noteTelegramPrompt("ses_one_msg", "haz algo");
    deps.settings = { get: () => ({ longAnswerDelivery: "message", showFinalInCard: false, autoArtifacts: false, voiceTranscription: false }) } as any;
    deps.transcript = { addBlock: () => {} } as any;
    deps.publishCard = async () => {};
    const sent = (deps.tg as any).sent as string[];
    sent.length = 0;

    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_one_msg", assistantMessageID: "msg_one", text: "respuesta final del turno" } }, deps);

    // The card already carries the answer: no standalone copy in the chat.
    expect(sent).toHaveLength(0);
  });
});

describe("TUI prompts without an in-memory session", () => {
  test("the prompt and its answer still reach Telegram", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_tui_only";
    // Bound to the chat, but no ChatSession object in memory (e.g. after a restart).
    store.rememberDelivery(sid, 100, undefined);
    deps.settings = { get: () => ({ showTuiPrompts: true, autoArtifacts: false, voiceTranscription: false }) } as any;
    const sent = (deps.tg as any).sent as string[];

    await handleEvent({ type: "session.inbox.enqueued", data: { sessionID: sid, item: { type: "user", payload: { text: "hola desde la tui" } }, inboxID: "inbox_1" } }, deps);
    await handleEvent({ type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "msg_tui", text: "respuesta de la tui" } }, deps);

    expect(sent.some((html) => html.includes("respuesta de la tui"))).toBe(true);
  });
});

describe("encrypted reasoning", () => {
  test("a reasoning part with encrypted native content marks the turn", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_encrypted", buffer: "respuesta", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false,
      targetChatId: 100, promptStartTime: 1000,
    } as any;
    store.sessionsById.set("ses_encrypted", session);
    store.chatBySession.set("ses_encrypted", 100);
    store.lastPromptBySession.set("ses_encrypted", "haz algo");
    noteTelegramPrompt("ses_encrypted", "haz algo");
    deps.oc.client.session.message.get = async () => ({
      content: [
        { type: "reasoning", text: "", native: { itemId: "rs_1", reasoningEncryptedContent: "rt1.0.cifrado" } },
        { type: "text", text: "respuesta" },
      ],
    });

    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_encrypted", assistantMessageID: "msg_e", text: "respuesta" } }, deps);

    expect(session.reasoningUnavailable).toBe(true);
  });
});

describe("rate-limit reset in retry notices", () => {
  test("the retry notice shows when the provider limit resets", async () => {
    const { deps, store } = makeDeps();
    const sid = "ses_reset_notice";
    store.rememberDelivery(sid, 100, undefined);
    await handleEvent({ type: "session.retry.scheduled", data: { sessionID: sid, attempt: 1, delay: 60_000, reason: "429 rate limit; retry after 120" } }, deps);
    const sent = (deps.tg as any).sent as string[];
    expect(sent.at(-1)).toContain("Límite se reinicia");
  });
});

describe("model fallback", () => {
  function fallbackSetup(model = { id: "deepseek-v4.1-flash-free", providerID: "opencode" }) {
    const { deps, store } = makeDeps();
    const sid = "ses_fallback";
    const session = {
      sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false,
      targetChatId: 100, model, promptStartTime: 1000, statusFinished: false,
    } as any;
    store.sessionsById.set(sid, session);
    store.chatBySession.set(sid, 100);
    store.lastPromptBySession.set(sid, "haz algo");
    deps.config = { FALLBACK_MODEL: "opencode/subq-savant-1.4-free", AUTO_RETRY_ENABLED: true } as any;
    const switched: any[] = [];
    deps.oc.switchModel = async (sessionId: string, next: any) => { switched.push({ sessionId, next }); };
    return { deps, session, switched, sid };
  }

  test("a rate-limit failure switches the session to the fallback model", async () => {
    const { deps, session, switched, sid } = fallbackSetup();
    const { notePromptSent, resetAutoRetryForTests } = await import("../src/autoretry.js");
    notePromptSent(sid, "haz algo");
    await handleEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { message: "429 rate limit exceeded" } } }, deps);
    expect(switched).toEqual([{ sessionId: sid, next: { providerID: "opencode", id: "subq-savant-1.4-free" } }]);
    expect(session.model.id).toBe("subq-savant-1.4-free");
    resetAutoRetryForTests();
  });

  test("walks a comma-separated fallback list until one accepts the switch", async () => {
    const { deps, session, switched, sid } = fallbackSetup();
    deps.config = { FALLBACK_MODEL: "opencode/broken-free, opencode/second-free", AUTO_RETRY_ENABLED: true } as any;
    deps.oc.switchModel = async (sessionId: string, next: any) => {
      switched.push({ sessionId, next });
      if (next.id === "broken-free") throw new Error("model unavailable");
    };
    const { notePromptSent, resetAutoRetryForTests } = await import("../src/autoretry.js");
    notePromptSent(sid, "haz algo");
    await handleEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { message: "429 rate limit exceeded" } } }, deps);
    expect(switched.map((x) => x.next.id)).toEqual(["broken-free", "second-free"]);
    expect(session.model.id).toBe("second-free");
    resetAutoRetryForTests();
  });

  test("skips fallbacks equal to the current model", async () => {
    const { deps, switched, sid } = fallbackSetup({ id: "a-free", providerID: "opencode" });
    deps.config = { FALLBACK_MODEL: "opencode/a-free, opencode/b-free", AUTO_RETRY_ENABLED: true } as any;
    const { notePromptSent, resetAutoRetryForTests } = await import("../src/autoretry.js");
    notePromptSent(sid, "haz algo");
    await handleEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { message: "429 rate limit exceeded" } } }, deps);
    expect(switched.map((x) => x.next.id)).toEqual(["b-free"]);
    resetAutoRetryForTests();
  });

  test("no switch when the session already runs the fallback", async () => {
    const { deps, switched, sid } = fallbackSetup({ id: "subq-savant-1.4-free", providerID: "opencode" });
    const { notePromptSent, resetAutoRetryForTests } = await import("../src/autoretry.js");
    notePromptSent(sid, "haz algo");
    await handleEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { message: "429 rate limit exceeded" } } }, deps);
    expect(switched).toEqual([]);
    resetAutoRetryForTests();
  });
});

describe("reasoning text delivery", () => {
  test("text.ended recovers reasoning parts the stream did not send", async () => {
    const { deps, store } = makeDeps();
    const { createTurnActivity } = await import("../src/activity.js");
    const activity = createTurnActivity();
    const session = {
      sessionId: "ses_reason_parts", buffer: "respuesta", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false,
      targetChatId: 100, promptStartTime: 1000, activity,
    } as any;
    store.sessionsById.set("ses_reason_parts", session);
    store.chatBySession.set("ses_reason_parts", 100);
    store.lastPromptBySession.set("ses_reason_parts", "haz algo");
    noteTelegramPrompt("ses_reason_parts", "haz algo");
    // The provider sends reasoning as message parts only: started/delta/ended
    // carry no text, exactly what happened with subq-savant.
    deps.oc.client.session.message.get = async () => ({
      parts: [
        { type: "reasoning", text: "PRIMER PENSAMIENTO" },
        { type: "reasoning", text: "SEGUNDO PENSAMIENTO" },
        { type: "text", text: "respuesta" },
      ],
    });

    await handleEvent({ type: "session.text.ended", data: { sessionID: "ses_reason_parts", assistantMessageID: "msg_r", text: "respuesta" } }, deps);

    expect(session.reasoningBuffer).toContain("PRIMER PENSAMIENTO");
    expect(session.reasoningBuffer).toContain("SEGUNDO PENSAMIENTO");
    expect(activity.entries.some((e: any) => e.kind === "thought" && e.detail.includes("SEGUNDO PENSAMIENTO"))).toBe(true);
  });

  function reasoningSession(store: any) {
    const session = {
      sessionId: "ses_reason", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false,
      targetChatId: 100, activity: undefined as any,
    } as any;
    store.sessionsById.set("ses_reason", session);
    store.chatBySession.set("ses_reason", 100);
    return session;
  }

  test("reasoning.ended fills the thought and the reasoning buffer", async () => {
    const { deps, store } = makeDeps();
    const { createTurnActivity } = await import("../src/activity.js");
    const session = reasoningSession(store);
    session.activity = createTurnActivity();
    await handleEvent({ type: "session.reasoning.started", data: { sessionID: "ses_reason", assistantMessageID: "m1", ordinal: 0 } }, deps);
    await handleEvent({ type: "session.reasoning.ended", data: { sessionID: "ses_reason", assistantMessageID: "m1", ordinal: 0, text: "PENSAMIENTO COMPLETO" } }, deps);
    const thought = session.activity.entries.find((e: any) => e.kind === "thought");
    expect(thought?.detail).toContain("PENSAMIENTO COMPLETO");
    expect(session.reasoningBuffer).toContain("PENSAMIENTO COMPLETO");
  });

  test("ended replaces the streamed fragment instead of duplicating it", async () => {
    const { deps, store } = makeDeps();
    const { createTurnActivity } = await import("../src/activity.js");
    const session = reasoningSession(store);
    session.activity = createTurnActivity();
    await handleEvent({ type: "session.reasoning.started", data: { sessionID: "ses_reason", assistantMessageID: "m1", ordinal: 0 } }, deps);
    await handleEvent({ type: "session.reasoning.delta", data: { sessionID: "ses_reason", assistantMessageID: "m1", ordinal: 0, delta: "PENSAMIENTO " } }, deps);
    await handleEvent({ type: "session.reasoning.ended", data: { sessionID: "ses_reason", assistantMessageID: "m1", ordinal: 0, text: "PENSAMIENTO COMPLETO" } }, deps);
    expect(session.reasoningBuffer).toBe("PENSAMIENTO COMPLETO");
    expect(session.reasoningBuffer).not.toContain("---");
  });
});

describe("model capture in stats", () => {
  test("captures model from the assistant message when session has no model", async () => {
    const { deps, store } = makeDeps();
    // Make message.get return a model (restored session has no s.model).
    (deps.oc as any).client.session.message.get = async () => ({
      modelID: "glyph-cluster", providerID: "kilo", time: { completed: Date.now() },
    });
    const session = {
      sessionId: "ses_model", buffer: "answer", reasoningBuffer: "", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 100, promptStartTime: Date.now() - 5000, statusFinished: false,
    } as any;
    store.sessionsById.set("ses_model", session);
    store.chatBySession.set("ses_model", 100);
    noteTelegramPrompt("ses_model", "test prompt");

    await handleEvent({ type: "session.text.ended", data: {
      sessionID: "ses_model", assistantMessageID: "m1", text: "answer",
    } }, deps);

    // The session now knows its model, so subsequent stats use it (not unknown).
    expect(session.model).toBeDefined();
    expect(session.model.providerID).toBe("kilo");
    expect(session.model.id).toBe("glyph-cluster");
  });
});

describe("separate answer delivery", () => {
  const base = { showFinalInCard: false, longAnswerDelivery: "auto", longAnswerThreshold: 1800, displayMode: "unified" };

  test("unified mode does not spam a second message for long answers", () => {
    expect(wantsSeparateAnswer(base, "x".repeat(3000))).toBe(false);
    // Explicit user choice is still honoured.
    expect(wantsSeparateAnswer({ ...base, longAnswerDelivery: "message" }, "corto")).toBe(true);
  });

  test("flexible mode keeps the historic auto behaviour", () => {
    expect(wantsSeparateAnswer({ ...base, displayMode: "flexible" }, "x".repeat(2000))).toBe(true);
    expect(wantsSeparateAnswer({ ...base, displayMode: "flexible" }, "corto")).toBe(false);
  });

  test("duplicate text.ended does not clear retry state for current turn", async () => {
    const { notePromptSent, dispatchRetry, isAutoRetryScheduled, resetAutoRetryForTests } = await import("../src/autoretry.js");
    const { noteTelegramPrompt } = await import("../src/events.js");
    resetAutoRetryForTests();
    const { deps, store } = makeDeps();
    const sid = "ses_duplicate_retry";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, lastFinalMessageId: "msg1" } as any;
    store.sessionsById.set(sid, s);
    store.rememberSessionChat(sid, 123);
    noteTelegramPrompt(sid, "prompt actual");
    notePromptSent(sid, "prompt actual");
    dispatchRetry(sid, 60_000, async () => {});
    expect(isAutoRetryScheduled(sid)).toBe(true);

    await handleEvent({ type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "msg1", text: "" } } as any, deps);

    expect(isAutoRetryScheduled(sid)).toBe(true);
    resetAutoRetryForTests();
  });

  test("auto-retry resets turn bookkeeping before dispatching", async () => {
    const { resetAutoRetryForTests } = await import("../src/autoretry.js");
    resetAutoRetryForTests();
    const { deps, store } = makeDeps();
    (deps as any).config = { AUTO_RETRY_ENABLED: true, RETRY_BACKOFF_BASE_MS: 10, RETRY_BACKOFF_MAX_MS: 10, RETRY_BACKOFF_FACTOR: 1, AUTO_RETRY_MAX_ATTEMPTS: 3, AUTO_RETRY_MAX_AGE_MS: 60000 };
    const sid = "ses_auto_retry_bookkeeping";
    const s = { sessionId: sid, buffer: "resto del turno", reasoningBuffer: "razón", toolCalls: [], toolCallDetails: [], stopped: true, promptStartTime: 1, lastFinalMessageId: "msg_old" } as any;
    store.sessionsById.set(sid, s);
    store.rememberSessionChat(sid, 123);
    store.rememberDelivery(sid, 123, 7);
    store.rememberLastPrompt(sid, "hola");
    const { noteTelegramPrompt } = await import("../src/events.js");
    const { notePromptSent } = await import("../src/autoretry.js");
    noteTelegramPrompt(sid, "hola");
    notePromptSent(sid, "hola");
    const prompts: unknown[] = [];
    deps.oc.prompt = async (...args: unknown[]) => { prompts.push(args); };

    await handleEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { message: "429 Too Many Requests" } } } as any, deps);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(prompts).toEqual([[sid, "hola"]]);
    expect(s.promptStartTime).toBeGreaterThan(1);
    expect(s.buffer).toBe("");
    expect(s.reasoningBuffer).toBe("");
    expect(s.stopped).toBe(false);
    resetAutoRetryForTests();
  });

  test("answer embedded in the card is never duplicated", () => {
    expect(wantsSeparateAnswer({ ...base, showFinalInCard: true }, "x".repeat(3000))).toBe(false);
  });
});

describe("TUI prompt routing", () => {
  test("a TUI prompt goes to the card prompt line, not a standalone message", async () => {
    const { deps, store } = makeDeps();
    deps.settings.get = (() => ({ showTuiPrompts: true })) as any;
    deps.startStatus = (async () => {}) as any;
    deps.publishCard = (async () => {}) as any;
    const s = {
      sessionId: "ses_tui", buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 100,
    } as any;
    store.sessionsById.set("ses_tui", s);
    store.chatBySession.set("ses_tui", 100);
    await handleEvent({
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_tui", inboxID: "msg_tui_1", item: { type: "user", payload: { text: "explica tu progreso" } } },
    } as any, deps);
    expect((deps.tg as any).sent).toHaveLength(0);
    expect(store.lastPromptBySession.get("ses_tui")).toBe("explica tu progreso");
  });
});

describe("external form answers", () => {
  test("form.replied from the TUI updates the Telegram form in place", async () => {
    const { deps } = makeDeps();
    const edited: any[] = [];
    deps.tg.editRichMessage = async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; };
    deps.pendingForms.set(55, {
      formId: "f1", sessionId: "ses_f", chatId: 100, title: "Prueba",
      fields: [{ key: "a", title: "Campo A" }], answers: {}, submitted: false,
    } as any);
    deps.pendingFormsById.set("f1", 55);
    await handleEvent({ type: "form.replied", data: { id: "f1", sessionID: "ses_f", answer: { a: "valor TUI" } } } as any, deps);
    expect(edited).toHaveLength(1);
    expect(edited[0][2]).toContain("Formulario respondido (TUI)");
    expect(edited[0][2]).toContain("valor TUI");
    expect(deps.pendingForms.has(55)).toBe(false);
    expect(deps.pendingFormsById.has("f1")).toBe(false);
  });

  test("form.cancelled from the TUI closes the Telegram form", async () => {
    const { deps } = makeDeps();
    const edited: any[] = [];
    deps.tg.editRichMessage = async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; };
    deps.pendingForms.set(56, { formId: "f2", sessionId: "ses_f", chatId: 100, title: "Prueba", fields: [], answers: {}, submitted: false } as any);
    deps.pendingFormsById.set("f2", 56);
    await handleEvent({ type: "form.cancelled", data: { id: "f2", sessionID: "ses_f" } } as any, deps);
    expect(edited[0][2]).toContain("Formulario cancelado (TUI)");
    expect(deps.pendingForms.has(56)).toBe(false);
  });
});

describe("text.ended latency", () => {
  test("does not wait for the topic title sync", async () => {
    const { deps, store } = makeDeps();
    const session = {
      sessionId: "ses_slow_title",
      buffer: "respuesta",
      reasoningBuffer: "",
      toolCalls: [],
      toolCallDetails: [],
      stopped: false,
      targetChatId: 100,
      promptStartTime: 1000,
      statusFinished: false,
    } as any;
    store.sessionsById.set("ses_slow_title", session);
    store.chatBySession.set("ses_slow_title", 100);
    store.lastPromptBySession.set("ses_slow_title", "haz algo");
    noteTelegramPrompt("ses_slow_title", "haz algo");
    deps.syncTopicTitle = () => new Promise<void>(() => {});

    const result = await Promise.race([
      handleEvent({ type: "session.text.ended", data: { sessionID: "ses_slow_title", assistantMessageID: "msg_t", text: "respuesta" } }, deps).then(() => "done"),
      new Promise<string>((r) => setTimeout(() => r("timeout"), 300)),
    ]);
    expect(result).toBe("done");
  });
});
