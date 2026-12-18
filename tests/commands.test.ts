import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { KNOWN_COMMANDS, handleCommand } from "../src/commands.js";
import type { BotDeps, SendFn } from "../src/context.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;
let base: string;

beforeEach(() => {
  root = mkdtempSync(join(TEST_ROOT, "ocg-commands-"));
  base = join(root, "project");
  mkdirSync(base);
  writeFileSync(join(base, "README.md"), "# hello\n");
  writeFileSync(join(root, "outside.txt"), "outside\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function harness(activeSession: { directory: string } | undefined = undefined) {
  const calls: string[] = [];
  const sends: string[] = [];
  const documents: string[] = [];

  const deps = {
    config: { OPENCODE_DIRECTORY: base },
    tg: {
      sendDocument: async (_chatId: number, _path: string, name: string) => {
        documents.push(name);
      },
      sendRichMessage: async () => ({ message_id: 1 }),
      deleteMessage: async () => true,
    },
    oc: {},
    store: {
      threadOptsFor: () => ({}),
      getTodos: () => [{ content: "Tarea demo", status: "pending", priority: "medium" }],
      lastPromptBySession: new Map(),
    },
    sessions: {
      restoreActiveSession: async () => activeSession,
      resolveSessionForRetry: async () => activeSession,
      activateSession: async () => undefined,
      createNewSession: async () => undefined,
    },
    panels: {
      sendPanel: async () => {
        calls.push("panel");
      },
      showCommands: async () => {
        calls.push("commands");
      },
      showModels: async () => {
        calls.push("models");
      },
      showSessions: async () => {
        calls.push("sessions");
      },
    },
    files: {
      showListing: async (_chatId: number, _threadId: number | undefined, path: string, options?: { hidden?: boolean }) => {
        calls.push(`ls:${path}:${options?.hidden ? "a" : "-"}`);
      },
      showFind: async (_chatId: number, _threadId: number | undefined, query: string, options?: { hidden?: boolean }) => {
        calls.push(`find:${query}:${options?.hidden ? "a" : "-"}`);
      },
      showFile: async (_chatId: number, _threadId: number | undefined, path: string, options?: { startLine?: number }) => {
        calls.push(`read:${path}:${options?.startLine ?? 1}`);
      },
    },
    settings: {
      get: () => ({
        showThinking: true,
        showTools: true,
        thinkingExpanded: false,
        toolsExpanded: true,
        showPartialText: true,
        autoArtifacts: true,
        voiceTranscription: true,
        compactFinal: false,
      }),
      set: () => ({
        showThinking: true,
        showTools: true,
        thinkingExpanded: false,
        toolsExpanded: true,
        showPartialText: true,
        autoArtifacts: true,
        voiceTranscription: true,
        compactFinal: false,
      }),
    },
  } as unknown as BotDeps;

  const send: SendFn = async (html: string) => {
    sends.push(html);
  };
  return { deps, calls, sends, documents, send };
}

describe("/retry prompt bookkeeping", () => {
  test("/retry uses the canonical prompt funnel (delivery, dedupe reset, pending flag)", async () => {
    const { SessionStore } = await import("../src/store.js");
    const { notePromptSent, dispatchRetry, isAutoRetryScheduled, resetAutoRetryForTests } = await import("../src/autoretry.js");
    const { hasPendingUserPrompt } = await import("../src/events.js");
    const store = new SessionStore(join(root, "retry-data"));
    const sid = "ses_retry_cmd";
    const s = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: true, lastFinalMessageId: "msg_old" } as any;
    store.sessionsById.set(sid, s);
    store.rememberLastPrompt(sid, "repite esto");
    const prompts: unknown[] = [];
    const deps = {
      config: {},
      tg: {},
      oc: { prompt: async (...args: unknown[]) => { prompts.push(args); } },
      store,
      sessions: { resolveSessionForRetry: async () => s, activateSession: async () => s },
      status: { startStatus: async () => {}, updateStatus: async () => {}, finishStatus: async () => {} },
      panels: {},
      files: {},
      settings: { get: () => ({}) },
    } as unknown as BotDeps;
    const sent: string[] = [];
    const send: SendFn = async (html: string) => { sent.push(html); };
    notePromptSent(sid, "old");
    dispatchRetry(sid, 60_000, async () => {});
    expect(isAutoRetryScheduled(sid)).toBe(true);

    const handled = await handleCommand(deps, 123, 7, "/retry", send, 1);

    expect(handled).toBe(true);
    expect(prompts).toEqual([[sid, "repite esto", undefined]]);
    expect(isAutoRetryScheduled(sid)).toBe(false);
    expect(store.deliveryBySession.get(sid)).toEqual({ chatId: 123, threadId: 7 });
    expect(store.lastPromptBySession.get(sid)).toBe("repite esto");
    expect(s.lastFinalMessageId).toBeUndefined();
    expect(hasPendingUserPrompt(sid)).toBe(true);
    expect(sent.some((html) => html.includes("Retrying last prompt"))).toBe(true);
    resetAutoRetryForTests();
  });
});

describe("/agents and /skills buttons", () => {
  test("agent buttons fall back to the name when OpenCode omits the id", async () => {
    const { deps } = harness({ sessionId: "ses_a", directory: base } as any);
    (deps.oc as any).listAgents = async () => [
      { name: "build", description: "builder" },
      { id: "plan", name: "plan" },
      { description: "no id or name" },
    ];
    const { cmd_agents } = await import("../src/commands/misc.js");
    const sent: Array<{ opts?: { reply_markup?: { inline_keyboard: any[][] } } }> = [];

    await cmd_agents(deps, 123, 7, "/agents", (async (_html: string, opts?: unknown) => {
      sent.push({ opts: opts as never });
    }) as SendFn);

    const data = sent[0].opts?.reply_markup?.inline_keyboard
      .flat()
      .map((b: any) => b.callback_data)
      .filter((d: string) => d.startsWith("agent:"));
    expect(data).toEqual(["agent:build", "agent:plan"]);
  });

  test("skill buttons fall back to the name when OpenCode omits the id", async () => {
    const { deps } = harness({ sessionId: "ses_a", directory: base } as any);
    (deps.oc as any).listSkills = async () => [
      { name: "pdf", description: "pdf tools" },
      { id: "zig-0.14", name: "zig" },
    ];
    const { cmd_skills } = await import("../src/commands/misc.js");
    const sent: Array<{ opts?: { reply_markup?: { inline_keyboard: any[][] } } }> = [];

    await cmd_skills(deps, 123, 7, "/skills", (async (_html: string, opts?: unknown) => {
      sent.push({ opts: opts as never });
    }) as SendFn);

    const data = sent[0].opts?.reply_markup?.inline_keyboard
      .flat()
      .map((b: any) => b.callback_data)
      .filter((d: string) => d.startsWith("skill:"));
    expect(data).toEqual(["skill:pdf", "skill:zig-0.14"]);
  });

  test("/skill confirms on its own line without a literal backslash-n", async () => {
    const { deps, sends } = harness({ sessionId: "ses_a", directory: base } as any);
    (deps.oc as any).loadSkill = async () => ({ id: "pdf" });
    const { cmd_skills } = await import("../src/commands/misc.js");

    await cmd_skills(deps, 123, 7, "/skill pdf", async (html: string) => {
      sends.push(html);
    });

    const out = sends.at(-1) ?? "";
    expect(out).not.toContain("\\n");
    expect(out).toContain("Skill cargada: <b>pdf</b>.");
    expect(out).toContain("</b>.\n<pre>");
  });
});

describe("handleCommand routing", () => {
  test("/new in a group does not offer to replace the previous session", async () => {
    const { deps } = harness({ sessionId: "ses_prev", directory: base } as any);
    const sent: string[] = [];
    const send: SendFn = async (html: string) => { sent.push(html); };

    const handled = await handleCommand(deps, -100, 7, "/new", send, 1);

    expect(handled).toBe(true);
    expect(sent[0]).toContain("otra sesión");
    expect(sent[0]).not.toContain("reemplazarla");
    expect(sent[0]).toContain("\n");
  });

  test("/new asks which repository to use instead of creating immediately", async () => {
    const { deps } = harness(undefined);
    const reposRoot = join(root, "repos");
    mkdirSync(join(reposRoot, "zeta"), { recursive: true });
    mkdirSync(join(reposRoot, "alpha"), { recursive: true });
    let created = 0;
    const sent: Array<{ html: string; opts?: any }> = [];
    (deps.sessions as any).listRepoDirectories = () => ["alpha", "zeta"];
    (deps.sessions as any).createNewSession = async () => { created++; return undefined; };
    const send: SendFn = async (html: string, opts?: any) => { sent.push({ html, opts }); };

    const handled = await handleCommand(deps, 123, undefined, "/new", send, 1);

    expect(handled).toBe(true);
    expect(created).toBe(0);
    expect(sent[0].html).toContain("repositorio");
    expect(sent[0].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)).toEqual(["repo:alpha", "repo:zeta"]);
  });

  test("routes /todos to the checklist", async () => {
    const { deps, sends, send } = harness({ directory: base });
    const handled = await handleCommand(deps, 1, undefined, "/todos", send, 1);
    expect(handled).toBe(true);
    expect(sends.some((m) => m.includes("Tarea demo"))).toBe(true);
  });

  test("dispatches file browser commands", async () => {
    const h = harness();
    expect(await handleCommand(h.deps, 100, 10, "/ls", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/ls src", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/ls -a", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/find status", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/find status -a", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/read README.md 7", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/read README.md", h.send)).toBe(true);
    expect(h.calls).toEqual(["ls::-", "ls:src:-", "ls::a", "find:status:-", "find:status:a", "read:README.md:7", "read:README.md:1"]);
  });

  test("shows usage when required arguments are missing", async () => {
    const h = harness();
    expect(await handleCommand(h.deps, 100, 10, "/find", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/read", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/file", h.send)).toBe(true);
    expect(h.sends).toEqual([
      "Uso: /find <text> [-a]",
      "Uso: /read <path> [start_line | summary]",
      "Uso: /file <path> (relative to the session directory)",
    ]);
  });

  test("/stop closes the turn with finishStatus, not a working republish", async () => {
    const { cmd_stop } = await import("../src/commands/sessions.js");
    const calls: string[] = [];
    const s = { sessionId: "ses_stop", stopped: false, statusMessageId: 12, statusTimer: setInterval(() => {}, 100000) } as any;
    clearInterval(s.statusTimer);
    s.statusTimer = undefined;
    const deps = {
      config: {},
      store: { getActiveSession: () => s },
      sessions: { restoreActiveSession: async () => s },
      oc: { interrupt: async () => {} },
      status: {
        finishStatus: async () => { calls.push("finish"); },
        updateStatus: async () => { calls.push("update"); },
      },
      panels: {},
      autoretry: {},
    } as any;
    const send: SendFn = async () => {};
    expect(await cmd_stop(deps, 100, undefined, "/stop", send)).toBe(true);
    expect(s.stopped).toBe(true);
    expect(calls).toEqual(["finish"]);
  });

  test("routes existing commands and falls through for prompts", async () => {
    const h = harness();
    expect(await handleCommand(h.deps, 100, 10, "/start", h.send)).toBe(true);
    expect(h.sends.join("\n")).toContain("Bienvenido a opencodegram");
    expect(await handleCommand(h.deps, 100, 10, "/commands", h.send)).toBe(true);
    expect(await handleCommand(h.deps, 100, 10, "/stop", h.send)).toBe(true);
    expect(h.calls).toEqual(["commands"]);
    expect(h.sends.join("\n")).toContain("No hay sesión activa");
    expect(await handleCommand(h.deps, 100, 10, "please review this", h.send)).toBe(false);
  });

  test("sends files through the safe document path", async () => {
    const h = harness({ directory: base });
    expect(await handleCommand(h.deps, 100, 10, "/file README.md", h.send)).toBe(true);
    expect(h.documents).toEqual(["README.md"]);
    expect(h.sends).toHaveLength(0);
  });

  test("rejects /file paths outside the session directory", async () => {
    const h = harness({ directory: base });
    expect(await handleCommand(h.deps, 100, 10, "/file ../outside.txt", h.send)).toBe(true);
    expect(h.documents).toHaveLength(0);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]).toContain("outside the session directory");
  });

  test("knows every bot command that handleCommand intercepts", () => {
    for (const name of ["ls", "find", "read", "file", "stop", "sessions", "use", "sync"]) {
      expect(KNOWN_COMMANDS.has(name)).toBe(true);
    }
  });

  test("/permissions add accepts @username", async () => {
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.rememberUser(321, "carlos");
    const sends: string[] = [];
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      permissions: perms,
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async (html: string) => { sends.push(html); return {}; };
    await handleCommand(deps, 123, undefined, "/permissions add @carlos operator", send, 1);
    expect(perms.get("123:0").allowedUsers).toContain(321);
    expect(sends[0]).toContain("@carlos");
  });

  test("/permissions add stores an unseen @username as a pending grant", async () => {
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    const sends: string[] = [];
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      permissions: perms,
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async (html: string) => { sends.push(html); return {}; };
    await handleCommand(deps, 123, undefined, "/permissions add @futuro operator", send, 1);
    expect(perms.listPendingUsers("123:0")).toEqual([{ username: "futuro", role: "operator" }]);
    expect(perms.get("123:0").allowedUsers).toEqual([]);
    expect(sends[0].toLowerCase()).toContain("pendiente");
    expect(sends[0]).toContain("@futuro");
  });

  test("/permissions remove drops a pending grant", async () => {
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.addUserByUsername("123:0", "@futuro", "operator");
    const sends: string[] = [];
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      permissions: perms,
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async (html: string) => { sends.push(html); return {}; };
    await handleCommand(deps, 123, undefined, "/permissions remove @futuro", send, 1);
    expect(perms.listPendingUsers("123:0")).toEqual([]);
    expect(sends[0]).toContain("@futuro");
  });

  test("/permissions add role is case-insensitive", async () => {
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.rememberUser(321, "carlos");
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      permissions: perms,
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async () => ({});
    await handleCommand(deps, 123, undefined, "/permissions add @carlos ADMIN", send, 1);
    expect(perms.isAdmin("123:0", 321)).toBe(true);
  });

  test("/permissions remove also clears a stale pending grant for a known user", async () => {
    const { PermissionStore } = await import("../src/permissions.js");
    const perms = new PermissionStore(join(root, "data"));
    perms.addUserByUsername("123:0", "@futuro", "operator");
    perms.rememberUser(77, "futuro");
    perms.addUser("123:0", 77, "operator");
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      permissions: perms,
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async () => ({});
    await handleCommand(deps, 123, undefined, "/permissions remove @futuro", send, 1);
    expect(perms.get("123:0").allowedUsers).toEqual([]);
    expect(perms.listPendingUsers("123:0")).toEqual([]);
  });

  test("/permissions is explicit when the store is unavailable", async () => {
    const sends: string[] = [];
    const deps = {
      config: { ADMIN_TELEGRAM_USER_ID: 1 },
      store: { routeKey: (c: number, t?: number) => `${c}:${t ?? 0}` },
      sessions: {},
      panels: {},
      files: {},
    } as any;
    const send: SendFn = async (html: string) => { sends.push(html); return {}; };
    await handleCommand(deps, 123, undefined, "/permissions add @futuro", send, 1);
    expect(sends[0]).toContain("Permisos no disponibles");
  });
});

