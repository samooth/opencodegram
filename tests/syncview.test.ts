import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildLastTurnCard, contextItems, contextLine, digestStats, isConversationItem, lastAssistantText, lastUserText } from "../src/syncview.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(TEST_ROOT, "ocg-sync-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    sessionId: "ses_x",
    buffer: "",
    reasoningBuffer: "",
    toolCalls: [],
    toolCallDetails: [],
    stopped: false,
    directory: "/ai/repos/2026/myrepo",
    model: { id: "gpt-x", providerID: "prov" },
    ...overrides,
  } as ChatSession;
}

function userItem(text: string): Record<string, unknown> {
  return { role: "user", text };
}

function assistantItem(text: string, tools?: string[]): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (text) content.push({ type: "text", text });
  for (const t of tools ?? []) content.push({ type: "tool", name: t });
  return { role: "assistant", content };
}

describe("digest stats", () => {
  test("digestStats counts roles and tools", () => {
    const stats = digestStats([
      userItem("a"),
      userItem("b"),
      assistantItem("c", ["bash", "read"]),
      assistantItem("", ["edit"]),
      { role: "compaction", summary: "s" },
    ]);
    expect(stats).toEqual({ users: 2, assistants: 2, tools: 3, compactions: 1 });
  });
});

describe("last-turn card (Conectar //sync)", () => {
  test("shows only the newest prompt + answer, not the whole timeline", () => {
    const items = [
      userItem("pregunta antigua"),
      assistantItem("respuesta antigua", ["read", "bash"]),
      userItem("pregunta nueva"),
      assistantItem("respuesta nueva con **markdown**"),
      assistantItem("", ["grep"]),
    ];
    const card = buildLastTurnCard(makeSession(), items, { sessionId: "ses_x" })[0];
    expect(card.html).toContain("pregunta nueva");
    expect(card.html).toContain("respuesta nueva");
    expect(card.html).not.toContain("pregunta antigua");
    expect(card.html).not.toContain("respuesta antigua");
    expect(card.html).not.toContain("Mensajes anteriores");
    expect(card.keyboard?.flat().some((b) => b.callback_data === "use:ses_x")).toBe(true);
  });

  test("handles an empty context with a friendly message", () => {
    const card = buildLastTurnCard(makeSession(), [], { sessionId: "ses_x", note: "✅ Sesión conectada" })[0];
    expect(card.html).toContain("Sesión conectada");
    expect(card.html).toContain("Sin respuesta todavía");
  });
});

describe("context helpers shared with /context", () => {
  test("contextItems accepts an array or a {data} envelope", () => {
    expect(contextItems([{ role: "user" }])).toEqual([{ role: "user" }]);
    expect(contextItems({ data: [{ role: "user" }] })).toEqual([{ role: "user" }]);
    expect(contextItems(null)).toEqual([]);
  });

  test("lastUserText/lastAssistantText take the last non-empty entry", () => {
    const items = [userItem("primera"), assistantItem("respuesta"), userItem("última pregunta")];
    expect(lastUserText(items)).toBe("última pregunta");
    expect(lastAssistantText(items)).toBe("respuesta");
    expect(lastAssistantText([userItem("solo")])).toBe("");
    expect(lastUserText([])).toBe("");
  });

  test("contextLine renders one compact line and skips non-conversation roles", () => {
    expect(contextLine(userItem("hola  mundo"))).toBe("👤 <b>user</b>: hola mundo");
    expect(contextLine(assistantItem("ok"))).toBe("🤖 <b>assistant</b>: ok");
    expect(contextLine(assistantItem("", ["bash"]))).toBe("🤖 <b>assistant</b>: 🔧 bash");
    expect(contextLine({ role: "compaction", summary: "resumen\nextra" })).toBe("📦 <b>compaction</b>: resumen");
    expect(contextLine({ role: "idle" })).toBe("");
    expect(contextLine({ role: "user", text: "" })).toBe("");
  });

  test("isConversationItem drops idle entries and empty assistants", () => {
    expect(isConversationItem(userItem("x"))).toBe(true);
    expect(isConversationItem({ role: "idle" })).toBe(false);
    expect(isConversationItem(assistantItem(""))).toBe(false);
    expect(isConversationItem(assistantItem("", ["bash"]))).toBe(true);
    expect(isConversationItem({ role: "compaction", summary: "s" })).toBe(true);
  });
});
