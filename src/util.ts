import { resolve } from "node:path";

/** OpenCode's `question` tool renders its own form block, never raw JSON. */
export function isFormTool(name: string): boolean {
  const n = (name || "").toLowerCase();
  return n === "question" || n === "form" || n.includes("form_") || n.includes("_form");
}

/** Stable 6-hex-digit session tag (24 bits) instead of a collision-prone `ses_` prefix. */
export function shortSessionId(sessionId: string): string {
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < sessionId.length; i++) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash & 0xffffff).toString(16).padStart(6, "0");
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Elements that never need a closing tag. */
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

/** Close the tags left open by a truncated HTML prefix (reverse order). */
function closeOpenTags(html: string): string {
  const stack: string[] = [];
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)\b[^>]*?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html))) {
    const [, closing, rawName, selfClosing] = match;
    const name = rawName.toLowerCase();
    if (VOID_ELEMENTS.has(name) || selfClosing) continue;
    if (closing) {
      // A closing tag closes the nearest matching open tag.
      const idx = stack.lastIndexOf(name);
      if (idx >= 0) stack.splice(idx, 1);
    } else {
      stack.push(name);
    }
  }
  return stack.reverse().map((name) => `</${name}>`).join("");
}

/**
 * Clamp a string for Telegram (max 4096 chars).
 *
 * The text is usually Telegram HTML, so a naive slice can cut a tag or an
 * entity in half and make the API reject the whole message ("can't parse
 * entities"). This keeps the cut outside tags/entities and closes any tag the
 * truncation left open.
 */
export function clampText(s: string, max = 3900): string {
  if (s.length <= max) return s;
  let cut = Math.max(1, max - 2); // room for the trailing "\n…"
  // Avoid splitting a UTF-16 surrogate pair.
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  // Move the cut before an unterminated tag or entity.
  for (let i = 0; i < 3; i++) {
    const lastOpen = s.lastIndexOf("<", cut - 1);
    const lastClose = s.lastIndexOf(">", cut - 1);
    if (lastOpen > lastClose) cut = lastOpen;
    const lastAmp = s.lastIndexOf("&", cut - 1);
    if (lastAmp >= 0 && !s.slice(lastAmp, cut).includes(";") && cut - lastAmp <= 12) cut = lastAmp;
    if (cut <= 0) break;
  }
  const head = s.slice(0, Math.max(0, cut));
  return head + closeOpenTags(head) + "\n…";
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** Keep the beginning and the end of a long string, with "…" in the middle. */
export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return s.slice(0, head) + "…" + s.slice(s.length - tail);
}

export function threadOpts(threadId?: number): Record<string, unknown> {
  return threadId ? { message_thread_id: threadId } : {};
}

/** Telegram limits native copy buttons to 256 characters. */
export const COPY_TEXT_MAX = 256;

/**
 * Native clipboard button. Only private chats get it: in groups the fallback is
 * a `📋 Copiar` callback that sends the text as a tappable code block.
 */
export function copyTextButton(
  chatId: number,
  label: string,
  text: string | undefined,
): { text: string; copy_text: { text: string } } | undefined {
  // Groups are negative; native clipboard buttons are only reliable in private.
  if (chatId < 0) return undefined;
  const value = (text ?? "").trim();
  if (!value || value.length > COPY_TEXT_MAX) return undefined;
  return { text: label, copy_text: { text: value } };
}

/** Parse a "provider/model#variant" reference; undefined when malformed. */
export function parseModelRef(ref: string | undefined): { providerID: string; id: string; variant?: string } | undefined {
  const value = (ref ?? "").trim();
  if (!value) return undefined;
  const hash = value.indexOf("#");
  const modelPart = hash >= 0 ? value.slice(0, hash) : value;
  const variant = hash >= 0 ? value.slice(hash + 1) : "";
  const slash = modelPart.indexOf("/");
  if (slash <= 0 || slash === modelPart.length - 1) return undefined;
  return {
    providerID: modelPart.slice(0, slash),
    id: modelPart.slice(slash + 1),
    ...(variant ? { variant } : {}),
  };
}

/**
 * Parse a list of fallback models: comma, semicolon or whitespace separated.
 * Model ids may contain ':' (e.g. ":free") and '#' (variant), so those are not
 * separators. Invalid entries are ignored and duplicates dropped in order.
 */
