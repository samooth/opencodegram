import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createStatusManager } from "../src/status.js";
import { renderPartialText, renderToolStats } from "../src/status-render.js";
import { DEFAULT_SETTINGS, PRESET_SETTINGS } from "../src/settings.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-status-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    sessionId: "ses_x",
    buffer: "hello",
    reasoningBuffer: "",
    toolCalls: [],
    toolCallDetails: [],
    stopped: false,
    ...overrides,
  } as ChatSession;
}

describe("finished full view shell", () => {
  test("finishStatus edit keeps the shell when showTools is off", async () => {
    const edits: any[] = [];
    const tg = {
      editRichMessage: async (...args: any[]) => { edits.push(args); return { message_id: 1 }; },
      sendRichMessage: async () => ({ message_id: 2 }),
    } as any;
    const status = createStatusManager({
      tg,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: false, showShell: true }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => [] } as any,
    } as any);
    const s = makeSession({
      statusMessageId: 42,
      targetChatId: 7,
      toolCallDetails: [{ id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" }],
    });
    await status.finishStatus(7, s);
    expect(edits.some((a) => String(a[2]).includes("⚡ Shell (1)"))).toBe(true);
  });
});

describe("status finishStatus", () => {
  test("clears statusMessageId and marks finished", async () => {
    const edits: any[] = [];
    const tg = {
      editRichMessage: async (...args: any[]) => { edits.push(args); return { message_id: 1 }; },
      sendRichMessage: async () => ({ message_id: 2 }),
    } as any;
    const status = createStatusManager({
      tg,
      threadOptsFor: () => ({}),
      getSettings: () => ({}) as any,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
    });
    const s = makeSession({ statusMessageId: 42, targetChatId: 7 });
    await status.finishStatus(7, s);
    expect(s.statusFinished).toBe(true);
    expect(s.statusMessageId).toBeUndefined();
  });

  test("pendingEdits is bounded so long-lived chats do not leak sessions", async () => {
    const pendingEdits = new Map<string, ChatSession>();
    const status = createStatusManager({
      tg: { editRichMessage: async () => ({ message_id: 1 }), sendRichMessage: async () => ({ message_id: 2 }) } as any,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: false }) as any,
      pendingEdits,
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
    });
    for (let i = 0; i < 120; i++) {
      const s = makeSession({
        sessionId: `ses_edit_${i}`,
        statusMessageId: i,
        targetChatId: 7,
        toolCallDetails: [{ id: String(i), name: "write", input: JSON.stringify({ filePath: `f${i}.txt`, content: "x" }), status: "success" }],
      });
      await status.finishStatus(7, s);
    }

    expect(pendingEdits.size).toBeLessThanOrEqual(100);
    expect(pendingEdits.has("7:0")).toBe(false);
    expect(pendingEdits.has("7:119")).toBe(true);
  });

  test("celebrateOnDone reacts with 🎉 once on a successful turn", async () => {
    const reactions: any[] = [];
    const tg = {
      editRichMessage: async () => ({ message_id: 1 }),
      sendRichMessage: async () => ({ message_id: 2 }),
      setMessageReaction: async (...args: any[]) => { reactions.push(args); return true; },
    } as any;
    const status = createStatusManager({
      tg, threadOptsFor: () => ({}),
      getSettings: () => ({ celebrateOnDone: true }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
    } as any);
    const s = makeSession({ statusMessageId: 42, transcriptMessageId: 77, targetChatId: 7 });
    await status.finishStatus(7, s);
    expect(reactions).toEqual([[7, 77, "🎉"]]);
    await status.finishStatus(7, s); // idempotent, no second reaction
    expect(reactions).toHaveLength(1);
  });

  test("startStatus expands activity detail according to toolsExpanded", async () => {
    const status = createStatusManager({
      tg: { editRichMessage: async () => ({ message_id: 1 }), sendRichMessage: async () => ({ message_id: 2 }) } as any,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showThinking: false, showShell: false, showTools: true, toolsExpanded: true }) as any,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
    });
    const s = makeSession({ activityExpanded: false });
    await status.startStatus(7, s);
    expect(s.activityExpanded).toBe(true);
  });

  test("startStatus leaves activity detail collapsed when toolsExpanded is off", async () => {
    const status = createStatusManager({
      tg: { editRichMessage: async () => ({ message_id: 1 }), sendRichMessage: async () => ({ message_id: 2 }) } as any,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, toolsExpanded: false }) as any,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
    });
    const s = makeSession({ activityExpanded: true });
    await status.startStatus(7, s);
    expect(s.activityExpanded).toBe(false);
  });
});

