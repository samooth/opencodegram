import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/store.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(TEST_ROOT, "ocg-store-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function makeSession(sessionId: string, threadId?: number): ChatSession {
  return {
    sessionId,
    buffer: "",
    reasoningBuffer: "",
    toolCalls: [],
    toolCallDetails: [],
    stopped: false,
    targetChatId: 100,
    threadId,
  };
}

describe("SessionStore routing", () => {
  test("never falls back from a topic to another tab or the main chat", () => {
    const store = new SessionStore(dataDir);
    store.sessionsByThread.set(store.routeKey(100, 10), makeSession("ses_topic_10", 10));
    store.sessionsByThread.set(store.routeKey(100, 11), makeSession("ses_topic_11", 11));
    store.sessionsByChat.set(100, makeSession("ses_main"));

    expect(store.getActiveSession(100, 10)?.sessionId).toBe("ses_topic_10");
    expect(store.getActiveSession(100, 11)?.sessionId).toBe("ses_topic_11");
    expect(store.getActiveSession(100, 12)).toBeUndefined();
    expect(store.getActiveSession(100)?.sessionId).toBe("ses_main");
  });

  test("a session can only be bound to one route", () => {
    const store = new SessionStore(dataDir);
    store.rememberSessionChat("ses_a", 100);
    store.rememberActiveRoute(100, 10, "ses_a");
    expect(store.activeSessionByRoute.get("100:10")).toBe("ses_a");

    store.rememberActiveRoute(100, 11, "ses_a");
    expect(store.activeSessionByRoute.has("100:10")).toBe(false);
    expect(store.activeSessionByRoute.get("100:11")).toBe("ses_a");
  });

  test("replacing a route moves the binding without forgetting the previous session", () => {
    const store = new SessionStore(dataDir);
    store.sessionsByThread.set(store.routeKey(100, 10), makeSession("ses_a", 10));
    store.sessionsById.set("ses_a", store.sessionsByThread.get(store.routeKey(100, 10))!);
    store.rememberSessionChat("ses_a", 100);
    store.rememberActiveRoute(100, 10, "ses_a");

    store.rememberActiveRoute(100, 10, "ses_b");
    expect(store.activeSessionByRoute.get("100:10")).toBe("ses_b");
    // Previous session remains known for reply-to/background event handling;
    // explicit deletion uses forgetSession().
    expect(store.sessionsById.has("ses_a")).toBe(true);
    expect(store.chatBySession.has("ses_a")).toBe(true);
  });

  test("persists and reloads tab bindings", () => {
    const store = new SessionStore(dataDir);
    store.rememberSessionChat("ses_a", 100);
    store.rememberActiveRoute(100, 10, "ses_a");

    const reloaded = new SessionStore(dataDir);
    expect(reloaded.activeSessionByRoute.get("100:10")).toBe("ses_a");
    expect(reloaded.threadBySession.get("ses_a")).toBe(10);
    expect(reloaded.chatBySession.get("ses_a")).toBe(100);
    // The ChatSession object itself is recreated by activateSession on demand.
    expect(reloaded.getActiveSession(100, 10)).toBeUndefined();
  });

  test("forgetSession clears every routing table", () => {
    const store = new SessionStore(dataDir);
    store.sessionsByThread.set(store.routeKey(100, 10), makeSession("ses_a", 10));
    store.sessionsById.set("ses_a", store.sessionsByThread.get(store.routeKey(100, 10))!);
    store.rememberSessionChat("ses_a", 100);
    store.rememberActiveRoute(100, 10, "ses_a");

    store.forgetSession("ses_a");
    expect(store.sessionsById.has("ses_a")).toBe(false);
    expect(store.sessionsByThread.has(store.routeKey(100, 10))).toBe(false);
    expect(store.activeSessionByRoute.has("100:10")).toBe(false);
    expect(store.chatBySession.has("ses_a")).toBe(false);
    expect(store.getActiveSession(100, 10)).toBeUndefined();
  });

  test("routeKey distinguishes main chat and topics", () => {
    const store = new SessionStore(dataDir);
    expect(store.routeKey(100, 10)).toBe("100:10");
    expect(store.routeKey(100)).toBe("100:0");
    expect(store.routeKey(100, 0)).toBe("100:0");
  });
});