export function parseFallbackModels(refs: string | undefined): Array<{ providerID: string; id: string; variant?: string }> {
  const out: Array<{ providerID: string; id: string; variant?: string }> = [];
  const seen = new Set<string>();
  for (const part of String(refs ?? "").split(/[,;\s]+/)) {
    const parsed = parseModelRef(part);
    if (!parsed) continue;
    const key = `${parsed.providerID}/${parsed.id}${parsed.variant ? `#${parsed.variant}` : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

/** Plain-text version of a rich HTML message, for clipboard fallbacks. Decodes entities once (&amp; last). */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|blockquote|pre|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain-text version of a rich HTML message, for clipboard fallbacks. */
export function contextUsage(tokens: number | undefined, window: number | undefined): { percent: number; over: boolean } | undefined {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return undefined;
  const percent = Math.round((tokens / window) * 100);
  return { percent, over: percent > 100 };
}

export type ParsedSlashCommand = {
  name: string;
  args: string;
};

/** Strip `/cmd@bot` and `@bot` mentions while preserving the rest of the text. */
export function normalizeCommandText(text: string, botUsername?: string): string {
  let normalized = text.trim();
  normalized = normalized.replace(/^\/([a-zA-Z0-9_-]+)@\w+/, "/$1");
  if (botUsername) {
    normalized = normalized.replace(new RegExp("@" + escapeRegExp(botUsername), "gi"), "").trim();
  }
  return normalized;
}

/** Parse a leading slash command. Returns null for plain prompts. */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const match = text.trim().match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase();
  // `/btw` is not a bot command: let it pass through to OpenCode as a prompt.
  if (name === "btw") return null;
  return { name, args: (match[2] ?? "").trim() };
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rate limits recover at :15 of the next hour. If we are already past that
 * mark, wait for the following hour.
 */
export function rateLimitRetryAt(now: Date = new Date()): Date {
  const retry = new Date(now);
  if (now.getMinutes() < 15) {
    retry.setMinutes(15, 0, 0);
  } else {
    retry.setHours(retry.getHours() + 1, 15, 0, 0);
  }
  return retry;
}

/**
 * Remove the parts of a reasoning text that just restate the user's prompt.
 *
 * Models frequently quote the prompt back ("What is 2+2?: - DEBUG_LEVEL=1 …")
 * before answering. Repeating it in the card duplicates information the user
 * already sent, so those fragments are dropped.
 */
export function stripRestatedPrompt(text: string, prompt?: string): string {
  if (!text.trim()) return text;
  let out = text;
  // 1) Drop an exact restatement of the prompt.
  const promptText = (prompt ?? "").trim();
  if (promptText.length > 24) {
    // Longest lines of the prompt are the most likely to be quoted back.
    const lines = promptText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 40)
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    for (const line of lines) {
      const idx = out.indexOf(line);
      if (idx === -1) continue;
      // Remove the restatement and the separator that follows it.
      out = out.slice(0, idx) + out.slice(idx + line.length);
      out = out.replace(/^[\s:,\-–—]+/, "");
    }
  }
  // 2) Drop trailing "reply to the prompt" markers left by the model.
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out;
}


const PROJECT_EMOJIS = ["🔵", "🟢", "🟡", "🟠", "🔴", "🟣", "🟤", "⚪", "⬛", "🔷", "🔶", "⏹️", "⏹", "⏹", "⏹"];

export function projectEmoji(directory?: string): string {
  if (!directory) return "📁";
  let hash = 0;
  for (let i = 0; i < directory.length; i++) hash = (hash * 31 + directory.charCodeAt(i)) | 0;
  const idx = Math.abs(hash) % PROJECT_EMOJIS.length;
  return PROJECT_EMOJIS[idx];
}

export function projectLabel(directory?: string): string {
  if (!directory) return "";
  const name = directory.split("/").filter(Boolean).pop() ?? directory;
  return `${projectEmoji(directory)} ${name}`;
}

/**
 * Human-readable session name shared by cards, history exports and transcripts.
 * Prefer an explicit title, then the final directory segment, then `fallback`.
 */
export function sessionDisplayName(
  session: { sessionId?: string; topicTitle?: string; directory?: string } | null | undefined,
  fallback?: string,
): string {
  const title = (session?.topicTitle ?? "").trim();
  if (title) return title;
  const directory = session?.directory?.split("/").filter(Boolean).pop();
  if (directory) return directory;
  // An explicit empty fallback means "no local name": the caller decides
  // (e.g. the session picker asks OpenCode before showing an id).
  return fallback ?? session?.sessionId ?? "sesión";
}

/**
 * Project directory of a session: the session's own, else the configured
 * default. `undefined` when neither names one, so the caller can let OpenCode
 * pick its own working directory (or render a placeholder).
 */
export function sessionDirectoryOrNull(
  session?: { directory?: string } | null,
  config?: { OPENCODE_DIRECTORY?: string },
): string | undefined {
  return session?.directory ?? config?.OPENCODE_DIRECTORY;
}

/**
 * Working directory for file/VCS/MCP commands: `sessionDirectoryOrNull`, else
 * the process cwd, always as an absolute path. Single source of truth for the
 * `session → config → cwd` rule.
 */
export function sessionDirectory(
  session?: { directory?: string } | null,
  config?: { OPENCODE_DIRECTORY?: string },
): string {
  return resolve(sessionDirectoryOrNull(session, config) ?? process.cwd());
}

export function sessionHeader(session?: { sessionId?: string; topicTitle?: string; directory?: string; model?: { id?: string; providerID?: string; variant?: string }; parentId?: string } | null, fallbackId?: string, showName = true, icon = "📌"): string {
  const sid = (session?.sessionId ?? fallbackId ?? "").trim();
  if (!sid) return "";
  const short = `ID: ${shortSessionId(sid)}`;
  // One compact line: <icon> name · id · provider/model. Telegram rich HTML
  // collapses bare "\n", so keep the whole header on a single line.
  if (!session || !showName) return `${icon} <code>${esc(short)}</code><br/><br/>`;
  const name = sessionDisplayName(session, sid.slice(0, 16));
  const parts = [`${icon} <b>${esc(name)}</b> · <code>${esc(short)}</code>`];
  if (session?.model?.id) {
    parts.push(`<code>${esc(session.model.providerID ?? "")}/${esc(session.model.id)}</code>${session.model.variant ? ` (${esc(session.model.variant)})` : ""}`);
  }
  if (session?.parentId) parts.push(`🔀 <code>ID: ${esc(shortSessionId(session.parentId))}</code>`);
  return parts.join(" · ") + "<br/><br/>";
}

/** Icon for the card header, driven by the configured display mode. */
export function modeIcon(unified: boolean): string {
  return unified ? "🧩" : "🖥";
}

/**
 * Drop the model's internal monologue from anything shown in a card.
 * OpenCode streams reasoning like "The user says…", "I should…", "Let me…":
 * it is reasoning ABOUT the task, not useful context for the reader.
 */
const AGENT_MONOLOGUE = /^(the user (says|asked|wants|is)|i (should|need|will|must|think|do|have)\b|let me\b|we (are|need|should)\b|now let me\b)/i;

export function stripAgentMonologue(text: string): string {
  const out = text.split("\n").filter((line) => !AGENT_MONOLOGUE.test(line.trim())).join("\n");
  return out.trim() ? out : "";
}

export function isAgentMonologue(text: string): boolean {
  return AGENT_MONOLOGUE.test(text.trim());
}

/** Readable preview of an `execute` tool input ({ code: "..." }). */
export function executeCodeSummary(input: string, max = 140): string {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    if (typeof parsed?.code === "string") {
      const first = parsed.code.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      return first ? truncate(first, max) : "";
    }
  } catch { /* not JSON */ }
  return "";
}