describe("partial text rendering", () => {
  test("renders shell commands as code blocks with whole lines", async () => {
        const buffer = [
      'cd /ai/repos/2026/zig-ai-clean && echo "=== python ==="',
      "find /ai/repos/2026 -name '*triple*' -o -iname '*.tsv' 2>/dev/null | head -20",
      'python3 -c "import transformers, torch; print(transformers.__version__)"',
    ].join("\n");
    const html = renderPartialText(buffer, 400);
    expect(html).toContain("<pre><code>");
    expect(html).toContain("find /ai/repos/2026");
    expect(html).toContain("-iname");
    // The command is not cut into a mid-word fragment.
    expect(html).not.toContain("…mp -iname");
  });

  test("truncates at line boundaries without a repeated-ellipsis marker", () => {
        const buffer = Array.from({ length: 20 }, (_, i) => `echo line ${i}`).join("\n");
    const html = renderPartialText(buffer, 60);
    expect(html).not.toContain("…\n");
    // No partial line like "echo line 1" cut mid-number.
    const body = html.replace(/<[^>]+>/g, "");
    for (const line of body.split("\n").filter(Boolean)) {
      if (line.startsWith("echo")) expect(line).toMatch(/^echo line \d+$/);
    }
  });

  test("plain prose stays in a blockquote", () => {
        const html = renderPartialText("Estoy revisando el código para encontrar el problema.", 400);
    expect(html).toContain("<blockquote expandable>");
    expect(html).not.toContain("<pre>");
  });
});

