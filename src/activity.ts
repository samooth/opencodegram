/**
 * Per-turn activity summary for the session card, inspired by OpenCode 2.3.0's
 * compact transcript (`−3 thoughts, 3 reads, 1 tool`). Counters and a bounded
 * list of entries are kept in memory per turn. Timeline layouts (minimal,
 * balanced) collapse and expand through link-style Telegram buttons with
 * callbacks, like the grouped layout: nested `<blockquote expandable>` does
 * not work in Telegram.
 */
import { isBusCallText, isBusToolName } from "./busplugin.js";
import { esc, executeCodeSummary, isFormTool, stripAgentMonologue, truncate } from "./util.js";
import { describeToolInput } from "./editutil.js";
import { activeStylePreset, type CardVerbosity, type ChatSettings } from "./settings.js";

/** How the activity section is laid out on the card. */
export type ActivityMode = "minimal" | "balanced" | "terminal" | "grouped";

/**
 * Resolve the activity layout from the chat settings. A preset that matches
 * exactly wins; a customized profile keeps the layout family of its last
 * selected preset, and unknown/legacy profiles fall back to the grouped view.
 */
export function activityModeFor(settings: Partial<ChatSettings>): ActivityMode {
  const matched = activeStylePreset(settings as ChatSettings);
  const preset = matched ?? settings.cardPreset;
  if (preset === "minimal") return "minimal";
  if (preset === "balanced") return "balanced";
  if (preset === "terminal") return "terminal";
  return "grouped";
}

export type ActivityKind = "thought" | "read" | "search" | "edit" | "shell" | "tool";

export type ActivityEntry = {
  id: number;
  kind: ActivityKind;
  label: string;
  detail: string;
  at: number;
  durationMs?: number;
  ok?: boolean;
  open: boolean;
  toolId?: string;
  /** Original tool name, needed to recognize forms after labelFor(). */
  toolName?: string;
};

export type TurnActivity = {
  thoughts: number;
  reads: number;
  searches: number;
  edits: number;
  shells: number;
  tools: number;
  entries: ActivityEntry[];
  nextId: number;
  openThoughtId?: number;
  /** Per-thought open/closed overrides for timeline modes (default follows activityExpanded). */
  thoughtExpanded: Map<number, boolean>;
};

const MAX_ENTRIES = 40;

export function createTurnActivity(): TurnActivity {
  return { thoughts: 0, reads: 0, searches: 0, edits: 0, shells: 0, tools: 0, entries: [], nextId: 1, thoughtExpanded: new Map() };
}

/** Classify a tool name into a compact counter bucket. */
export function toolCategory(name: string): ActivityKind {
  const n = (name || "").toLowerCase();
  if (n.includes("read") || n.includes("webfetch") || n.includes("fetch") || n === "cat") return "read";
  if (n.includes("grep") || n.includes("glob") || n.includes("search") || n.includes("find")) return "search";
  if (n.includes("edit") || n.includes("write") || n.includes("patch")) return "edit";
  if (n.includes("shell") || n.includes("bash") || n === "sh") return "shell";
  return "tool";
}

function isSubagentTool(name: string): boolean {
  const n = (name || "").toLowerCase();
  return n.includes("subagent") || n === "task" || n === "agent";
}

function labelFor(name: string, kind: ActivityKind): string {
  switch (kind) {
    case "thought": return "Pensamiento";
    case "read": return "Lectura";
    case "search": return name ? name.charAt(0).toUpperCase() + name.slice(1) : "Búsqueda";
    case "edit": return "Edición";
    case "shell": return "Shell";
    default: return isFormTool(name) ? "Formulario" : isSubagentTool(name) ? "Subagente" : (name || "Herramienta");
  }
}

function trim(a: TurnActivity): void {
  // Thoughts are what the user reads back later: evict the oldest tools first
  // and only drop thoughts when everything else is gone.
  let excess = a.entries.length - MAX_ENTRIES;
  for (let i = 0; i < a.entries.length && excess > 0;) {
    if (a.entries[i].kind === "thought") { i++; continue; }
    a.entries.splice(i, 1);
    excess--;
  }
  if (a.entries.length > MAX_ENTRIES) a.entries.splice(0, a.entries.length - MAX_ENTRIES);
}