export function toolIcon(name: string): string {
  const n = (name || "").toLowerCase();
  if (n.includes("read")) return "📖";
  if (n.includes("webfetch") || n.includes("fetch") || n.includes("http")) return "🌐";
  if (n.includes("grep") || n.includes("search") || n.includes("find")) return "🔍";
  if (n.includes("edit") || n.includes("write") || n.includes("patch")) return "✏️";
  if (n.includes("shell") || n.includes("bash") || n === "sh") return "🖥";
  if (n.includes("ls") || n.includes("list")) return "📂";
  if (n.includes("zip") || n.includes("archive")) return "📦";
  if (n.includes("diff")) return "🧾";
  if (n.includes("context")) return "🧠";
  if (n.includes("compact")) return "📦";
  if (n.includes("fork") || n.includes("session")) return "🔀";
  if (n.includes("model")) return "🤖";
  if (n.includes("form")) return "📋";
  if (n.includes("mcp")) return "🔌";
  return "🔧";
}

export function colorDiff(diff: string): string {
  return diff
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) {
        return `<b>${esc(line)}</b>`;
      }
      if (line.startsWith("+")) {
        return `<b>${esc(line)}</b>`;
      }
      if (line.startsWith("-")) {
        return `<s>${esc(line)}</s>`;
      }
      if (line.startsWith("@@")) {
        return `<i>${esc(line)}</i>`;
      }
      if (line.startsWith("diff ") || line.startsWith("index ")) {
        return `<b>${esc(line)}</b>`;
      }
      return esc(line);
    })
    .join("\n");
}