describe("virtual shell and tool stats", () => {
  test("renders read/write/webfetch as $-prefixed commands", async () => {
    const { renderVirtualShell } = await import("../src/status-render.js");
    const html = renderVirtualShell([
      { id: "1", name: "read", input: JSON.stringify({ filePath: "/repo/src/main.ts" }), status: "success" },
      { id: "2", name: "write", input: JSON.stringify({ filePath: "/repo/src/new.ts" }), status: "success" },
      { id: "3", name: "webfetch", input: JSON.stringify({ url: "https://example.com" }), status: "success" },
      { id: "4", name: "edit", input: JSON.stringify({ filePath: "/repo/src/other.ts" }), status: "success" },
      { id: "5", name: "bash", input: JSON.stringify({ command: "ls -la" }), status: "success" },
    ], 200);
    expect(html).toContain("$ read /repo/src/main.ts");
    expect(html).toContain("$ write /repo/src/new.ts");
    expect(html).toContain("$ edit /repo/src/other.ts");
    expect(html).toContain("$ fetch https://example.com");
    expect(html).toContain("$ ls -la");
  });

  test("accumulates the same command regardless of a leading cd", async () => {
    const { renderVirtualShell } = await import("../src/status-render.js");
    const html = renderVirtualShell([
      { id: "1", name: "bash", input: JSON.stringify({ command: "cd /repo && bun test" }), status: "success" },
      { id: "2", name: "bash", input: JSON.stringify({ command: "cd /repo && bun test" }), status: "success" },
    ], 200);
    expect(html).toContain("$ bun test  (×2)");
    expect(html).not.toContain("cd /repo");
  });

  test("shell output unwraps truncated harness JSON and caps long output", async () => {
    const { renderVirtualShell } = await import("../src/status-render.js");
    const html = renderVirtualShell([
      { id: "1", name: "bash", input: JSON.stringify({ command: "sed -n 1,200p file.ts" }),
        status: "success", output: '[{"type":"text","text":"linea uno\nlinea dos\nlinea tres\nlinea cuatro\nlinea cinco\nlinea seis\nlinea siete\nlinea ocho"', },
    ], 400);
    expect(html).toContain("$ sed -n 1,200p file.ts");
    expect(html).toContain("linea uno");
    expect(html).not.toContain('[{"type"');
    expect(html).toContain("líneas)");
  });

  test("skill activation is its own bottom line, not a shell command", async () => {
    const { renderVirtualShell, renderSkillBlock } = await import("../src/status-render.js");
    const details = [
      { id: "s1", name: "skill", input: JSON.stringify({ id: "telegram-rich-messages" }), status: "success" },
    ] as any;
    expect(renderVirtualShell(details, 200)).not.toContain("skill telegram-rich-messages");
    const block = renderSkillBlock(details);
    expect(block).toContain("🧩 telegram-rich-messages");
    expect(block).not.toContain('{"id"');
  });

  test("execute tool shows the code, not the tool name", async () => {
    const { renderVirtualShell, isShellTool } = await import("../src/status-render.js");
    expect(isShellTool("execute")).toBe(true);
    const html = renderVirtualShell([
      { id: "1", name: "execute", input: JSON.stringify({ code: "const x = compute();\nreturn x" }), status: "success" },
    ], 200);
    expect(html).toContain("$ execute const x = compute();");
    expect(html).not.toMatch(/^\$ execute$/m);
  });

  test("bus calls render in their own section, not in the shell", async () => {
    const { renderVirtualShell, renderBusBlock, formatBusCall } = await import("../src/status-render.js");
    const { parseBusCalls } = await import("../src/busplugin.js");
    const code = 'const r = await tools.bus.send({\n to: "F4 dev",\n type: "REPORT",\n subject: "Puerta encolada"\n});\nreturn r';
    const call = parseBusCalls(code)[0];
    expect(call?.method).toBe("send");
    expect(formatBusCall(call!)).toContain("→ F4 dev REPORT · Puerta encolada");
    const details = [{ id: "1", name: "execute", input: JSON.stringify({ code }), status: "success" }] as any;
    expect(renderVirtualShell(details, 200)).not.toContain("tools.bus");
    const block = renderBusBlock(details, "ses_x");
    expect(block).toContain('data="block:bus:ses_x"');
    expect(block).toContain("📨 agent-bus (1)");
    expect(block).toContain("bus:send → F4 dev REPORT · Puerta encolada");
    expect(block).toContain("Puerta encolada");
    // Collapsed: button stays, content disappears.
    expect(renderBusBlock(details, "ses_x", true)).not.toContain("Puerta encolada");
  });

  test("accumulates identical commands instead of overwriting", async () => {
    const { renderVirtualShell } = await import("../src/status-render.js");
    const html = renderVirtualShell([
      { id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" },
      { id: "2", name: "read", input: JSON.stringify({ filePath: "/a.ts" }), status: "success" },
      { id: "3", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" },
      { id: "4", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "failed" },
    ], 200);
    // One accumulated line with count 3, not three separate lines.
    expect(html).toContain("$ bun test  (×3)");
    expect(html).toContain("❌");
    // Distinct commands are both present.
    expect(html).toContain("$ read /a.ts");
    // Only one "$ bun test" header line.
    const bunLines = html.split("\n").filter((l: string) => /^\$ bun test/.test(l));
    expect(bunLines.length).toBe(1);
  });

  test("tool stats line uses icons and counts failures", async () => {
    const { renderToolStats } = await import("../src/status-render.js");
    const line = renderToolStats([
      { id: "1", name: "bash", status: "success" },
      { id: "2", name: "read", status: "success" },
      { id: "3", name: "read", status: "failed" },
      { id: "4", name: "edit", status: "success" },
    ]);
    expect(line).toContain("🔧 4");
    expect(line).toContain("⚡1");
    expect(line).toContain("📖2");
    expect(line).toContain("✏️1");
    expect(line).toContain("❌1");
  });
});

describe("reasoning always collapsed by default", () => {
  test("finished card renders reasoning as an expandable blockquote", async () => {
    const published: any[] = [];
    const tg = { editRichMessage: async () => ({ message_id: 1 }) } as any;
    const transcript = {
      publish: async (_c: number, _s: any, opts: any) => { published.push(opts); return 1; },
      addBlock: () => {}, refloat: async () => 1,
    } as any;
    const status = createStatusManager({
      tg, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showThinking: true, thinkingExpanded: true, showFinalInCard: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({
      statusFinished: true,
      cotBuffer: "razonamiento secreto del turno",
      cotCount: 1,
      promptStartTime: Date.now() - 5000,
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("🧠 Razonamiento");
    expect(html).toMatch(/data="block:done:reasoning:/);
  });
});

describe("tool stats in the card footer", () => {
  function harness(published: any[]) {
    const transcript = {
      publish: async (_c: number, _s: any, opts: any) => { published.push(opts); return 1; },
      addBlock: () => {}, refloat: async () => 1,
    } as any;
    return createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: false, showPartialText: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
  }

  test("hides the counter when a live card has no toolcalls", async () => {
    const published: any[] = [];
    const status = harness(published);
    await status.publishCard(7, makeSession({ statusFinished: false, toolCallDetails: [] }));
    const bottom = published[0]?.extraBottom ?? "";
    expect(bottom).not.toContain("🔧");
    // No empty paragraph left behind either.
    expect(bottom).not.toContain("<i></i>");
  });

  test("hides the counter when a finished card has no toolcalls", async () => {
    const published: any[] = [];
    const status = harness(published);
    await status.publishCard(7, makeSession({ statusFinished: true, toolCallDetails: [], promptStartTime: Date.now() - 1000 }));
    const html = published[0]?.extraTop ?? "";
    expect(html).not.toContain("🔧 0");
  });

  test("still shows the counter when there are toolcalls", async () => {
    const published: any[] = [];
    const status = harness(published);
    await status.publishCard(7, makeSession({
      statusFinished: true,
      promptStartTime: Date.now() - 1000,
      toolCallDetails: [
        { id: "1", name: "read", status: "success" },
        { id: "2", name: "bash", status: "success" },
      ],
    } as any));
    expect(published[0]?.extraTop ?? "").toContain("🔧 2");
  });
});

describe("answer delivered once", () => {
  function harness(published: any[], overrides: Record<string, unknown> = {}) {
    const transcript = {
      publish: async (_c: number, _s: any, opts: any) => { published.push(opts); return 1; },
      addBlock: () => {}, refloat: async () => 1,
    } as any;
    return createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, ...overrides }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
  }
  const longAnswer = "respuesta larga ".repeat(200).trim();

  test("longAnswerDelivery=message no longer hides the answer from the card", async () => {
    const published: any[] = [];
    const status = harness(published, { showFinalInCard: false, longAnswerDelivery: "message" });
    await status.publishCard(7, makeSession({ statusFinished: true, promptStartTime: Date.now() - 1000, lastFinalText: longAnswer } as any));
    // One message per turn: the card keeps the answer, nothing is sent apart.
    expect(published[0]?.answerInCard).toBe(false);
  });

  test("a long answer is embedded in the finished card", async () => {
    const published: any[] = [];
    const status = harness(published, { showFinalInCard: true, longAnswerDelivery: "auto", displayMode: "flexible", longAnswerThreshold: 100 });
    await status.publishCard(7, makeSession({ statusFinished: true, promptStartTime: Date.now() - 1000, lastFinalText: longAnswer } as any));
    expect(published[0]?.extraTop ?? "").toContain(longAnswer);
  });

  test("a short answer with showFinalInCard still lives in the card", async () => {
    const published: any[] = [];
    const status = harness(published, { showFinalInCard: true });
    await status.publishCard(7, makeSession({ statusFinished: true, promptStartTime: Date.now() - 1000, lastFinalText: "respuesta corta" } as any));
    expect(published[0]?.extraTop ?? "").toContain("respuesta corta");
  });
});

describe("live virtual shell", () => {
  test("shows all toolcalls as $-prefixed commands in the working card", async () => {
    const published: any[] = [];
    const transcript = {
      publish: async (_c: number, _s: any, opts: any) => { published.push(opts); return 1; },
      addBlock: () => {}, refloat: async () => 1,
    } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: true, showPartialText: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({
      statusFinished: false,
      toolCallDetails: [
        { id: "1", name: "read", input: JSON.stringify({ filePath: "/repo/main.ts" }), status: "success" },
        { id: "2", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" },
      ],
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("⚡ Shell (2)");
    expect(html).toContain("$ read /repo/main.ts");
    expect(html).toContain("$ bun test");
  });

  test("refloats a new card per turn when cardBehavior is refloat, even with showTools", async () => {
    let refloats = 0;
    const transcript = {
      publish: async () => 1, addBlock: () => {},
      refloat: async () => { refloats++; return 1; },
    } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: true, cardBehavior: "refloat" }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { beginTurn: () => 1, lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({ statusFinished: false });
    await status.startStatus(7, s);
    expect(refloats).toBe(1);
  });
});

describe("finished card collapses reasoning regardless of profile", () => {
  test("verbose profile (thinkingExpanded) still collapses the done card", async () => {
    const { createTurnActivity, recordThought } = await import("../src/activity.js");
    const { PRESET_SETTINGS } = await import("../src/settings.js");
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const settings = { ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.verbose, cardBehavior: "refloat" as const } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}), getSettings: () => settings,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any, transcript,
    } as any);
    const activity = createTurnActivity();
    recordThought(activity, "pensamiento detallado del modelo");
    const s = makeSession({
      statusFinished: true, activity, activityExpanded: true,
      cotBuffer: "razonamiento del turno", cotCount: 1, promptStartTime: Date.now() - 5000,
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    // No expanded detail marker (▴) in the finished card.
    expect(html).not.toContain("▴");
    expect(html).toMatch(/data="block:done:reasoning:/);
    // Detailed profile: the thought text is readable, not trapped behind the
    // client's collapsed preview.
    expect(html).toContain("💭 Pensamientos");
    expect(html).toContain("pensamiento detallado del modelo");
    expect(html).not.toContain("<blockquote expandable>💭");
  });
});

describe("todo checklist in the card", () => {
  test("renders the remembered todos as a checklist in the card", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const todos = [
      { content: "Preparar", status: "completed", priority: "medium" },
      { content: "Revisar", status: "in_progress", priority: "medium" },
      { content: "Terminar", status: "pending", priority: "medium" },
    ];
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}), getSettings: () => ({ ...DEFAULT_SETTINGS }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => todos } as any, transcript,
    } as any);
    await status.publishCard(7, makeSession({ statusFinished: true }));
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("📋 Tareas (2 pendientes)");
    expect(html).not.toContain("Preparar");
    expect(html).toContain("🔄 Revisar");
    expect(html).toContain("⬜ Terminar");
  });
});

describe("tool stats zero counters", () => {
  test("omits every per-type counter that is zero", async () => {
    const { renderToolStats } = await import("../src/status-render.js");
    const line = renderToolStats([
      { id: "1", name: "bash", status: "success" },
      { id: "2", name: "read", status: "success" },
    ]);
    expect(line).toBe("🔧 2 · ⚡1 · 📖1");
  });
});

describe("tool stats robustness", () => {
  test("does not throw on plain-text tool input", () => {
    const stats = renderToolStats([
      { id: "1", name: "bash", input: "pytest -q", status: "success" },
      { id: "2", name: "read", input: "README.md", status: "success" },
    ] as any);
    expect(stats).toContain("🔧 2");
    expect(stats).toContain("📖1");
  });
});

describe("subagents in the card", () => {
  test("lists how many and which child sessions are working", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: {
        lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => [],
        getActiveSubagents: () => ({
          total: 2, busy: 1,
          children: [
            { sessionId: "ses_child_111111", title: "Auditoría web", busy: true, status: "busy" },
            { sessionId: "ses_child_222222", title: "Revisión", busy: false, status: "idle" },
          ],
        }),
      } as any,
      transcript,
    } as any);
    await status.publishCard(7, makeSession({ statusFinished: false, statusMessageId: 5 }));
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("🤖 <b>Subagentes (2)</b> · 1 activo");
    expect(html).toMatch(/ID: [0-9a-f]{6}\b/);
    expect(html).toContain("Auditoría web");
    expect(html).toContain("Revisión");
  });
});

