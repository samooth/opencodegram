import { RICH_MESSAGE_LIMIT } from "./constants.js";
import { busPluginInstalled, isBusToolName } from "./busplugin.js";
import { t, type Locale } from "./i18n.js";
import { dtrace } from "./debuglog.js";
import { fitCallbackValue } from "./callback-data.js";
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
import { clampText, esc, projectLabel, sessionDirectoryOrNull, sessionDisplayName, sessionHeader, shortSessionId, threadOpts } from "./util.js";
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
  /** Active sessions of every topic of one chat (the /status router). */
  getActiveSessionsForChat?: (chatId: number, threadId?: number) => Array<{ sessionId: string; threadId?: number; session?: ChatSession; current?: boolean }>;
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
  /** UI locale for a chat (defaults to Spanish). */
  getLocale?: (chatId: number) => Locale;
};

export type Panels = ReturnType<typeof createPanels>;

export function createPanels({ tg, oc, config, getActiveSession, getActiveSessions, getActiveSessionsForChat, restoreActiveSession, findSessionById, modelListByChat, routeKey, chatBySession, deliveryBySession, getSessionStatus, metrics, rememberMessageSession, getLocale }: PanelsDeps) {
  const localeOf = (chatId: number): Locale => getLocale?.(chatId) ?? "es";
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

  /**
   * When Telegram rate-limits an edit, the TelegramClient records a backoff and
   * resolves quietly, so the caller would otherwise drop the content (e.g. a
   * placeholder stuck on "Cargando…"). Keep the latest payload per message and
   * replay it once the backoff expires.
   */
  const pendingEditRetries = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleEditRetry(chatId: number, messageId: number, html: string, opts: Record<string, unknown>, rememberSessionId?: string): void {
    const key = `${chatId}:${messageId}`;
    const previous = pendingEditRetries.get(key);
    if (previous) clearTimeout(previous);
    const wait = Math.max(0, tg.editBackoffUntil?.(chatId) - Date.now()) + 250;
    const timer = setTimeout(() => {
      pendingEditRetries.delete(key);
      void tg.editRichMessage(chatId, messageId, html, opts)
        .then(() => { if (rememberSessionId) rememberMessageSession?.(chatId, messageId, rememberSessionId); })
        .catch(() => undefined);
    }, wait);
    timer.unref?.();
    pendingEditRetries.set(key, timer);
  }

  async function performEdit(chatId: number, messageId: number, html: string, opts: Record<string, unknown>, rememberSessionId?: string): Promise<number | undefined> {
    try {
      await tg.editRichMessage(chatId, messageId, html, opts);
      if (tg.editBackoffUntil?.(chatId) > Date.now()) {
        // The edit was suppressed or rate-limited: replay it after the backoff.
        scheduleEditRetry(chatId, messageId, html, opts, rememberSessionId);
        return messageId;
      }
      if (rememberSessionId) rememberMessageSession?.(chatId, messageId, rememberSessionId);
      return messageId;
    } catch (err) {
      console.error("[edit]", err);
    }
    const sent = await tg.sendRichMessage(chatId, html, opts).catch((err) => { console.error("[send]", err); return undefined; });
    if (sent?.message_id && rememberSessionId) rememberMessageSession?.(chatId, sent.message_id, rememberSessionId);
    return sent?.message_id;
  }

  /**
   * Coalesce edits of the same message: a burst of updates (page changes,
   * placeholder → content) sends only the latest payload after a short window.
   * Every caller awaiting the edit is resolved with the result of that send.
   */
  const EDIT_COALESCE_MS = 150;
  type QueuedEdit = { timer: ReturnType<typeof setTimeout>; html: string; opts: Record<string, unknown>; remember?: string; waiters: Array<(id: number | undefined) => void> };
  const queuedEdits = new Map<string, QueuedEdit>();

  function queueEdit(chatId: number, messageId: number, html: string, opts: Record<string, unknown>, rememberSessionId?: string): Promise<number | undefined> {
    const key = `${chatId}:${messageId}`;
    return new Promise((resolve) => {
      const queued = queuedEdits.get(key);
      if (queued) {
        // Supersede the pending payload; the timer sends only the latest one.
        queued.html = html;
        queued.opts = opts;
        queued.remember = rememberSessionId ?? queued.remember;
        queued.waiters.push(resolve);
        return;
      }
      const timer = setTimeout(() => {
        const current = queuedEdits.get(key);
        queuedEdits.delete(key);
        if (!current) return;
        void performEdit(chatId, messageId, current.html, current.opts, current.remember).then((id) => {
          for (const waiter of current.waiters) waiter(id);
        });
      }, EDIT_COALESCE_MS);
      timer.unref?.();
      queuedEdits.set(key, { timer, html, opts, remember: rememberSessionId, waiters: [resolve] });
    });
  }

  async function sendOrEditRich(chatId: number, messageId: number | undefined, html: string, opts: Record<string, unknown> = {}, rememberSessionId?: string): Promise<number | undefined> {
    if (messageId) return queueEdit(chatId, messageId, html, opts, rememberSessionId);
    const sent = await tg.sendRichMessage(chatId, html, opts).catch((err) => { console.error("[send]", err); return undefined; });
    if (sent?.message_id && rememberSessionId) rememberMessageSession?.(chatId, sent.message_id, rememberSessionId);
    return sent?.message_id;
  }

  async function showDeleteSessions(chatId: number, page = 0, messageId?: number, threadId?: number, filterChatId?: number, onlyRunning?: boolean, _includeArchived?: boolean): Promise<void> {
    const loc = localeOf(chatId);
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
      await sendOrEditRich(chatId, messageId, t("noSessionsFound", loc), threadOpts(threadId));
      return;
    }
    const total = list.length;
    const start = page * pageSize;
    const slice = list.slice(start, start + pageSize);
    const lines = slice.map((s: SessionRow, i: number) => {
      const title = esc(s.title ?? t("untitled", loc));
      const directory = esc(projectLabel(s.location?.directory ?? s.directory));
      const dirSuffix = directory ? ` · ${directory}` : "";
      return `<tr><td>${start + i + 1}</td><td><b>${title}</b></td><td><code>${esc(s.id ?? "")}</code></td><td>${dirSuffix}</td></tr>`;
    });
    const table = `<table><tr><th>#</th><th>${esc(t("colTitle", loc))}</th><th>ID</th><th>${esc(t("colFolder", loc))}</th></tr>${lines.join("")}</table>`;
    const keyboard: InlineKeyboard = slice.map((s: SessionRow) => {
      const title = (s.title ?? t("untitled", loc)).slice(0, 40);
      const directory = (s.location?.directory ?? s.directory ?? "").split("/").pop() ?? "";
      const dirSuffix = directory ? ` · ${directory}` : "";
      const label = `🗑 ${(title + dirSuffix).slice(0, 58)}`;
      return [{ text: label, callback_data: `del:${s.id}` }];
    });
    const nav: InlineButton[] = [];
    const filterSuffix = filterChatId !== undefined ? ":g" : "";
    if (page > 0) nav.push({ text: t("prevPage", loc), callback_data: `delsessions:page:${page - 1}${filterSuffix}` });
    if (start + pageSize < total) nav.push({ text: t("nextPage", loc), callback_data: `delsessions:page:${page + 1}${filterSuffix}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: t("sessions", loc), callback_data: "panel:sessions" }, { text: t("panel", loc), callback_data: "panel:home" }]);
    await sendOrEditRich(chatId, messageId, `<b>${esc(t("deleteSessionsTitle", loc))}</b> (${start + 1}-${Math.min(start + pageSize, total)} ${t("ofTotal", loc)} ${total})\n\n${table}`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    });
  }
  /** Two-level session picker state, keyed by the message being edited. */
  const sessionViews = new Map<string, { folders: string[]; folder?: string; folderPage?: number; mode: string }>();

  async function showSessions(
    chatId: number,
    page = 0,
    messageId?: number,
    threadId?: number,
    filterChatId?: number,
    onlyRunning?: boolean,
    _opts?: { folderIndex?: number; back?: boolean; userId?: number; sessionId?: string },
  ): Promise<void> {
    const loc = localeOf(chatId);
    const pageSize = 8;
    // Level 0 shows folder buttons (paginated); level 1 shows the sessions of
    // the chosen folder. Everything lives in the SAME message, and tapping a
    // session connects it right there (use: callback). When opened from a
    // session card, level 1 starts in that session's repo and offers a button
    // to fall back to every repo.
    const viewKey = messageId !== undefined ? `${chatId}:${messageId}` : undefined;
    let view = viewKey ? sessionViews.get(viewKey) : undefined;
    let folderPage = Math.max(0, Math.trunc(page) || 0);
    if (_opts?.back) {
      folderPage = view?.folderPage ?? 0;
      if (view) view.folder = undefined;
    }
    if (!view) view = { folders: [], mode: filterChatId !== undefined ? "group" : onlyRunning ? "running" : "all" };
    if (viewKey) sessionViews.set(viewKey, view);
    // Fresh messages get an id only after sendRichMessage: remember the view
    // for that id too, so later clicks (folder, page, back) keep the state.
    const rememberView = (sentId?: number) => {
      if (sentId === undefined) return;
      const key = `${chatId}:${sentId}`;
      sessionViews.delete(key);
      sessionViews.set(key, view);
      while (sessionViews.size > 200) {
        const oldest = sessionViews.keys().next().value;
        if (oldest === undefined) break;
        sessionViews.delete(oldest);
      }
    };

    const list = (await oc.listSessionsCached()) as SessionRow[];
    if (!list.length) {
      const sentId = await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: [[{ text: t("newButton", loc), callback_data: "panel:new" }, { text: t("panel", loc), callback_data: "panel:home" }]] },
      });
      rememberView(sentId ?? messageId);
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
    const mode = view.mode;
    const effectiveFilterChat = filterChatId ?? (mode === "group" ? chatId : undefined);
    const effectiveRunning = onlyRunning ?? mode === "running";
    let filtered = list;
    if (effectiveFilterChat !== undefined) {
      filtered = filtered.filter((s: SessionRow) => chatsOf(String(s.id)).includes(effectiveFilterChat));
    }
    if (effectiveRunning && getSessionStatus) {
      filtered = filtered.filter((s: SessionRow) => {
        const st = getSessionStatus(String(s.id));
        return st === "busy" || st === "retry";
      });
    }
    if (!filtered.length) {
      const sentId = await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: [[{ text: t("newButton", loc), callback_data: "panel:new" }, { text: t("panel", loc), callback_data: "panel:home" }]] },
      });
      rememberView(sentId ?? messageId);
      return;
    }
    const directoryOf = (s: SessionRow): string => s.location?.directory ?? s.directory ?? "";
    const folderOf = (s: SessionRow): string => directoryOf(s).split("/").filter(Boolean).pop() ?? t("noFolder", loc);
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
    // Folders (repositories) from the most recently used first, so the repo
    // you just worked in is the first button, not buried alphabetically.
    const latestByFolder = new Map<string, number>();
    for (const session of filtered) {
      const folder = folderOf(session);
      latestByFolder.set(folder, Math.max(latestByFolder.get(folder) ?? 0, updatedOf(session)));
    }
    const folders = [...latestByFolder.keys()].sort((a, b) => (latestByFolder.get(b)! - latestByFolder.get(a)!) || a.localeCompare(b));
    view.folders = folders;
    if (_opts?.sessionId && !_opts.back) {
      const wanted = _opts.sessionId;
      const contextRow = filtered.find((s) => String(s.id) === wanted) ?? list.find((s) => String(s.id) === wanted);
      const contextDir = contextRow ? directoryOf(contextRow) : (findSessionById?.(wanted)?.directory ?? "");
      const contextFolder = contextDir.split("/").filter(Boolean).pop();
      view.folder = contextFolder && folders.includes(contextFolder) ? contextFolder : undefined;
    }
    if (_opts?.folderIndex !== undefined) view.folder = folders[_opts.folderIndex];

    const statusIcon = (id: string) => {
      const st = getSessionStatus ? getSessionStatus(id) : undefined;
      return st === "busy" ? "🔴" : st === "retry" ? "🟡" : st === "idle" ? "🟢" : "⚪";
    };
    const footer = (): Array<Array<{ text: string; callback_data: string }>> => [
      [{ text: t("newButton", loc), callback_data: "panel:new" }, { text: t("panel", loc), callback_data: "panel:home" }],
    ];

    // Level 0: folder names only, paginated so many repos never overflow the keyboard.
    if (!view.folder) {
      const totalFolderPages = Math.max(1, Math.ceil(folders.length / pageSize));
      const fp = Math.min(folderPage, totalFolderPages - 1);
      view.folderPage = fp;
      const start = fp * pageSize;
      const slice = folders.slice(start, start + pageSize);
      const keyboard: InlineKeyboard = slice.map((folder, i) => [
        { text: `📁 ${folder}`.slice(0, 64), callback_data: `sessions:folder:${start + i}` },
      ]);
      const nav: InlineButton[] = [];
      if (fp > 0) nav.push({ text: "◀", callback_data: `sessions:page:${fp - 1}:${mode}` });
      if (fp + 1 < totalFolderPages) nav.push({ text: "▶", callback_data: `sessions:page:${fp + 1}:${mode}` });
      if (nav.length) keyboard.push(nav);
      keyboard.push(...footer());
      const sentId = await sendOrEditRich(chatId, messageId, "📂", {
        ...threadOpts(threadId),
        reply_markup: { inline_keyboard: keyboard },
      });
      rememberView(sentId ?? messageId);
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
      const title = (s.title ?? t("untitled", loc)).slice(0, 36);
      const model = s.model ? ` · ${s.model.providerID}/${s.model.id}` : "";
      const mark = activeId && activeId === s.id ? " ✓" : "";
      const label = `${statusIcon(s.id ?? "")} ${title}${model}${mark}`.slice(0, 64);
      return [{ text: label, callback_data: `use:${s.id ?? ""}` }];
    });
    const nav: InlineButton[] = [];
    if (page > 0) nav.push({ text: "◀", callback_data: `sessions:page:${page - 1}:${mode}` });
    if (start + pageSize < total) nav.push({ text: "▶", callback_data: `sessions:page:${page + 1}:${mode}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: t("allRepos", loc), callback_data: "sessions:back" }]);
    // "Nueva" inside a repo folder creates the session THERE. The generic
    // panel:new picker only lists REPOS_DIRECTORY, which need not contain the
    // repo this folder came from (and paginates it away).
    const folderDirectory = directoryOf(inFolder[0]);
    const newButton = folderDirectory
      ? { text: t("newButton", loc), callback_data: `sessions:new:${fitCallbackValue("snew:", folderDirectory)}` }
      : { text: t("newButton", loc), callback_data: "panel:new" };
    keyboard.push([newButton, { text: t("panel", loc), callback_data: "panel:home" }]);
    const sentId = await sendOrEditRich(chatId, messageId, `📁 <b>${esc(view.folder)}</b>`, {
      ...threadOpts(threadId),
      reply_markup: { inline_keyboard: keyboard },
    });
    rememberView(sentId ?? messageId);
  }

  async function showCommands(chatId: number, threadId?: number): Promise<void> {
    const loc = localeOf(chatId);
    let s = getActiveSession(chatId, threadId);
    if (!s && restoreActiveSession) s = await restoreActiveSession(chatId, threadId);
    const directory = sessionDirectoryOrNull(s, config);
    const cmds = (await oc.listCommands(directory)) as CommandRow[];
    if (!cmds.length) {
      await tg.sendRichMessage(chatId, t("noCommands", loc), threadOpts(threadId));
      return;
    }
    const tableRows = cmds.map((c: CommandRow) => `<tr><td><code>/${esc(c.name ?? "")}</code></td><td>${esc(c.description ?? "")}</td></tr>`).join("");
    const table = `<table><tr><th>${esc(t("colCommand", loc))}</th><th>${esc(t("colDescription", loc))}</th></tr>${tableRows}</table>`;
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
    keyboard.push([{ text: t("sessions", loc), callback_data: "panel:sessions" }, { text: t("models", loc), callback_data: "panel:models" }]);
    keyboard.push([{ text: t("status", loc), callback_data: "panel:status" }, { text: t("panel", loc), callback_data: "panel:home" }]);

    const botRows = botCmds.map(([c, d]) => `<tr><td><code>${esc(c)}</code></td><td>${esc(d)}</td></tr>`).join("");
    const botTable = `<table><tr><th>${esc(t("colBotCommand", loc))}</th><th>${esc(t("colDescription", loc))}</th></tr>${botRows}</table>`;
    await tg.sendRichMessage(chatId, `<b>${esc(t("commandsTitle", loc))}</b>\n\n${table}\n\n<b>${esc(t("botCommandsTitle", loc))}</b>\n\n${botTable}`, {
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
    const loc = localeOf(chatId);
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
      try {
        const res = await oc.client.model.list(directory ? ({ location: { directory } } as unknown as Parameters<typeof oc.client.model.list>[0]) : undefined);
        raw = ((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as ModelRow[];
        modelCache.set(cacheKey, { time: now, data: raw });
      } catch (err) {
        // Never leave the "Cargando modelos…" placeholder behind: resolve it.
        await sendOrEditRich(chatId, messageId, `❌ ${esc(err instanceof Error ? err.message : String(err))}`, threadOpts(threadId));
        return;
      }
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
        await sendOrEditRich(chatId, messageId, t("noModels", loc), threadOpts(threadId), s?.sessionId ?? targetId);
        return;
      }
      const total = providers.length;
      const pageSize = 8;
      const start = page * pageSize;
      const slice = providers.slice(start, start + pageSize);
      const targetHeader = s
        ? `${sessionHeader(s)}🧠 <b>${esc(t("changeModelHere", loc))}</b>`
        : `${targetId ? `📌 <b>${esc(t("sessionLabel", loc))}</b> · <code>ID: ${esc(shortSessionId(targetId))}</code>\n` : ""}🧠 <b>${esc(t("changeModelHeading", loc))}</b>`;
      const lines = slice.map((providerId: string, i: number) => {
        const count = list.filter((m: ModelRow) => (m.providerID ?? m.provider ?? "unknown") === providerId).length;
        const isCurrent = current && current.providerID === providerId;
        const mark = isCurrent ? " ✅" : "";
        return `<tr><td>${start + i + 1}</td><td><b>${esc(providerId)}</b>${mark}</td><td>${count}</td></tr>`;
      });
      const table = `<table><tr><th>#</th><th>${esc(t("colProvider", loc))}</th><th>${esc(t("colModels", loc))}</th></tr>${lines.join("")}</table>`;
      const keyboard: InlineKeyboard = slice.map((providerId: string, i: number) => {
        const count = list.filter((m: ModelRow) => (m.providerID ?? m.provider ?? "unknown") === providerId).length;
        return [{ text: `${providerId} (${count})`.slice(0, 64), callback_data: `prov:${start + i}` }];
      });
      const nav: InlineButton[] = [];
      if (page > 0) nav.push({ text: t("prevPage", loc), callback_data: `models:page:${page - 1}` });
      if (start + pageSize < total) nav.push({ text: t("nextPage", loc), callback_data: `models:page:${page + 1}` });
      if (nav.length) keyboard.push(nav);
      keyboard.push([{ text: t("cancel", loc), callback_data: "modelcancel" }, { text: t("panel", loc), callback_data: "panel:home" }]);
      const currentLine = current ? `${t("currentLabel", loc)}: <code>${esc(current.providerID)}/${esc(current.id)}</code>${current.variant ? " (" + esc(current.variant) + ")" : ""}` : `${t("currentLabel", loc)}: <i>default</i>`;
      const sentId = await sendOrEditRich(chatId, messageId, `${targetHeader}<i>${t("panel", loc)} › 🧠 ${esc(t("colModels", loc))}</i>\n<b>${esc(t("providersTitle", loc))}</b> (${start + 1}-${Math.min(start + pageSize, total)} ${t("ofTotal", loc)} ${total})\n${currentLine}\n${dirLabel}\n\n${table}`, {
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
    const table = `<table><tr><th>#</th><th>${esc(t("colModel", loc))}</th><th>ID</th><th>${esc(t("colVariants", loc))}</th></tr>${lines.join("")}</table>`;
    const keyboard: InlineKeyboard = slice.map((m: ModelRow) => {
      const idx = list.indexOf(m);
      const label = `${m.name ?? m.id}`.slice(0, 48);
      return [{ text: label, callback_data: `model:${idx}` }];
    });
    const nav: InlineButton[] = [];
    if (page > 0) nav.push({ text: t("prevPage", loc), callback_data: `models:page:${page - 1}` });
    if (start + pageSize < total) nav.push({ text: t("nextPage", loc), callback_data: `models:page:${page + 1}` });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: t("prevProviders", loc), callback_data: "prov:back" }, { text: t("cancel", loc), callback_data: "modelcancel" }]);
    keyboard.push([{ text: t("panel", loc), callback_data: "panel:home" }]);
    const currentLine = current ? `${t("currentLabel", loc)}: <code>${esc(current.providerID)}/${esc(current.id)}</code>${current.variant ? " (" + esc(current.variant) + ")" : ""}` : `${t("currentLabel", loc)}: <i>default</i>`;
    const targetHeader = s
      ? `${sessionHeader(s)}🧠 <b>${esc(t("changeModelHere", loc))}</b>`
      : `${targetId ? `📌 <b>${esc(t("sessionLabel", loc))}</b> · <code>ID: ${esc(shortSessionId(targetId))}</code>\n` : ""}🧠 <b>${esc(t("changeModelHeading", loc))}</b>`;
    const sentId = await sendOrEditRich(chatId, messageId, `${targetHeader}<i>${t("panel", loc)} › 🧠 ${esc(t("colModels", loc))} › ${esc(provider)}</i>\n<b>${esc(t("modelsFor", loc))} ${esc(provider)}</b> (${start + 1}-${Math.min(start + pageSize, total)} ${t("ofTotal", loc)} ${total})\n${currentLine}\n${dirLabel}\n\n${table}`, {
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
    const [ocInfo, sessionCount] = await Promise.all([
      withTimeout(oc.serverInfo().catch(() => null), 3000),
      withTimeout(oc.listSessionsCached().then((list) => list.length).catch(() => 0), 3000),
    ]);
    const { cpuCount, load, totalMem, freeMem, gpu } = hostInfo();
    const botUptime = botUptimeText();
    const entries = getActiveSessionsForChat?.(chatId, threadId) ?? [];

    /** A session with a turn in flight (busy/retry status or an unfinished card). */
    const working = (entry: { sessionId: string; session?: ChatSession }): boolean => {
      const status = getSessionStatus?.(entry.sessionId);
      if (status === "busy" || status === "retry") return true;
      const sess = entry.session;
      return !!sess?.statusMessageId && !sess.statusFinished && !sess.stopped;
    };
    const stateIcon = (entry: { sessionId: string; session?: ChatSession }): string => {
      const sess = entry.session;
      if (sess?.stopped) return "⏹";
      if (sess?.detached) return "🔀";
      const status = getSessionStatus?.(entry.sessionId);
      if (status === "busy") return "⏳";
      if (status === "retry") return "🔁";
      return working(entry) ? "⏳" : "💤";
    };

    const rows = entries.slice(0, 8).map((entry) => {
      const sess = entry.session;
      const title = sess ? esc(sessionDisplayName(sess)) : `<code>${esc(entry.sessionId.slice(0, 16))}</code>`;
      const model = sess?.model ? `<code>${esc(sess.model.providerID ?? "")}/${esc(sess.model.id ?? "")}</code>` : "—";
      const where = entry.threadId !== undefined ? `topic ${entry.threadId}` : "principal";
      const mark = entry.current ? " · <b>✓ aquí</b>" : "";
      return `<p>${stateIcon(entry)} <b>${title}</b> · ${model} · <i>${where}</i> · <code>ID: ${shortSessionId(entry.sessionId)}</code>${mark}</p>`;
    });
    const noneLine = entries.length ? "" : `<p><i>No hay sesiones activas en este chat. Usa ${t("newButton", localeOf(chatId))} o ${t("sessions", localeOf(chatId))}.</i></p>`;
    const systemParts = [
      ocInfo ? `OpenCode v${esc((ocInfo as { version?: string }).version ?? "")}` : "OpenCode sin respuesta",
      `sessions ${sessionCount}`,
      `bot ${botUptime}`,
      `CPU ${cpuCount} · load ${esc(load)} · mem ${freeMem}/${totalMem} GB`,
      ...(gpu ? [`GPU ${esc(gpu)}`] : []),
      `bus ${busPluginInstalled() ? "✅" : "—"}`,
    ];
    const lastError = metrics.lastError
      ? `\n<p><i>⚠️ Último error: ${esc(metrics.lastError.message)} (${new Date(metrics.lastError.time).toISOString().slice(11, 19)})</i></p>`
      : "";
    const text = `<h3>📊 Sesiones activas</h3>\n${rows.join("\n")}${noneLine}\n<hr/>\n<p><i>${systemParts.join(" · ")}</i></p>${lastError}`;

    // Router: each listed session can be brought into this topic, opened or
    // stopped without leaving the card.
    const keyboard: InlineKeyboard = [];
    for (const entry of entries.slice(0, 8)) {
      const label = (entry.session ? sessionDisplayName(entry.session) : entry.sessionId.slice(0, 10)).slice(0, 18);
      const row: InlineButton[] = [];
      if (!entry.current) row.push({ text: `▶ ${label}`, callback_data: `use:${entry.sessionId}` });
      row.push({ text: `📄 ${label}`, callback_data: `connect:${entry.sessionId}` });
      keyboard.push(row);
      if (working(entry)) keyboard.push([{ text: `⏹ Parar ${label}`, callback_data: `sstop:${entry.sessionId}` }]);
    }
    keyboard.push([{ text: "📂 Todas", callback_data: "panel:sessions" }, { text: "➕ Nueva", callback_data: "panel:new" }]);
    keyboard.push([{ text: "🔄 Actualizar", callback_data: "panel:status" }, { text: "🏠 Panel", callback_data: "panel:home" }]);

    dtrace("panel", "status.send", { chatId, threadId, messageId, htmlLen: text.length, sessions: entries.length });
    const sentId = await sendOrEditRich(chatId, messageId, text, { ...threadOpts(threadId), reply_markup: { inline_keyboard: keyboard } }, s?.sessionId);
    dtrace("panel", "status.sent", { chatId, messageId, sentId });
  }

  async function renderPanel(chatId: number, threadId?: number): Promise<{ html: string; keyboard: InlineKeyboard }> {
    const loc = localeOf(chatId);
    let s = getActiveSession(chatId, threadId);
    if (!s && restoreActiveSession) s = await restoreActiveSession(chatId, threadId);
    const [ocInfo, sessionCount] = await Promise.all([
      oc.serverInfo().catch(() => null),
      oc.listSessionsCached().then((list) => list.length).catch(() => 0),
    ]);
    const { cpuCount, load, totalMem, freeMem, gpu } = hostInfo();
    const rows = [
      s ? `<tr><td><b>${esc(t("colSession", loc))}</b></td><td><code>${esc(s.sessionId)}</code></td></tr>` : `<tr><td><b>${esc(t("colSession", loc))}</b></td><td>${esc(t("noneLabel", loc))}</td></tr>`,
      s?.model ? `<tr><td><b>${esc(t("colModel", loc))}</b></td><td><code>${esc(s.model.providerID)}/${esc(s.model.id)}</code>${s.model.variant ? " (" + esc(s.model.variant) + ")" : ""}</td></tr>` : "",
      s?.directory ? `<tr><td><b>${esc(t("colDirectory", loc))}</b></td><td><code>${esc(s.directory)}</code></td></tr>` : "",
      ocInfo ? `<tr><td><b>OpenCode</b></td><td>v${esc((ocInfo as { version?: string }).version ?? "")} · pid ${(ocInfo as { pid?: number }).pid ?? ""} · ${t("summarySessions", loc).toLowerCase()} ${sessionCount}</td></tr>` : "",
      `<tr><td><b>Host</b></td><td>CPU: ${cpuCount} ${esc(t("coresLabel", loc))}<br>${esc(t("loadLabel", loc))}: ${esc(load)}<br>Mem: ${freeMem}/${totalMem} GB</td></tr>`,
      gpu ? `<tr><td><b>GPU</b></td><td>${gpu}</td></tr>` : "",
    ].filter(Boolean).join("");
    const text = `<b>OpenCodegram</b>\n\n<table>${rows}</table>`;
    const keyboard = [
      [{ text: t("sessions", loc), callback_data: "panel:sessions" }, { text: t("models", loc), callback_data: "panel:models" }, { text: t("panelFiles", loc), callback_data: "panel:files" }],
      [{ text: t("newButton", loc), callback_data: "panel:new" }, { text: t("panelCommands", loc), callback_data: "panel:commands" }, { text: t("status", loc), callback_data: "panel:status" }],
      [{ text: t("stop", loc), callback_data: "panel:stop" }, { text: t("settings", loc), callback_data: "panel:settings" }, { text: t("panelPermissions", loc), callback_data: "panel:permissions" }, { text: t("panelHelp", loc), callback_data: "panel:help" }],
      [{ text: "📊 Stats", callback_data: "stats:period:7d" }, { text: t("dbButton", loc), callback_data: "db:info" }],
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
