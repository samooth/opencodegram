import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/store.js";
import { createTranscriptManager } from "../src/transcriptmanager.js";
import { paginateTranscript, splitText, splitBySections, TRANSCRIPT_MAX_BLOCKS, TRANSCRIPT_MAX_THINKING_BLOCKS, TRANSCRIPT_MAX_TOOLS_BLOCKS, type TranscriptBlock } from "../src/transcript.js";
import { markdownToHtml } from "../src/util.js";
import type { ChatSession } from "../src/types.js";

const TEST_ROOT = "/tmp/opencode";

let root: string;

beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-transcript-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    sessionId: "ses_x",
    buffer: "",
    reasoningBuffer: "",
    toolCalls: [],
    toolCallDetails: [],
    stopped: false,
    ...overrides,
  } as ChatSession;
}

describe("transcript pagination", () => {
  test("splits long text into chunks on line breaks", () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const chunks = splitText(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(500);
    // No content is lost.
    expect(chunks.join("\n").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  });

  test("groups blocks into pages that respect the budget", () => {
    const blocks: TranscriptBlock[] = Array.from({ length: 10 }, (_, i) => ({
      kind: "answer",
      html: "x".repeat(300),
      text: "x".repeat(300),
      at: i,
    }));
    const pages = paginateTranscript(blocks, 700);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[pages.length - 1].total).toBe(pages.length);
    // Every block is reachable exactly once.
    const flat = pages.flatMap((p) => p.blocks);
    expect(flat.length).toBe(blocks.length);
  });

  test("a single oversized block still gets its own page", () => {
    const blocks: TranscriptBlock[] = [{ kind: "answer", html: "y".repeat(5000), text: "y".repeat(5000), at: 0 }];
    const pages = paginateTranscript(blocks, 1000);
    expect(pages.length).toBe(1);
    expect(pages[0].blocks.length).toBe(1);
  });

  test("a pageBreak block starts a fresh page for the new turn", () => {
    const blocks: TranscriptBlock[] = [
      { kind: "answer", html: "old-1", text: "old-1", at: 1 },
      { kind: "answer", html: "old-2", text: "old-2", at: 2 },
      { kind: "answer", html: "new-turn", text: "new-turn", at: 3, pageBreak: true },
    ];
    const pages = paginateTranscript(blocks, 1000);
    expect(pages.length).toBe(2);
    expect(pages[0].blocks.map((b) => b.html)).toEqual(["old-1", "old-2"]);
    expect(pages[1].blocks.map((b) => b.html)).toEqual(["new-turn"]);
  });

  test("splitBySections breaks at headings and keeps code fences intact", () => {
    const md = [
      "# Intro",
      "Texto de la introducción. " + "x".repeat(500),
      "",
      "```python",
      "print('hola')",
      "# esto no es un encabezado",
      "```",
      "",
      "# Setup",
      "Pasos de instalación. " + "y".repeat(500),
    ].join("\n");
    const parts = splitBySections(md, 800);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    // The fake heading inside the fence stays with its section.
    const fencePart = parts.find((p) => p.includes("print('hola')"));
    expect(fencePart).toBeDefined();
    expect(fencePart!.includes("Setup")).toBe(false);
    // Headings start their own section.
    expect(parts.some((p) => p.startsWith("# Setup"))).toBe(true);
  });

  test("splitBySections merges small sections under the budget", () => {
    const md = ["# A", "a".repeat(200), "# B", "b".repeat(200), "# C", "c".repeat(200)].join("\n");
    const parts = splitBySections(md, 700);
    // Everything fits in one merged part: the caller then falls back to
    // size-based splitting, which would also produce a single chunk.
    expect(parts.length).toBeLessThanOrEqual(1);
  });

  test("splitBySections falls back to [] without headings", () => {
    expect(splitBySections("párrafo uno\n\npárrafo dos", 100)).toEqual([]);
    expect(splitBySections("", 100)).toEqual([]);
  });

});

