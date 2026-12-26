import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  activityModeFor,
  closeOpen,
  createTurnActivity,
  finishTool,
  recordThought,
  recordTool,
  renderActivity,
} from "../src/activity.js";
import { DEFAULT_SETTINGS, PRESET_SETTINGS, SettingsStore } from "../src/settings.js";
import { createStatusManager } from "../src/status.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";

describe("terminal activity layout", () => {
  test("maps the terminal preset to the terminal layout", () => {
    expect(activityModeFor({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.terminal })).toBe("terminal");
  });

  test("terminal is a flat chronological log with full thoughts", () => {
    const a = createTurnActivity();
    const long = "texto largo del pensamiento ".repeat(20).trim();
    recordThought(a, long, { at: 1000 });
    closeOpen(a, 1871);
    recordTool(a, "bash", JSON.stringify({ command: "echo hola" }), { at: 2000, toolId: "s1" });
    finishTool(a, "s1", true, { at: 2300 });
    recordTool(a, "read", "src/index.ts", { at: 2500, toolId: "r1" });
    finishTool(a, "r1", false, { at: 2600 });
    const out = renderActivity(a, "medium", true, 3000, false, false, "terminal");
    expect(out).toMatch(/^<p><b>\+ 1 pensamiento · 1 comando · 1 lectura<\/b><\/p>/);
    expect(out).toContain("<pre>actividad\n");
    expect(out).toContain("thought · 871ms");
    expect(out).toContain(long);
    expect(out).toContain("command $ echo hola");
    expect(out).toContain("read src/index.ts");
    expect(out).toContain("[failed]");
    expect(out.indexOf("thought · 871ms")).toBeLessThan(out.indexOf("command $ echo hola"));
    expect(out.indexOf("command $ echo hola")).toBeLessThan(out.indexOf("read src/index.ts"));
    expect(out).not.toContain("Pensamientos (");
    expect(out).not.toContain("<blockquote expandable>");
    expect(out).not.toContain("…");
  });

  test("terminal strips ANSI escapes from tool output", () => {
    const a = createTurnActivity();
    recordTool(a, "bash", JSON.stringify({ command: "\u001b[31mbun test\u001b[0m" }), { at: 1000, toolId: "s1" });
    finishTool(a, "s1", true, { at: 1200 });
    const out = renderActivity(a, "medium", true, 2000, false, false, "terminal");
    expect(out).toContain("command $ bun test");
    expect(out).not.toContain("\u001b");
  });
});

describe("terminal layout in the finished card", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-terminal-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function makeHarness() {
    const published: Array<{ extraTop?: string; extraBottom?: string; working?: boolean }> = [];
    const transcript = {
      publish: async (_chatId: number, _s: ChatSession, opts: { extraTop?: string; extraBottom?: string; working?: boolean }) => { published.push(opts); return 1; },
      addBlock: () => {},
      refloat: async () => 1,
    } as any;
    const store = new SettingsStore(join(root, "data"));
    const settings = store.applyPreset(7, "terminal");
    const status = createStatusManager({
      tg: {} as any,
      threadOptsFor: () => ({}),
      getSettings: () => settings,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => [] } as any,
      transcript,
    } as any);
    return { status, published };
  }

  test("terminal shows summary, flat activity log and answer in that order", async () => {
    const { status, published } = makeHarness();
    const a = createTurnActivity();
    recordThought(a, "analizo el repo", { at: 1000 });
    closeOpen(a, 1871);
    recordTool(a, "bash", JSON.stringify({ command: "bun test" }), { at: 2000, toolId: "s1" });
    finishTool(a, "s1", true, { at: 2300 });
    recordTool(a, "read", "README.md", { at: 2500, toolId: "r1" });
    finishTool(a, "r1", true, { at: 2600 });
    recordThought(a, "escribo la respuesta", { at: 3000 });
    closeOpen(a, 3500);
    const s: ChatSession = {
      sessionId: "ses_mode",
      buffer: "",
      reasoningBuffer: "",
      toolCalls: [],
      toolCallDetails: [
        { id: "s1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" },
      ],
      stopped: false,
      targetChatId: 7,
      statusFinished: true,
      promptStartTime: 1000,
      turnFinishedAt: 4000,
      lastFinalText: "respuesta final",
      lastFinalTurn: 1,
      turnSeq: 1,
      activity: a,
    } as ChatSession;
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    const summaryIdx = top.indexOf("+ 2 pensamientos · 1 comando · 1 lectura");
    const logIdx = top.indexOf("<pre>actividad\n");
    const answerIdx = top.indexOf("respuesta final");
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(logIdx).toBeGreaterThan(summaryIdx);
    expect(answerIdx).toBeGreaterThan(logIdx);
    expect(top).toContain("thought · 871ms");
    expect(top).toContain("read README.md");
    expect(top).not.toContain("command $ bun test");
    expect(top).not.toContain("💭 Pensamiento ▾");
    expect(top).not.toContain("<blockquote expandable>");
    // Shell renders as the detailed shell block before the answer.
    const shellIdx = top.indexOf("⚡ Shell (1)");
    expect(shellIdx).toBeGreaterThan(logIdx);
    expect(shellIdx).toBeLessThan(answerIdx);
    expect(top).toContain('data="block:done:shell:ses_mode"');
    expect(top).toContain("<pre language='bash'>$ bun test</pre>");
    expect((top.match(/\$ bun test/g) ?? []).length).toBe(1);
  });
});
