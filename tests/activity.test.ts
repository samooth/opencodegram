import { describe, expect, test } from "bun:test";
import {
  closeOpen,
  createTurnActivity,
  recordThought,
  recordThoughtDelta,
  recordTool,
  finishTool,
  renderActivity,
  toolCategory,
  updateToolDetail,
} from "../src/activity.js";

describe("activity copy and subagents", () => {
  test("uses correct Spanish when older thoughts are dropped", () => {
    const a = createTurnActivity();
    for (let i = 0; i < 20; i++) recordThought(a, "x".repeat(300), { at: 1000 + i });
    const out = renderActivity(a, "high", true, 2000, true);
    expect(out).toContain("Más entradas anteriores");
    expect(out).not.toContain("Más anteriores");
  });

  test("renders subagent calls as a readable grouped block", () => {
    const a = createTurnActivity();
    const input = JSON.stringify({ agent: "general", description: "Redactar reales y polinomios", prompt: "Escribe UN archivo JSON con 9 lecciones nuevas" });
    recordTool(a, "subagent", input, { toolId: "s1" });
    finishTool(a, "s1", true, { at: 8300 });
    const out = renderActivity(a, "medium", true, 8300, true);
    expect(out).toContain("🤖 Subagentes (1)");
    expect(out).toContain("Redactar reales y polinomios");
    expect(out).toContain("general");
    expect(out).not.toContain('{"agent"');
  });
});

describe("form activity", () => {
  test("renders a question form as question + options, not raw JSON", () => {
    const a = createTurnActivity();
    const input = JSON.stringify({ questions: [{
      header: "Enfoque",
      question: "¿Cómo quieres usar ARTEX para seguir analizando bnbwebs.com?",
      options: [
        { label: "Metodología ARTEX sin desplegar", description: "Rápido, sin coste" },
        { label: "Desplegar infraestructura" },
      ],
    }] });
    recordTool(a, "question", input, { toolId: "f1" });
    finishTool(a, "f1", true, { at: 16_500 });
    const out = renderActivity(a, "medium", true, 16_500, true);
    expect(out).toContain("📋");
    expect(out).toContain("Formulario");
    expect(out).toContain("Enfoque");
    expect(out).toContain("¿Cómo quieres usar ARTEX");
    expect(out).toContain("Metodología ARTEX sin desplegar");
    expect(out).toContain("• Desplegar infraestructura");
    expect(out).not.toContain('{"questions"');
  });
});