describe("live answer section", () => {
  test("ignores untagged answers from older turns", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const blocks = [
      { kind: "answer", html: "<p>respuesta vieja sin turno</p>", text: "respuesta vieja sin turno", at: 1 },
      { kind: "answer", html: "<p>respuesta de este turno</p>", text: "respuesta de este turno", at: 2, turn: 7 },
    ];
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showPartialText: true }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => blocks } as any,
      transcript,
    } as any);
    await status.publishCard(7, makeSession({ statusFinished: false, statusMessageId: 5, turnSeq: 7 }));
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("respuesta de este turno");
    expect(html).not.toContain("respuesta vieja sin turno");
  });

  test("accumulates completed and streaming answers below the shell with a toggle", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const blocks = [
      { kind: "answer", html: "<p>primera respuesta</p>", text: "primera respuesta", at: 1, turn: 1 },
      { kind: "answer", html: "<p>segunda respuesta</p>", text: "segunda respuesta", at: 2, turn: 1 },
    ];
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showPartialText: true, showTools: true }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => blocks } as any,
      transcript,
    } as any);
    const s = makeSession({ statusFinished: false, statusMessageId: 5, turnSeq: 1, buffer: "respuesta en curso" });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain('data="block:answer:ses_x"');
    expect(html).toContain("primera respuesta");
    expect(html).toContain("segunda respuesta");
    expect(html).toContain("respuesta en curso");
    expect(html.indexOf("💬 Respuesta")).toBeLessThan(html.indexOf("respuesta en curso"));
    expect(html).not.toContain("<pre>");
    expect(html).not.toContain("escribiendo…");
  });
});

