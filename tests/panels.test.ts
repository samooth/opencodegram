import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createPanels } from "../src/panels.js";
import { settingsKeyboard, DEFAULT_SETTINGS } from "../src/settings.js";
import { renderStatsPanel } from "../src/stats.js";
import { SessionStore } from "../src/store.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-panels-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeDeps(sessions: any[] = []) {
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
      session: { list: async () => ({ data: [] }) },
      model: { list: async () => ({ data: [] }) },
      agent: { list: async () => ({ data: [] }) },
    },
    serverInfo: async () => ({ version: "1" }),
  } as any;
  const config = { OPENCODE_DIRECTORY: root } as any;
  const modelListByChat = new Map();
  const panels = createPanels({
    tg,
    oc,
    config,
    getActiveSession: store.getActiveSession,
    getActiveSessions: store.getActiveSessions,
    getActiveSessionsForChat: store.getActiveSessionsForChat,
    modelListByChat,
    routeKey: store.routeKey,
    chatBySession: store.chatBySession,
    deliveryBySession: store.deliveryBySession,
    getSessionStatus: (sid: string) => store.getSessionStatus(sid),
    metrics: { inc: () => {}, recordError: () => {} } as any,
  });
  return { panels, store, sent, tg, oc };
}

describe("panels", () => {
  test("showSessions lists folder buttons and then sessions in the same message", async () => {
    const sessions = [
      { id: "ses_a", title: "beta", directory: "/repos/proyecto-b", model: { providerID: "p", id: "m" } },
      { id: "ses_b", title: "alpha", directory: "/repos/proyecto-a" },
      { id: "ses_c", title: "gamma", directory: "/repos/proyecto-b" },
    ];
    const { panels, sent } = makeDeps(sessions);
    const htmlOf = (a: any[]) => (typeof a[1] === "number" ? a[2] : a[1]);
    const markupOf = (a: any[]) => (typeof a[1] === "number" ? a[3] : a[2]).reply_markup;
    await panels.showSessions(123, 0);
    let keyboard = markupOf(sent[0]).inline_keyboard;
    expect(htmlOf(sent[0])).toBe("📂");
    expect(keyboard.flat().some((b: any) => b.text === "📁 proyecto-a")).toBe(true);
    expect(keyboard.flat().some((b: any) => b.text === "📁 proyecto-b")).toBe(true);
    // Tapping a folder renders its sessions as buttons in the same message.
    await panels.showSessions(123, 0, 5, undefined, undefined, undefined, { folderIndex: 1 });
    keyboard = markupOf(sent[1]).inline_keyboard;
    expect(htmlOf(sent[1])).toContain("proyecto-b");
    expect(keyboard.flat().some((b: any) => b.callback_data === "use:ses_a")).toBe(true);
    expect(keyboard.flat().some((b: any) => b.callback_data === "use:ses_c")).toBe(true);
    expect(keyboard.flat().some((b: any) => b.text === "◀ Carpetas")).toBe(true);
  });

  test("showSessions back returns to the folder list", async () => {
    const sessions = [{ id: "ses_a", title: "beta", directory: "/repos/proyecto-b" }];
    const { panels, sent } = makeDeps(sessions);
    const htmlOf = (a: any[]) => (typeof a[1] === "number" ? a[2] : a[1]);
    const markupOf = (a: any[]) => (typeof a[1] === "number" ? a[3] : a[2]).reply_markup;
    await panels.showSessions(123, 0, 5, undefined, undefined, undefined, { folderIndex: 0 });
    await panels.showSessions(123, 0, 5, undefined, undefined, undefined, { back: true });
    expect(htmlOf(sent[1])).toBe("📂");
    expect(markupOf(sent[1]).inline_keyboard.flat().some((b: any) => b.text === "📁 proyecto-b")).toBe(true);
  });

  test("sendPanel exposes the settings button", async () => {
    const { panels, sent } = makeDeps();
    await panels.sendPanel(123, 456);
    const keyboard = sent[0][2].reply_markup.inline_keyboard.flat();
    expect(keyboard.some((b: any) => b.text === "⚙️ Ajustes" && b.callback_data === "panel:settings")).toBe(true);
  });

  test("sendPanel does not throw", async () => {
    const { panels } = makeDeps();
    await panels.sendPanel(123, 456);
    expect(true).toBe(true);
  });

  test("showCommands does not throw", async () => {
    const { panels } = makeDeps();
    await panels.showCommands(123, 456);
    expect(true).toBe(true);
  });

  test("showSessions does not throw", async () => {
    const { panels } = makeDeps();
    await panels.showSessions(123, 0, undefined, 456);
    expect(true).toBe(true);
  });

  test("showSessions here puts the sessions active in this topic first", async () => {
    const sessions = [
      { id: "ses_topic", title: "del tema", directory: "/repos/proyecto", time: { updated: 100 } },
      { id: "ses_other", title: "de otro tema", directory: "/repos/proyecto", time: { updated: 200 } },
    ];
    const { panels, store, sent } = makeDeps(sessions);
    for (const id of ["ses_topic", "ses_other"]) {
      store.sessionsById.set(id, { sessionId: id, directory: "/repos/proyecto" } as any);
      store.chatBySession.set(id, -100);
    }
    store.rememberActiveRoute(-100, 7, "ses_topic");

    await panels.showSessions(-100, 0, 5, 7, -100, undefined, { folderIndex: 0 });

    const call = sent[sent.length - 1];
    const markup = (typeof call[1] === "number" ? call[3] : call[2]).reply_markup;
    const ids = markup.inline_keyboard
      .flat()
      .map((b: any) => b.callback_data)
      .filter((d: string) => typeof d === "string" && d.startsWith("use:"));
    expect(ids).toEqual(["use:ses_topic", "use:ses_other"]);
  });
});