describe("turn activity counters", () => {
  test("renders nothing when no activity was recorded", () => {
    expect(renderActivity(createTurnActivity(), "medium", false)).toBe("");
  });

  test("shows a single thought block without a loose counter line", () => {
    const a = createTurnActivity();
    recordThought(a, "primero", { at: 1000 });
    recordThought(a, "segundo", { at: 2000 });
    recordThought(a, "tercero", { at: 3000 });
    const out = renderActivity(a, "medium", false, 4000);
    expect(out).toContain("💭 Pensamientos (3)");
    expect(out).not.toContain("3 pensamientos ·");
  });

  test("renders the thought block for a finished turn", () => {
    const a = createTurnActivity();
    recordThought(a, "listo", { at: 1000 });
    const out = renderActivity(a, "medium", true, 1500);
    expect(out).toContain("💭 Pensamientos (1)");
    expect(out).not.toMatch(/^<p>/);
  });

  test("categorizes reads, searches, edits and shells into counters", () => {
    expect(toolCategory("read")).toBe("read");
    expect(toolCategory("grep")).toBe("search");
    expect(toolCategory("edit")).toBe("edit");
    expect(toolCategory("bash")).toBe("shell");
    expect(toolCategory("mystery_tool")).toBe("tool");

    const a = createTurnActivity();
    recordTool(a, "read", "README.md", { at: 1000, toolId: "a" });
    recordTool(a, "grep", "foo", { at: 1100, toolId: "b" });
    recordTool(a, "edit", "src/x.ts", { at: 1200, toolId: "c" });
    recordTool(a, "bash", "bun test", { at: 1300, toolId: "d" });
    recordTool(a, "mystery_tool", "x", { at: 1400, toolId: "e" });
    const out = renderActivity(a, "high", false, 2000);
    expect(out).not.toContain("lectura");
    expect(out).not.toContain("búsqueda");
    expect(out).not.toContain("edición");
    expect(out).not.toContain("1 comando");
    expect(out).not.toContain("1 herramienta");
  });

  test("does not double count reads as generic tools", () => {
    const a = createTurnActivity();
    recordTool(a, "read", "README.md", { at: 1000, toolId: "a" });
    const out = renderActivity(a, "high", false, 1100);
    expect(out).not.toContain("1 herramienta");
    expect(out).not.toContain("1 lectura");
  });

  test("execute input shows a readable code preview, not raw JSON", () => {
    const a = createTurnActivity();
    const input = JSON.stringify({ code: "const body = entregado: 63 inserciones\n\n| Comprobación | Resultado |" });
    recordTool(a, "execute", input, { at: 1000, toolId: "e1" });
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).toContain("const body = entregado: 63 inserciones");
    expect(out).not.toContain('{"code"');
  });

  test("bus.send calls stay out of the activity block", async () => {
    const a = createTurnActivity();
    const code = 'await tools.bus.send({ to: "dev", type: "REPORT", subject: "ok" })';
    recordTool(a, "execute", code, { at: 1000, toolId: "b1" });
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).not.toContain("tools.bus.send");
    expect(out).not.toContain("herramienta");
  });

  test("renders tool durations and success marks in the expandable detail", () => {
    const a = createTurnActivity();
    recordTool(a, "bash", "bun test", { at: 1000, toolId: "t1" });
    finishTool(a, "t1", true, { at: 1671 });
    const out = renderActivity(a, "high", true, 1700);
    expect(out).toContain("<blockquote expandable>");
    expect(out).toContain("Shell");
    expect(out).toContain("671ms");
    expect(out).toContain("✅");
  });

  test("formats second-scale durations with one decimal", () => {
    const a = createTurnActivity();
    recordThought(a, "analizo", { at: 1000 });
    closeOpen(a, 4000);
    const out = renderActivity(a, "high", true, 4100);
    expect(out).toContain("3.0s");
  });

  test("reads and searches stay out of the activity block (they live in the shell)", () => {
    const a = createTurnActivity();
    recordTool(a, "read", ".", { at: 1000, toolId: "a" });
    recordTool(a, "glob", "README*", { at: 1100, toolId: "b" });
    const out = renderActivity(a, "high", false, 1200, true);
    expect(out).not.toContain("Explorado");
    expect(out).not.toContain("Lectura");
  });

  test("hides detail text at low verbosity and shows more at high verbosity", () => {
    const a = createTurnActivity();
    recordThought(a, "texto secreto del razonamiento", { at: 1000 });
    const low = renderActivity(a, "low", false, 1100);
    const high = renderActivity(a, "high", false, 1100, true);
    expect(low).not.toContain("texto secreto");
    expect(high).toContain("texto secreto");
  });

  test("escapes HTML from recorded details", () => {
    const a = createTurnActivity();
    recordThought(a, "<script>alert(1)</script>", { at: 1000 });
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
  });

  test("caps the number of rendered entries to keep the card small", () => {
    const a = createTurnActivity();
    for (let i = 0; i < 100; i++) recordThought(a, `pensamiento ${i}`, { at: 1000 + i });
    const out = renderActivity(a, "high", false, 2000);
    expect(out).toContain("💭 Pensamientos (6)");
    expect(out).not.toContain("pensamiento 0\n");
    expect((out.match(/Pensamiento ·/g) ?? []).length).toBeLessThanOrEqual(40);
  });

  test("lazily opens a thought on the first delta without a started event", () => {
    const a = createTurnActivity();
    recordThoughtDelta(a, "delta inicial", { at: 1000 });
    expect(a.thoughts).toBe(1);
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).toContain("delta inicial");
  });

  test("expanded mode renders detail as block elements instead of an expandable quote", () => {
    const a = createTurnActivity();
    recordThought(a, "texto visible", { at: 1000 });
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).toContain("<p>");
    expect(out).toContain("texto visible");
    expect(out).not.toContain("<blockquote expandable>");
    expect(out).toContain("<blockquote>");
  });

  test("collapsed mode keeps one block per row", () => {
    const a = createTurnActivity();
    recordThought(a, "oculto", { at: 1000 });
    const out = renderActivity(a, "high", false, 1100, false);
    expect(out).toContain("<blockquote expandable>");
  });

  test("keeps the detail block within a character budget so HTML is never cut mid-tag", () => {
    const a = createTurnActivity();
    for (let i = 0; i < 40; i++) recordThought(a, "x".repeat(300), { at: 1000 + i });
    const out = renderActivity(a, "high", false, 2000, true);
    expect(out.length).toBeLessThan(2500);
    expect(out.trimEnd().endsWith("</blockquote>")).toBe(true);
  });

  test("shell entries extract the command from a JSON input", () => {
    const a = createTurnActivity();
    recordTool(a, "bash", JSON.stringify({ command: "bun test" }), { at: 1000, toolId: "a" });
    expect(a.entries[0]?.detail).toBe("bun test");
    const out = renderActivity(a, "high", false, 1100, true);
    expect(out).toContain("$ bun test");
    expect(out).not.toContain("&quot;command&quot;");
  });

  test("shell detail updates also extract the command from JSON", () => {
    const a = createTurnActivity();
    recordTool(a, "bash", "", { at: 1000, toolId: "a" });
    updateToolDetail(a, "a", JSON.stringify({ cmd: "git status" }));
    expect(a.entries[0]?.detail).toBe("git status");
  });

  test("read entries extract path and line range from JSON input", async () => {
    const a = createTurnActivity();
    recordTool(a, "read", JSON.stringify({ filePath: "/workspace/src/foo.ts", offset: 10, limit: 5 }), { at: 1000, toolId: "r1" });
    expect(a.entries[0]?.detail).toBe("/workspace/src/foo.ts:10-14");
    const { renderVirtualShell } = await import("../src/status-render.js");
    const shell = renderVirtualShell([
      { id: "r1", name: "read", input: a.entries[0]!.detail, status: "success" },
    ], 200);
    expect(shell).toContain("read /workspace/src/foo.ts:10-14");
    expect(shell).not.toContain("&quot;row&quot;");
  });

  test("search entries use the pattern when there is no file", () => {
    const a = createTurnActivity();
    recordTool(a, "grep", JSON.stringify({ pattern: "TODO", path: "." }), { at: 1000, toolId: "g1" });
    expect(a.entries[0]?.detail).toBe("TODO");
  });

  test("plain text paths still work as input", () => {
    const a = createTurnActivity();
    recordTool(a, "read", "README.md", { at: 1000, toolId: "r1" });
    expect(a.entries[0]?.detail).toBe("README.md");
  });

  test("collapsed headers omit the open spinner, expanded ones keep it", () => {
    const a = createTurnActivity();
    recordThought(a, "pensando", { at: 1000 });
    const collapsed = renderActivity(a, "high", false, 1100, false);
    const expanded = renderActivity(a, "high", false, 1100, true);
    expect(collapsed).not.toContain("⏳");
    expect(expanded).toContain("⏳");
  });

  test("edit entries show the file path instead of raw JSON", async () => {
    const a = createTurnActivity();
    recordTool(a, "edit", JSON.stringify({ filePath: "/workspace/src/pilot.py", oldString: "a", newString: "b" }), { at: 1000, toolId: "e" });
    expect(a.entries[0]?.detail).toBe("/workspace/src/pilot.py");
    // Edits render in the virtual shell, not in the thought/activity block.
    const { renderVirtualShell } = await import("../src/status-render.js");
    const out = renderVirtualShell([
      { id: "e", name: "edit", input: JSON.stringify({ filePath: a.entries[0]!.detail }), status: "success" },
    ], 200);
    expect(out).toContain("pilot.py");
    expect(out).not.toContain("oldString");
  });

  test("groups consecutive shell calls into one terminal-like block", () => {
    const a = createTurnActivity();
    recordTool(a, "bash", "bun test", { at: 1000, toolId: "a" });
    finishTool(a, "a", true, { at: 1100 });
    recordTool(a, "bash", "git status", { at: 1200, toolId: "b" });
    finishTool(a, "b", true, { at: 1300 });
    const out = renderActivity(a, "high", false, 1400, true);
    expect(out).toContain("Shell (2)");
    expect(out).toContain("$ bun test");
    expect(out).toContain("$ git status");
    expect(out.match(/<blockquote>/g)).toHaveLength(1);
  });

  test("thoughts live in a native collapsible block", () => {
    const a = createTurnActivity();
    recordThought(a, "texto del pensamiento", { at: 1000 });
    const collapsed = renderActivity(a, "high", false, 1100, false);
    const expanded = renderActivity(a, "high", false, 1100, true);
    expect(collapsed).toContain("<blockquote expandable>");
    expect(collapsed).toContain("texto del pensamiento");
    expect(expanded).not.toContain("<blockquote expandable>");
    expect(expanded).toContain("texto del pensamiento");
  });

  test("collapsed mode shows only the last few entries", () => {
    const a = createTurnActivity();
    for (let i = 0; i < 20; i++) recordThought(a, `pensamiento ${i}`, { at: 1000 + i });
    const collapsed = renderActivity(a, "high", false, 2000, false);
    const expanded = renderActivity(a, "high", false, 2000, true);
    expect((collapsed.match(/<blockquote/g) ?? []).length).toBeLessThanOrEqual(2);
    expect(expanded.length).toBeGreaterThan(collapsed.length);
  });

  test("activity starts with the block itself, not a counter paragraph", () => {
    const a = createTurnActivity();
    recordThought(a, "algo", { at: 1000 });
    expect(renderActivity(a, "medium", false, 1100, false)).toMatch(/^<blockquote/);
  });

  test("gives each entry its own expandable block in collapsed mode", () => {
    const a = createTurnActivity();
    recordThought(a, "primero", { at: 1000 });
    closeOpen(a, 1500);
    recordThought(a, "segundo", { at: 2000 });
    closeOpen(a, 2500);
    recordTool(a, "read", "README.md", { at: 3000, toolId: "a" });
    const out = renderActivity(a, "high", false, 3500, false);
    expect(out.match(/<blockquote/g)).toHaveLength(1);
    expect(out).toContain("Pensamiento</b> · 500ms");
  });
});