function push(a: TurnActivity, entry: Omit<ActivityEntry, "id">): number {
  const id = a.nextId++;
  a.entries.push({ ...entry, id });
  trim(a);
  return id;
}

export function recordThought(a: TurnActivity, detail: string, opts: { at?: number } = {}): number {
  const at = opts.at ?? Date.now();
  const id = push(a, { kind: "thought", label: "Pensamiento", detail, at, open: true });
  a.thoughts += 1;
  a.openThoughtId = id;
  return id;
}

export function recordThoughtDelta(a: TurnActivity, delta: string, opts: { at?: number } = {}): void {
  const at = opts.at ?? Date.now();
  let entry = a.openThoughtId === undefined ? undefined : a.entries.find((e) => e.id === a.openThoughtId);
  if (!entry) {
    recordThought(a, "", { at });
    entry = a.entries.find((e) => e.id === a.openThoughtId);
  }
  if (!entry) return;
  entry.detail += delta;
  entry.durationMs = Math.max(0, at - entry.at);
}

/** Close only thought entries, leaving running tools untouched. */
export function closeThoughts(a: TurnActivity, at = Date.now()): void {
  for (const e of a.entries) {
    if (e.kind !== "thought" || !e.open) continue;
    e.open = false;
    e.durationMs = Math.max(0, at - e.at);
  }
  a.openThoughtId = undefined;
}

/** Close every in-progress entry so finished cards show stable durations. */
export function closeOpen(a: TurnActivity, at = Date.now()): void {
  for (const e of a.entries) {
    if (!e.open) continue;
    e.open = false;
    e.durationMs = Math.max(0, at - e.at);
  }
  a.openThoughtId = undefined;
}

export function recordTool(a: TurnActivity, name: string, input: string, opts: { toolId?: string; at?: number } = {}): number {
  const at = opts.at ?? Date.now();
  const kind = toolCategory(name);
  switch (kind) {
    case "read": a.reads += 1; break;
    case "search": a.searches += 1; break;
    case "edit": a.edits += 1; break;
    case "shell": a.shells += 1; break;
    default: a.tools += 1; break;
  }
  return push(a, {
    kind,
    label: labelFor(name, kind),
    detail: isFormTool(name) || isSubagentTool(name) ? input : toolDetail(kind, input),
    at,
    open: true,
    toolId: opts.toolId,
    toolName: name,
  });
}

/** Pull the actual command out of a shell tool's JSON/array input. */
function shellCommand(input: string): string {
  const trimmed = (input || "").trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const key of ["command", "cmd"]) {
        if (typeof obj[key] === "string") return obj[key] as string;
      }
    }
    if (Array.isArray(parsed) && parsed.length && typeof parsed[0] === "string") return parsed.join(" ");
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return trimmed;
}

/** Turn a tool's raw input into a short human-readable detail. */
function toolDetail(kind: ActivityKind, input: string): string {
  if (kind === "shell") return shellCommand(input);
  if (kind === "read" || kind === "edit" || kind === "search") {
    const target = describeToolInput(input);
    if (kind === "search") return target.hint || target.file || input;
    return target.file ? (target.hint ? `${target.file}:${target.hint}` : target.file) : input;
  }
  const code = executeCodeSummary(input);
  return code || input;
}

type FormQuestion = { header?: unknown; question?: unknown; options?: unknown };

function parseFormQuestions(input: string): FormQuestion[] | undefined {
  try {
    const parsed = JSON.parse(input) as { questions?: unknown };
    if (Array.isArray(parsed?.questions)) return parsed.questions as FormQuestion[];
  } catch {
    // Not JSON — fall through to the generic tool detail.
  }
  return undefined;
}

/** Readable HTML for a spawned subagent instead of its raw JSON input. */
function subagentDetailHtml(input: string, cap: number): string {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    const agent = String(parsed.agent ?? parsed.agent_type ?? "").trim();
    const description = String(parsed.description ?? "").trim();
    const prompt = String(parsed.prompt ?? "").trim().replace(/\s+/g, " ");
    return [
      `<p>${description ? `<b>${esc(truncate(description, 120))}</b>` : "<b>Subagente</b>"}${agent ? ` · <code>${esc(truncate(agent, 40))}</code>` : ""}</p>`,
      prompt ? `<p><i>${esc(truncate(prompt, Math.max(cap, 160)))}</i></p>` : "",
    ].filter(Boolean).join("");
  } catch {
    return "";
  }
}

