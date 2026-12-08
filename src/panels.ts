import { RICH_MESSAGE_LIMIT } from "./constants.js";
import { busPluginInstalled, isBusToolName } from "./busplugin.js";
import { t } from "./i18n.js";
import { dtrace } from "./debuglog.js";
type SessionRow = { id?: string; title?: string; model?: { providerID?: string; id?: string }; location?: { directory?: string }; directory?: string };
type CommandRow = { name?: string; description?: string };
type ModelRow = { id?: string; modelID?: string; name?: string; providerID?: string; provider?: string; variants?: Array<{ id?: string } | string>; capabilities?: { input?: string[] } };

import os from "node:os";
import { statfs } from "node:fs/promises";
import type { Config } from "./config.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { TelegramClient } from "./telegram.js";
import type { ChatSession } from "./types.js";
import type { MetricsStore } from "./metrics.js";
import { clampText, esc, projectLabel, sessionDirectoryOrNull, sessionHeader, shortSessionId, threadOpts } from "./util.js";
import { formatBytes } from "./files/index.js";
import { BOT_COMMANDS } from "./botcommands.js";
import { isDangerousCommand } from "./dangerous.js";
import type { InlineKeyboard, InlineButton } from "./apitypes.js";
import { readGpuInfo } from "./resources.js";
import { describeThrottles, throttleTotals } from "./ratethrottle.js";

export type PanelsDeps = {
  tg: TelegramClient;
  oc: OpenCodeBridge;
  config: Config;
  getActiveSession: (chatId: number, threadId?: number) => ChatSession | undefined;
  getActiveSessions?: (chatId: number, threadId?: number) => ChatSession[];
  restoreActiveSession?: (chatId: number, threadId?: number) => Promise<ChatSession | undefined>;
  findSessionById?: (sessionId: string) => ChatSession | undefined;
  getLastCot?: (sessionId: string) => string | undefined;
  modelListByChat: Map<string, Array<{ id: string; providerID: string; variant?: string; name?: string; variants?: Array<{ id?: string }> }>>;
  routeKey: (chatId: number, threadId?: number) => string;
  chatBySession?: Map<string, number>;
  deliveryBySession?: Map<string, { chatId: number; threadId?: number }>;
  getSessionStatus?: (sessionId: string) => string | undefined;
  metrics: MetricsStore;
  rememberMessageSession?: (chatId: number, messageId: number, sessionId: string) => void;
};

export type Panels = ReturnType<typeof createPanels>;

