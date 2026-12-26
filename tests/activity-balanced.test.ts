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

  test("balanced shows the compact chronological timeline with callback thought links by default", () => {
    const out = renderActivity(sampleActivity(), "medium", true, 4000, false, false, "balanced", "ses_bal");
    expect(out).toMatch(/^<p><b>\+ 2 pensamientos · 1 comando · 1 lectura<\/b><\/p>/);
    expect(out).not.toContain("Pensamientos (2)");
    expect(out).not.toContain("Shell (1)");
    expect(out).toContain('data="block:thought:ses_bal:');
    expect(out).toContain("+ 💭 Pensamiento · 871ms");
    expect(out).toContain("▸");
    expect(out).toContain("$ bun test");
    expect(out).toContain("Lectura");
    expect(out).toContain("README.md");
    // The thought text stays hidden until its link is pressed.
    expect(out).not.toContain("primero miro el repo");
    expect(out).not.toContain("despues escribo la respuesta");
    // One line per tool under its thought, not a grouped shell bucket.
    expect(out).not.toContain("<pre>");
    expect(out).not.toContain("<blockquote expandable>");
    expect(out.indexOf("+ 💭 Pensamiento · 871ms")).toBeLessThan(out.indexOf("$ bun test"));
    expect(out.indexOf("$ bun test")).toBeLessThan(out.indexOf("README.md"));
  });

  test("pressing a thought link opens only that thought text", () => {
    const a = sampleActivity();
    const first = a.entries.find((e) => e.kind === "thought")!;
    a.thoughtExpanded.set(first.id, true);
    const out = renderActivity(a, "medium", true, 4000, false, false, "balanced", "ses_bal");
    expect(out).toContain("primero miro el repo");
    expect(out).not.toContain("despues escribo la respuesta");
    expect(out).toContain("<blockquote>");
    expect(out).not.toContain("<blockquote expandable>");
  });

  test("balanced expanded opens every thought inline unless one is toggled closed", () => {
    const out = renderActivity(sampleActivity(), "medium", true, 4000, true, false, "balanced", "ses_bal");
    expect(out).toContain("💭 Pensamiento · 871ms");
    expect(out).toContain("primero miro el repo");
    expect(out).toContain("despues escribo la respuesta");
    expect(out).not.toContain("<blockquote expandable>");

    const a = sampleActivity();
    const first = a.entries.find((e) => e.kind === "thought")!;
    a.thoughtExpanded.set(first.id, false);
    const oneClosed = renderActivity(a, "medium", true, 4000, true, false, "balanced", "ses_bal");
    expect(oneClosed).not.toContain("primero miro el repo");
    expect(oneClosed).toContain("despues escribo la respuesta");
    expect(oneClosed).toContain(`data="block:thought:ses_bal:${first.id}">+ 💭 Pensamiento`);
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
    expect(top).toContain('data="block:thought:ses_mode:');
    expect(top).toContain("+ 💭 Pensamiento · 871ms");
    expect(top).toContain("respuesta final");
    expect(top.indexOf("+ 2 pensamientos")).toBeLessThan(top.indexOf("+ 💭 Pensamiento"));
    expect(top.indexOf("+ 💭 Pensamiento")).toBeLessThan(top.indexOf("⚡ Shell (1)"));
    expect(top.indexOf("⚡ Shell (1)")).toBeLessThan(top.indexOf("respuesta final"));
    // Shell renders as the detailed shell block, not as an inline timeline row.
    expect(top).toContain('data="block:done:shell:ses_mode"');
    expect(top).toContain("<pre language='bash'>$ bun test</pre>");
    expect(top).not.toContain("<p><code>$ bun test</code>");
    expect((top.match(/\$ bun test/g) ?? []).length).toBe(1);
    expect(top).not.toContain("<blockquote expandable>");
  });
});