describe("subagent registry", () => {
  test("lists child sessions with titles and busy state", () => {
    const s = new SessionStore(dataDir);
    s.rememberSubagent("ses_parent", "ses_child_111111", "Auditoría web");
    s.rememberSubagent("ses_parent", "ses_child_222222", "Revisión");
    s.setSessionStatus("ses_child_111111", "busy");
    const info = s.getActiveSubagents("ses_parent");
    expect(info.total).toBe(2);
    expect(info.busy).toBe(1);
    expect(info.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "ses_child_111111", title: "Auditoría web", busy: true }),
      expect.objectContaining({ sessionId: "ses_child_222222", title: "Revisión", busy: false }),
    ]));
  });
});

describe("SessionStore group multi-session routing", () => {
  test("groups keep several sessions active simultaneously in one route", () => {
    const store = new SessionStore(dataDir);
    store.sessionsById.set("ses_a", makeSession("ses_a"));
    store.sessionsById.set("ses_b", makeSession("ses_b"));

    store.rememberActiveRoute(-100, 7, "ses_a");
    store.rememberActiveRoute(-100, 7, "ses_b");

    expect(store.getActiveSessions(-100, 7).map((s) => s.sessionId).sort()).toEqual(["ses_a", "ses_b"]);
    // The last session wins as the route's default tab, but the other stays active.
    expect(store.activeSessionByRoute.get("-100:7")).toBe("ses_b");
    expect(store.findSessionById("ses_a")).toBeDefined();
  });

  test("moving a session to another group promotes a sibling tab instead of leaving a stale one", () => {
    const store = new SessionStore(dataDir);
    for (const id of ["ses_a", "ses_b"]) store.sessionsById.set(id, makeSession(id));
    store.rememberActiveRoute(-200, 1, "ses_a");
    store.rememberActiveRoute(-200, 1, "ses_b");
    // A is current again, but B remains active in the same route.
    store.rememberActiveRoute(-200, 1, "ses_a");
    store.rememberLastInteracted(-200, 1, "ses_a");
    expect(store.activeSessionByRoute.get("-200:1")).toBe("ses_a");

    // Reuse A in another group: it must leave the old route completely.
    store.rememberActiveRoute(-100, 7, "ses_a");

    expect(store.activeSessionByRoute.get("-200:1")).toBe("ses_b");
    expect(store.getActiveSessions(-200, 1).map((s) => s.sessionId)).toEqual(["ses_b"]);
    expect(store.getActiveSessions(-100, 7).map((s) => s.sessionId)).toEqual(["ses_a"]);
    // @tag in the old group must not keep routing to the session that left.
    expect(store.getLastInteractedSession(-200, 1)).toBe("ses_b");
  });

  test("a private route never lists the previous session after a switch", () => {
    const store = new SessionStore(dataDir);
    store.sessionsById.set("ses_a", makeSession("ses_a"));
    store.sessionsById.set("ses_b", makeSession("ses_b"));
    store.rememberActiveRoute(42, undefined, "ses_a");
    store.rememberActiveRoute(42, undefined, "ses_b");
    expect(store.getActiveSessions(42).map((s) => s.sessionId)).toEqual(["ses_b"]);
    expect(store.getActiveSession(42)?.sessionId).toBe("ses_b");
  });

  test("last interacted is scoped to the exact route, not the whole chat", () => {
    const store = new SessionStore(dataDir);
    store.rememberLastInteracted(-100, 7, "ses_topic");
    expect(store.getLastInteractedSession(-100, 7)).toBe("ses_topic");
    // The General topic has no session of its own: never steal the topic one.
    expect(store.getLastInteractedSession(-100)).toBeUndefined();
    store.rememberLastInteracted(-100, undefined, "ses_general");
    expect(store.getLastInteractedSession(-100)).toBe("ses_general");
  });

  test("moving a session to a private chat clears it from the group tabs", () => {
    const store = new SessionStore(dataDir);
    for (const id of ["ses_a", "ses_b"]) store.sessionsById.set(id, makeSession(id));
    store.rememberActiveRoute(-200, 1, "ses_b");
    store.rememberActiveRoute(-200, 1, "ses_a");
    expect(store.activeSessionByRoute.get("-200:1")).toBe("ses_a");

    store.rememberActiveRoute(42, undefined, "ses_a");

    expect(store.getActiveSessions(-200, 1).map((s) => s.sessionId)).toEqual(["ses_b"]);
    expect(store.activeSessionByRoute.get("-200:1")).toBe("ses_b");
    expect(store.getActiveSessions(42).map((s) => s.sessionId)).toEqual(["ses_a"]);
  });
});