describe("inline edit section", () => {
  test("renders diffs inside the card behind one toggle", async () => {
    const published: any[] = [];
    const edits = [{ id: "1", name: "edit", input: JSON.stringify({ filePath: "src/demo.ts", oldString: "old", newString: "new" }), status: "success" }];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: {
        lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => [],
        getPendingEditsSnapshot: () => ({ sessionId: "ses_x", edits }),
      } as any,
      transcript,
    } as any);
    await status.publishCard(7, makeSession({ statusFinished: true, transcriptMessageId: 77, editsCollapsed: false } as any));
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain('data="block:edits:ses_x"');
    expect(html).toContain("src/demo.ts");
    expect(html).toContain("editfile:0");
    expect(html).toContain("- old");
    expect(html).toContain("+ new");

    await status.publishCard(7, makeSession({ statusFinished: true, transcriptMessageId: 77 }));
    const collapsed = published[1]?.extraTop ?? "";
    expect(collapsed).toContain('data="block:edits:ses_x"');
    expect(collapsed).not.toContain("editfile:0");
  });
});

describe("finished card shell", () => {
  test("keeps the virtual shell in the final card when only showTools is off", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: false, showShell: true }) as any,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [], getTranscript: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({
      statusFinished: true,
      toolCallDetails: [{ id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" }],
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toContain("⚡ Shell (1)");
    expect(html).toContain("$ bun test");
  });
});

describe("answer visible in the finished card", () => {
  test("answer appears after shell virtual with state by the prompt", async () => {
    const { createTurnActivity, recordThought } = await import("../src/activity.js");
    const { PRESET_SETTINGS } = await import("../src/settings.js");
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const settings = { ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.verbose, cardBehavior: "refloat" as const, showFinalInCard: true } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}), getSettings: () => settings,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any, transcript,
    } as any);
    const activity = createTurnActivity();
    recordThought(activity, "pensamiento secundario");
    const answer = "Mi respuesta completa y legible sin pulsar nada.";
    const s = makeSession({
      statusFinished: true, activity, activityExpanded: true,
      lastFinalText: answer, cotBuffer: "razonamiento del turno", cotCount: 1,
      promptStartTime: Date.now() - 5000,
      toolCallDetails: [{ id: "1", name: "bash", input: '{"command":"ls"}', status: "success" }],
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    const reasoningIdx = html.indexOf("🧠 Razonamiento");
    const shellIdx = html.indexOf("⚡ Shell");
    const answerIdx = html.indexOf("💬 Respuesta");
    // State sits next to the prompt at the top; answer follows the shell.
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(shellIdx).toBeGreaterThan(reasoningIdx);
    expect(answerIdx).toBeGreaterThan(shellIdx);
    expect(html).toContain(answer);
  });

});

