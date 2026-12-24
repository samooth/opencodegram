import { describe, expect, test } from "bun:test";
import { clampText, contextUsage, esc, isAgentMonologue, normalizeCommandText, parseSlashCommand, rateLimitRetryAt, sessionHeader, shortSessionId, stripAgentMonologue } from "../src/util.js";

describe("short session id", () => {
  test("shows six hex digits instead of the ses_ prefix", () => {
    const sid = "ses_de6496251ffeG5PC5wbrf7n8ZC";
    const header = sessionHeader({
      sessionId: sid,
      topicTitle: "zigai lead",
      model: { id: "hy4-flash-free", providerID: "opencode", variant: "high" },
    });
    expect(header).toContain("ID: ");
    expect(header).toMatch(/ID: [0-9a-f]{6}\b/);
    expect(header).not.toContain("..");
    expect(header).not.toContain("ses_de64");
    expect(shortSessionId(sid)).toBe(shortSessionId(sid));
    expect(shortSessionId(sid)).not.toBe(shortSessionId("ses_otra_sesion"));
  });
});

describe("rateLimitRetryAt", () => {
  test("schedules :15 of the current hour before the mark", () => {
    const retry = rateLimitRetryAt(new Date(2026, 0, 1, 10, 5, 30));
    expect(retry.getHours()).toBe(10);
    expect(retry.getMinutes()).toBe(15);
    expect(retry.getSeconds()).toBe(0);
    expect(retry.getMilliseconds()).toBe(0);
  });

  test("schedules :15 of the next hour after the mark", () => {
    const retry = rateLimitRetryAt(new Date(2026, 0, 1, 10, 15, 0));
    expect(retry.getHours()).toBe(11);
    expect(retry.getMinutes()).toBe(15);
  });

  test("wraps around midnight", () => {
    const retry = rateLimitRetryAt(new Date(2026, 0, 1, 23, 50, 0));
    expect(retry.getDate()).toBe(2);
    expect(retry.getHours()).toBe(0);
    expect(retry.getMinutes()).toBe(15);
  });
});

describe("normalizeCommandText", () => {
  test("strips the bot target from a command", () => {
    expect(normalizeCommandText("/status@your_bot")).toBe("/status");
    expect(normalizeCommandText("/read@your_bot README.md 10")).toBe("/read README.md 10");
  });

  test("removes mentions anywhere in the text", () => {
    expect(normalizeCommandText("  @your_bot /ls src  ", "your_bot")).toBe("/ls src");
    expect(normalizeCommandText("please check @Your_Bot this", "your_bot")).toBe("please check  this");
  });

  test("leaves plain prompts untouched", () => {
    expect(normalizeCommandText("hello world", "your_bot")).toBe("hello world");
  });
});

describe("parseSlashCommand", () => {
  test("parses commands with arguments", () => {
    expect(parseSlashCommand("/ls src")).toEqual({ name: "ls", args: "src" });
    expect(parseSlashCommand("/read README.md 20")).toEqual({ name: "read", args: "README.md 20" });
    expect(parseSlashCommand("/STATUS")).toEqual({ name: "status", args: "" });
  });

  test("keeps multi-line arguments and rejects non-commands", () => {
    expect(parseSlashCommand("/find first\nsecond")).toEqual({ name: "find", args: "first\nsecond" });
    expect(parseSlashCommand("hello /ls")).toBeNull();
    expect(parseSlashCommand("/")).toBeNull();
    expect(parseSlashCommand("//ls")).toBeNull();
  });
});

describe("esc", () => {
  test("escapes Telegram HTML", () => {
    expect(esc('<b>&"x"</b>')).toBe("&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;");
  });
});

import { contextUsage } from "../src/util.js";

describe("contextUsage", () => {
  test("returns the real ratio without clamping", () => {
    expect(contextUsage(68_000, 100_000)).toEqual({ percent: 68, over: false });
    expect(contextUsage(247_758, 200_000)).toEqual({ percent: 124, over: true });
  });

  test("ignores missing or invalid values", () => {
    expect(contextUsage(undefined, 100_000)).toBeUndefined();
    expect(contextUsage(1_000, undefined)).toBeUndefined();
    expect(contextUsage(0, 100_000)).toBeUndefined();
    expect(contextUsage(1_000, 0)).toBeUndefined();
  });
});

