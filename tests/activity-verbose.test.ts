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

describe("verbose grouped activity layout", () => {
  test("maps the verbose preset to the grouped layout", () => {
    expect(activityModeFor({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.verbose })).toBe("grouped");
  });

  test("a customized verbose profile keeps the grouped layout", () => {
    const custom = {
      ...DEFAULT_SETTINGS,
      ...PRESET_SETTINGS.verbose,
      cardPreset: "verbose" as const,
      cardTheme: "dark" as const,
    };
    expect(activityModeFor(custom)).toBe("grouped");
  });

  test("verbose rendering stays grouped by category", () => {
    const out = renderActivity(sampleActivity(), "high", true, 4000, true, false, "grouped");
    expect(out).toContain("💭 Pensamientos (2)");
    expect(out).toContain("Shell (1)");
    expect(out).toContain("$ bun test");
  });

  test("legacy calls without a mode keep the grouped rendering", () => {
    const out = renderActivity(sampleActivity(), "high", true, 4000, true, false);
    expect(out).toContain("💭 Pensamientos (2)");
    expect(out).toContain("Shell (1)");
  });
});

describe("verbose layout in the finished card", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-verbose-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  test("verbose keeps the grouped detailed layout", async () => {
    const published: Array<{ extraTop?: string; extraBottom?: string; working?: boolean }> = [];
    const transcript = {
      publish: async (_chatId: number, _s: ChatSession, opts: { extraTop?: string; extraBottom?: string; working?: boolean }) => { published.push(opts); return 1; },
      addBlock: () => {},
      refloat: async () => 1,
    } as any;
    const store = new SettingsStore(join(root, "data"));
    const settings = store.applyPreset(7, "verbose");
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
    expect(top).toContain("💭 Pensamientos (2)");
    expect(top).toContain("Shell (1)");
  });
});