describe("live streaming sections", () => {
  test("shows reasoning as its own collapsible block while working", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showThinking: true, showTools: true, showPartialText: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any, transcript,
    } as any);
    const s = makeSession({
      statusFinished: false,
      reasoningBuffer: "El modelo está razonando sobre la seguridad...",
      toolCallDetails: [{ id: "1", name: "read", input: '{"filePath":"a.ts"}', status: "success" }],
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toMatch(/data="block:reasoning:[^"]+">🧠 Razonamiento/);
    expect(html).toContain("El modelo está razonando");
    expect(html).toMatch(/data="block:shell:/);
    expect(html).toContain("$ read a.ts");
  });

  test("live card shows Pensamiento before Razonamiento", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showThinking: true, showTools: true, showPartialText: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any, transcript,
    } as any);
    const { createTurnActivity, recordThought } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordThought(activity, "primero pienso el problema");
    const s = makeSession({
      statusFinished: false,
      reasoningBuffer: "luego razono la solución",
      activity,
      activityExpanded: true,
    });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    const thoughtsIdx = html.indexOf("💭 Pensamiento");
    const reasoningIdx = html.indexOf("🧠 Razonamiento");
    expect(thoughtsIdx).toBeGreaterThanOrEqual(0);
    expect(reasoningIdx).toBeGreaterThan(thoughtsIdx);
    expect(html).toContain("primero pienso el problema");
  });

  test("shows an empty virtual shell block when no toolcalls yet", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: true, showPartialText: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any, transcript,
    } as any);
    const s = makeSession({ statusFinished: false, toolCallDetails: [] });
    await status.publishCard(7, s);
    const html = published[0]?.extraTop ?? "";
    expect(html).toMatch(/<blockquote expandable>⚡ Shell \(0\)/);
    expect(html).toContain("⚡ Shell (0)");
  });
});

describe("answer in the card", () => {
  test("compact card without showFinalInCard keeps the whole answer in its page", async () => {
    const { createTranscriptManager } = await import("../src/transcriptmanager.js");
    const { SessionStore } = await import("../src/store.js");
    const store = new SessionStore(join(root, "data"));
    const htmls: string[] = [];
    const tg = {
      sendRichMessage: async (_c: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editRichMessage: async (_c: number, _m: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editMessageReplyMarkup: async () => ({}),
      deleteMessage: async () => true,
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) } as any);
    const status = createStatusManager({
      tg, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, compactCard: true, showFinalInCard: false }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store, transcript,
    } as any);
    const answer = "RESPUESTA COMPLETA ".repeat(70).trim();
    const s = makeSession({
      statusFinished: true,
      promptStartTime: Date.now() - 2000,
      turnFinishedAt: Date.now(),
      lastFinalText: answer,
      lastFinalTurn: 1,
      turnSeq: 1,
      transcriptMessageId: 700,
    } as any);
    transcript.addBlock(s, "answer", `<p>${answer}</p>`, answer);

    await status.publishCard(7, s);

    expect(htmls.at(-1)).toContain(answer);
  });
});

describe("minimal live card", () => {
  test("while working shows collapsed stats, the detailed shell link and tool stats, without loose thought previews", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.minimal }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const { createTurnActivity, recordThought, recordTool } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordThought(activity, "pensando en lo importante", { at: 1000 });
    recordTool(activity, "bash", "bun test", { at: 2000 });
    const s = makeSession({
      statusFinished: false,
      activity,
      activityExpanded: false,
      thoughtsCollapsed: true,
      shellCollapsed: true,
      toolCallDetails: [{ id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "running" }],
    } as any);

    await status.publishCard(7, s);

    const top = published[0]?.extraTop ?? "";
    const bottom = published[0]?.extraBottom ?? "";
    expect(top).toContain('data="activity:ses_x"');
    expect(top).toContain("+ 1 pensamiento · 1 comando");
    expect(top).toContain('data="block:shell:ses_x"');
    expect(top).toContain("⚡ Shell (1) ▸");
    expect(top).not.toContain("<pre language='bash'>");
    expect(top).not.toContain("pensando en lo importante");
    expect(top).not.toContain("<blockquote expandable>💭");
    expect(top).not.toContain("<blockquote expandable><p><b>+ 1 pensamiento");
    expect(bottom).toContain("🔧 1");
  });

  test("while working expanded shows the timeline before the streaming answer", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.minimal }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const { createTurnActivity, recordThought, recordTool } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordThought(activity, "pensando en lo importante", { at: 1000 });
    recordTool(activity, "bash", "bun test", { at: 2000 });
    const s = makeSession({
      statusFinished: false,
      activity,
      activityExpanded: true,
      buffer: "respuesta en curso",
      toolCallDetails: [{ id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "running" }],
    } as any);

    await status.publishCard(7, s);

    const top = published[0]?.extraTop ?? "";
    expect(top).toContain('data="block:thought:ses_x:');
    expect(top).toContain("pensando en lo importante");
    expect(top).toContain("$ bun test");
    expect(top).toContain("respuesta en curso");
    expect(top).not.toContain("<blockquote expandable>💭");
    expect(top).not.toContain("<blockquote expandable><p><b>+ 1 pensamiento");
  });
});

describe("encrypted reasoning note", () => {
  test("the finished card says the provider encrypted the reasoning", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({ statusFinished: true, promptStartTime: Date.now() - 1000, reasoningUnavailable: true } as any);

    await status.publishCard(7, s);

    expect(published[0]?.extraTop ?? "").toContain("cifrado por el proveedor");
  });

  test("no note when the reasoning was readable", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({ statusFinished: true, promptStartTime: Date.now() - 1000 } as any);

    await status.publishCard(7, s);

    expect(published[0]?.extraTop ?? "").not.toContain("cifrado por el proveedor");
  });
});