describe("clampText", () => {
  test("leaves short text untouched", () => {
    expect(clampText("hola", 40)).toBe("hola");
  });

  test("closes the tags left open by the cut", () => {
    const html = `<b>negrita</b><blockquote>${"x".repeat(500)}</blockquote>`;
    const out = clampText(html, 120);
    expect(out.endsWith("\n…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(140);
    // The open blockquote is closed so Telegram can parse the entities.
    expect(out.match(/<blockquote>/g)?.length).toBe(1);
    expect(out.match(/<\/blockquote>/g)?.length).toBe(1);
    expect(out.match(/<b>/g)?.length).toBe(out.match(/<\/b>/g)?.length);
    // The cut is not inside a tag.
    expect(out.slice(0, -2)).not.toMatch(/<[^>]*$/);
  });

  test("does not split an entity in half", () => {
    const text = `${"x".repeat(35)}&amp;${"y".repeat(200)}`;
    const out = clampText(text, 38);
    expect(out).toBe(`${"x".repeat(35)}\n…`);
    expect(out).not.toContain("&");
  });

  test("does not cut a surrogate pair", () => {
    const text = `${"a".repeat(9)}😀${"b".repeat(100)}`;
    const out = clampText(text, 12);
    // max - 2 = 10 would land inside the pair; the cut moves back one char.
    expect(out).toBe(`${"a".repeat(9)}\n…`);
    expect(out).not.toContain("\uFFFD");
  });
});

describe("agent monologue filter", () => {
  test("strips 'The user says' and 'I should' lines but keeps useful reasoning", () => {
    const raw = 'The user says: "haz esto" — I should check the repo.\nVoy a revisar el fichero de могulo.\nEl cambio rompe el test.';
    const clean = stripAgentMonologue(raw);
    expect(clean).not.toContain("The user says");
    expect(clean).not.toContain("I should");
    expect(clean).toContain("Voy a revisar");
    expect(clean).toContain("El cambio rompe");
    expect(isAgentMonologue('  Let me do that  ')).toBe(true);
    // Word boundaries, not literal backspaces (regression: \b became \x08).
    expect(isAgentMonologue("I shouldn't")).toBe(false);
    expect(isAgentMonologue("Individual")).toBe(false);
  });
});

describe("sessionDisplayName", () => {
  test("prefers trimmed topic title, then final directory segment, then fallback", async () => {
    const { sessionDisplayName } = await import("../src/util.js");
    expect(sessionDisplayName({ topicTitle: "  Mi título  ", directory: "/repo/proyecto" }, "ses_x")).toBe("Mi título");
    expect(sessionDisplayName({ topicTitle: "   ", directory: "/repo/proyecto/" }, "ses_x")).toBe("proyecto");
    expect(sessionDisplayName({ directory: "" }, "ses_x")).toBe("ses_x");
    expect(sessionDisplayName({ sessionId: "ses_y" }, undefined)).toBe("ses_y");
    // An explicit empty fallback means "no local name": the caller keeps going.
    expect(sessionDisplayName({ topicTitle: "   ", directory: "/repo/proyecto" }, "")).toBe("proyecto");
    expect(sessionDisplayName({ topicTitle: "  " }, "")).toBe("");
  });
});

describe("sessionDirectory", () => {
  test("prefers the session directory, then the configured default, then the cwd", async () => {
    const { resolve } = await import("node:path");
    const { sessionDirectory, sessionDirectoryOrNull } = await import("../src/util.js");
    expect(sessionDirectory({ directory: "/repo/a" }, { OPENCODE_DIRECTORY: "/repo/b" })).toBe(resolve("/repo/a"));
    expect(sessionDirectory(undefined, { OPENCODE_DIRECTORY: "/repo/b" })).toBe(resolve("/repo/b"));
    expect(sessionDirectory(undefined, {})).toBe(resolve(process.cwd()));
    expect(sessionDirectory(null, undefined)).toBe(resolve(process.cwd()));
    // Relative configuration is normalized so every command sees one absolute base.
    expect(sessionDirectory(undefined, { OPENCODE_DIRECTORY: "relative/dir" })).toBe(resolve("relative/dir"));
    // The nullable variant lets the caller keep "no directory" (OpenCode decides).
    expect(sessionDirectoryOrNull({ directory: "" }, { OPENCODE_DIRECTORY: "/repo/b" })).toBe("");
    expect(sessionDirectoryOrNull(undefined, {})).toBeUndefined();
    expect(sessionDirectoryOrNull(undefined, { OPENCODE_DIRECTORY: "/repo/b" })).toBe("/repo/b");
  });
});

describe("htmlToPlainText", () => {
  test("turns block tags into newlines and decodes entities once", async () => {
    const { htmlToPlainText } = await import("../src/util.js");
    const html = "<p>Hola &lt;mundo&gt; &amp; &#39;amigo&#39;</p><p>Segunda<br/>línea &amp;lt;literal&amp;gt;</p>";
    expect(htmlToPlainText(html)).toBe("Hola <mundo> & 'amigo'\nSegunda\nlínea &lt;literal&gt;");
  });
});

describe("parseFallbackModels", () => {
  test("splits a comma-separated list of fallbacks in order", async () => {
    const { parseFallbackModels } = await import("../src/util.js");
    expect(parseFallbackModels("opencode/a-free, kilo/particle-ai/particle-1:free , bad")).toEqual([
      { providerID: "opencode", id: "a-free" },
      { providerID: "kilo", id: "particle-ai/particle-1:free" },
    ]);
  });

  test("accepts newlines/semicolons, drops duplicates and keeps variants", async () => {
    const { parseFallbackModels } = await import("../src/util.js");
    expect(parseFallbackModels("opencode/a#max; opencode/a#max\nopenrouter/b")).toEqual([
      { providerID: "opencode", id: "a", variant: "max" },
      { providerID: "openrouter", id: "b" },
    ]);
    expect(parseFallbackModels("")).toEqual([]);
    expect(parseFallbackModels(undefined)).toEqual([]);
  });
});

describe("parseModelRef", () => {
  test("splits provider, model and optional variant", async () => {
    const { parseModelRef } = await import("../src/util.js");
    expect(parseModelRef("opencode/subq-savant-1.4-free")).toEqual({ providerID: "opencode", id: "subq-savant-1.4-free" });
    expect(parseModelRef("opencode/deepseek-v4.1-flash-free#max")).toEqual({ providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "max" });
    expect(parseModelRef("sin-barra")).toBeUndefined();
    expect(parseModelRef("")).toBeUndefined();
  });
});