/** Rich HTML for the form question and its options (already escaped inside). */
function formDetailHtml(input: string, cap: number): string {
  const qs = parseFormQuestions(input);
  if (!qs?.length) return "";
  const lines: string[] = [];
  for (const q of qs.slice(0, 3)) {
    const header = String(q.header ?? "").trim();
    const text = String(q.question ?? "").trim();
    lines.push(`<p>${header ? `<b>${esc(truncate(header, 60))}</b> · ` : ""}<i>${esc(truncate(text, Math.max(cap, 160)))}</i></p>`);
    const options = Array.isArray(q.options) ? q.options : [];
    for (const o of options.slice(0, 5)) {
      const opt = o as { label?: unknown; description?: unknown };
      const label = String(opt?.label ?? "").trim();
      if (!label) continue;
      const desc = String(opt?.description ?? "").trim();
      lines.push(`<p>• ${esc(truncate(label, Math.max(cap, 140)))}${desc ? ` — ${esc(truncate(desc, 70))}` : ""}</p>`);
    }
  }
  return lines.join("");
}

/** Replace the placeholder detail with the real input from session.tool.called. */
export function updateToolDetail(a: TurnActivity, toolId: string, detail: string): void {
  const entry = [...a.entries].reverse().find((e) => e.toolId === toolId);
  if (entry) entry.detail = toolDetail(entry.kind, detail);
}

