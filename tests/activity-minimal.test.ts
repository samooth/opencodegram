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

describe("minimal activity layout", () => {
  test("maps the minimal preset to the minimal layout", () => {
    expect(activityModeFor({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.minimal })).toBe("minimal");
  });

  test("minimal starts as a stats link button with no timeline or loose previews", () => {
    const out = renderActivity(sampleActivity(), "low", true, 4000, false, false, "minimal", "ses_min");
    expect(out).toMatch(/^<tg-button-row align="left"><tg-button type="callback_data" style="link" data="activity:ses_min">/);
    expect(out).toContain("+ 2 pensamientos · 1 comando · 1 lectura");
    expect(out).toContain("▸");
    expect(out).not.toContain("<blockquote");
    expect(out).not.toContain("💭 Pensamiento");
    expect(out).not.toContain("primero miro el repo");
    expect(out).not.toContain("$ bun test");
  });

  test("minimal expanded reveals the timeline with per-thought callback links", () => {
    const out = renderActivity(sampleActivity(), "low", true, 4000, true, false, "minimal", "ses_min");
    expect(out).toContain('data="activity:ses_min"');
    expect(out).toContain("▾");
    expect(out).toContain('data="block:thought:ses_min:');
    expect(out).toContain("💭 Pensamiento · 871ms");
    expect(out).toContain("primero miro el repo");
    expect(out).toContain("$ bun test");
    expect(out).toContain("despues escribo la respuesta");
    expect(out.indexOf("primero miro el repo")).toBeLessThan(out.indexOf("$ bun test"));
    expect(out.indexOf("$ bun test")).toBeLessThan(out.indexOf("despues escribo la respuesta"));
    // No nested native expandables in timeline modes.
    expect(out).not.toContain("<blockquote expandable>");
  });

  test("a thought can be collapsed on its own while minimal stays expanded", () => {
    const a = sampleActivity();
    const first = a.entries.find((e) => e.kind === "thought")!;
    a.thoughtExpanded.set(first.id, false);
    const out = renderActivity(a, "low", true, 4000, true, false, "minimal", "ses_min");
    expect(out).not.toContain("primero miro el repo");
    expect(out).toContain("despues escribo la respuesta");
    expect(out).toContain(`data="block:thought:ses_min:${first.id}">+ 💭 Pensamiento`);
  });
});

describe("minimal layout in the session card", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-minimal-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function makeHarness() {
    const published: Array<{ extraTop?: string; extraBottom?: string; working?: boolean }> = [];
    const transcript = {
      publish: async (_chatId: number, _s: ChatSession, opts: { extraTop?: string; extraBottom?: string; working?: boolean }) => { published.push(opts); return 1; },
      addBlock: () => {},
      refloat: async () => 1,
    } as any;
    const store = new SettingsStore(join(root, "data"));
    const settings = store.applyPreset(7, "minimal");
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

  function doneSession(answer: string): ChatSession {
    return {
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
      lastFinalText: answer,
      lastFinalTurn: 1,
      turnSeq: 1,
      activity: sampleActivity(),
    } as ChatSession;
  }

  test("minimal shows a stats link, the detailed shell block and the complete answer", async () => {
    const { status, published } = makeHarness();
    const answer = "RESPUESTA COMPLETA ".repeat(60).trim();
    const s = doneSession(answer);
    s.shellDoneCollapsed = true;
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    expect(top).toContain('data="activity:ses_mode"');
    expect(top).toContain("+ 2 pensamientos · 1 comando · 1 lectura");
    expect(top).toContain('data="block:done:shell:ses_mode"');
    expect(top).toContain("⚡ Shell (1) ▸");
    expect(top).not.toContain("<pre language='bash'>");
    expect(top).toContain(answer);
    expect(top.indexOf("+ 2 pensamientos")).toBeLessThan(top.indexOf(answer));
    expect(top).not.toContain("💭 Pensamiento");
    expect(top).not.toContain("primero miro el repo");
    expect(top).not.toContain("<blockquote expandable>");
  });

  test("minimal expanded shows the timeline links, detailed shell and thoughts before the answer", async () => {
    const { status, published } = makeHarness();
    const s = doneSession("respuesta final");
    s.activityExpanded = true;
    s.shellDoneCollapsed = false;
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    expect(top).toContain('data="activity:ses_mode"');
    expect(top).toContain('data="block:thought:ses_mode:');
    expect(top).toContain('data="block:done:shell:ses_mode"');
    expect(top).toContain("<pre language='bash'>$ bun test</pre>");
    expect(top).toContain("primero miro el repo");
    expect(top).not.toContain("<p><code>$ bun test</code>");
    expect((top.match(/\$ bun test/g) ?? []).length).toBe(1);
    expect(top).not.toContain("<blockquote expandable>");
    expect(top.indexOf("primero miro el repo")).toBeLessThan(top.indexOf("⚡ Shell (1)"));
    expect(top.indexOf("⚡ Shell (1)")).toBeLessThan(top.indexOf("respuesta final"));
  });

  test("minimal live card shows stats and a collapsed shell link before the streaming answer", async () => {
    const { status, published } = makeHarness();
    const s = doneSession("respuesta en curso");
    s.statusFinished = false;
    s.lastFinalText = undefined;
    s.buffer = "respuesta en curso";
    s.turnSeq = 1;
    s.shellCollapsed = true;
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    expect(top).toContain("+ 2 pensamientos · 1 comando · 1 lectura");
    expect(top).toContain('data="block:shell:ses_mode"');
    expect(top).toContain("⚡ Shell (1) ▸");
    expect(top).toContain("respuesta en curso");
    expect(top.indexOf("+ 2 pensamientos")).toBeLessThan(top.indexOf("respuesta en curso"));
    expect(top).not.toContain("primero miro el repo");
  });
});