describe("minimal card", () => {
  test("shows the final answer in full instead of a trimmed page", async () => {
    const { createTranscriptManager } = await import("../src/transcriptmanager.js");
    const { SessionStore } = await import("../src/store.js");
    const store = new SessionStore(join(root, "data"));
    const htmls: string[] = [];
    const tg = {
      sendRichMessage: async (_c: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editRichMessage: async (_c: number, _m: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editMessageReplyMarkup: async () => ({}),
      deleteMessage: async () => true,
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) } as any);
    const status = createStatusManager({
      tg, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.minimal }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store, transcript,
    } as any);
    const answer = "RESPUESTA FINAL COMPLETA ".repeat(50).trim();
    const s = makeSession({
      statusFinished: true,
      promptStartTime: Date.now() - 2000,
      turnFinishedAt: Date.now(),
      toolCallDetails: [],
      lastFinalText: answer,
      lastFinalTurn: 1,
      turnSeq: 1,
      transcriptMessageId: 700,
    } as any);
    transcript.addBlock(s, "answer", `<p>${answer}</p>`, answer);

    await status.publishCard(7, s);

    expect(htmls.at(-1)).toContain(answer);
  });
});

describe("minimal card keeps the tool stats", () => {
  test("expanding the finished shell does not drop the stats line", async () => {
    const { createTranscriptManager } = await import("../src/transcriptmanager.js");
    const { SessionStore } = await import("../src/store.js");
    const store = new SessionStore(join(root, "data"));
    const htmls: string[] = [];
    const tg = {
      sendRichMessage: async (_c: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editRichMessage: async (_c: number, _m: number, html: string) => { htmls.push(html); return { message_id: 700 }; },
      editMessageReplyMarkup: async () => ({}),
      deleteMessage: async () => true,
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) } as any);
    const status = createStatusManager({
      tg, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.minimal }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store, transcript,
    } as any);
    const details = Array.from({ length: 12 }, (_, i) => ({
      id: String(i), name: "bash",
      input: JSON.stringify({ command: `echo comando largo numero ${i} ${"x".repeat(150)}` }),
      status: "success",
    }));
    const s = makeSession({
      statusFinished: true,
      promptStartTime: Date.now() - 2000,
      turnFinishedAt: Date.now(),
      toolCallDetails: details,
      shellDoneCollapsed: true,
      // Minimal keeps showShell on, so startStatus marks the activity expanded
      // and the compact cap stops protecting the strip.
      activityExpanded: true,
      transcriptMessageId: 700,
    } as any);

    await status.publishCard(7, s);
    expect(htmls.at(-1)).toContain("🔧 12");

    s.shellDoneCollapsed = false;
    await status.publishCard(7, s);
    expect(htmls.at(-1)).toContain("🔧 12");
  });
});

describe("todo checklist freshness", () => {
  test("renders the checklist only on the turn where it changed", async () => {
    const published: any[] = [];
    let todos: any[] = [{ content: "Tarea A", status: "pending", priority: "medium" }];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => todos } as any,
      transcript,
    } as any);
    const s = makeSession({ statusFinished: true, turnSeq: 1, promptStartTime: Date.now() - 1000 } as any);

    await status.publishCard(7, s);
    expect(published[0].extraTop).toContain("Tarea A");

    // Same list on a later turn: nothing changed, so it is not repeated.
    s.turnSeq = 2;
    await status.publishCard(7, s);
    expect(published[1].extraTop).not.toContain("Tarea A");

    // A real change brings it back.
    todos = [{ content: "Tarea B", status: "pending", priority: "medium" }];
    await status.publishCard(7, s);
    expect(published[2].extraTop).toContain("Tarea B");
  });
});

describe("tool stats visibility", () => {
  test("reading mode still shows the tool stats at the bottom", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const s = makeSession({
      readingMode: true,
      toolCallDetails: [
        { id: "1", name: "read", status: "success" },
        { id: "2", name: "bash", status: "success" },
      ],
    } as any);

    await status.publishCard(7, s);

    expect(published[0]?.extraBottom ?? "").toContain("🔧 2");
  });
});