export function finishTool(a: TurnActivity, toolId: string, ok: boolean, opts: { at?: number } = {}): void {
  const at = opts.at ?? Date.now();
  const entry = [...a.entries].reverse().find((e) => e.toolId === toolId);
  if (!entry) return;
  entry.open = false;
  entry.ok = ok;
  entry.durationMs = Math.max(0, at - entry.at);
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const ICONS: Record<ActivityKind, string> = {
  thought: "💭",
  read: "📖",
  search: "🔍",
  edit: "✏️",
  shell: "🖥",
  tool: "🔧",
};

type ActivityBlock = { head: string; detail: string; expandable?: boolean };

function entryHead(e: ActivityEntry, now: number, showOpen = true): string {
  const status = e.ok === true ? " ✅" : e.ok === false ? " ❌" : e.open && showOpen ? " ⏳" : "";
  const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
  const icon = isFormTool(e.toolName ?? e.label) ? "📋" : ICONS[e.kind];
  return `${icon} <b>${esc(e.label)}</b> · ${duration}${status}`;
}

function detailPara(text: string, detailCap: number): string {
  const clean = stripAgentMonologue(text.trim());
  if (!clean || detailCap <= 0) return "";
  return `<p><i>${esc(truncate(clean, detailCap))}</i></p>`;
}

type TimelineNode = { entry: ActivityEntry; children: ActivityEntry[] };

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Compact `+ n thoughts · n commands · n reads...` stats line. */
export function activitySummaryText(a: TurnActivity | undefined): string {
  if (!a) return "";
  const parts: string[] = [];
  if (a.thoughts) parts.push(plural(a.thoughts, "pensamiento", "pensamientos"));
  if (a.shells) parts.push(plural(a.shells, "comando", "comandos"));
  if (a.reads) parts.push(plural(a.reads, "lectura", "lecturas"));
  if (a.searches) parts.push(plural(a.searches, "búsqueda", "búsquedas"));
  if (a.edits) parts.push(plural(a.edits, "edición", "ediciones"));
  if (a.tools) parts.push(plural(a.tools, "herramienta", "herramientas"));
  return parts.length ? `+ ${parts.join(" · ")}` : "";
}

function isTimelineEntry(e: ActivityEntry): boolean {
  if (e.kind === "thought" && !e.detail.trim()) return false;
  if (e.label === "skill") return false;
  if (isBusCallText(e.detail) || isBusToolName(e.label)) return false;
  return true;
}

/**
 * Group tool calls under the thought that preceded them while preserving the
 * chronological order of the timeline.
 */
function buildTimeline(a: TurnActivity): TimelineNode[] {
  const nodes: TimelineNode[] = [];
  let current: TimelineNode | undefined;
  for (const e of a.entries) {
    if (!isTimelineEntry(e)) continue;
    if (e.kind === "thought") {
      current = { entry: e, children: [] };
      nodes.push(current);
      continue;
    }
    if (current) current.children.push(e);
    else nodes.push({ entry: e, children: [] });
  }
  return nodes;
}

function timelineStatus(e: ActivityEntry, showOpen: boolean): string {
  if (e.ok === true) return " ✅";
  if (e.ok === false) return " ❌";
  if (e.open && showOpen) return " ⏳";
  return "";
}

function timelineThoughtHtml(e: ActivityEntry, now: number, open: boolean, sessionId: string): string {
  const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
  const text = stripAgentMonologue(e.detail.trim());
  const status = timelineStatus(e, true);
  const arrow = open ? "▾" : "▸";
  const label = `${open ? "" : "+ "}💭 Pensamiento · ${duration}${status} ${arrow}`;
  const row = `<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:thought:${esc(sessionId)}:${e.id}">${esc(label)}</tg-button></tg-button-row>`;
  const body = open && text ? `<blockquote><p><i>${esc(text)}</i></p></blockquote>` : "";
  return row + body;
}

function timelineToolHtml(e: ActivityEntry, now: number): string {
  const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
  const status = timelineStatus(e, true);
  const detail = truncate(e.detail.trim() || e.label, 160);
  if (isSubagentTool(e.toolName ?? e.label)) {
    const body = subagentDetailHtml(e.detail, 120) || `<p><i>${esc(detail)}</i></p>`;
    return `<blockquote><p><b>🤖 Subagente</b> · ${duration}${status}</p>${body}</blockquote>`;
  }
  if (isFormTool(e.toolName ?? e.label)) {
    const form = formDetailHtml(e.detail, 120);
    return `<blockquote><p><b>📋 Formulario</b> · ${duration}${status}</p>${form || `<p><i>${esc(detail)}</i></p>`}</blockquote>`;
  }
  if (e.kind === "shell") {
    return `<p><code>$ ${esc(detail)}</code> · ${duration}${status}</p>`;
  }
  if (e.kind === "read") {
    return `<p>📖 <b>Lectura</b> · <code>${esc(detail)}</code> · ${duration}${status}</p>`;
  }
  if (e.kind === "search") {
    return `<p>🔍 <b>Búsqueda</b> · <code>${esc(detail)}</code> · ${duration}${status}</p>`;
  }
  if (e.kind === "edit") {
    return `<p>✏️ <b>Edición</b> · <code>${esc(detail)}</code> · ${duration}${status}</p>`;
  }
  const icon = isFormTool(e.toolName ?? e.label) ? "📋" : (ICONS[e.kind] ?? ICONS.tool);
  return `<p>${icon} <b>${esc(e.label)}</b> · ${esc(detail)} · ${duration}${status}</p>`;
}

function timelineBodyHtml(a: TurnActivity, now: number, sessionId: string, defaultOpen: boolean, hideShells = false): string {
  const out: string[] = [];
  for (const node of buildTimeline(a)) {
    const e = node.entry;
    if (e.kind === "thought") {
      const open = a.thoughtExpanded?.get(e.id) ?? defaultOpen;
      out.push(timelineThoughtHtml(e, now, open, sessionId));
    } else if (!(hideShells && e.kind === "shell")) {
      out.push(timelineToolHtml(e, now));
    }
    for (const child of node.children) {
      if (hideShells && child.kind === "shell") continue;
      out.push(timelineToolHtml(child, now));
    }
  }
  return out.join("");
}

function renderMinimalActivity(a: TurnActivity, now: number, expanded: boolean, sessionId: string, hideShells: boolean): string {
  const summary = activitySummaryText(a);
  if (!summary) return "";
  const arrow = expanded ? "▾" : "▸";
  const row = `<tg-button-row align="left"><tg-button type="callback_data" style="link" data="activity:${esc(sessionId)}">${esc(summary)} ${arrow}</tg-button></tg-button-row>`;
  if (!expanded) return row;
  return row + timelineBodyHtml(a, now, sessionId, true, hideShells);
}

function renderBalancedActivity(a: TurnActivity, now: number, expanded: boolean, sessionId: string, hideShells: boolean): string {
  const summary = activitySummaryText(a);
  if (!summary) return "";
  return `<p><b>${esc(summary)}</b></p>${timelineBodyHtml(a, now, sessionId, expanded, hideShells)}`;
}

/** Strip ANSI color/control sequences from tool output for plain terminal logs. */
function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-_]/g, "");
}