export function createPanels({ tg, oc, config, getActiveSession, getActiveSessions, restoreActiveSession, findSessionById, modelListByChat, routeKey, chatBySession, deliveryBySession, getSessionStatus, metrics, rememberMessageSession }: PanelsDeps) {
  /** CPU/load/memory/GPU indicators shared by status, panel and ops cards. */
  const hostInfo = () => {
    const cpuCount = os.cpus().length;
    const load = os.loadavg().map((x) => x.toFixed(2)).join(" ");
    const totalMem = (os.totalmem() / 1024 / 1024 / 1024).toFixed(1);
    const freeMem = (os.freemem() / 1024 / 1024 / 1024).toFixed(1);
    let gpu = "";
    const gpuInfo = readGpuInfo();
    if (gpuInfo) gpu = `${esc(gpuInfo.name)}<br>VRAM: ${gpuInfo.usedMB} MiB/${gpuInfo.totalMB} MiB<br>Load: ${gpuInfo.util}%`;
    return { cpuCount, load, totalMem, freeMem, gpu };
  };
  /** Human-readable bot uptime since process start. */
  const botUptimeText = () => {
    const sec = Math.max(1, Math.round((Date.now() - metrics.startedAt) / 1000));
    return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  };
  /** Model lists depend on the project directory, so the cache is per directory. */
  const modelCache = new Map<string, { time: number; data: ModelRow[] }>();
  const MODEL_CACHE_TTL_MS = 15000;
  const providerListByChat = new Map<string, string[]>();
  const selectedProviderByChat = new Map<string, string | undefined>();
  /** When set, model selection targets this session instead of the route's active session. */
  const modelTargetSessionByScope = new Map<string, string>();
  /**
   * Per-user scope key. In groups several people can browse models in the same
   * topic at once; their pending selections must not overwrite each other.
   */
  const userScope = (chatId: number, threadId: number | undefined, userId?: number) =>
    `${routeKey(chatId, threadId)}#${userId ?? 0}`;

  async function sendOrEditRich(chatId: number, messageId: number | undefined, html: string, opts: Record<string, unknown> = {}, rememberSessionId?: string): Promise<number | undefined> {
    if (messageId) {
      try {
        await tg.editRichMessage(chatId, messageId, html, opts);
        if (rememberSessionId) rememberMessageSession?.(chatId, messageId, rememberSessionId);
        return messageId;
      } catch (err) {
        console.error("[edit]", err);
      }
    }
    const sent = await tg.sendRichMessage(chatId, html, opts).catch((err) => { console.error("[send]", err); return undefined; });
    if (sent?.message_id && rememberSessionId) rememberMessageSession?.(chatId, sent.message_id, rememberSessionId);
    return sent?.message_id;
  }

  async function showDeleteSessions(chatId: number, page = 0, messageId?: number, threadId?: number, filterChatId?: number, onlyRunning?: boolean, _includeArchived?: boolean): Promise<void> {
    const pageSize = 8;
    const res = await oc.client.session.list({ limit: 100, order: "desc", archived: false });
    let list = ((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as SessionRow[];
    if (filterChatId !== undefined && chatBySession) {
      list = list.filter((s: SessionRow) => chatBySession.get(s.id ?? "") === filterChatId);
    }
    if (onlyRunning && getSessionStatus) {
      list = list.filter((s: SessionRow) => getSessionStatus(s.id ?? "") === "busy");
    }
    if (!list.length) {
      await sendOrEditRich(chatId, messageId, "No se encontraron sesiones.", threadOpts(threadId));
      return;
    }
    const total = list.length;
    const start = page * pageSize;
    const slice = list.slice(start, start + pageSize);
    const lines = slice.map((s: SessionRow, i: number) => {
      const title = esc(s.title ?? "(sin título)");
      const directory = esc(projectLabel(s.location?.directory ?? s.directory));
      const dirSuffix = directory ? ` · ${directory}` : "";
      return `<tr><td>${start + i + 1}</td><td><b>${title}</b></td><td><code>${esc(s.id ?? "")}</code></td><td>${dirSuffix}</td></tr>`;
    });
    const table = `<table><tr><th>#</th><th>Title</th><th>ID</th><th>Dir</th></tr>${lines.join("")}</table>`;
    const keyboard: InlineKeyboard = slice.map((s: SessionRow) => {
      const title = (s.title ?? "(sin título)").slice(0, 40);
      const directory = (s.location?.directory ?? s.directory ?? "").split("/").pop() ?? "";
      const dirSuffix = directory ? ` · ${directory}` : "";
      const label = `🗑 ${(title + dirSuffix).slice(0, 58)}`;
      return [{ text: label, callback_data: `del:${s.id}` }];
    });
    const nav: InlineButton[] = [];
    const filterSuffix = filterChatId !== undefined ? ":g" : "";
    if (page > 0) nav.push({ text: "◀ Anterior", callback_data: `delsessions:page:${page - 1}${filterSuffix}` });
    if (start + pageSize < total) nav.push({ text: "Siguiente ▶", callback_data: `delsessions:page:${page + 1}${filterSuffix}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: "📂 Sesiones", callback_data: "panel:sessions" }, { text: "🏠 Panel", callback_data: "panel:home" }]);
    await sendOrEditRich(chatId, messageId, `<b>Borrar sesiones</b> (${start + 1}-${Math.min(start + pageSize, total)} of ${total})\n\n${table}`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    });
  }
  /** Two-level session picker state, keyed by the message being edited. */
  const sessionViews = new Map<string, { folders: string[]; folder?: string; mode: string }>();

  async function showSessions(
    chatId: number,
    page = 0,
    messageId?: number,
    threadId?: number,
    filterChatId?: number,
    onlyRunning?: boolean,
    _opts?: { folderIndex?: number; back?: boolean; userId?: number },
  ): Promise<void> {
    const pageSize = 8;
    // Level 0 shows only folder buttons; level 1 shows the sessions of the
    // chosen folder. Everything lives in the SAME message, and tapping a
    // session connects it right there (use: callback).
    const viewKey = messageId !== undefined ? `${chatId}:${messageId}` : undefined;
    let view = viewKey ? sessionViews.get(viewKey) : undefined;
    if (_opts?.back) view = undefined;
    if (!view) view = { folders: [], mode: filterChatId !== undefined ? "group" : onlyRunning ? "running" : "all" };
    if (viewKey) sessionViews.set(viewKey, view);

    const list = (await oc.listSessionsCached()) as SessionRow[];
    if (!list.length) {
      await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: [[{ text: "➕ Nueva", callback_data: "panel:new" }, { text: "🏠 Panel", callback_data: "panel:home" }]] },
      });
      return;
    }
    // Filter by chat: a session belongs to every chat it was used from, so we
    // look at both the persisted binding and the delivery target.
    const chatsOf = (id: string): number[] => {
      const out = new Set<number>();
      const bound = chatBySession?.get(id);
      if (bound !== undefined) out.add(bound);
      const delivery = deliveryBySession?.get(id);
      if (delivery) out.add(delivery.chatId);
      return [...out];
    };
    let filtered = list;
    if (filterChatId !== undefined) {
      filtered = filtered.filter((s: SessionRow) => chatsOf(String(s.id)).includes(filterChatId));
    }
    if (onlyRunning && getSessionStatus) {
      filtered = filtered.filter((s: SessionRow) => {
        const st = getSessionStatus(String(s.id));
        return st === "busy" || st === "retry";
      });
    }
    if (!filtered.length) {
      await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: [[{ text: "➕ Nueva", callback_data: "panel:new" }, { text: "🏠 Panel", callback_data: "panel:home" }]] },
      });
      return;
    }
    const directoryOf = (s: SessionRow): string => s.location?.directory ?? s.directory ?? "";
    const folderOf = (s: SessionRow): string => directoryOf(s).split("/").filter(Boolean).pop() ?? "(sin carpeta)";
    // Most recently updated sessions first: when switching between sessions
    // the one you just used should be at the top, not buried by folder/alpha.
    const updatedOf = (x: SessionRow): number => {
      const t = (x as { time?: { updated?: number } }).time?.updated;
      return typeof t === "number" && Number.isFinite(t) ? t : 0;
    };
    // In a group, `/sessions here` must surface the tabs already living in this
    // topic before sessions borrowed from another topic of the same chat.
    const routeActive = new Set((getActiveSessions?.(chatId, threadId) ?? []).map((s) => s.sessionId));
    const hereFirst = (x: SessionRow): number => (x.id && routeActive.has(String(x.id)) ? 0 : 1);
    filtered = [...filtered].sort((a, b) => hereFirst(a) - hereFirst(b) || updatedOf(b) - updatedOf(a) || folderOf(a).localeCompare(folderOf(b)) || (a.title ?? "").localeCompare(b.title ?? ""));
    const folders = [...new Set(filtered.map(folderOf))].sort((a, b) => a.localeCompare(b));
    view.folders = folders;
    if (_opts?.folderIndex !== undefined) view.folder = folders[_opts.folderIndex];

    const statusIcon = (id: string) => {
      const st = getSessionStatus ? getSessionStatus(id) : undefined;
      return st === "busy" ? "🔴" : st === "retry" ? "🟡" : st === "idle" ? "🟢" : "⚪";
    };
    const footer = (): Array<Array<{ text: string; callback_data: string }>> => [
      [{ text: "➕ Nueva", callback_data: "panel:new" }, { text: "🏠 Panel", callback_data: "panel:home" }],
    ];

    // Level 0: folder names only, no prose.
    if (!view.folder) {
      const keyboard: InlineKeyboard = folders.map((folder, i) => [
        { text: `📁 ${folder}`.slice(0, 64), callback_data: `sessions:folder:${i}` },
      ]);
      keyboard.push(...footer());
      await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: keyboard },
      });
      return;
    }

    // Level 1: sessions of that folder, still in the same message.
    const inFolder = filtered.filter((s) => folderOf(s) === view.folder);
    if (!inFolder.length) {
      view.folder = undefined;
      await showSessions(chatId, 0, messageId, threadId, filterChatId, onlyRunning, _opts);
      return;
    }
    const total = inFolder.length;
    const start = page * pageSize;
    const slice = inFolder.slice(start, start + pageSize);
    const activeId = getActiveSession(chatId, threadId)?.sessionId;
    const keyboard: InlineKeyboard = slice.map((s: SessionRow) => {
      const title = (s.title ?? "(sin título)").slice(0, 36);
      const model = s.model ? ` · ${s.model.providerID}/${s.model.id}` : "";
      const mark = activeId && activeId === s.id ? " ✓" : "";
      const label = `${statusIcon(s.id ?? "")} ${title}${model}${mark}`.slice(0, 64);
      return [{ text: label, callback_data: `use:${s.id ?? ""}` }];
    });
    const nav: InlineButton[] = [];
    if (page > 0) nav.push({ text: "◀", callback_data: `sessions:page:${page - 1}:${view.mode}` });
    if (start + pageSize < total) nav.push({ text: "▶", callback_data: `sessions:page:${page + 1}:${view.mode}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: "◀ Carpetas", callback_data: "sessions:back" }]);
    keyboard.push(...footer());
    await sendOrEditRich(chatId, messageId, `📁 <b>${esc(view.folder)}</b>`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  async function showCommands(chatId: number, threadId?: number): Promise<void> {
    let s = getActiveSession(chatId, threadId);
    if (!s && restoreActiveSession) s = await restoreActiveSession(chatId, threadId);
    const directory = sessionDirectoryOrNull(s, config);
    const cmds = (await oc.listCommands(directory)) as CommandRow[];
    if (!cmds.length) {
      await tg.sendRichMessage(chatId, "No hay comandos disponibles.", threadOpts(threadId));
      return;
    }
    const tableRows = cmds.map((c: CommandRow) => `<tr><td><code>/${esc(c.name ?? "")}</code></td><td>${esc(c.description ?? "")}</td></tr>`).join("");
    const table = `<table><tr><th>Command</th><th>Description</th></tr>${tableRows}</table>`;
    const botCmds: Array<[string, string]> = BOT_COMMANDS.map((c) => [`/${c.command}`, c.description]);
    const keyboard = cmds.map((c: CommandRow) => [{ text: `/${c.name ?? ""}`, callback_data: `cmd:${c.name ?? ""}` }]);
    // Bot commands are one tap away too: the goal is to never type a slash
    // command just to discover or trigger a feature. Dangerous ones are left
    // out and must still be typed explicitly.
    const botButtons: Array<{ text: string; callback_data: string }> = botCmds
      .map(([c]) => c.slice(1))
      .filter((name) => name && !isDangerousCommand(name))
      .map((name) => ({ text: `/${name}`, callback_data: `botcmd:${name}` }));
    for (let i = 0; i < botButtons.length; i += 2) keyboard.push(botButtons.slice(i, i + 2));
    keyboard.push([{ text: "📂 Sesiones", callback_data: "panel:sessions" }, { text: "🧠 Modelos", callback_data: "panel:models" }]);
    keyboard.push([{ text: "📊 Estado", callback_data: "panel:status" }, { text: "🏠 Panel", callback_data: "panel:home" }]);

    const botRows = botCmds.map(([c, d]) => `<tr><td><code>${esc(c)}</code></td><td>${esc(d)}</td></tr>`).join("");
    const botTable = `<table><tr><th>Bot command</th><th>Description</th></tr>${botRows}</table>`;
    await tg.sendRichMessage(chatId, `<b>Comandos de OpenCode</b>\n\n${table}\n\n<b>Comandos del bot</b>\n\n${botTable}`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  /**
   * State of a rendered model panel, keyed by the Telegram message id.
   * Keeping the snapshot per message (instead of a shared index) makes the
   * buttons robust: a list refresh or a second user browsing models in the
   * same topic can no longer make a click apply the wrong model.
   */
  const modelPanels = new Map<number, {
    list: ModelRow[];
    scope: string;
    targetSessionId?: string;
    provider?: string;
    pendingModel?: { id: string; providerID: string; variant?: string };
  }>();

  async function showModels(
    chatId: number,
    page = 0,
    messageId?: number,
    threadId?: number,
    provider?: string,
    targetSessionId?: string | null,
    opts?: { userId?: number },
  ): Promise<void> {
    const scope = userScope(chatId, threadId, opts?.userId);
    if (targetSessionId === null) modelTargetSessionByScope.delete(scope);
    else if (typeof targetSessionId === "string" && targetSessionId) modelTargetSessionByScope.set(scope, targetSessionId);
    const targetId = modelTargetSessionByScope.get(scope);
    let s = targetId ? (findSessionById?.(targetId) ?? getActiveSession(chatId, threadId)) : getActiveSession(chatId, threadId);
    if (!s && !targetId && restoreActiveSession) s = await restoreActiveSession(chatId, threadId);
    const directory = sessionDirectoryOrNull(s, config);
    let raw: ModelRow[];
    const now = Date.now();
    // The model list depends on the project directory: cache per directory.
    const cacheKey = directory ?? "__default__";
    const cached = modelCache.get(cacheKey);
    if (cached && now - cached.time < MODEL_CACHE_TTL_MS) {
      raw = cached.data;
    } else {
      const res = await oc.client.model.list(directory ? ({ location: { directory } } as unknown as Parameters<typeof oc.client.model.list>[0]) : undefined);
      raw = ((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as ModelRow[];
      modelCache.set(cacheKey, { time: now, data: raw });
    }
    const list = [...raw].sort((a: ModelRow, b: ModelRow) => {
      const aFree = /free/i.test(a.id ?? "") || /free/i.test(a.name ?? "");
      const bFree = /free/i.test(b.id ?? "") || /free/i.test(b.name ?? "");
      if (aFree !== bFree) return aFree ? -1 : 1;
      return String(a.name ?? a.id).localeCompare(String(b.name ?? b.id));
    });
    const current = s?.model;
    modelListByChat.set(scope, list as Array<{ id: string; providerID: string; variant?: string; name?: string; variants?: Array<{ id: string }> }>);
    const providers = [...new Set(list.map((m: ModelRow) => m.providerID ?? m.provider ?? "unknown"))].sort();
    const dirLabel = directory ? `<i>dir: <code>${esc(directory)}</code></i>` : "";

    if (!provider) {
      selectedProviderByChat.delete(scope);
      providerListByChat.set(scope, providers);
      if (!providers.length) {
        await sendOrEditRich(chatId, messageId, "no models available.", threadOpts(threadId), s?.sessionId ?? targetId);
        return;
      }
      const total = providers.length;
      const pageSize = 8;
      const start = page * pageSize;
      const slice = providers.slice(start, start + pageSize);
      const targetHeader = s
        ? `${sessionHeader(s)}🧠 <b>Cambiar modelo para esta sesión</b>`
        : `${targetId ? `📌 <b>Sesión</b> · <code>ID: ${esc(shortSessionId(targetId))}</code>\n` : ""}🧠 <b>Cambiar modelo</b>`;
      const lines = slice.map((providerId: string, i: number) => {
        const count = list.filter((m: ModelRow) => (m.providerID ?? m.provider ?? "unknown") === providerId).length;
        const isCurrent = current && current.providerID === providerId;
        const mark = isCurrent ? " ✅" : "";
        return `<tr><td>${start + i + 1}</td><td><b>${esc(providerId)}</b>${mark}</td><td>${count}</td></tr>`;
      });
      const table = `<table><tr><th>#</th><th>Provider</th><th>Models</th></tr>${lines.join("")}</table>`;
      const keyboard: InlineKeyboard = slice.map((providerId: string, i: number) => {
        const count = list.filter((m: ModelRow) => (m.providerID ?? m.provider ?? "unknown") === providerId).length;
        return [{ text: `${providerId} (${count})`.slice(0, 64), callback_data: `prov:${start + i}` }];
      });
      const nav: InlineButton[] = [];
      if (page > 0) nav.push({ text: "◀ Anterior", callback_data: `models:page:${page - 1}` });
      if (start + pageSize < total) nav.push({ text: "Siguiente ▶", callback_data: `models:page:${page + 1}` });
      if (nav.length) keyboard.push(nav);
      keyboard.push([{ text: "❌ Cancelar", callback_data: "modelcancel" }, { text: "🏠 Panel", callback_data: "panel:home" }]);
      const currentLine = current ? `Actual: <code>${esc(current.providerID)}/${esc(current.id)}</code>${current.variant ? " (" + esc(current.variant) + ")" : ""}` : "Actual: <i>default</i>";
      const sentId = await sendOrEditRich(chatId, messageId, `${targetHeader}<i>🏠 Panel › 🧠 Modelos</i>\n<b>Providers</b> (${start + 1}-${Math.min(start + pageSize, total)} of ${total})\n${currentLine}\n${dirLabel}\n\n${table}`, {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: keyboard },
      }, s?.sessionId ?? targetId);
      if (sentId !== undefined) { modelPanels.set(sentId, { list, scope, targetSessionId: s?.sessionId ?? targetId }); if (modelPanels.size > 100) { const k = modelPanels.keys().next().value; if (k !== undefined) modelPanels.delete(k); } }
      return;
    }

    selectedProviderByChat.set(scope, provider);
    const providerModels = list.filter((m: ModelRow) => (m.providerID ?? m.provider ?? "unknown") === provider);
    const total = providerModels.length;
    const pageSize = 8;
    const start = page * pageSize;
    const slice = providerModels.slice(start, start + pageSize);
    const lines = slice.map((m: ModelRow, i: number) => {
      const name = esc(m.name ?? m.id ?? "");
      const variant = m.variants?.length ? esc(m.variants.map((v) => (typeof v === "string" ? v : v.id ?? "")).join(", ")) : "—";
      const isCurrent = current && current.providerID === (m.providerID ?? m.provider) && current.id === m.id;
      const mark = isCurrent ? " ✅" : "";
      return `<tr><td>${start + i + 1}</td><td><b>${name}</b>${mark}</td><td><code>${esc(m.providerID ?? m.provider ?? "")}/${esc(m.id ?? "")}</code></td><td>${variant}</td></tr>`;
    });
    const table = `<table><tr><th>#</th><th>Model</th><th>ID</th><th>Variants</th></tr>${lines.join("")}</table>`;
    const keyboard: InlineKeyboard = slice.map((m: ModelRow) => {
      const idx = list.indexOf(m);
      const label = `${m.name ?? m.id}`.slice(0, 48);
      return [{ text: label, callback_data: `model:${idx}` }];
    });
    const nav: InlineButton[] = [];
    if (page > 0) nav.push({ text: "◀ Anterior", callback_data: `models:page:${page - 1}` });
    if (start + pageSize < total) nav.push({ text: "Siguiente ▶", callback_data: `models:page:${page + 1}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: "◀ Proveedores", callback_data: "prov:back" }, { text: "❌ Cancelar", callback_data: "modelcancel" }]);
    keyboard.push([{ text: "🏠 Panel", callback_data: "panel:home" }]);
    const currentLine = current ? `Actual: <code>${esc(current.providerID)}/${esc(current.id)}</code>${current.variant ? " (" + esc(current.variant) + ")" : ""}` : "Actual: <i>default</i>";
    const targetHeader = s
      ? `${sessionHeader(s)}🧠 <b>Cambiar modelo para esta sesión</b>`
      : `${targetId ? `📌 <b>Sesión</b> · <code>ID: ${esc(shortSessionId(targetId))}</code>\n` : ""}🧠 <b>Cambiar modelo</b>`;
    const sentId = await sendOrEditRich(chatId, messageId, `${targetHeader}<i>🏠 Panel › 🧠 Modelos › ${esc(provider)}</i>\n<b>Models for ${esc(provider)}</b> (${start + 1}-${Math.min(start + pageSize, total)} of ${total})\n${currentLine}\n${dirLabel}\n\n${table}`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    }, s?.sessionId ?? targetId);
    if (sentId !== undefined) { modelPanels.set(sentId, { list, scope, targetSessionId: s?.sessionId ?? targetId, provider }); if (modelPanels.size > 100) { const k = modelPanels.keys().next().value; if (k !== undefined) modelPanels.delete(k); } }
  }

  async function showStatus(chatId: number, threadId?: number, messageId?: number): Promise<void> {
    dtrace("panel", "status.enter", { chatId, threadId, messageId });
    const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
      Promise.race([p, new Promise<T | null>((resolve) => setTimeout(() => resolve(null), ms))]);
    let s = getActiveSession(chatId, threadId);
    if (!s && restoreActiveSession) s = await withTimeout(restoreActiveSession(chatId, threadId), 2500) ?? undefined;
    dtrace("panel", "status.restored", { hasSession: !!s, sessionId: s?.sessionId });
    const [ocInfo, sessionCount, sessionDetail] = await Promise.all([
      withTimeout(oc.serverInfo().catch(() => null), 3000),
      withTimeout(oc.listSessionsCached().then((list) => list.length).catch(() => 0), 3000),
      s?.sessionId ? withTimeout(oc.client.session.get({ sessionID: s.sessionId }).catch(() => null), 3000) : Promise.resolve(null),
    ]);
    const { cpuCount, load, totalMem, freeMem, gpu } = hostInfo();
    const botUptime = botUptimeText();
    let title = s?.sessionId ? "(loading…)" : "none";
    let modelLine = "—";
    let directory = sessionDirectoryOrNull(s, config) ?? "—";
    let tokensLine = "—";
    let costLine = "—";
    let updatedLine = "—";
    let turnLine = s?.statusMessageId ? "⏳ active" : "✅ idle";
    if (s?.sessionId) {
      if (sessionDetail) {
        const session = sessionDetail as { title?: string; model?: { id?: string; providerID?: string; variant?: string }; location?: { directory?: string }; directory?: string; tokens?: Record<string, unknown>; cost?: number; time?: { updated?: number } };
        title = session?.title ?? s.sessionId;
        const model = session?.model ?? s.model;
        modelLine = model ? `${esc(model.providerID ?? "")}/${esc(model.id ?? "")}${model.variant ? " (" + esc(model.variant) + ")" : ""}` : "—";
        directory = session?.location?.directory ?? session?.directory ?? directory;
        const tokens = (session?.tokens ?? {}) as Record<string, any>;
        tokensLine = `in ${(tokens.input ?? 0).toLocaleString()} · out ${(tokens.output ?? 0).toLocaleString()} · reasoning ${(tokens.reasoning ?? 0).toLocaleString()}`;
        costLine = (session?.cost ?? 0).toFixed(4);
        if (session?.time?.updated) updatedLine = `<tg-time unix="${Math.floor(session.time.updated / 1000)}" format="wDT">${new Date(session.time.updated).toISOString().slice(0, 16).replace("T", " ")}</tg-time>`;
      } else {
        title = s.sessionId;
        if (s.model) modelLine = `${esc(s.model.providerID)}/${esc(s.model.id)}${s.model.variant ? " (" + esc(s.model.variant) + ")" : ""}`;
      }
    }

    // Build entries as label/value pairs: each line becomes its own <p> so the
    // panel has real line breaks in Telegram (bare newlines get collapsed).
    const pairs: Array<[string, string]> = [
      ["Session", `<code>${esc(s?.sessionId ?? "none")}</code>`],
      ...(s?.sessionId ? [
        ["Title", esc(title)] as [string, string],
        ["Model", modelLine] as [string, string],
        ["Directory", `<code>${esc(directory)}</code>`] as [string, string],
        ["Tokens", tokensLine] as [string, string],
        ["Cost", costLine] as [string, string],
        ["Updated", updatedLine] as [string, string],
        ["Turn", turnLine] as [string, string],
      ] : []),
      ["Bot", `uptime ${botUptime} · pid ${process.pid} · updates ${metrics.get("updates")}`],
      ...(metrics.lastError ? [["Last error", `${esc(metrics.lastError.message)} (${new Date(metrics.lastError.time).toISOString().slice(11, 19)})`] as [string, string]] : []),
      ...(ocInfo ? [["OpenCode", `v${esc((ocInfo as { version?: string }).version ?? "")} · pid ${(ocInfo as { pid?: number }).pid ?? ""} · sessions ${sessionCount}`] as [string, string]] : []),
      ["Host", `CPU: ${cpuCount} cores · Load: ${esc(load)} · Mem: ${freeMem}/${totalMem} GB`],
      ...(gpu ? [["GPU", gpu] as [string, string]] : []),
      ["Agent bus", busPluginInstalled()
        ? `✅ instalado · ${s?.toolCallDetails.filter((d) => isBusToolName(d.name)).length ?? 0} tools este turno`
        : "—"],
    ];
    const unreachable = !ocInfo && s?.sessionId;
    const linesHtml = pairs.map(([k, v]) => `<p><b>${esc(k)}</b>: ${v}</p>`).join("\n");
    const text = `<h3>📊 Status</h3>${unreachable ? "\n<p><i>⚠️ OpenCode no responde en este momento (reintentando). Mostrando datos en caché.</i></p>" : ""}\n${linesHtml}`;
    const keyboard: InlineKeyboard = [];
    if (s?.sessionId) keyboard.push([{ text: "🔗 Conectar", callback_data: `connect:${s.sessionId}` }]);
    if (s?.statusMessageId) keyboard.push([{ text: "⏹ Detener", callback_data: "panel:stop" }]);
    keyboard.push([
      { text: "🧠 Modelos", callback_data: s?.sessionId ? `panel:ms:${s.sessionId}` : "panel:models" },
      { text: "📂 Sesiones", callback_data: "panel:sessions" },
    ]);
    keyboard.push([{ text: "🔄 Actualizar", callback_data: "panel:status" }, { text: "🏠 Panel", callback_data: "panel:home" }]);
    dtrace("panel", "status.send", { chatId, threadId, messageId, htmlLen: text.length, plain: chatId > 0 });
    const sentId = await sendOrEditRich(chatId, messageId, text, { ...threadOpts(threadId), reply_markup: { inline_keyboard: keyboard } }, s?.sessionId);
    dtrace("panel", "status.sent", { chatId, messageId, sentId });
  }

  async function renderPanel(chatId: number, threadId?: number): Promise<{ html: string; keyboard: InlineKeyboard }> {
    let s = getActiveSession(chatId, threadId);
    if (!s && restoreActiveSession) s = await restoreActiveSession(chatId, threadId);
    const [ocInfo, sessionCount] = await Promise.all([
      oc.serverInfo().catch(() => null),
      oc.listSessionsCached().then((list) => list.length).catch(() => 0),
    ]);
    const { cpuCount, load, totalMem, freeMem, gpu } = hostInfo();
    const rows = [
      s ? `<tr><td><b>Session</b></td><td><code>${esc(s.sessionId)}</code></td></tr>` : `<tr><td><b>Session</b></td><td>none</td></tr>`,
      s?.model ? `<tr><td><b>Model</b></td><td><code>${esc(s.model.providerID)}/${esc(s.model.id)}</code>${s.model.variant ? " (" + esc(s.model.variant) + ")" : ""}</td></tr>` : "",
      s?.directory ? `<tr><td><b>Directory</b></td><td><code>${esc(s.directory)}</code></td></tr>` : "",
      ocInfo ? `<tr><td><b>OpenCode</b></td><td>v${esc((ocInfo as { version?: string }).version ?? "")} · pid ${(ocInfo as { pid?: number }).pid ?? ""} · sessions ${sessionCount}</td></tr>` : "",
      `<tr><td><b>Host</b></td><td>CPU: ${cpuCount} cores<br>Load: ${esc(load)}<br>Mem: ${freeMem}/${totalMem} GB</td></tr>`,
      gpu ? `<tr><td><b>GPU</b></td><td>${gpu}</td></tr>` : "",
    ].filter(Boolean).join("");
    const text = `<b>OpenCodegram</b>\n\n<table>${rows}</table>`;
    const keyboard = [
      [{ text: "📂 Sesiones", callback_data: "panel:sessions" }, { text: "🧠 Modelos", callback_data: "panel:models" }, { text: "📁 Archivos", callback_data: "panel:files" }],
      [{ text: "➕ Nueva", callback_data: "panel:new" }, { text: "⚡ Comandos", callback_data: "panel:commands" }, { text: "📊 Estado", callback_data: "panel:status" }],
      [{ text: "⏹ Detener", callback_data: "panel:stop" }, { text: "⚙️ Ajustes", callback_data: "panel:settings" }, { text: "🔐 Permisos", callback_data: "panel:permissions" }, { text: "❓ Ayuda", callback_data: "panel:help" }],
      [{ text: "📊 Stats", callback_data: "stats:period:7d" }, { text: "🗄 Datos", callback_data: "db:info" }],
    ];
    return { html: text, keyboard };
  }

  async function sendPanel(chatId: number, threadId?: number): Promise<void> {
    const { html, keyboard } = await renderPanel(chatId, threadId);
    await tg.sendRichMessage(chatId, html, { ...threadOpts(threadId), reply_markup: { inline_keyboard: keyboard } });
  }

  /**
   * Admin operations card: runtime health, Telegram error counters, adaptive
   * throttle state and dead-chat bindings. Shared by /ops and its callbacks.
   */
  async function renderOps(): Promise<{ html: string; keyboard: Array<Array<{ text: string; callback_data: string }>> }> {
    const [ocInfo, disk] = await Promise.all([
      oc.serverInfo().catch(() => null),
      statfs(process.cwd()).catch(() => null),
    ]);
    const botUptime = botUptimeText();
    const mem = process.memoryUsage();
    const diskFree = disk ? formatBytes(disk.bavail * disk.bsize) : "?";
    const throttleTotalsInfo = throttleTotals();
    const counters = Object.entries(metrics.snapshot()).sort((a, b) => b[1] - a[1]);
    const countersHtml = counters.length
      ? counters.slice(0, 14).map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${v.toLocaleString()}</td></tr>`).join("")
      : `<tr><td colspan="2"><i>sin contadores</i></td></tr>`;
    const throttleLines = describeThrottles();
    const rows = [
      `<tr><td><b>Bot</b></td><td>uptime ${botUptime} · pid ${process.pid} · rss ${(mem.rss / 1024 / 1024).toFixed(0)} MB</td></tr>`,
      `<tr><td><b>Disco</b></td><td>libre ${esc(diskFree)}</td></tr>`,
      ocInfo ? `<tr><td><b>OpenCode</b></td><td>v${esc((ocInfo as { version?: string }).version ?? "")} · pid ${(ocInfo as { pid?: number }).pid ?? ""}</td></tr>` : "",
      `<tr><td><b>Telegram 429</b></td><td>${throttleTotalsInfo.failures} fallos · +${(throttleTotalsInfo.extraMs / 1000).toFixed(0)}s de espera acumulados</td></tr>`,
      throttleLines.length ? `<tr><td><b>Throttles activos</b></td><td>${throttleLines.join("<br>")}</td></tr>` : "",
      metrics.lastError ? `<tr><td><b>Último error</b></td><td>${esc(metrics.lastError.message)} (${new Date(metrics.lastError.time).toISOString().slice(11, 19)})</td></tr>` : "",
    ].filter(Boolean).join("");
    const text = `<h3>🩺 Ops</h3>\n\n<table compact striped bordered>${rows}</table>\n\n<h4>Contadores</h4>\n<table compact striped bordered>${countersHtml}</table>`;
    const keyboard: Array<Array<{ text: string; callback_data: string }>> = [
      [{ text: "♻️ Reset métricas", callback_data: "ops:reset" }, { text: "🔄 Refrescar", callback_data: "ops:show" }],
    ];
    return { html: clampText(text, RICH_MESSAGE_LIMIT), keyboard };
  }

  return { showSessions, showDeleteSessions, showCommands, showModels, showStatus, renderPanel, sendPanel, renderOps, providerListByChat, selectedProviderByChat, modelTargetSessionByScope, modelPanels, userScope };
}