describe("transcript manager", () => {
  function makeHarness() {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    const edited: any[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async (...args: any[]) => {
        sent.push(args);
        return { message_id: 100 + sent.length };
      },
      editRichMessage: async (...args: any[]) => {
        edited.push(args);
        return { message_id: args[1] };
      },
    } as any;
    const transcript = createTranscriptManager({
      tg,
      store,
      threadOptsFor: () => ({}),
    });
    return { store, transcript, sent, edited };
  }

  describe("block reading order", () => {
    test("renders reasoning and tools before the answer even when they were recorded later", () => {
      const { transcript } = makeHarness();
      const s = makeSession({ turnSeq: 1, statusFinished: true });
      // Real order: answer at text.ended, thinking/tools added by finishStatus.
      transcript.addBlock(s, "answer", "<p>LA RESPUESTA</p>", "LA RESPUESTA");
      transcript.addBlock(s, "thinking", "<p>EL RAZONAMIENTO</p>", "EL RAZONAMIENTO");
      transcript.addBlock(s, "tools", "<p>LAS HERRAMIENTAS</p>", "LAS HERRAMIENTAS");
      const page = transcript.renderPage(s, { extraTop: "", showResources: false });
      expect(page).toBeDefined();
      const html = page!.html;
      expect(html.indexOf("EL RAZONAMIENTO")).toBeLessThan(html.indexOf("LAS HERRAMIENTAS"));
      expect(html.indexOf("LAS HERRAMIENTAS")).toBeLessThan(html.indexOf("LA RESPUESTA"));
    });
  });

  test("the Sessions button opens the picker scoped to this session's repo", () => {
    const { transcript } = makeHarness();
    const s = makeSession({ sessionId: "ses_repo_ctx" });
    const kb = transcript.cardKeyboard(1, s, 0, 1).flat();
    const btn = kb.find((b: any) => b.text === "📂 Sesiones");
    expect(btn?.callback_data).toBe("panel:sessions:ses_repo_ctx");
  });

  describe("finished edit keyboard", () => {
    test("uses one edits toggle instead of per-file buttons", () => {
      const { transcript, store } = makeHarness();
      const s = makeSession({ sessionId: "ses_editkb", transcriptMessageId: 77 });
      store.rememberPendingEdits(1, 77, s.sessionId, [
        { id: "1", name: "edit", input: JSON.stringify({ filePath: "src/demo.ts", oldString: "old", newString: "new" }), status: "success" },
      ]);
      const kb = transcript.cardKeyboard(1, s, 0, 1).flat();
      expect(kb.some((b: any) => b.callback_data === "block:edits:ses_editkb")).toBe(true);
      expect(kb.some((b: any) => b.text?.startsWith("✏️ src/demo.ts"))).toBe(false);
      expect(kb.some((b: any) => b.callback_data?.startsWith("edit:"))).toBe(false);
      expect(kb.some((b: any) => b.callback_data?.startsWith("editfile:"))).toBe(false);
      expect(kb.some((b: any) => b.callback_data?.startsWith("edits:full:"))).toBe(false);
    });
  });

  describe("following a finished turn", () => {
    test("does not show blocks from older turns", () => {
      const { transcript, store } = makeHarness();
      const s = makeSession({ turnSeq: 2, statusFinished: true, transcriptFollow: true });
      transcript.addBlock(s, "answer", "<p>respuesta anterior</p>", "respuesta anterior");
      store.getTranscript(s.sessionId)[0].turn = 1;
      transcript.addBlock(s, "answer", "<p>respuesta actual</p>", "respuesta actual");
      store.getTranscript(s.sessionId)[1].turn = 2;
      transcript.addBlock(s, "thinking", "<p>pensamiento futuro</p>", "pensamiento futuro");
      store.getTranscript(s.sessionId)[2].turn = 3;
      const page = transcript.renderPage(s, { extraTop: "<p>strip</p>", working: false, answerInCard: true, showResources: false });
      expect(page).toBeDefined();
      expect(page!.html).not.toContain("respuesta anterior");
      expect(page!.html).not.toContain("pensamiento futuro");
    });
  });

  test("publish reuses the same message instead of sending one per block", async () => {
    const { transcript, sent, edited } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 5; i++) {
      transcript.addBlock(s, "answer", `<p>answer ${i}</p>`, `answer ${i}`);
      await transcript.publish(123, s);
    }
    expect(sent.length).toBe(1);
    expect(edited.length).toBe(4);
    expect(s.transcriptMessageId).toBe(101);
    // The card is edited in place: the message id never changes.
    expect(edited.every((call) => call[1] === 101)).toBe(true);
  });

  test("navigation moves between pages and keeps the user on the chosen one", async () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 8; i++) {
      // Distinct, already-rendered blocks so the store's duplicate suppression
      // does not collapse them. Each exceeds a fraction of the 30k page budget.
      const big = `<p>${String(i).repeat(2)} ${"z".repeat(12000)}</p>`;
      transcript.addBlock(s, "answer", big, `bloque ${i}`);
    }
    await transcript.publish(123, s);
    const total = transcript.pageCount(s);
    expect(total).toBeGreaterThan(1);
    await transcript.goToPage(123, s, 0);
    expect(s.transcriptPage).toBe(0);
    expect(s.transcriptFollow).toBe(false);
    // Out-of-range navigation is clamped.
    await transcript.goToPage(123, s, 999);
    expect(s.transcriptPage).toBe(total - 1);
    expect(s.transcriptFollow).toBe(true);
  });

  test("blocks persist across sessions in the store", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>hi</p>", "hi");
    expect(store.getTranscript("ses_x").length).toBe(1);
  });

  test("a block is stored once (no duplication between session and store)", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 5; i++) {
      transcript.addBlock(s, "answer", `<p>${i}</p>`, `respuesta ${i}`, (chunk) => `<p>${chunk}</p>`);
    }
    const blocks = store.getTranscript("ses_x");
    expect(blocks.length).toBe(5);
    // No duplicated content.
    expect(new Set(blocks.map((b) => b.text)).size).toBe(5);
    // The session view and the store agree.
    expect(transcript.blocksOf(s).length).toBe(5);
  });

  test("the first block of a turn is tagged and starts a fresh page", () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    transcript.addBlock(s, "thinking", "<p>think</p>", "think");
    transcript.addBlock(s, "answer", "<p>answer</p>", "answer");
    s.turnSeq = 2;
    transcript.addBlock(s, "answer", "<p>next turn</p>", "next turn");
    const blocks = transcript.blocksOf(s);
    expect(blocks.map((b) => b.turn)).toEqual([1, 1, 2]);
    expect(blocks[0].pageBreak).toBe(true);
    expect(blocks[1].pageBreak).toBeFalsy();
    expect(blocks[2].pageBreak).toBe(true);
  });

  test("while a turn streams the card shows only the live strip, not the previous page", async () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>previous answer</p>", "previous answer");
    await transcript.publish(123, s);
    // New turn starts: nothing recorded yet for this turn.
    s.turnSeq = 1;
    s.statusFinished = false;
    s.transcriptFollow = true;
    const rendered = transcript.renderPage(s, { extraTop: "⏳ Working…" });
    expect(rendered).toBeDefined();
    expect(rendered!.html).not.toContain("previous answer");
    expect(rendered!.html).toContain("⏳ Working…");
    // The keyboard still browses the full history.
    expect(rendered!.total).toBe(1);
    // After the turn records its blocks, the fresh page shows them.
    transcript.addBlock(s, "answer", "<p>new answer</p>", "new answer");
    const after = transcript.renderPage(s, { extraTop: "" });
    expect(after!.html).toContain("new answer");
    expect(after!.html).not.toContain("previous answer");
  });

  test("an exact repeated block replaces the previous one instead of duplicating", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>x</p>", "mismo texto");
    transcript.addBlock(s, "answer", "<p>x</p>", "mismo texto");
    const blocks = store.getTranscript("ses_x");
    expect(blocks.length).toBe(1);
  });

  test("the transcript is bounded so the card stays navigable", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < TRANSCRIPT_MAX_BLOCKS + 40; i++) {
      transcript.addBlock(s, "answer", `<p>${i}</p>`, `bloque ${i}`);
    }
    expect(store.getTranscript("ses_x").length).toBe(TRANSCRIPT_MAX_BLOCKS);
  });

  test("thinking and tools are capped but answers are kept", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 20; i++) {
      transcript.addBlock(s, "thinking", `<p>t${i}</p>`, `pensamiento ${i}`);
      transcript.addBlock(s, "tools", `<p>k${i}</p>`, `herramienta ${i}`);
      transcript.addBlock(s, "answer", `<p>a${i}</p>`, `respuesta ${i}`);
    }
    const blocks = store.getTranscript("ses_x");
    const count = (kind: string) => blocks.filter((b) => b.kind === kind).length;
    expect(count("thinking")).toBeLessThanOrEqual(TRANSCRIPT_MAX_THINKING_BLOCKS);
    expect(count("tools")).toBeLessThanOrEqual(TRANSCRIPT_MAX_TOOLS_BLOCKS);
    // The answers survive: they are the useful part of the history.
    expect(count("answer")).toBeGreaterThan(TRANSCRIPT_MAX_THINKING_BLOCKS);
  });

  test("the model/speed line is replaced instead of duplicated", () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>a</p>", "respuesta 1");
    transcript.addBlock(s, "meta", "<i>⚡ modelo · 100 tok/s</i>", "⚡ modelo · 100 tok/s");
    transcript.addBlock(s, "answer", "<p>b</p>", "respuesta 2");
    transcript.addBlock(s, "meta", "<i>⚡ modelo · 200 tok/s</i>", "⚡ modelo · 200 tok/s");
    const blocks = store.getTranscript("ses_x");
    const metas = blocks.filter((b) => b.kind === "meta");
    expect(metas.length).toBe(1);
    expect(metas[0].text).toContain("200 tok/s");
  });

  test("the limits also apply when loading the transcript from disk", () => {
    const dir = join(root, "data-load");
    mkdirSync(dir, { recursive: true });
    const many = Array.from({ length: 60 }, (_, i) => ({
      kind: "thinking" as const,
      html: `<p>t${i}</p>`,
      text: `pensamiento ${i}`,
      at: i,
    }));
    writeFileSync(join(dir, "transcripts.json"), JSON.stringify({ ses_x: many }));
    const store = new SessionStore(dir);
    const blocks = store.getTranscript("ses_x");
    expect(blocks.length).toBeLessThanOrEqual(TRANSCRIPT_MAX_THINKING_BLOCKS);
  });

  test("markdown is rendered to rich text, not stored as raw markdown", () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(
      s,
      "answer",
      "<b>ignored</b>",
      "Hola **mundo**\n\n- uno\n- dos",
      (chunk) => markdownToHtml(chunk),
    );
    const blocks = transcript.blocksOf(s);
    expect(blocks.length).toBe(1);
    // Rich text is preserved...
    expect(blocks[0].html).toContain("<b>mundo</b>");
    expect(blocks[0].html).toContain("<li>uno</li>");
    // ...and the raw markdown is not leaked into the HTML.
    expect(blocks[0].html).not.toContain("**mundo**");
  });

  test("long markdown is split into blocks and each chunk is rendered", () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    const long = Array.from({ length: 80 }, (_, i) => `linea ${i} con **negrita**`).join("\n\n");
    transcript.addBlock(s, "answer", "", long, (chunk) => markdownToHtml(chunk));
    const blocks = transcript.blocksOf(s);
    expect(blocks.length).toBeGreaterThan(1);
    for (const block of blocks) {
      expect(block.html).not.toContain("**negrita**");
      expect(block.html).toContain("<b>negrita</b>");
    }
  });

  test("resource indicators are rendered at the bottom of the card", async () => {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async (...args: any[]) => {
        sent.push(args);
        return { message_id: 5 };
      },
      editRichMessage: async (...args: any[]) => ({ message_id: args[1] }),
    } as any;
    const transcript = createTranscriptManager({
      tg,
      store,
      threadOptsFor: () => ({}),
      renderResources: () => "<pre>CPU ▓ 10%\nRAM ▓ 20%</pre>",
    });
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>x</p>", "x");
    await transcript.publish(1, s);
    const html = sent[0][1] as string;
    expect(html).toContain("CPU");
    // The indicators close the message.
    expect(html.trimEnd().endsWith("</pre>")).toBe(true);
  });

  test("publishes are serialized so concurrent edits do not cancel each other", async () => {
    const { store, transcript } = makeHarness();
    const order: string[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async () => ({ message_id: 7 }),
      editRichMessage: async (_chat: number, _id: number, _html: string) => {
        order.push("start");
        await new Promise((r) => setTimeout(r, 20));
        order.push("end");
        return { message_id: _id };
      },
    } as any;
    const manager = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession();
    await Promise.all([
      manager.publish(1, s),
      manager.publish(1, s),
      manager.publish(1, s),
    ]);
    // Edits never overlap.
    for (let i = 0; i < order.length; i += 2) {
      expect(order[i]).toBe("start");
      expect(order[i + 1]).toBe("end");
    }
  });

  test("recovers by sending a new message when the card was deleted", async () => {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    let edits = 0;
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async (...args: any[]) => {
        sent.push(args);
        return { message_id: 200 + sent.length };
      },
      editRichMessage: async (...args: any[]) => {
        edits++;
        // Simulate Telegram reporting that the message is gone.
        throw new Error("Bad Request: message to edit not found");
      },
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>hi</p>", "hi");
    await transcript.publish(1, s);
    expect(sent.length).toBe(1);
    expect(s.transcriptMessageId).toBe(201);
    // Next publish tries to edit the missing card, fails, and sends a fresh one.
    transcript.addBlock(s, "answer", "<p>more</p>", "more");
    await transcript.publish(1, s);
    // One edit attempt for the missing card, plus one cleanup edit attempt.
    expect(edits).toBeGreaterThanOrEqual(1);
    expect(sent.length).toBe(2);
    expect(s.transcriptMessageId).toBe(202);
  });

  test("refloat deletes the card and the next publish sends a fresh message", async () => {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    const deleted: any[] = [];
    const edited: any[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async (...args: any[]) => {
        sent.push(args);
        return { message_id: 300 + sent.length };
      },
      editRichMessage: async (...args: any[]) => {
        edited.push(args);
        return { message_id: args[1] };
      },
      deleteMessage: async (...args: any[]) => {
        deleted.push(args);
        return true;
      },
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>a</p>", "a");
    await transcript.publish(1, s);
    expect(sent.length).toBe(1);
    expect(s.transcriptMessageId).toBe(301);

    await transcript.refloat(1, s);
    expect(deleted).toEqual([[1, 301]]);
    expect(s.transcriptMessageId).toBeUndefined();

    // The next publish sends a new message at the bottom instead of editing.
    transcript.addBlock(s, "answer", "<p>b</p>", "b");
    await transcript.publish(1, s);
    expect(sent.length).toBe(2);
    expect(edited.length).toBe(0);
    expect(s.transcriptMessageId).toBe(302);
  });

  test("refloat with keep preserves the card message and detaches it", async () => {
    const store = new SessionStore(join(root, "data"));
    const sent: any[] = [];
    const deleted: any[] = [];
    const edited: any[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async (...args: any[]) => {
        sent.push(args);
        return { message_id: 400 + sent.length };
      },
      editRichMessage: async (...args: any[]) => {
        edited.push(args);
        return { message_id: args[1] };
      },
      deleteMessage: async (...args: any[]) => {
        deleted.push(args);
        return true;
      },
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>a</p>", "a");
    await transcript.publish(1, s);
    expect(sent.length).toBe(1);
    expect(s.transcriptMessageId).toBe(401);

    await transcript.refloat(1, s, { keep: true });
    expect(deleted).toEqual([]);
    expect(s.transcriptMessageId).toBeUndefined();

    // The next publish sends a new message at the bottom instead of editing.
    transcript.addBlock(s, "answer", "<p>b</p>", "b");
    await transcript.publish(1, s);
    expect(sent.length).toBe(2);
    // The kept card is edited once to strip resources and clear its keyboard.
    expect(edited.length).toBe(1);
    expect(s.transcriptMessageId).toBe(402);
  });

  test("a retired card never keeps the live thinking strip", async () => {
    const store = new SessionStore(join(root, "data"));
    const edited: any[] = [];
    const tg = {
      editMessageReplyMarkup: async () => ({}),
      sendRichMessage: async () => ({ message_id: 500 }),
      editRichMessage: async (...args: any[]) => { edited.push(args); return { message_id: args[1] }; },
      deleteMessage: async () => true,
    } as any;
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>respuesta</p>", "respuesta");
    await transcript.publish(1, s, { extraTop: "<p>SOLO-PENSAMIENTO</p>" });
    await transcript.refloat(1, s, { keep: true });
    const archived = edited.map((e) => e[2]).join("\n");
    expect(archived).not.toContain("SOLO-PENSAMIENTO");
    expect(archived).toContain("respuesta");
  });

  test("the card keyboard offers page picker and history export", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 8; i++) {
      const big = `bloque ${i} ${"x".repeat(5000)}`;
      transcript.addBlock(s, "answer", `<p>${big}</p>`, big);
    }
    await transcript.publish(1, s);
    const total = transcript.pageCount(s);
    expect(total).toBeGreaterThan(1);
    const kb = transcript.cardKeyboard(1, s, 0, total);
    const flat = kb.flat();
    // Middle button opens the page picker.
    expect(flat.some((b) => b.callback_data === `tpick:${s.sessionId}`)).toBe(true);
    // Export picker button is always available.
    expect(flat.some((b) => b.callback_data === `histfmt:${s.sessionId}`)).toBe(true);
    // The picker grid covers every page, navigates the card (tpagep) and closes.
    const picker = transcript.pagePickerKeyboard(s, total);
    const pickerPages = new Set(picker.flat().filter((b) => b.callback_data.startsWith(`tpagep:`)).map((b) => b.callback_data));
    for (let p = 0; p < total; p++) expect(pickerPages.has(`tpagep:${s.sessionId}:${p}`)).toBe(true);
    expect(picker.flat().some((b) => b.callback_data === `tpick:close:${s.sessionId}`)).toBe(true);
  });

  test("the page picker stays under Telegram's limits with more than 56 pages", () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    const total = 120;
    const picker = transcript.pagePickerKeyboard(s, total);
    const flat = picker.flat();
    // Telegram allows at most 100 inline buttons per keyboard.
    expect(flat.length).toBeLessThanOrEqual(100);
    expect(picker.length).toBeLessThanOrEqual(10);
    const pageButtons = flat.filter((b) => b.callback_data.startsWith("tpagep:"));
    const targets = pageButtons.map((b) => parseInt(b.callback_data.split(":").pop()!, 10));
    // First 55 pages plus the last one; intermediate pages collapse instead of
    // producing an unusable keyboard.
    expect(pageButtons.length).toBeLessThanOrEqual(58);
    expect(targets).toContain(0);
    expect(targets).toContain(54);
    expect(targets).toContain(total - 1);
    expect(targets.some((p) => p >= 55 && p < total - 1)).toBe(false);
    expect(flat.some((b) => b.callback_data === `tpick:close:${s.sessionId}`)).toBe(true);
  });

  test("exportTranscriptHtml includes every block escaped", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.topicTitle = "Mi <repo>";
    transcript.addBlock(s, "thinking", "<p>idea</p>", "idea secreta");
    transcript.addBlock(s, "answer", "<p>hola</p>", "hola <mundo>");
    const html = transcript.exportTranscriptHtml(s);
    expect(html).toContain("idea secreta");
    expect(html).toContain("hola &lt;mundo&gt;");
    expect(html).toContain("Mi &lt;repo&gt;");
    expect(html).toContain("Pensamiento");
    expect(html).toContain("Respuesta");
  });

  test("exportTranscriptJsonLd includes turns, tool calls and training pairs", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.topicTitle = "demo";
    s.turnSeq = 1;
    store.lastPromptBySession.set(s.sessionId, "haz algo");
    transcript.addBlock(s, "thinking", "<p>pienso</p>", "pienso");
    transcript.addBlock(s, "tools", "<p>shell</p>", "$ ls", undefined, [
      { name: "shell", input: JSON.stringify({ command: "ls" }), output: "a.ts", status: "success" },
    ]);
    transcript.addBlock(s, "answer", "<p>hecho</p>", "hecho");
    const dataset = JSON.parse(transcript.exportTranscriptJsonLd(s));
    expect(dataset["@type"]).toBe("Dataset");
    expect(dataset.session.sessionId).toBe(s.sessionId);
    expect(dataset.stats.turns).toBe(1);
    expect(dataset.conversation[0].userPrompt).toBe("haz algo");
    expect(dataset.conversation[0].toolCalls[0].name).toBe("shell");
    expect(dataset.conversation[0].messages.some((m: any) => m.kind === "tools" && m.toolCalls?.length)).toBe(true);
    expect(dataset.trainingPairs[0].messages[0].role).toBe("user");
    expect(dataset.trainingPairs[0].toolCalls[0].output).toBe("a.ts");
  });

  test("exportTranscriptJsonLd includes todos when present", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    store.lastPromptBySession.set(s.sessionId, "haz algo");
    store.rememberTodos(s.sessionId, [
      { content: "Analizar", status: "completed", priority: "high" },
      { content: "Implementar", status: "pending", priority: "medium" },
    ]);
    transcript.addBlock(s, "answer", "<p>ok</p>", "ok");
    const dataset = JSON.parse(transcript.exportTranscriptJsonLd(s));
    expect(dataset.todos.length).toBe(2);
    expect(dataset.todos[0].content).toBe("Analizar");
  });

  test("exportTranscriptJsonl includes todos on the first turn", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    store.lastPromptBySession.set(s.sessionId, "haz algo");
    store.rememberTodos(s.sessionId, [{ content: "Tarea", status: "pending", priority: "low" }]);
    transcript.addBlock(s, "answer", "<p>ok</p>", "ok");
    const jsonl = transcript.exportTranscriptJsonl(s);
    const first = JSON.parse(jsonl.split("\n")[0]);
    expect(first.todos.length).toBe(1);
    expect(first.todos[0].content).toBe("Tarea");
  });

  test("exportTranscriptHtml renders markdown as HTML safely", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.topicTitle = "Mi <repo>";
    transcript.addBlock(s, "answer", "<p>hola</p>", "**bold** and `code`\n<script>alert(1)</script>");
    const html = transcript.exportTranscriptHtml(s);
    // Markdown converted to HTML tags, not escaped as text.
    expect(html).toContain("<b>bold</b>");
    expect(html).toContain("<code>code</code>");
    // Raw script tag must not survive (escaped by markdownToHtml).
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Title escaped.
    expect(html).toContain("Mi &lt;repo&gt;");
  });

  test("exportTranscriptHtml includes user prompt when provided", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    transcript.addBlock(s, "answer", "<p>hecho</p>", "hecho");
    const html = transcript.exportTranscriptHtml(s, ["haz algo importante"]);
    expect(html).toContain("👤 Usuario");
    expect(html).toContain("haz algo importante");
  });

  test("exportTranscriptMarkdown includes user prompt per turn", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    store.lastPromptBySession.set(s.sessionId, "prompt original");
    transcript.addBlock(s, "answer", "<p>ok</p>", "ok");
    const md = transcript.exportTranscriptMarkdown(s, ["prompt pasado"]);
    expect(md).toContain("### 👤 Usuario");
    expect(md).toContain("prompt pasado");
  });

  test("exportTranscriptJsonLd uses provided userPrompts over store", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    s.turnSeq = 1;
    store.lastPromptBySession.set(s.sessionId, "viejo");
    transcript.addBlock(s, "answer", "<p>ok</p>", "ok");
    const dataset = JSON.parse(transcript.exportTranscriptJsonLd(s, ["nuevo prompt"]));
    expect(dataset.conversation[0].userPrompt).toBe("nuevo prompt");
    expect(dataset.trainingPairs[0].messages[0].content).toBe("nuevo prompt");
  });

  test("a huge live strip is clamped to the rich-message limit without broken HTML", () => {
    const { transcript } = makeHarness();
    const s = makeSession();
    for (let i = 0; i < 3; i++) {
      transcript.addBlock(s, "answer", `<p>bloque-${i} ${"a".repeat(190)}</p>`, `bloque-${i}`);
    }
    const live = "x".repeat(40000);
    const rendered = transcript.renderPage(s, { extraTop: live });
    expect(rendered).toBeDefined();
    expect(rendered!.html.length).toBeLessThanOrEqual(32000);
    // A strip larger than Telegram's rich-message budget is cut, but keeps a
    // long readable prefix and never leaves an unclosed tag.
    expect(rendered!.html).toContain("x".repeat(1000));
    expect(rendered!.html).not.toMatch(/<[^>]*$/);
  });

  test("the card shows one edits toggle when the turn had edits", async () => {
    const { store, transcript } = makeHarness();
    const s = makeSession();
    transcript.addBlock(s, "answer", "<p>hola</p>", "hola");
    await transcript.publish(1, s);
    expect(s.transcriptMessageId).toBeDefined();
    // No edits yet: no Diff button.
    let kb = transcript.cardKeyboard(1, s, 0, 1).flat();
    expect(kb.some((b) => b.callback_data === `block:edits:${s.sessionId}`)).toBe(false);
    // Turn finished with edits: snapshot registered under the card id.
    store.rememberPendingEdits(1, s.transcriptMessageId!, s.sessionId, [
      { id: "t1", name: "edit", input: JSON.stringify({ filePath: "src/a.ts" }), status: "success" },
    ]);
    kb = transcript.cardKeyboard(1, s, 0, 1).flat();
    const diffBtn = kb.find((b) => b.callback_data === `block:edits:${s.sessionId}`);
    expect(diffBtn).toBeDefined();
    expect(diffBtn!.text).toBe("✏️ Cambios (1) ▸");
    // While working, the button hides (the turn is producing new edits).
    kb = transcript.cardKeyboard(1, s, 0, 1, { working: true }).flat();
    expect(kb.some((b) => b.callback_data === `block:edits:${s.sessionId}`)).toBe(false);
  });
});