function terminalEntryLine(e: ActivityEntry, now: number): string {
  const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
  const marker = e.ok === false ? " [failed]" : e.open ? " [running]" : "";
  const detail = stripAnsi(e.detail.trim() || e.label);
  if (e.kind === "shell") return `command $ ${detail} · ${duration}${marker}`;
  if (e.kind === "read") return `read ${detail} · ${duration}${marker}`;
  if (e.kind === "search") return `search ${detail} · ${duration}${marker}`;
  if (e.kind === "edit") return `edit ${detail} · ${duration}${marker}`;
  return `tool ${e.label}${e.detail.trim() ? ` · ${detail}` : ""} · ${duration}${marker}`;
}

function renderTerminalActivity(a: TurnActivity, now: number, hideShells = false): string {
  const summary = activitySummaryText(a);
  if (!summary) return "";
  const lines = ["actividad"];
  let seq = 0;
  const num = () => String(++seq).padStart(2, "0");
  for (const node of buildTimeline(a)) {
    const e = node.entry;
    if (e.kind === "thought") {
      const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
      lines.push(`  ${num()} thought · ${duration}`);
      for (const line of stripAnsi(stripAgentMonologue(e.detail.trim())).split("\n")) lines.push(`    ${line}`);
      for (const child of node.children) {
        if (hideShells && child.kind === "shell") continue;
        const [first = "", ...rest] = terminalEntryLine(child, now).split("\n");
        lines.push(`    ${num()} ${first}`);
        for (const line of rest) lines.push(`       ${line}`);
      }
    } else {
      if (hideShells && e.kind === "shell") continue;
      lines.push(`  ${num()} ${terminalEntryLine(e, now)}`);
    }
  }
  return `<p><b>${esc(summary)}</b></p><blockquote><pre>${esc(lines.join("\n"))}</pre></blockquote>`;
}