describe("/context", () => {
  test("renders the window, tokens and last messages through the shared context helpers", async () => {
    const { deps } = harness({ sessionId: "ses_ctx", directory: base } as any);
    const oc = deps.oc as any;
    oc.client = {
      session: {
        get: async () => ({
          model: { id: "gpt-x", providerID: "prov" },
          tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 7 } },
          cost: 0.123,
          time: { updated: 1_700_000_000_000 },
        }),
      },
      model: { list: async () => ({ data: [{ id: "gpt-x", providerID: "prov", limit: { context: 128000 } }] }) },
    };
    oc.context = async () => ({
      data: [
        { role: "user", text: "primera pregunta" },
        { role: "assistant", content: [{ type: "text", text: "respuesta vieja" }] },
        { role: "user", text: "última pregunta" },
        { role: "assistant", content: [{ type: "text", text: "respuesta final" }] },
        { role: "idle" },
      ],
    });
    const { cmd_context } = await import("../src/commands/sessions.js");
    const sent: string[] = [];
    const handled = await cmd_context(deps, 123, 7, "/context", (async (html: string) => {
      sent.push(html);
    }) as SendFn);

    expect(handled).toBe(true);
    expect(sent[0]).toContain("🧠 Context");
    expect(sent[0]).toContain("Window");
    expect(sent[0]).toContain("Last user:</b> última pregunta");
    expect(sent[0]).toContain("Last assistant:</b> respuesta final");
    expect(sent[0]).toContain("👤 <b>user</b>: última pregunta");
    expect(sent[0]).not.toContain("idle");
  });
});