describe("answer-in-card keyboard", () => {
  test("no 'Ver completo' button when the answer is embedded in the card", async () => {
    const sent: any[] = [];
    const tg = {
      sendRichMessage: async (...args: any[]) => { sent.push(args); return { message_id: 300 }; },
      editRichMessage: async (...args: any[]) => { sent.push(args); return { message_id: 300 }; },
    } as any;
    const store = new SessionStore(join(root, "data"));
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession({ lastFinalText: "Mi respuesta completa." });
    transcript.addBlock(s, "answer", "<p>Mi respuesta completa.</p>", "Mi respuesta completa.");

    // With answerInCard: the answer lives in the strip, no teaser button.
    await transcript.publish(1, s, { answerInCard: true } as any);
    const embeddedButtons = JSON.stringify(sent.at(-1)?.[2]?.reply_markup ?? {});
    expect(embeddedButtons).not.toContain("Ver completo");
    expect(embeddedButtons).not.toContain("viewfull:");

    // Without answerInCard: the "📄 Respuesta" button is present.
    sent.length = 0;
    s.transcriptMessageId = undefined;
    await transcript.publish(1, s, { answerInCard: false } as any);
    const plainButtons = JSON.stringify(sent.at(-1)?.[2]?.reply_markup ?? {});
    expect(plainButtons).toContain("viewfull:");
    expect(plainButtons).toContain("Respuesta");
  });
});


describe("coalesced live publishing", () => {
  test("multiple rapid publishes do not queue one edit per call", async () => {
    let edits = 0;
    const tg = {
      sendRichMessage: async () => ({ message_id: 400 }),
      editRichMessage: async () => { edits++; return {}; },
    } as any;
    const store = new SessionStore(join(root, "data"));
    const transcript = createTranscriptManager({ tg, store, threadOptsFor: () => ({}) });
    const s = makeSession({ transcriptMessageId: 400 });
    transcript.addBlock(s, "answer", "<p>v1</p>", "v1");
    // Fire several publishes back-to-back; they must coalesce.
    const promises = [transcript.publish(1, s), transcript.publish(1, s), transcript.publish(1, s)];
    await Promise.all(promises);
    // Without coalescing this would be 3 edits; with it, at most 2.
    expect(edits).toBeLessThanOrEqual(2);
    expect(edits).toBeGreaterThanOrEqual(1);
  });
});