describe("thoughts survive the activity trimming", () => {
  test("a busy turn keeps the thoughts block in detailed mode", () => {
    const a = createTurnActivity();
    recordThought(a, "PENSAMIENTO CLAVE", { at: 1000 });
    for (let i = 0; i < 39; i++) recordTool(a, "bash", `echo comando ${i} ${"x".repeat(80)}`, { at: 2000 + i });
    const html = renderActivity(a, "high", false, 5000, true, false);
    expect(html).toContain("PENSAMIENTO CLAVE");
  });

  test("a very long turn does not evict thoughts from the entry window", () => {
    const a = createTurnActivity();
    recordThought(a, "PENSAMIENTO PERSISTENTE", { at: 1000 });
    for (let i = 0; i < 60; i++) recordTool(a, "read", `archivo-${i}.ts`, { at: 2000 + i });
    expect(a.entries.some((e) => e.kind === "thought" && e.detail.includes("PENSAMIENTO PERSISTENTE"))).toBe(true);
    expect(a.entries.length).toBeLessThanOrEqual(40);
  });
});

describe("thoughts in detailed mode", () => {
  test("expanded thoughts are a plain blockquote so their text is visible", () => {
    const a = createTurnActivity();
    recordThought(a, "primer pensamiento", { at: 1000 });
    recordThought(a, "segundo pensamiento", { at: 2000 });
    const expanded = renderActivity(a, "high", false, 3000, true, false);
    expect(expanded).toContain("primer pensamiento");
    expect(expanded).toContain("segundo pensamiento");
    expect(expanded).not.toContain("<blockquote expandable>💭");
    // Collapsed keeps the native expandable affordance.
    const collapsed = renderActivity(a, "high", false, 3000, false, false);
    expect(collapsed).toContain("<blockquote expandable>💭");
  });
});

describe("empty thoughts", () => {
  test("a thought without detail is not rendered as a bare header", () => {
    const a = createTurnActivity();
    recordThought(a, "", { at: 1000 });
    closeOpen(a, 2000);
    const out = renderActivity(a, "high", true, 3000, true, false);
    expect(out).not.toContain("Pensamientos (1)");
    expect(out).not.toContain("💭 <b>Pensamiento</b>");
  });
});