describe("/stage and /unstage", () => {
  test("both commands run git and report its output", async () => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "new.txt"), "x\n");
    const { deps } = harness({ sessionId: "ses_vcs", directory: repo } as any);
    const sent: string[] = [];
    const send: SendFn = async (html: string) => { sent.push(html); };

    expect(await handleCommand(deps, 123, undefined, "/stage", send)).toBe(true);
    expect(sent.at(-1)).toContain("Uso: /stage <path>");

    expect(await handleCommand(deps, 123, undefined, "/stage new.txt", send)).toBe(true);
    expect(sent.at(-1)).toContain("✅");

    expect(await handleCommand(deps, 123, undefined, "/unstage new.txt", send)).toBe(true);
    expect(sent.at(-1)).toContain("✅");

    expect(await handleCommand(deps, 123, undefined, "/unstage", send)).toBe(true);
    expect(sent.at(-1)).toContain("Uso: /unstage <path>");
  });
});

describe("/new repository keyboard", () => {
  test("paginates when there are many repositories", async () => {
    const { deps, send } = harness(undefined);
    (deps.sessions as any).listRepoDirectories = () => Array.from({ length: 10 }, (_, i) => `repo-${i}`);
    const sent: Array<{ opts?: any }> = [];
    const wrapped: SendFn = async (html: string, opts?: any) => { sent.push({ opts }); await send(html); };
    const handled = await handleCommand(deps, 123, undefined, "/new", wrapped);
    expect(handled).toBe(true);
    const data: string[] = sent[0].opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(data.filter((d) => d.startsWith("repo:"))).toHaveLength(8);
    expect(data).toContain("repopage:1");
  });
});