export function markdownToHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inCodeBlock = false;
  let codeBuf: string[] = [];
  let codeLang = "";
  let inTable = false;
  let tableBuf: string[] = [];
  let inList = false;
  let listType = "ul";
  let paraBuf: string[] = [];

  const flushPara = () => {
    if (!paraBuf.length) return;
    // Telegram rich messages collapse bare newlines: wrap paragraphs in <p>
    // and join soft line breaks with <br/> so the answer keeps its layout.
    out.push(`<p>${paraBuf.join("<br/>")}</p>`);
    paraBuf = [];
  };
  const flushList = () => {
    if (!inList) return;
    out.push(listType === "ol" ? "</ol>" : "</ul>");
    inList = false;
  };
  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf.filter((l) => !/^\s*[|\-: ]+\s*$/.test(l) || /[A-Za-z0-9]/.test(l));
    // remove pure separator rows
    const dataRows = rows.filter((l) => /[A-Za-z0-9]/.test(l));
    if (!dataRows.length) { tableBuf = []; inTable = false; return; }
    const parsed = dataRows.map((l) => l.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()));
    const header = parsed[0];
    const body = parsed.slice(1);
    const ths = header.map((c) => `<th>${inline(c)}</th>`).join("");
    const trs = body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("");
    out.push(`<table><tr>${ths}</tr>${trs}</table>`);
    tableBuf = [];
    inTable = false;
  };
  const flushCode = () => {
    if (!codeBuf.length) return;
    const lang = codeLang ? ` language="${esc(codeLang)}"` : "";
    out.push(`<pre><code${lang}>${esc(codeBuf.join("\n"))}</code></pre>`);
    codeBuf = [];
    inCodeBlock = false;
    codeLang = "";
  };

  const inline = (s: string): string => {
    s = esc(s);
    s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, (_, c) => `<b>${c}</b>`);
    s = s.replace(/__([^_]+)__/g, (_, c) => `<b>${c}</b>`);
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, (_, pre, c) => `${pre}<i>${c}</i>`);
    s = s.replace(/(^|[\s(])_([^_\n]+)_/g, (_, pre, c) => `${pre}<i>${c}</i>`);
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, u) => {
      const url = String(u).trim();
      if (!/^(https?:|mailto:|tg:)/i.test(url)) return `${t}`;
      return `<a href="${url.replace(/"/g, "&quot;")}">${t}</a>`;
    });
    return s;
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      flushPara(); flushList(); flushTable();
      if (inCodeBlock) flushCode();
      else {
        inCodeBlock = true;
        codeLang = line.trim().slice(3).trim();
      }
      continue;
    }
    if (inCodeBlock) {
      codeBuf.push(line);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara(); flushList();
      if (!inTable) inTable = true;
      tableBuf.push(line);
      continue;
    } else if (inTable) {
      flushTable();
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushPara(); flushList();
      continue;
    }
    const h = trimmed.match(/^(#{1,6})\s+(.+)/);
    if (h) {
      flushPara(); flushList();
      const size = h[1].length;
      out.push(`<h${size}>${inline(h[2])}</h${size}>`);
      continue;
    }
    if (/^[-*_]{3,}\s*$/.test(trimmed)) {
      flushPara(); flushList();
      out.push("<hr/>");
      continue;
    }
    const bullet = trimmed.match(/^[-*+]\s+(.+)/);
    if (bullet) {
      flushPara();
      if (!inList) { out.push("<ul>"); inList = true; listType = "ul"; }
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    const num = trimmed.match(/^\d+\.\s+(.+)/);
    if (num) {
      flushPara();
      if (!inList) { out.push("<ol>"); inList = true; listType = "ol"; }
      out.push(`<li>${inline(num[1])}</li>`);
      continue;
    }
    const bq = trimmed.match(/^>\s*(.*)/);
    if (bq) {
      flushPara(); flushList();
      out.push(`<blockquote>${inline(bq[1])}</blockquote>`);
      continue;
    }
    flushList();
    paraBuf.push(inline(line));
  }
  flushPara();
  if (inCodeBlock) flushCode();
  if (inTable) flushTable();
  flushList();
  return out.join("\n");
}