describe("SessionStore reply-to routing", () => {
  test("findSessionByAnyMessage resolves from the explicit map", () => {
    const store = new SessionStore(dataDir);
    store.sessionsById.set("ses_a", makeSession("ses_a"));
    store.rememberMessageSession(100, 555, "ses_a");
    expect(store.findSessionByAnyMessage(100, 555)).toBe("ses_a");
    expect(store.findSessionByAnyMessage(100, 999)).toBeUndefined();
    // A different chat is a different message id space.
    expect(store.findSessionByAnyMessage(200, 555)).toBeUndefined();
  });

  test("findSessionByAnyMessage trusts the persisted map after a restart (empty memory)", () => {
    const store = new SessionStore(dataDir);
    store.rememberMessageSession(100, 555, "ses_a");
    // Restart simulation: no session in memory, but the mapping is on disk.
    const reloaded = new SessionStore(dataDir);
    // Reply routing must still resolve the id so activateSession can revive
    // the session from the OpenCode server.
    expect(reloaded.findSessionByAnyMessage(100, 555)).toBe("ses_a");
  });

  test("threaded mode: each topic resolves to its own session after reload", () => {
    const store = new SessionStore(dataDir);
    store.rememberSessionChat("ses_topic_10", 100);
    store.rememberSessionChat("ses_topic_11", 100);
    store.rememberActiveRoute(100, 10, "ses_topic_10");
    store.rememberActiveRoute(100, 11, "ses_topic_11");

    const reloaded = new SessionStore(dataDir);
    // Each tab keeps its own persisted binding.
    expect(reloaded.activeSessionByRoute.get("100:10")).toBe("ses_topic_10");
    expect(reloaded.activeSessionByRoute.get("100:11")).toBe("ses_topic_11");
    // Cross-tab isolation: a message id in one topic must not resolve to the
    // other topic's session via the thread fallback.
    expect(reloaded.findSessionByAnyMessage(100, 999, 10)).toBe("ses_topic_10");
    expect(reloaded.findSessionByAnyMessage(100, 999, 11)).toBe("ses_topic_11");
    // The main chat (no thread) is a distinct route and does not collide.
    expect(reloaded.findSessionByAnyMessage(100, 999, undefined)).toBeUndefined();
  });

  test("private single-session chat: reply falls back to the tab's session", () => {
    const store = new SessionStore(dataDir);
    store.rememberSessionChat("ses_private", 100);
    store.rememberActiveRoute(100, undefined, "ses_private");
    // A bot message that was never explicitly mapped still routes to the
    // session bound to this (private, main) chat.
    expect(store.findSessionByAnyMessage(100, 4242)).toBe("ses_private");
    // A different chat does not inherit it.
    expect(store.findSessionByAnyMessage(200, 4242)).toBeUndefined();
  });

  test("findSessionByAnyMessage uses threadBySession when message is unmapped", () => {
    const store = new SessionStore(dataDir);
    store.rememberSessionChat("ses_topic", 100);
    store.threadBySession.set("ses_topic", 42);
    store.chatBySession.set("ses_topic", 100);
    // No explicit message map, but the topic has a session binding.
    expect(store.findSessionByAnyMessage(100, 9999, 42)).toBe("ses_topic");
    // Different topic does not inherit it.
    expect(store.findSessionByAnyMessage(100, 9999, 99)).toBeUndefined();
  });

  test("findSessionByAnyMessage recovers from dashboard/status/card ids", () => {
    const store = new SessionStore(dataDir);
    store.dashboardByRoute.set("r1", { sessionId: "ses_dash", chatId: 100, threadId: 5, messageId: 111 });
    store.rememberStatusMessage("ses_status", 100, 5, 222);
    const s = makeSession("ses_card");
    s.statusMessageId = 333;
    s.transcriptMessageId = 333;
    store.sessionsById.set("ses_card", s);
    store.rememberSessionChat("ses_card", 100);
    expect(store.findSessionByAnyMessage(100, 111)).toBe("ses_dash");
    expect(store.findSessionByAnyMessage(100, 222)).toBe("ses_status");
    expect(store.findSessionByAnyMessage(100, 333)).toBe("ses_card");
    expect(store.findSessionByAnyMessage(100, 444)).toBeUndefined();
  });

  test("findSessionByAnyMessage falls back to dashboard, status and card ids", () => {
    const store = new SessionStore(dataDir);
    // Dashboard (M1).
    store.setDashboard(100, 10, "ses_dash", 111);
    expect(store.findSessionByAnyMessage(100, 111)).toBe("ses_dash");
    // Status registry.
    store.rememberStatusMessage("ses_status", 100, 10, 222);
    expect(store.findSessionByAnyMessage(100, 222)).toBe("ses_status");
    // In-memory session card ids.
    const s = makeSession("ses_card");
    s.transcriptMessageId = 333;
    s.lastFinalTelegramMessageId = 444;
    store.sessionsById.set("ses_card", s);
    expect(store.findSessionByAnyMessage(100, 333)).toBe("ses_card");
    expect(store.findSessionByAnyMessage(100, 444)).toBe("ses_card");
    // Another chat never matches an in-memory card of a different chat.
    expect(store.findSessionByAnyMessage(300, 333)).toBeUndefined();
  });

  test("forgetChatBindings drops every table entry of a dead chat", () => {
    const store = new SessionStore(dataDir);
    const s = makeSession("ses_a");
    s.transcriptMessageId = 333;
    store.sessionsById.set("ses_a", s);
    store.rememberSessionChat("ses_a", 100);
    store.rememberActiveRoute(100, 10, "ses_a");
    store.rememberLastInteracted(100, 10, "ses_a");
    store.rememberMessageSession(100, 555, "ses_a");
    store.setDashboard(100, 10, "ses_a", 111);
    store.rememberStatusMessage("ses_a", 100, 10, 222);

    store.forgetChatBindings(100);
    expect(store.activeSessionByRoute.has("100:10")).toBe(false);
    expect(store.messageToSession.has("100:555")).toBe(false);
    expect(store.dashboardByRoute.has("100:10")).toBe(false);
    expect(store.chatBySession.has("ses_a")).toBe(true); // chat memory is not a binding
    // Rebinding after cleanup works normally.
    store.rememberActiveRoute(100, 10, "ses_a");
    expect(store.activeSessionByRoute.get("100:10")).toBe("ses_a");
  });

  test("forgetChatBindings keeps other chats untouched", () => {
    const store = new SessionStore(dataDir);
    store.rememberMessageSession(100, 555, "ses_a");
    store.rememberMessageSession(200, 555, "ses_b");
    store.forgetChatBindings(100);
    expect(store.messageToSession.has("100:555")).toBe(false);
    expect(store.messageToSession.has("200:555")).toBe(true);
  });
});

