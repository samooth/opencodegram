import { readFile } from "node:fs/promises";
import { noteTelegramFailure, noteTelegramSuccess, throttleGap } from "./ratethrottle.js";
import { dtrace, debugTraceEnabled } from "./debuglog.js";
import { CHAT_GATE_GAP_MS, PLAIN_MESSAGE_LIMIT } from "./constants.js";
import { htmlToPlainText } from "./util.js";

const API = "https://api.telegram.org";

/** Local message counter: every outgoing message gets an id BEFORE Telegram
 * assigns its own message_id, so even the first frame of a card is numbered. */
let localMessageSeq = 0;
const nextLocalId = (): string => `#L${++localMessageSeq}`;

/** Calls that must answer a human tap quickly; no internal retry storm. */
const INTERACTIVE_METHODS = new Set([
  "answerCallbackQuery",
  "editMessageText",
  "editMessageReplyMarkup",
  "sendMessage",
  "deleteMessage",
]);

/** Fatal chat-level errors: the chat cannot receive anything anymore. */
function chatIsGone(description: string): boolean {
  return /chat not found|chat not exists|chat was upgraded|bot was kicked|bot was blocked|kicked from the group chat/i.test(description);
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  has_topics_enabled?: boolean;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  message_thread_id?: number;
  from?: { id: number; username?: string; language_code?: string };
  text?: string;
  caption?: string;
  reply_to_message?: { from?: { id: number }; message_id?: number };
  date: number;
  photo?: Array<{ file_id: string; file_unique_id: string; width: number; height: number }>;
  document?: { file_id: string; file_unique_id: string; file_name?: string };
  audio?: { file_id: string; file_unique_id: string; file_name?: string };
  voice?: { file_id: string; file_unique_id: string };
  video?: { file_id: string; file_unique_id: string; file_name?: string };
}

export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string };
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  widget_query?: { id: string; from: { id: number; username?: string }; chat?: { id: number; type: string }; message_id?: number; inline_message_id?: string; chat_instance?: string; data: string; widget_id?: string };
  shared_widget_query?: { id: string; from: { id: number; username?: string }; data: string; widget_id: string };
}

function sanitizeUtf8(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      }
      // drop lone high surrogate
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      // drop lone low surrogate
    } else if (c === 0x00 || (c > 0x00 && c < 0x09) || c === 0x0b || c === 0x0c || (c > 0x0e && c < 0x20) || c === 0x7f) {
      // drop control characters that Telegram rejects
    } else {
      out += input[i];
    }
  }
  return out;
}

/**
 * A rich message with nothing but the session header (and the optional debug
 * id) renders as an "empty" message in Telegram. Detect it before sending so
 * no caller can publish one by accident.
 */
