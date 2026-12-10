import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/store.js";
import { createSessionManager, confineSessionDirectory, listRepoDirectories, repoKeyboard } from "../src/sessions.js";
import { createTurnActivity, recordThought } from "../src/activity.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(TEST_ROOT, "ocg-sessions-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeHarness() {
  const store = new SessionStore(join(root, "data"));
  let created = 0;
  const tg = {
    createForumTopic: async () => ({ message_thread_id: 1 }),
    editForumTopic: async () => {},
    sendRichMessage: async () => ({ message_id: 1 }),
  } as any;
  const oc = {
    client: {
      session: {
        get: async () => ({ id: "ses_x", directory: "/tmp", model: { id: "m", providerID: "p" }, title: "t" }),
        list: async () => ({ data: [] }),
      },
    },
    createSession: async () => ({ id: `ses_new_${++created}`, title: "Telegram session", directory: root }),
    defaultModel: async () => ({ id: "m", providerID: "p" }),
    interrupt: async () => {},
    contextWindow: async () => undefined,
  } as any;
  const finishStatus = async () => {};
  const cleaned: number[] = [];
  const cleanupCard = async (_chatId: number, messageId: number) => { cleaned.push(messageId); };
  const sessions = createSessionManager({ config: { OPENCODE_DIRECTORY: root } as any, tg, oc, store, topicsEnabled: false, finishStatus, cleanupCard });
  return { store, tg, oc, sessions, cleaned };
}

describe("listRepoDirectories", () => {
  test("returns repositories sorted by most recently modified first", () => {
    const reposRoot = join(root, "repos");
    mkdirSync(join(reposRoot, "oldest"), { recursive: true });
    mkdirSync(join(reposRoot, "newest"), { recursive: true });
    mkdirSync(join(reposRoot, "middle"), { recursive: true });
    mkdirSync(join(reposRoot, ".hidden"), { recursive: true });

    const oldTime = new Date(1_000);
    const middleTime = new Date(2_000);
    const newTime = new Date(3_000);
    utimesSync(join(reposRoot, "oldest"), oldTime, oldTime);
    utimesSync(join(reposRoot, "middle"), middleTime, middleTime);
    utimesSync(join(reposRoot, "newest"), newTime, newTime);
    utimesSync(join(reposRoot, ".hidden"), newTime, newTime);

    expect(listRepoDirectories({ REPOS_DIRECTORY: reposRoot })).toEqual(["newest", "middle", "oldest"]);
  });
});

describe("confineSessionDirectory", () => {
  test("accepts a repo name under REPOS_DIRECTORY and rejects absolute escapes", () => {
    mkdirSync(join(root, "repos", "proyecto"), { recursive: true });
    const config = { REPOS_DIRECTORY: join(root, "repos"), OPENCODE_DIRECTORY: root } as any;
    expect(confineSessionDirectory(config, "proyecto")).toBe(join(root, "repos", "proyecto"));
    expect(confineSessionDirectory(config, "/etc")).toBe(join(root, "repos"));
    expect(confineSessionDirectory(config, "~/.ssh")).toBe(join(root, "repos"));
    expect(confineSessionDirectory(config, "../../etc")).toBe(join(root, "repos"));
    expect(confineSessionDirectory(config)).toBe(join(root, "repos"));
  });

  test("falls back to the configured directory when no repo root exists", () => {
    const config = { OPENCODE_DIRECTORY: root } as any;
    expect(confineSessionDirectory(config, "/etc")).toBe(root);
  });
});