describe("SessionStore pending-edit snapshots", () => {
  test("snapshot round-trips through disk and survives restarts", () => {
    const store = new SessionStore(dataDir);
    const edits = [{ id: "t1", name: "edit", input: JSON.stringify({ filePath: "src/a.ts" }), status: "success" }];
    store.rememberPendingEdits(100, 777, "ses_x", edits);
    expect(store.getPendingEditsSnapshot(100, 777)?.sessionId).toBe("ses_x");
    expect(store.getPendingEditsSnapshot(100, 777)?.edits?.length).toBe(1);
    expect(store.getPendingEditsSnapshot(100, 777)?.sessionId).toBe("ses_x");

    const reloaded = new SessionStore(dataDir);
    const snap = reloaded.getPendingEditsSnapshot(100, 777);
    expect(snap?.sessionId).toBe("ses_x");
    expect(snap?.edits?.[0].name).toBe("edit");
    expect(JSON.parse(snap?.edits?.[0].input ?? "{}").filePath).toBe("src/a.ts");
  });

  test("the same message id in another chat keeps its own snapshot", () => {
    const store = new SessionStore(dataDir);
    store.rememberPendingEdits(100, 555, "ses_group", [{ id: "g", name: "edit" }]);
    store.rememberPendingEdits(200, 555, "ses_private", [{ id: "p", name: "edit" }]);
    expect(store.getPendingEditsSnapshot(100, 555)?.sessionId).toBe("ses_group");
    expect(store.getPendingEditsSnapshot(200, 555)?.sessionId).toBe("ses_private");
    const reloaded = new SessionStore(dataDir);
    expect(reloaded.getPendingEditsSnapshot(100, 555)?.sessionId).toBe("ses_group");
    expect(reloaded.getPendingEditsSnapshot(200, 555)?.sessionId).toBe("ses_private");
  });

  test("legacy message-id-only snapshots are dropped on load", () => {
    const store = new SessionStore(dataDir);
    store.rememberPendingEdits(300, 888, "ses_new", [{ id: "t", name: "edit" }]);
    // Simulate the old format: a numeric key without a chat id.
    writeFileSync(join(dataDir, "pendingEdits.json"), JSON.stringify({
      "888": { sessionId: "ses_legacy" },
      "300:888": { sessionId: "ses_new" },
    }));
    const reloaded = new SessionStore(dataDir);
    expect(reloaded.getPendingEditsSnapshot(300, 888)?.sessionId).toBe("ses_new");
    // The legacy entry cannot be resolved to any chat and is not loaded.
    expect([...reloaded.pendingEditsByMessage.keys()]).toEqual(["300:888"]);
  });

  test("keeps only the newest snapshots", () => {
    const store = new SessionStore(dataDir);
    for (let i = 0; i < 205; i++) store.rememberPendingEdits(100, 1000 + i, `ses_${i}`);
    expect(store.pendingEditsByMessage.size).toBe(200);
    expect(store.getPendingEditsSnapshot(100, 1000)).toBeUndefined();
    expect(store.getPendingEditsSnapshot(100, 1204)?.sessionId).toBe("ses_204");
    const reloaded = new SessionStore(dataDir);
    expect(reloaded.pendingEditsByMessage.size).toBe(200);
  });
});