export function isHeaderOnlyRichMessage(html: string): boolean {
  const body = html
    .replace(/<p><i>#L\d+<\/i><\/p>/g, "")
    .replace(/<tg-button-row[\s\S]*?<\/tg-button-row>/g, "")
    .trim();
  const paragraphs = (body.match(/<p\b/g) ?? []).length;
  if (paragraphs !== 1 || /<\/?(?:blockquote|h[1-6]|pre|table|ul|ol|hr)\b/i.test(body)) return false;
  // Cards show `ID: d86705` now; older ones used `ses_de64`. Accept both so a
  // lone header is never published as an empty Telegram message.
  const hasSessionId = /<code>(?:ID:\s*[0-9a-f]{6}|ses_[a-z0-9]+)<\/code>/i.test(body);
  return hasSessionId && body.replace(/<[^>]+>/g, "").trim().length <= 120;
}

function stripDraftOnlyRichBlocks(html: string): string {
  // <tg-thinking> is valid only in drafts; never send in finals/edits.
  return html.replace(/<tg-thinking\b[^>]*>[\s\S]*?<\/tg-thinking>/gi, "").replace(/<tg-thinking\b[^>]*\/>/gi, "");
}

export class TelegramClient {
  constructor(private readonly token: string, private readonly chatGapMs: number = CHAT_GATE_GAP_MS) {}
  private editBackoff = new Map<number, number>();
  /**
   * Per-chat outbound gate: every chat-scoped call (send, edit, action…) takes
   * a slot spaced by at least `chatGapMs` (scaled by the adaptive penalty after
   * 429s). Several sessions writing to the same group can no longer burst past
   * Telegram's per-chat limit; different chats keep running in parallel.
   */
  private lastChatCallAt = new Map<number, number>();
  private chatGate = new Map<number, Promise<void>>();

  private acquireChatSlot(chatId: number): Promise<void> {
    const previous = this.chatGate.get(chatId) ?? Promise.resolve();
    const slot = previous.then(async () => {
      const last = this.lastChatCallAt.get(chatId) ?? 0;
      const wait = Math.max(0, last + throttleGap(chatId, this.chatGapMs) - Date.now());
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastChatCallAt.set(chatId, Date.now());
    });
    this.chatGate.set(chatId, slot.catch(() => undefined));
    return slot;
  }

  /**
   * Hook invoked when a request to a chat fails persistently (e.g. "chat not
   * found"). Wired by the host to clean dead chat bindings.
   */
  onChatFailure?: (chatId: number, error: string) => void;

  private editBackoffActive(chatId: number): boolean {
    const until = this.editBackoff.get(chatId) ?? 0;
    return Date.now() < until;
  }

  /** Milliseconds timestamp until which editMessageText is suppressed by 429 backoff. */
  editBackoffUntil(chatId: number): number {
    return this.editBackoff.get(chatId) ?? 0;
  }

  private setEditBackoff(chatId: number, ms: number): void {
    const until = Date.now() + ms;
    const prev = this.editBackoff.get(chatId) ?? 0;
    if (until > prev) this.editBackoff.set(chatId, until);
  }

  private async call<T>(method: string, body?: unknown, attempt = 0): Promise<T> {
    const b = body as { chat_id?: unknown; message_id?: unknown; rich_message?: { html?: string }; text?: string } | undefined;
    const rawHtml = b?.rich_message?.html ?? b?.text ?? "";
    const excerpt = rawHtml
      ? { htmlHead: rawHtml.slice(0, 150), htmlTail: rawHtml.slice(-150), htmlLen: rawHtml.length }
      : {};
    const traceId = dtrace("tg", "call", { method, attempt, chatId: b?.chat_id, messageId: b?.message_id, ...excerpt });
    if (rawHtml.startsWith("<p><i>#L")) dtrace("tg", "localId", { traceId, localId: rawHtml.slice(9, rawHtml.indexOf("</p>")) });
    const isEdit = method.toLowerCase().includes("edit");
    const chatId = Number((body as { chat_id?: unknown } | undefined)?.chat_id);
    // One shared slot per chat: no burst from concurrent sessions.
    if (Number.isFinite(chatId) && chatId !== 0) await this.acquireChatSlot(chatId);
    // Timeout: long-poll (getUpdates) gets body.timeout + 10s; others 30s.
    const bodyTimeout = Number((body as { timeout?: unknown } | undefined)?.timeout);
    // Interactive calls (toasts, card edits, /ls answers) must fail fast: a
    // 30 s timeout plus five retries can hold a tap for minutes.
    const interactive = INTERACTIVE_METHODS.has(method);
    const timeoutMs =
      method === "answerCallbackQuery" ? 5_000 :
      interactive ? 15_000 :
      Number.isFinite(bodyTimeout) && bodyTimeout > 0 ? (bodyTimeout + 10) * 1000 : 30000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${API}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      dtrace("tg", "NETFAIL", { traceId, method, attempt, error: String(err).slice(0, 120) });
      // getUpdates is retried by the poll loop with its own backoff: retrying
      // here too would stall a single outage for minutes.
      if (attempt < 2 && !isEdit && method !== "getUpdates") {
        await new Promise((r) => setTimeout(r, 1000));
        return this.call<T>(method, body, attempt + 1);
      }
      throw err;
    }
    clearTimeout(timer);
    let json: { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      // Telegram sometimes returns an HTML error page (502/503/504) instead of JSON.
      json = { ok: false, error_code: res.status || 502, description: res.statusText || "Bad Gateway" };
    }
    if (!json.ok) {
      if (Number.isFinite(chatId)) {
        noteTelegramFailure(chatId, `${json.error_code ?? ""} ${json.description ?? ""}`);
        if (chatIsGone(json.description ?? "")) this.onChatFailure?.(chatId, json.description ?? "");
      }
      // Treat "message is not modified" as success for edit calls (no-op).
      if (json.error_code === 400 && /not modified/i.test(json.description ?? "") && method.toLowerCase().includes("edit")) {
        return (undefined as unknown) as T;
      }
      if (method === "editMessageText" && json.error_code !== 429) {
        // "message not found" is recovered by callers (resend); avoid spamming the log.
        if (!/message to edit not found|message can't be edited|message was deleted/i.test(json.description ?? "")) {
          console.error("[telegram] editMessageText error:", json.description, "method=", method);
        }
      }
      const errorCode = json.error_code ?? res.status;
      const desc = json.description ?? "";
      // 429 is handled separately below (respecting retry_after). 5xx and
      // network-style errors use exponential backoff.
      const isRetryableTransient =
        !isEdit &&
        (res.status >= 500 ||
          errorCode >= 500 ||
          /bad gateway|service unavailable|gateway timeout/i.test(desc));
      // getUpdates uses long-polling and must keep retrying through outages.
      // getUpdates is handled by the poll loop (with its own backoff); do not
      // retry internally, otherwise a single outage stalls polling for minutes.
      const maxAttempts = method === "getUpdates" ? 1 : interactive ? 2 : 5;
      if (isRetryableTransient && attempt < maxAttempts) {
        const wait = Math.min(30000, 1000 * Math.pow(2, attempt));
        if (method !== "getUpdates") {
          console.warn(`[telegram] ${method} transient error (${errorCode} ${desc}); retry in ${wait}ms`);
        }
        await new Promise((r) => setTimeout(r, wait));
        return this.call<T>(method, body, attempt + 1);
      }
      if (json.error_code === 429 && attempt < 3 && !isEdit && !interactive) {
        const wait = (json.parameters?.retry_after ?? 1) * 1000;
        await new Promise((r) => setTimeout(r, wait));
        return this.call<T>(method, body, attempt + 1);
      }
      dtrace("tg", "FAIL", { traceId, method, error_code: json.error_code ?? res.status, description: json.description ?? "", attempt });
      throw new Error(`Telegram ${method} failed: ${json.error_code ?? res.status} ${json.description ?? ""}`);
    }
    if (Number.isFinite(chatId)) noteTelegramSuccess(chatId);
    const resultMessageId = (json.result as { message_id?: number } | undefined)?.message_id;
    dtrace("tg", "ok", { traceId, method, messageId: resultMessageId, chatId });
    return json.result as T;
  }

  /** Multipart upload endpoint (documents/photos), with the same retry policy. */
  private async callForm<T>(method: string, form: FormData, attempt = 0): Promise<T> {
    const chatId = Number(form.get("chat_id"));
    if (Number.isFinite(chatId) && chatId !== 0) await this.acquireChatSlot(chatId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let res: Response;
    try {
      res = await fetch(`${API}/bot${this.token}/${method}`, { method: "POST", body: form, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000));
        return this.callForm<T>(method, form, attempt + 1);
      }
      throw err;
    }
    clearTimeout(timer);
    const json = (await res.json()) as { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
    if (!json.ok) {
      if (Number.isFinite(chatId)) {
        noteTelegramFailure(chatId, `${json.error_code ?? ""} ${json.description ?? ""}`);
        if (chatIsGone(json.description ?? "")) this.onChatFailure?.(chatId, json.description ?? "");
      }
      if (json.error_code === 429 && attempt < 3) {
        const wait = (json.parameters?.retry_after ?? 1) * 1000;
        await new Promise((r) => setTimeout(r, wait));
        return this.callForm<T>(method, form, attempt + 1);
      }
      dtrace("tg", "FAIL", { method, error_code: json.error_code ?? res.status, description: json.description ?? "", attempt });
      throw new Error(`Telegram ${method} failed: ${json.error_code ?? res.status} ${json.description ?? ""}`);
    }
    if (Number.isFinite(chatId)) noteTelegramSuccess(chatId);
    return json.result as T;
  }

  getMe(): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe");
  }

  getUpdates(offset?: number, timeout = 25): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>("getUpdates", {
      offset,
      timeout,
      allowed_updates: ["message", "callback_query", "widget_query", "shared_widget_query"],
    });
  }

  /** Send a local file as a document (multipart upload). */
  async sendDocument(chatId: number, filePath: string, filename: string, caption?: string, opts: Record<string, unknown> = {}): Promise<TelegramMessage> {
    const data = await readFile(filePath);
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new Blob([data]), filename);
    if (caption) form.set("caption", caption);
    for (const [key, value] of Object.entries(opts)) {
      if (value === undefined || value === null) continue;
      form.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    try {
      return await this.callForm<TelegramMessage>("sendDocument", form);
    } catch (err) {
      if (opts.message_thread_id && /message thread not found/i.test(String(err))) {
        const { message_thread_id, ...rest } = opts;
        const retryForm = new FormData();
        retryForm.set("chat_id", String(chatId));
        retryForm.set("document", new Blob([data]), filename);
        if (caption) retryForm.set("caption", caption);
        for (const [key, value] of Object.entries(rest)) {
          if (value === undefined || value === null) continue;
          retryForm.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        return this.callForm<TelegramMessage>("sendDocument", retryForm);
      }
      throw err;
    }
  }

  sendRichMessage(chatId: number, html: string, opts: Record<string, unknown> = {}): Promise<TelegramMessage> {
    // Number EVERY outgoing message, head AND tail: the tail id is what the
    // user reads at the bottom of a card (a card sent already-finished never
    // gets a later edit that would add the id).
    // Number messages ONLY in debug mode (DEBUG_TRACE_ENABLED=true).
    const tagged = debugTraceEnabled
      ? (() => { const localId = nextLocalId(); return `<p><i>${localId}</i></p>\n${html}<p><i>${localId}</i></p>`; })()
      : html;
    const safe = sanitizeUtf8(stripDraftOnlyRichBlocks(tagged));
    if (isHeaderOnlyRichMessage(safe)) {
      dtrace("tg", "skipHeaderOnly", { chatId, head: safe.slice(0, 140), from: (new Error().stack ?? "").split("\n")[2]?.trim().slice(0, 120) });
      return Promise.resolve({ message_id: 0 } as TelegramMessage);
    }
    const body = { chat_id: chatId, rich_message: { html: safe }, ...opts };
    return this.call<TelegramMessage>("sendRichMessage", body).catch(async (err) => {
      const msg = String(err);
      if (opts.message_thread_id && /message thread not found/i.test(msg)) {
        const retryBody: Record<string, unknown> = { chat_id: chatId, rich_message: { html: safe } };
        for (const [key, value] of Object.entries(opts)) {
          if (key === "message_thread_id" || value === undefined || value === null) continue;
          retryBody[key] = value;
        }
        return this.call<TelegramMessage>("sendRichMessage", retryBody);
      }
      // Message too long: fall back to truncated plain text to avoid losing it.
      if (/message is too long|RICH_MESSAGE_TEXT_TOO_LONG|MESSAGE_TOO_LONG/i.test(msg)) {
        const plain = htmlToPlainText(safe).slice(0, PLAIN_MESSAGE_LIMIT);
        const retryBody: Record<string, unknown> = { chat_id: chatId, text: plain };
        for (const [key, value] of Object.entries(opts)) {
          if (value === undefined || value === null) continue;
          retryBody[key] = value;
        }
        return this.call<TelegramMessage>("sendMessage", retryBody);
      }
      // Definite parse failure: fall back to plain text to avoid losing the message.
      if (/can't parse entities|can't find end of|unsupported start tag|parse/i.test(msg) && /400|Bad Request/i.test(msg)) {
        const plain = htmlToPlainText(safe).slice(0, PLAIN_MESSAGE_LIMIT);
        const retryBody: Record<string, unknown> = { chat_id: chatId, text: plain };
        for (const [key, value] of Object.entries(opts)) {
          if (value === undefined || value === null) continue;
          retryBody[key] = value;
        }
        return this.call<TelegramMessage>("sendMessage", retryBody);
      }
      throw err;
    });
  }

  editRichMessage(chatId: number, messageId: number, html: string, opts: Record<string, unknown> = {}): Promise<unknown> {
    if (this.editBackoffActive(chatId)) return Promise.resolve(undefined);
    const safe = sanitizeUtf8(stripDraftOnlyRichBlocks(html));
    // Never blank an existing card down to just its header: Telegram then
    // shows an "empty" message. Keep the previous content instead.
    if (isHeaderOnlyRichMessage(safe)) {
      dtrace("tg", "skipHeaderOnlyEdit", { chatId, messageId, head: safe.slice(0, 140), from: (new Error().stack ?? "").split("\n")[2]?.trim().slice(0, 120) });
      return Promise.resolve(undefined);
    }
    // editMessageText must not carry message_thread_id: Telegram rejects it
    // with a 400 because the message_id already identifies the topic message.
    const { message_thread_id: _threadId, ...editOpts } = opts;
    return this.call("editMessageText", { chat_id: chatId, message_id: messageId, rich_message: { html: safe }, ...editOpts }).catch((err) => {
      const msg = String(err);
      const m = msg.match(/retry after (\d+)/i);
      if (m) this.setEditBackoff(chatId, (Number(m[1]) + 1) * 1000);
      if (!/429|Too Many Requests/i.test(msg) && !/not modified/i.test(msg) && !/message was deleted/i.test(msg)) {
        console.error("[telegram] editRichMessage failed", chatId, messageId, "len=", safe.length, "err=", msg);
      }
      // The message is gone: let callers recover (e.g. resend the card).
      // Permanent 400s (invalid buttons, bad entities, invalid rich payload)
      // must also surface: swallowing them used to leave the card frozen on
      // stale content forever. 429 keeps the backoff path above and resolves
      // quietly so it cannot spin.
      if (
        /message to edit not found|message can't be edited|message was deleted|message_id_invalid|MESSAGE_ID_INVALID/i.test(msg) ||
        /canceled by new edit message request/i.test(msg) ||
        (/Telegram editMessageText failed: 400\b/i.test(msg) && !/message is too long|RICH_MESSAGE_TEXT_TOO_LONG/i.test(msg))
      ) {
        throw err;
      }
      return undefined;
    });
  }
  editMessageReplyMarkup(chatId: number, messageId: number, markup: Record<string, unknown>): Promise<unknown> {
    if (this.editBackoffActive(chatId)) return Promise.resolve(undefined);
    return this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: markup }).catch((err) => {
      const msg = String(err);
      const m = msg.match(/retry after (\d+)/i);
      if (m) this.setEditBackoff(chatId, (Number(m[1]) + 1) * 1000);
      return undefined;
    });
  }

  deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>("deleteMessage", { chat_id: chatId, message_id: messageId });
  }

  private answeredCallbacks = new Set<string>();

  async answerCallbackQuery(callbackQueryId: string, text?: string, opts: { show_alert?: boolean } = {}): Promise<boolean> {
    if (this.answeredCallbacks.has(callbackQueryId)) return true;
    const body = { callback_query_id: callbackQueryId, text, ...opts };
    // A tap expires within seconds. Retry a dropped ack briefly (network /
    // 5xx), but never sleep long enough to outlive the query. Dedup is only
    // recorded after success, so a failed ack can be retried by the caller.
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.call<boolean>("answerCallbackQuery", body);
        this.rememberAnswered(callbackQueryId);
        return result;
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        // Deterministic rejection (unknown/expired query) is not retryable.
        if (/query is too old|query id is invalid|not found/i.test(msg)) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  private rememberAnswered(callbackQueryId: string): void {
    this.answeredCallbacks.add(callbackQueryId);
    if (this.answeredCallbacks.size > 5000) {
      const oldest = this.answeredCallbacks.values().next().value;
      if (oldest !== undefined) this.answeredCallbacks.delete(oldest);
    }
  }

  createForumTopic(chatId: number, name: string, iconEmojiId?: string): Promise<{ message_thread_id: number; name: string }> {
    const body: Record<string, unknown> = { chat_id: chatId, name };
    if (iconEmojiId) body.icon_custom_emoji_id = iconEmojiId;
    return this.call("createForumTopic", body);
  }

  getForumTopicIconStickers(): Promise<Array<{ custom_emoji_id?: string }>> {
    return this.call<Array<{ custom_emoji_id?: string }>>("getForumTopicIconStickers");
  }

  private topicIconCache: string[] | null = null;
  async getDefaultTopicIconEmojiId(): Promise<string | undefined> {
    if (this.topicIconCache === null) {
      try {
        const stickers = await this.getForumTopicIconStickers();
        this.topicIconCache = (stickers ?? []).map((st: { custom_emoji_id?: string }) => st.custom_emoji_id).filter(Boolean) as string[];
      } catch {
        this.topicIconCache = [];
      }
    }
    return this.topicIconCache?.[0];
  }

  editForumTopic(chatId: number, messageThreadId: number, name: string): Promise<boolean> {
    return this.call<boolean>("editForumTopic", { chat_id: chatId, message_thread_id: messageThreadId, name });
  }

  closeForumTopic(chatId: number, messageThreadId: number): Promise<boolean> {
    return this.call<boolean>("closeForumTopic", { chat_id: chatId, message_thread_id: messageThreadId });
  }

  setMessageReaction(chatId: number, messageId: number, emoji: string): Promise<boolean> {
    return this.call<boolean>("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji }] });
  }

  sendChatAction(chatId: number, action: string, messageThreadId?: number): Promise<boolean> {
    return this.call<boolean>("sendChatAction", { chat_id: chatId, action, ...(messageThreadId ? { message_thread_id: messageThreadId } : {}) });
  }

  pinChatMessage(chatId: number, messageId: number, opts: Record<string, unknown> = {}): Promise<boolean> {
    return this.call<boolean>("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true, ...opts }).catch(() => false);
  }

  unpinChatMessage(chatId: number, opts: Record<string, unknown> = {}): Promise<boolean> {
    return this.call<boolean>("unpinChatMessage", { chat_id: chatId, ...opts }).catch(() => false);
  }

  setMyCommands(commands: Array<{ command: string; description: string }>, scope?: Record<string, unknown>): Promise<boolean> {
    return this.call<boolean>("setMyCommands", { commands, ...(scope ? { scope } : {}) });
  }

  deleteMyCommands(scope?: Record<string, unknown>): Promise<boolean> {
    return this.call<boolean>("deleteMyCommands", scope ? { scope } : {});
  }

  setWebhook(url: string, secretToken?: string): Promise<boolean> {
    return this.call<boolean>("setWebhook", { url, secret_token: secretToken, allowed_updates: ["message", "callback_query", "widget_query", "shared_widget_query"] });
  }

  deleteWebhook(): Promise<boolean> {
    return this.call<boolean>("deleteWebhook", { drop_pending_updates: false });
  }

  getFile(fileId: string): Promise<{ file_id: string; file_unique_id: string; file_size?: number; file_path?: string }> {
    return this.call("getFile", { file_id: fileId });
  }

  sendWidget(chatId: number, html: string, opts: Record<string, unknown> = {}): Promise<TelegramMessage> {
    const body: Record<string, unknown> = { chat_id: chatId, html, ...opts };
    return this.call<TelegramMessage>("sendWidget", body);
  }

  answerWidgetQuery(widgetQueryId: string, data?: string): Promise<boolean> {
    const body: Record<string, unknown> = { widget_query_id: widgetQueryId };
    if (data !== undefined) body.data = data;
    return this.call<boolean>("answerWidgetQuery", body).catch(() => false);
  }

}