describe("sessions restoreActiveSession", () => {
  test("returns undefined when no binding exists for the route", async () => {
    const { sessions } = makeHarness();
    const res = await sessions.restoreActiveSession(123, 456);
    expect(res).toBeUndefined();
  });

  test("ensureActiveSession does not create a session in groups", async () => {
    const { sessions } = makeHarness();
    const res = await sessions.ensureActiveSession(-100, 456);
    expect(res).toBeUndefined();
  });

  test("retiring a session cleans its old card", async () => {
    const { sessions, cleaned } = makeHarness();
    const previous = {
      sessionId: "ses_retire", statusMessageId: 77, transcriptMessageId: 77, statusFinished: true,
    } as any;
    await sessions.retireSession(123, previous);
    expect(cleaned).toContain(77);
  });

  test("reactivating a finished session resets per-turn activity", async () => {
    const { sessions, store } = makeHarness();
    const activity = createTurnActivity();
    recordThought(activity, "turno anterior");
    const s = {
      sessionId: "ses_react", buffer: "x", reasoningBuffer: "y", toolCalls: [], toolCallDetails: [],
      stopped: false, targetChatId: 123, statusFinished: true, activity,
    } as any;
    store.sessionsById.set(s.sessionId, s);
    await sessions.activateSession(123, s.sessionId);
    expect(s.activity.thoughts).toBe(0);
    expect(s.activity.entries).toHaveLength(0);
  });

  test("creating a new session in a group topic keeps the previous one active", async () => {
    const { sessions, store } = makeHarness();
    const a = await sessions.createNewSession(-100, true, 7);
    const b = await sessions.createNewSession(-100, true, 7);
    expect(store.getActiveSessions(-100, 7).map((s) => s.sessionId).sort()).toEqual([a!.sessionId, b!.sessionId].sort());
    expect(store.getActiveSession(-100, 7)?.sessionId).toBe(b!.sessionId);
    expect(store.threadBySession.get(a!.sessionId)).toBe(7);
  });

  test("activating another session in the same group topic keeps both route bindings", async () => {
    const { sessions, store } = makeHarness();
    await sessions.activateSession(-100, "ses_a", true, 7);
    await sessions.activateSession(-100, "ses_b", true, 7);
    expect(store.threadBySession.get("ses_a")).toBe(7);
    expect(store.threadBySession.get("ses_b")).toBe(7);
    expect(store.getActiveSessions(-100, 7).map((s) => s.sessionId).sort()).toEqual(["ses_a", "ses_b"]);
  });

  test("retiring the current active session promotes another tab of the same group", async () => {
    const { sessions, store } = makeHarness();
    const a = { sessionId: "ses_a", statusFinished: true, stopped: false } as any;
    const b = { sessionId: "ses_b", statusFinished: true, stopped: false } as any;
    store.sessionsById.set(a.sessionId, a);
    store.sessionsById.set(b.sessionId, b);
    store.rememberActiveRoute(-100, 7, "ses_b");
    store.rememberActiveRoute(-100, 7, "ses_a");

    await sessions.retireSession(-100, a);

    expect(store.getActiveSession(-100, 7)?.sessionId).toBe("ses_b");
    expect(store.getActiveSessions(-100, 7).map((s) => s.sessionId)).toEqual(["ses_b"]);
  });
});

describe("syncTopicTitle", () => {
  test("mirrors the OpenCode title even without a Telegram topic", async () => {
    const { sessions, tg, store } = makeHarness();
    const calls: any[] = [];
    tg.editForumTopic = async (...args: any[]) => { calls.push(args); return true; };
    const s = { sessionId: "ses_x", directory: "/tmp/zig-ai-clean" } as any;
    await sessions.syncTopicTitle(-100, s);
    // The card header uses topicTitle; without this it falls back to the
    // directory basename ("zig-ai-clean") instead of the real session name.
    expect(s.topicTitle).toBe("t");
    expect(store.topicTitleBySession.get("ses_x")).toBe("t");
    expect(calls.length).toBe(0);
  });

  test("does not rename group topics", async () => {
    const { sessions, tg, store } = makeHarness();
    const calls: any[] = [];
    tg.editForumTopic = async (...args: any[]) => { calls.push(args); return true; };
    const s = { sessionId: "ses_x", threadId: 123, targetThreadId: 123, targetChatId: -100, directory: "/tmp" } as any;
    store.threadBySession.set("ses_x", 123);
    await sessions.syncTopicTitle(-100, s);
    expect(calls.length).toBe(0);
  });

  test("renames private topics", async () => {
    const { sessions, tg, store } = makeHarness();
    const calls: any[] = [];
    tg.editForumTopic = async (...args: any[]) => { calls.push(args); return true; };
    const s = { sessionId: "ses_x", threadId: 123, targetThreadId: 123, targetChatId: 150831158, directory: "/tmp" } as any;
    store.threadBySession.set("ses_x", 123);
    await sessions.syncTopicTitle(150831158, s);
    expect(calls.length).toBe(1);
  });
});

describe("repository keyboard pagination", () => {
  test("pages long repo lists, clamps the page and keeps callbacks short", () => {
    const repos = Array.from({ length: 20 }, (_, i) => `proyecto-${i}`);
    const isRepo = (b: { callback_data: string }) => b.callback_data.startsWith("repo:");

    const first = repoKeyboard(repos, 0);
    expect(first.totalPages).toBe(3);
    expect(first.rows.flat().filter(isRepo)).toHaveLength(8);
    expect(first.rows.flat().some((b) => b.callback_data === "repopage:1")).toBe(true);
    expect(first.rows.flat().some((b) => b.callback_data === "repopage:-1")).toBe(false);

    const last = repoKeyboard(repos, 2);
    expect(last.page).toBe(2);
    expect(last.rows.flat().filter(isRepo)).toHaveLength(4);
    expect(last.rows.flat().some((b) => b.callback_data === "repopage:1")).toBe(true);

    // Out-of-range pages clamp instead of rendering an empty keyboard.
    expect(repoKeyboard(repos, 99).page).toBe(2);
    expect(repoKeyboard(repos, -5).page).toBe(0);
    expect(repoKeyboard([], 0).rows.flat()).toHaveLength(0);
    // Long repo names still fit Telegram's 64-byte callback limit.
    for (const b of repoKeyboard(["x".repeat(120)]).rows.flat()) {
      expect(Buffer.byteLength(b.callback_data, "utf8")).toBeLessThanOrEqual(64);
    }
  });
});