describe("/compact single notice", () => {
  test("sends one message and reuses it for the compaction events", async () => {
    const { SessionStore } = await import("../src/store.js");
    const { handleEvent } = await import("../src/events.js");
    const store = new SessionStore(join(root, "compact-data"));
    const sid = "ses_compact_cmd";
    const s: any = { sessionId: sid, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false };
    store.sessionsById.set(sid, s);
    store.chatBySession.set(sid, 100);
    const sends: string[] = [];
    const edits: Array<{ id: number; html: string }> = [];
    let compacted: string | undefined;
    const tg = {
      sendRichMessage: async (_c: number, html: string) => { sends.push(html); return { message_id: 501 }; },
      editRichMessage: async (_c: number, id: number, html: string) => { edits.push({ id, html }); return {}; },
    };
    const deps = {
      config: {},
      tg,
      oc: { compactSession: async (id: string) => { compacted = id; } },
      store,
      sessions: { restoreActiveSession: async () => s },
      panels: {},
      files: {},
      settings: { get: () => ({}) },
    } as any;
    const send: SendFn = (html, opts) => tg.sendRichMessage(100, html, opts) as any;
    const handled = await handleCommand(deps, 100, undefined, "/compact", send);
    expect(handled).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(compacted).toBe(sid);
    expect(sends.length).toBe(1);
    expect(s.compactionMessageId).toBe(501);

    await handleEvent({ type: "session.compaction.started", data: { sessionID: sid } }, deps);
    await handleEvent({ type: "session.compaction.ended", data: { sessionID: sid, text: "resumen" } }, deps);
    expect(sends.length).toBe(1);
    expect(edits.length).toBe(2);
    expect(edits[1].id).toBe(501);
    expect(edits[1].html).toContain("Compactación completada");
    expect(s.compactionMessageId).toBeUndefined();
  });
});