describe("beginTurn", () => {
  test("increments turnSeq normally", () => {
    const store = new SessionStore(dataDir);
    const s = makeSession("ses_turn");
    expect(store.beginTurn(s)).toBe(1);
    expect(store.beginTurn(s)).toBe(2);
  });

  test("keeps turn numbers monotonic after a restart (fresh ChatSession)", () => {
    const store = new SessionStore(dataDir);
    const s1 = makeSession("ses_turn");
    store.beginTurn(s1); // 1
    store.appendTranscript("ses_turn", { kind: "answer", html: "a", text: "a", at: 1, turn: 1 });
    store.appendTranscript("ses_turn", { kind: "answer", html: "b", text: "b", at: 2, turn: 2 });
    // Simulate a restart: new ChatSession object without turnSeq.
    const s2 = makeSession("ses_turn");
    expect(store.beginTurn(s2)).toBe(3);
  });
});

describe("active sessions per chat", () => {
  test("lists every active session of the chat across topics and flags the current one", () => {
    const store = new SessionStore(dataDir);
    store.sessionsById.set("ses_a", makeSession("ses_a", 10));
    store.sessionsById.set("ses_b", makeSession("ses_b"));
    store.sessionsById.set("ses_c", makeSession("ses_c", 11));
    store.sessionsById.set("ses_other", makeSession("ses_other", 10));
    store.rememberActiveRoute(100, 10, "ses_a");
    store.rememberActiveRoute(100, undefined, "ses_b");
    store.rememberActiveRoute(100, 11, "ses_c");
    store.rememberActiveRoute(-200, 10, "ses_other");
    // Extra tab of the same group topic (multi-session group route).
    store.activeSessionsByRoute.get("100:11")?.add("ses_d");
    store.sessionsById.set("ses_d", makeSession("ses_d", 11));

    const list = store.getActiveSessionsForChat(100, 10);

    expect(list.map((entry) => entry.sessionId).sort()).toEqual(["ses_a", "ses_b", "ses_c", "ses_d"]);
    expect(list.find((entry) => entry.sessionId === "ses_a")).toMatchObject({ threadId: 10, current: true });
    expect(list.find((entry) => entry.sessionId === "ses_b")).toMatchObject({ current: false });
    expect(list.find((entry) => entry.sessionId === "ses_d")).toMatchObject({ threadId: 11 });
    // Sessions of another chat never leak in.
    expect(list.some((entry) => entry.sessionId === "ses_other")).toBe(false);
  });
});

