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

function sampleActivity() {
  const a = createTurnActivity();
  recordThought(a, "primero miro el repo", { at: 1000 });
  closeOpen(a, 1871);
  recordTool(a, "bash", JSON.stringify({ command: "bun test" }), { at: 2000, toolId: "s1" });
  finishTool(a, "s1", true, { at: 2300 });
  recordTool(a, "read", "README.md", { at: 2500, toolId: "r1" });
  finishTool(a, "r1", true, { at: 2600 });
  recordThought(a, "despues escribo la respuesta", { at: 3000 });
  closeOpen(a, 3500);
  return a;
}

describe("balanced activity layout", () => {
  test("maps balanced and the default settings to the balanced layout", () => {
    expect(activityModeFor(DEFAULT_SETTINGS)).toBe("balanced");
    expect(activityModeFor({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.balanced })).toBe("balanced");
  });

  test("a customized balanced profile keeps the balanced layout", () => {
    const custom = {
      ...DEFAULT_SETTINGS,
      ...PRESET_SETTINGS.balanced,
      cardPreset: "balanced" as const,
      cardTheme: "dark" as const,
    };
    expect(activityModeFor(custom)).toBe("balanced");
  });

  test("balanced shows the compact chronological timeline by default", () => {
    const out = renderActivity(sampleActivity(), "medium", true, 4000, false, false, "balanced");
    expect(out).toMatch(/^<p><b>\+ 2 pensamientos · 1 comando · 1 lectura<\/b><\/p>/);
    expect(out).not.toContain("Pensamientos (2)");
    expect(out).not.toContain("Shell (1)");
    expect(out).toContain("<blockquote expandable><b>+ 💭 Pensamiento · 871ms</b>");
    expect(out).toContain("$ bun test");
    expect(out).toContain("Lectura");
    expect(out).toContain("README.md");
    // One line per tool under its thought, not a grouped shell bucket.
    expect(out).not.toContain("<pre>");
    expect(out.indexOf("+ 💭 Pensamiento · 871ms")).toBeLessThan(out.indexOf("$ bun test"));
    expect(out.indexOf("$ bun test")).toBeLessThan(out.indexOf("README.md"));
  });

  test("balanced expanded opens the thought text inline", () => {
    const out = renderActivity(sampleActivity(), "medium", true, 4000, true, false, "balanced");
    expect(out).toContain("<blockquote><b>💭 Pensamiento · 871ms</b>");
    expect(out).not.toContain("<blockquote expandable><b>+ 💭");
    expect(out).toContain("primero miro el repo");
  });
});

describe("balanced layout in the finished card", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-balanced-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test("balanced shows summary, compact timeline and answer without a duplicated shell", async () => {
    const published: Array<{ extraTop?: string; extraBottom?: string; working?: boolean }> = [];
    const transcript = {
      publish: async (_chatId: number, _s: ChatSession, opts: { extraTop?: string; extraBottom?: string; working?: boolean }) => { published.push(opts); return 1; },
      addBlock: () => {},
      refloat: async () => 1,
    } as any;
    const store = new SettingsStore(join(root, "data"));
    const settings = store.applyPreset(7, "balanced");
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
      activity: sampleActivity(),
    } as ChatSession;
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    expect(top).toMatch(/<p><b>\+ 2 pensamientos · 1 comando · 1 lectura<\/b><\/p>/);
    expect(top).toContain("+ 💭 Pensamiento · 871ms");
    expect(top).toContain("respuesta final");
    expect(top.indexOf("+ 2 pensamientos")).toBeLessThan(top.indexOf("+ 💭 Pensamiento"));
    expect(top.indexOf("+ 💭 Pensamiento")).toBeLessThan(top.indexOf("respuesta final"));
    expect((top.match(/\$ bun test/g) ?? []).length).toBe(1);
    expect(top).not.toContain("⚡ Shell");
  });
});
