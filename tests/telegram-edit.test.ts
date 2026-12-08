import { afterEach, describe, expect, test } from "bun:test";
import { TelegramClient } from "../src/telegram.js";

const originalFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = originalFetch; });

describe("editRichMessage in topics", () => {
  test("does not send message_thread_id to editMessageText", async () => {
    let body: any;
    let urlStr = "";
    globalThis.fetch = (async (url: any, init: any) => {
      urlStr = String(url);
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as any;
    const tg = new TelegramClient("token");
    await tg.editRichMessage(-100, 77, "<p>html</p>", {
      message_thread_id: 4321,
      reply_markup: { inline_keyboard: [] },
    });
    expect(urlStr).toContain("/editMessageText");
    expect(body.chat_id).toBe(-100);
    expect(body.message_id).toBe(77);
    expect(body.message_thread_id).toBeUndefined();
    expect(body.reply_markup).toBeDefined();
  });
});

describe("empty edit guard", () => {
  test("does not blank a card down to its header", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as any;
    const tg = new TelegramClient("token");
    const header = '<p>🖥 <b>AtlasKV</b> · <code>ses_e0a5</code> · <code>opencode/hy4-flash-free</code> (high)</p>';
    await tg.editRichMessage(-100, 77, header);
    expect(called).toBe(false);
  });
});

describe("sendRichMessage plain fallback", () => {
  test("falls back to decoded plain text capped at the plain limit", async () => {
    const bodies: any[] = [];
    const urls: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const urlStr = String(url);
      urls.push(urlStr);
      bodies.push(JSON.parse(init.body));
      if (urlStr.includes("/sendRichMessage")) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: "message is too long" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 });
    }) as any;
    const tg = new TelegramClient("token");
    const html = "<p>Hola &lt;mundo&gt; &amp; &#39;amigo&#39;</p><p>Segunda<br/>línea</p>" + "<p>" + "x".repeat(5000) + "</p>";
    const sent: any = await tg.sendRichMessage(123, html);
    expect(sent.message_id).toBe(9);
    expect(urls[1]).toContain("/sendMessage");
    expect(bodies[1].text).toContain("Hola <mundo> & 'amigo'");
    expect(bodies[1].text).toContain("Segunda\nlínea");
    expect(bodies[1].text.length).toBeLessThanOrEqual(3900);
  });
});