describe("active sessions per chat in groups", () => {
  test("a group topic only lists the sessions of its own route", () => {
    const store = new SessionStore(dataDir);
    for (const [sid, tid] of [["ses_t10", 10], ["ses_t11", 11], ["ses_main", undefined]] as const) {
      store.sessionsById.set(sid, makeSession(sid, tid));
      store.rememberActiveRoute(-100, tid, sid);
    }
    // Extra tab in the same topic must still appear.
    store.activeSessionsByRoute.get("-100:10")?.add("ses_t10b");
    store.sessionsById.set("ses_t10b", makeSession("ses_t10b", 10));

    expect(store.getActiveSessionsForChat(-100, 10).map((e) => e.sessionId).sort()).toEqual(["ses_t10", "ses_t10b"]);
    expect(store.getActiveSessionsForChat(-100, 11).map((e) => e.sessionId)).toEqual(["ses_t11"]);
    // No thread = the main chat route only.
    expect(store.getActiveSessionsForChat(-100).map((e) => e.sessionId)).toEqual(["ses_main"]);
    // Private chats keep the whole chat (no topics there).
    expect(store.getActiveSessionsForChat(100, 10).map((e) => e.sessionId)).toEqual([]);
  });
});

describe("SessionStore per-session collapse", () => {
  test("persists and reloads collapse overrides per session", () => {
    const store = new SessionStore(dataDir);
    store.setSessionCollapse("ses_a", { reasoningCollapsed: false, activityExpanded: false });
    store.setSessionCollapse("ses_b", { shellCollapsed: false });

    const reloaded = new SessionStore(dataDir);
    expect(reloaded.getSessionCollapse("ses_a")).toEqual({ reasoningCollapsed: false, activityExpanded: false });
    expect(reloaded.getSessionCollapse("ses_b")).toEqual({ shellCollapsed: false });
    expect(reloaded.getSessionCollapse("ses_missing")).toBeUndefined();
  });

  test("forgetSession drops the collapse override", () => {
    const store = new SessionStore(dataDir);
    store.setSessionCollapse("ses_gone", { shellCollapsed: false });
    store.forgetSession("ses_gone");

    const reloaded = new SessionStore(dataDir);
    expect(reloaded.getSessionCollapse("ses_gone")).toBeUndefined();
  });
});
