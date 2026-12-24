import { t, type Locale } from "./i18n.js";
import { sessionsCallback } from "./callback-data.js";
import type { ChatSession } from "./types.js";
import { RICH_MESSAGE_LIMIT } from "./constants.js";
import { clampText, esc, markdownToHtml, sessionHeader, shortSessionId } from "./util.js";

/**
 * Shared helpers for the last-turn card shown by "Conectar" and /sync, plus
 * the context-dump accessors used by /context. (The old 40-message digest was
 * replaced by the single last-turn card: it buried the turn under previews.)
 */

export type DigestItem = Record<string, unknown>;
export type DigestKeyboard = Array<Array<{ text: string; callback_data: string }>>;
export type DigestPart = { html: string; keyboard?: DigestKeyboard };

export function digestKeyboard(sessionId: string, loc: Locale = "es"): DigestKeyboard {
  return [
    [
      { text: t("openSession", loc), callback_data: `use:${sessionId}` },
      { text: t("readAnswer", loc), callback_data: `viewfull:${sessionId}` },
    ],
    [
      { text: t("models", loc), callback_data: `panel:ms:${sessionId}` },
      { text: t("sessions", loc), callback_data: sessionsCallback(sessionId) },
      { text: t("status", loc), callback_data: "panel:status" },
    ],
    [{ text: t("panel", loc), callback_data: "panel:home" }],
  ];
}

export type DigestStats = { users: number; assistants: number; tools: number; compactions: number };

export function digestStats(items: DigestItem[]): DigestStats {
  const stats: DigestStats = { users: 0, assistants: 0, tools: 0, compactions: 0 };
  for (const item of items) {
    const role = item.role ?? item.type;
    if (role === "user") stats.users++;
    else if (role === "assistant") {
      stats.assistants++;
      const content = Array.isArray(item.content) ? item.content : [];
      stats.tools += content.filter((p: { type?: string; text?: unknown; name?: string; tool?: string }) => p.type === "tool").length;
    } else if (role === "compaction") stats.compactions++;
  }
  return stats;
}

function itemRole(item: DigestItem): string {
  return String(item.role ?? item.type ?? "msg");
}

export function assistantText(item: DigestItem): string {
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .filter((p: { type?: string; text?: unknown; name?: string; tool?: string }) => p.type === "text")
    .map((p: { type?: string; text?: unknown; name?: string; tool?: string }) => (typeof p.text === "string" ? p.text : p?.text ? JSON.stringify(p.text) : ""))
    .join("\n\n")
    .trim();
}

function assistantTools(item: DigestItem): string[] {
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .filter((p: { type?: string; text?: unknown; name?: string; tool?: string }) => p.type === "tool")
    .map((p: { type?: string; text?: unknown; name?: string; tool?: string }) => String(p.name ?? p.tool ?? "tool"));
}

/** Normalize the response shape of session.context into digest items. */
export function contextItems(ctxData: unknown): DigestItem[] {
  return (Array.isArray(ctxData) ? ctxData : ((ctxData as { data?: unknown })?.data ?? [])) as DigestItem[];
}

/** Last assistant text from a context dump, used when local lastFinalText is gone (after restart). */
export function lastAssistantText(items: DigestItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (itemRole(item) !== "assistant") continue;
    const text = assistantText(item);
    if (text.trim()) return text.trim();
  }
  return "";
}

/** Last user prompt from a context dump, same rules as `lastAssistantText`. */
export function lastUserText(items: DigestItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (itemRole(item) !== "user") continue;
    const raw = item.text;
    const text = typeof raw === "string" ? raw : raw ? JSON.stringify(raw) : "";
    if (text.trim()) return text.trim();
  }
  return "";
}

/** True when a context item carries conversation content: user, compaction, or an assistant with text/tools. */
export function isConversationItem(item: DigestItem): boolean {
  const role = itemRole(item);
  if (role === "user" || role === "compaction") return true;
  if (role !== "assistant") return false;
  return assistantText(item) !== "" || assistantTools(item).length > 0;
}

/**
 * One compact `👤 <b>user</b>: …` line for `/context`'s recent list.
 * Returns "" for roles that carry no conversation content (idle, empty assistants).
 */
export function contextLine(item: DigestItem): string {
  const role = itemRole(item);
  let body = "";
  if (role === "user") {
    const raw = item.text;
    body = typeof raw === "string" ? raw : raw ? JSON.stringify(raw) : "";
  } else if (role === "assistant") {
    body = assistantText(item).replace(/\s+/g, " ").trim();
    if (!body) body = "🔧 " + assistantTools(item).join(", ");
  } else if (role === "compaction") {
    body = String(item.summary ?? "").split("\n")[0].slice(0, 120);
  } else {
    return "";
  }
  body = body.replace(/\s+/g, " ").trim().slice(0, 160);
  // Nothing to show (empty prompt, empty compaction, assistant without text or
  // tools): skip the line instead of printing a placeholder.
  if (!body) return "";
  const icon = role === "user" ? "👤" : role === "assistant" ? "🤖" : "📦";
  return `${icon} <b>${esc(role)}</b>: ${esc(body)}`;
}

/**
 * Single clean card for /sync and "Conectar": the LAST user prompt and the
 * LAST assistant answer, with the session header. The old 40-message digest
 * buried the turn under tool calls and previews nobody could read.
 */
export function buildLastTurnCard(
  s: ChatSession | null,
  items: DigestItem[],
  opts: { sessionId: string; note?: string; icon?: string; locale?: Locale },
): DigestPart[] {
  const loc: Locale = opts.locale ?? "es";
  const header = s
    ? sessionHeader(s, opts.sessionId, true, opts.icon ?? "📌").replace(/(?:<br\/>)+$/, "")
    : `📌 <code>ID: ${esc(shortSessionId(opts.sessionId))}</code>`;
  const lines: string[] = [`<p>${header}</p>`];
  if (opts.note) lines.push(`<p><i>${esc(opts.note)}</i></p>`);

  const lastUser = [...items].reverse().find((i) => itemRole(i) === "user");
  const raw = lastUser?.text;
  const prompt = typeof raw === "string" ? raw.trim() : raw ? JSON.stringify(raw) : "";
  if (prompt) {
    // Long prompts get an explicit "+N caracteres" hint (escaped first, so
    // the hint tag itself is never escaped into literal text).
    const hinted = prompt.length > 300
      ? `${esc(prompt.slice(0, 300))}\n<i>… (+${prompt.length - 300} ${esc(t("characters", loc))})</i>`
      : esc(prompt);
    lines.push(`<p><i>📝 ${hinted}</i></p>`);
  }

  const lastAnswer = [...items].reverse().find((i) => itemRole(i) === "assistant" && assistantText(i));
  const answer = lastAnswer ? assistantText(lastAnswer) : "";
  if (answer) lines.push(markdownToHtml(answer));
  else lines.push(`<p><i>${esc(t("noAnswerYet", loc))}</i></p>`);

  const tools = digestStats(items).tools;
  if (tools) lines.push(`<p><i>🔧 ${tools} ${esc(t("toolsInSession", loc))}</i></p>`);
  return [{ html: clampText(lines.join("\n"), RICH_MESSAGE_LIMIT), keyboard: digestKeyboard(opts.sessionId, loc) }];
}