describe("card gating and collapse wiring", () => {
  function makeManager(settings: Record<string, unknown>) {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => settings,
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    return { status, published };
  }

  test("live card hides the activity section when thinking, tools and latest thought are off", async () => {
    const { status, published } = makeManager({ ...DEFAULT_SETTINGS, showThinking: false, showTools: false, showLatestThought: false });
    const { createTurnActivity, recordThought } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordThought(activity, "no debería verse");
    const s = makeSession({ activity, thoughtsCollapsed: true });
    await status.publishCard(7, s);
    expect(published[0]?.extraTop ?? "").not.toContain("Pensamiento");
  });

  test("finished card expansion follows activityExpanded, not the block toggle", async () => {
    const { status, published } = makeManager({ ...DEFAULT_SETTINGS });
    const { createTurnActivity, recordThought } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordThought(activity, "pensamiento del turno");
    const s = makeSession({ statusFinished: true, activity, activityExpanded: false, thoughtsDoneCollapsed: false, promptStartTime: Date.now() - 1000 });
    await status.publishCard(7, s);
    const collapsed = published[0]?.extraTop ?? "";
    expect(collapsed).toContain('data="block:thought:ses_x:');
    expect(collapsed).toContain("+ 💭 Pensamiento ·");
    expect(collapsed).not.toContain("pensamiento del turno");
    expect(collapsed).not.toContain("<blockquote expandable>");

    s.activityExpanded = true;
    await status.publishCard(7, s);
    const expanded = published[1]?.extraTop ?? "";
    expect(expanded).toContain("pensamiento del turno");
    expect(expanded).toContain("<blockquote>");
    expect(expanded).not.toContain("<blockquote expandable>");
  });

  test("startStatus collapses the shell by default", async () => {
    const { status } = makeManager({ ...DEFAULT_SETTINGS });
    const s = makeSession({});
    await status.startStatus(7, s);
    expect(s.shellCollapsed).toBe(true);
    expect(s.shellDoneCollapsed).toBe(true);
  });

  test("startStatus expands the shell when the profile asks for it", async () => {
    const { status } = makeManager({ ...DEFAULT_SETTINGS, ...PRESET_SETTINGS.terminal });
    const s = makeSession({});
    await status.startStatus(7, s);
    expect(s.shellCollapsed).toBe(false);
    expect(s.shellDoneCollapsed).toBe(false);
    expect(s.reasoningCollapsed).toBe(true);
    expect(s.thoughtsCollapsed).toBe(true);
  });
});

describe("shell entries are not duplicated", () => {
  test("activity hides shell rows when the dedicated shell block is on", async () => {
    const published: any[] = [];
    const transcript = { publish: async (_c: number, _s: any, o: any) => { published.push(o); return 1; }, addBlock: () => {}, refloat: async () => 1 } as any;
    const status = createStatusManager({
      tg: {} as any, threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, showTools: false, showShell: true }),
      pendingEdits: new Map(), rememberCot: () => {}, rememberStatusMessage: () => {}, forgetStatusMessage: () => {},
      store: { lastPromptBySession: new Map(), getTodos: () => [] } as any,
      transcript,
    } as any);
    const { createTurnActivity, recordTool } = await import("../src/activity.js");
    const activity = createTurnActivity();
    recordTool(activity, "bash", "bun test", { at: 1000 });
    const s = makeSession({
      activity,
      activityExpanded: true,
      toolCallDetails: [{ id: "1", name: "bash", input: JSON.stringify({ command: "bun test" }), status: "success" }],
    });
    await status.publishCard(7, s);
    const top = published[0]?.extraTop ?? "";
    expect((top.match(/\$ bun test/g) ?? []).length).toBe(1);
    expect(top).toContain("+ 1 comando");
  });
});

describe("per-session collapse in startStatus", () => {
  test("saved session overrides win over chat defaults, others still follow settings", async () => {
    const store = {
      lastPromptBySession: new Map(),
      getTodos: () => [],
      getTranscript: () => [],
      getSessionCollapse: (id: string) => id === "ses_x" ? { activityExpanded: false, reasoningCollapsed: false } : undefined,
    } as any;
    const status = createStatusManager({
      tg: { editRichMessage: async () => ({ message_id: 1 }), sendRichMessage: async () => ({ message_id: 2 }) } as any,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, toolsExpanded: true, thinkingExpanded: false }) as any,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
      store,
    } as any);
    const s = makeSession();
    await status.startStatus(7, s);
    expect(s.activityExpanded).toBe(false);
    expect(s.reasoningCollapsed).toBe(false);
    // Not overridden: still derived from the chat settings.
    expect(s.reasoningDoneCollapsed).toBe(true);
    expect(s.shellCollapsed).toBe(true);
  });

  test("overrides survive beginTurn resetting the collapse flags", async () => {
    const store = {
      lastPromptBySession: new Map(),
      getTodos: () => [],
      getTranscript: () => [],
      getSessionCollapse: () => ({ reasoningCollapsed: false, activityExpanded: false }),
      beginTurn: (cs: any) => { cs.reasoningCollapsed = true; cs.activityExpanded = true; return 1; },
      rememberStatusMessage: () => {},
    } as any;
    const transcript = {
      awaitDrain: async () => {},
      refloat: async () => {},
      publish: async () => {},
    } as any;
    const status = createStatusManager({
      tg: { editRichMessage: async () => ({ message_id: 1 }), sendRichMessage: async () => ({ message_id: 2 }) } as any,
      threadOptsFor: () => ({}),
      getSettings: () => ({ ...DEFAULT_SETTINGS, toolsExpanded: true, thinkingExpanded: false }) as any,
      pendingEdits: new Map(),
      rememberCot: () => {},
      rememberStatusMessage: () => {},
      forgetStatusMessage: () => {},
      store,
      transcript,
    } as any);
    const s = makeSession();
    await status.startStatus(7, s);
    expect(s.reasoningCollapsed).toBe(false);
    expect(s.activityExpanded).toBe(false);
  });
});