describe("callback payloads", () => {
  test("panel, settings and stats buttons fit Telegram's 64-byte limit", async () => {
    const { panels } = makeDeps();
    const stats = renderStatsPanel(
      { totals: { turns: 0 }, models: [], providers: [], days: [], recent: [], generatedAt: 0 } as any,
      { period: "30d", scope: "all", isAdmin: true },
    );
    const keyboards = [
      (await panels.renderPanel(123)).keyboard,
      settingsKeyboard(DEFAULT_SETTINGS),
      stats.keyboard,
    ];
    for (const keyboard of keyboards) {
      for (const row of keyboard) {
        for (const button of row) {
          expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
        }
      }
    }
  });
});

describe("status card as a session router", () => {
  test("lists this chat's active sessions with use/card/stop buttons", async () => {
    const { panels, store, sent } = makeDeps();
    store.sessionsById.set("ses_a", {
      sessionId: "ses_a", topicTitle: "Alpha", directory: "/repos/alpha",
      model: { id: "m1", providerID: "p" }, statusMessageId: 99, statusFinished: false,
    } as any);
    store.sessionsById.set("ses_b", {
      sessionId: "ses_b", topicTitle: "Beta", directory: "/repos/beta",
      model: { id: "m2", providerID: "p" },
    } as any);
    store.rememberActiveRoute(123, 10, "ses_a");
    store.rememberActiveRoute(123, undefined, "ses_b");
    store.setSessionStatus("ses_a", "busy");

    await panels.showStatus(123, 10);

    const html = String(sent[0][1]);
    const buttons = sent[0][2].reply_markup.inline_keyboard.flat();
    const data = buttons.map((b: any) => b.callback_data);
    expect(html).toContain("Sesiones activas");
    expect(html).toContain("Alpha");
    expect(html).toContain("Beta");
    expect(html).toContain("✓");
    // Route any listed session into this topic, open its card or stop it.
    expect(data).toContain("use:ses_b");
    expect(data).toContain("connect:ses_a");
    expect(data).toContain("sstop:ses_a");
    // The idle session has nothing to stop.
    expect(data).not.toContain("sstop:ses_b");
    expect(data).toContain("panel:sessions");
  });
});

describe("sessions folder order", () => {
  test("folders go from the most recently used", async () => {
    const sessions = [
      { id: "ses_a", title: "a", directory: "/repos/alpha", time: { updated: 1000 } },
      { id: "ses_b", title: "b", directory: "/repos/beta", time: { updated: 5000 } },
      { id: "ses_c", title: "c", directory: "/repos/gamma", time: { updated: 3000 } },
    ];
    const { panels, sent } = makeDeps(sessions);
    await panels.showSessions(123, 0);
    const labels = sent[0][2].reply_markup.inline_keyboard.flat().map((b: any) => b.text).filter((t: string) => t.startsWith("📁"));
    expect(labels).toEqual(["📁 beta", "📁 gamma", "📁 alpha"]);
  });
});

describe("new session from a folder", () => {
  test("the Nueva button inside a folder targets that repo", async () => {
    const sessions = [{ id: "ses_a", title: "a", directory: "/repos/alpha", time: { updated: 1000 } }];
    const { panels, sent } = makeDeps(sessions);
    await panels.showSessions(123, 0, 5, undefined, undefined, undefined, { folderIndex: 0 });
    const buttons = sent[0][3].reply_markup.inline_keyboard.flat();
    const nueva = buttons.find((b: any) => b.text === "➕ Nueva");
    expect(nueva?.callback_data.startsWith("sessions:new:")).toBe(true);
  });
});

describe("model panel placeholder", () => {
  test("resolves the placeholder with an error when the model list fails", async () => {
    const { panels, sent, oc } = makeDeps();
    oc.client.model.list = async () => { throw new Error("boom"); };
    await panels.showModels(123, 0, 999);
    const edit = sent.find((a) => a[1] === 999);
    expect(edit).toBeDefined();
    expect(String(edit![2])).toContain("❌");
    expect(String(edit![2])).toContain("boom");
  });

  test("retries the placeholder edit after a 429 backoff instead of dropping it", async () => {
    const { panels, sent, tg } = makeDeps();
    let backoffUntil = 0;
    let edits = 0;
    tg.editRichMessage = async (...args: any[]) => {
      edits++;
      sent.push(args);
      if (edits === 1) backoffUntil = Date.now() + 20; // Telegram said retry_after
      return { message_id: 1 };
    };
    tg.editBackoffUntil = () => backoffUntil;
    await panels.showModels(123, 0, 999);
    expect(edits).toBe(1);
    await new Promise((r) => setTimeout(r, 800));
    expect(edits).toBe(2);
    // The retry carries the same content, not an empty edit.
    expect(sent.at(-1)?.[2]).toBe(sent[0][2]);
  });

  test("coalesces rapid edits of the same panel message into the latest payload", async () => {
    const { panels, sent, tg, oc } = makeDeps();
    oc.client.model.list = async () => ({ data: [{ id: "m1", providerID: "alpha", name: "M1" }] });
    tg.editRichMessage = async (...args: any[]) => { sent.push(args); return { message_id: 1 }; };
    await Promise.all([
      panels.showModels(123, 0, 999),
      panels.showModels(123, 0, 999, undefined, "alpha"),
    ]);
    const edits = sent.filter((a) => a[1] === 999);
    expect(edits.length).toBe(1);
    expect(String(edits[0][2])).toContain("Modelos de alpha");
    expect(String(edits[0][2])).not.toContain("Proveedores");
  });
});