/** Render the activity section using the requested card layout mode. */
export function renderActivity(a: TurnActivity | undefined, verbosity: CardVerbosity, _finished: boolean, now = Date.now(), expanded = false, hideShells = false, mode: ActivityMode = "grouped", sessionId = ""): string {
  if (!a) return "";
  if (mode === "terminal") return renderTerminalActivity(a, now, hideShells);
  if (mode === "minimal") return renderMinimalActivity(a, now, expanded, sessionId, hideShells);
  if (mode === "balanced") return renderBalancedActivity(a, now, expanded, sessionId, hideShells);
  // The counters live in the single final stats line of the card, never as
  // a loose summary row under the thought blocks.
  const detailCap = verbosity === "low" ? 0 : verbosity === "high" ? 360 : 90;
  // Collapsed stays compact (a handful of rows); the toggle reveals the rest.
  const maxEntries = expanded
    ? (verbosity === "low" ? 8 : verbosity === "high" ? MAX_ENTRIES : 12)
    : (verbosity === "low" ? 3 : verbosity === "high" ? 6 : 5);
  const visible = a.entries.slice(-maxEntries);
  const blocks: ActivityBlock[] = [];

  // Every thought of the turn goes into ONE native collapsible blockquote, so
  // the user taps to read them instead of scrolling a wall of text.
  // A thought with no text renders as a bare header with a duration: noise.
  const thoughts = visible.filter((e) => e.kind === "thought" && e.detail.trim());
  if (thoughts.length) {
    const thoughtStatus = (t: ActivityEntry) => expanded
      ? (t.ok === true ? " ✅" : t.ok === false ? " ❌" : t.open ? " ⏳" : "")
      : "";
    const lines = thoughts.map((t) => `<p>💭 <b>${esc(t.label)}</b> · ${fmtDuration(t.durationMs ?? Math.max(0, now - t.at))}${thoughtStatus(t)}</p>${detailPara(t.detail, detailCap)}`);
    const thoughtBudget = expanded ? 1800 : 1400;
    let kept = lines;
    while (kept.length > 1 && kept.join("").length > thoughtBudget) kept = kept.slice(1);
    const detail = (kept.length !== lines.length ? "<p><i>Más entradas anteriores</i></p>" : "") + kept.join("");
    blocks.push({ head: `💭 Pensamientos (${thoughts.length})`, detail, expandable: true });
  }

  // Spawned subagents get one readable block instead of a wall of raw JSON.
  const subagents = visible.filter((e) => isSubagentTool(e.toolName ?? e.label));
  if (subagents.length) {
    const lines = subagents.map((e) => {
      const status = e.ok === true ? " ✅" : e.ok === false ? " ❌" : e.open ? " ⏳" : "";
      const duration = fmtDuration(e.durationMs ?? Math.max(0, now - e.at));
      return `<p><b>Subagente</b> · ${duration}${status}</p>${subagentDetailHtml(e.detail, detailCap) || detailPara(e.detail, detailCap)}`;
    });
    blocks.push({ head: `🤖 Subagentes (${subagents.length})`, detail: lines.join(""), expandable: true });
  }

  // Every shell call of the turn goes into ONE terminal-like block, no matter
  // where it happened, so the card reads like a session transcript.
  const shells = visible.filter((e) => e.kind === "shell");

  let i = 0;
  while (i < visible.length) {
    const e = visible[i];
    if (e.kind === "shell" || e.kind === "thought" || e.kind === "edit" || isSubagentTool(e.toolName ?? e.label) || e.label === "skill" || isBusCallText(e.detail) || isBusToolName(e.label)) { i++; continue; }
    if (e.kind === "read" || e.kind === "search") { i++; continue; }
    if (isFormTool(e.toolName ?? e.label)) {
      // Forms arrive as a JSON `questions` array: render the question and its
      // options instead of dumping the raw payload into the card.
      const form = formDetailHtml(e.detail, detailCap);
      blocks.push({ head: entryHead(e, now, expanded), detail: form || detailPara(e.detail, detailCap) });
      i++;
      continue;
    }
    blocks.push({ head: entryHead(e, now, expanded), detail: detailPara(e.detail, detailCap) });
    i++;
  }
  if (shells.length && !hideShells) {
    const last = shells[shells.length - 1];
    const status = last.ok === true ? " ✅" : last.ok === false ? " ❌" : expanded && shells.some((x) => x.open) ? " ⏳" : "";
    const duration = fmtDuration(last.durationMs ?? Math.max(0, now - last.at));
    const commands = shells
      .map((r) => `<p><code>$ ${esc(truncate(r.detail.trim() || r.label, detailCap || 80))}</code></p>`)
      .join("");
    blocks.push({ head: `${ICONS.shell} Shell (${shells.length}) · ${duration}${status}`, detail: commands });
  }

  // One expandable block per row gives a native +/- affordance for each thought,
  // edit and tool — the OpenCode 2.3.0 transcript behavior. The global toggle
  // switches every row at once for clients without native expandables.
  // Collapsed shows headers only: the global toggle reveals details inline, so
  // pressing it always produces a visible change even on clients that ignore
  // Telegram's native expandable blockquote.
  // expandable blocks (thoughts) are ALWAYS native collapsibles. Non-expandable
  // blocks (shell, reads, edits, tools) become native collapsibles too when
  // collapsed, so the user can tap to read their detail without pressing the
  // global "▾ Detalles" toggle.
  const renderBlock = (b: ActivityBlock): string =>
    b.expandable
      ? expanded
        // Expanded (detailed mode): plain quote, so the text is visible
        // without the client's collapsed preview.
        ? `<blockquote>${b.head}${b.detail}</blockquote>`
        : `<blockquote expandable>${b.head}${b.detail}</blockquote>`
      : expanded
        ? `<blockquote>${b.head}${b.detail}</blockquote>`
        : b.detail
          ? `<blockquote expandable>${b.head}${b.detail}</blockquote>`
          : `<blockquote>${b.head}</blockquote>`;
  const renderBody = (bs: ActivityBlock[]) => bs.map(renderBlock).join("\n");
  // Detailed mode gets more room, and the thoughts block is the last thing
  // trimmed: it used to disappear first as soon as a turn had many tools.
  const budget = expanded ? (verbosity === "high" ? 3000 : 1800) : 1400;
  let kept = blocks;
  while (kept.length > 1 && renderBody(kept).length > budget) {
    const dropAt = kept.findIndex((b) => !b.head.startsWith("💭"));
    kept = dropAt >= 0 ? kept.filter((_, k) => k !== dropAt) : kept.slice(1);
  }
  if (kept.length !== blocks.length) kept = [{ head: "<i>Más entradas anteriores</i>", detail: "" }, ...kept];

  return renderBody(kept);
}
