import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Config } from "./config.js";
import { getReposDirectory } from "./config.js";
import type { DashboardManager } from "./dashboard.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { SessionStore } from "./store.js";
import type { SettingsStore } from "./settings.js";
import type { TelegramClient } from "./telegram.js";
import type { ChatSession } from "./types.js";
import { clampText, esc, projectEmoji, sessionDirectory, sessionHeader, threadOpts } from "./util.js";
import { logger } from "./logger.js";
import { fitCallbackValue } from "./callback-data.js";
import { createTurnActivity } from "./activity.js";

export type SessionsDeps = {
  config: Config;
  tg: TelegramClient;
  oc: OpenCodeBridge;
  store: SessionStore;
  settings?: SettingsStore;
  dashboard?: DashboardManager;
  topicsEnabled: boolean;
  finishStatus: (chatId: number, s: ChatSession) => Promise<unknown>;
  /** Remove resources and buttons from a card that is no longer active. */
  cleanupCard?: (chatId: number, messageId: number) => Promise<void>;
  /** Drop pending publish timers for a retired session. */
  clearPublishTimers?: (sessionId: string) => void;
};

export type SessionManager = ReturnType<typeof createSessionManager>;

/** Resolve the context window for a model, ignoring stale async responses. */
function refreshContextWindow(oc: OpenCodeBridge, cs: ChatSession, model?: { id: string; providerID: string }): void {
  if (!model) return;
  void oc.contextWindow(model.providerID, model.id).then((cw) => {
    if (cw && cs.model?.id === model.id && cs.model?.providerID === model.providerID) {
      cs.contextWindow = cw;
    }
  }).catch(() => {});
}

/** Repositories per page in every repo picker (/new, panel:new, new:confirm). */
export const REPO_PAGE_SIZE = 8;

/**
 * Paginated repository buttons. REPOS_DIRECTORY can hold dozens of repos and a
 * flat keyboard becomes unusable; callbacks stay within Telegram's 64 bytes.
 */
export function repoKeyboard(repos: string[], page = 0): { rows: Array<Array<{ text: string; callback_data: string }>>; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(repos.length / REPO_PAGE_SIZE));
  const p = Math.min(Math.max(0, Math.trunc(page) || 0), totalPages - 1);
  const slice = repos.slice(p * REPO_PAGE_SIZE, (p + 1) * REPO_PAGE_SIZE);
  const rows = slice.map((name) => [{ text: name, callback_data: fitCallbackValue("repo:", name) }]);
  const nav: Array<{ text: string; callback_data: string }> = [];
  if (p > 0) nav.push({ text: "◀", callback_data: `repopage:${p - 1}` });
  if (p + 1 < totalPages) nav.push({ text: "▶", callback_data: `repopage:${p + 1}` });
  if (nav.length) rows.push(nav);
  return { rows, page: p, totalPages };
}

export function listRepoDirectories(config: Config | Record<string, unknown>): string[] {
  const root = getReposDirectory(config);
  if (!root) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        try {
          return { name: e.name, mtimeMs: statSync(join(root, e.name)).mtimeMs };
        } catch {
          return { name: e.name, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

export function resolveRepoDirectory(config: Config | Record<string, unknown>, name: string): string | undefined {
  const root = getReposDirectory(config);
  if (!root || !name || name.includes("/") || name.includes("\\\\") || name === "." || name === "..") return undefined;
  const full = resolve(root, name);
  let rootReal = resolve(root);
  let fullReal = full;
  try { rootReal = realpathSync(root); } catch { return undefined; }
  try { fullReal = realpathSync(full); } catch { return undefined; }
  if (!fullReal.startsWith(rootReal + sep)) return undefined;
  try {
    if (!statSync(full).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return full;
}

export function confineSessionDirectory(config: Config | Record<string, unknown>, input?: string): string {
  const root = resolve(getReposDirectory(config) ?? sessionDirectory(null, config as Config));
  let rootReal = root;
  try { rootReal = realpathSync(root); } catch { /* keep lexical root */ }
  if (!input) return root;
  const expanded = input.replace(/^~(?=\/|$)/, process.env.HOME ?? process.env.USERPROFILE ?? "");
  const full = resolve(root, expanded);
  let fullReal = full;
  try { fullReal = realpathSync(full); } catch { return root; }
  if (fullReal === rootReal || fullReal.startsWith(rootReal + sep)) {
    try {
      if (statSync(full).isDirectory()) return full;
    } catch {
      // fall through to the configured root
    }
  }
  return root;
}

export function createSessionManager({ config, tg, oc, store, settings, dashboard, topicsEnabled, finishStatus, cleanupCard, clearPublishTimers }: SessionsDeps) {
  const {
    sessionsByChat,
    sessionsByThread,
    sessionsById,
    activeSessionByRoute,
    threadBySession,
    routeKey,
    getActiveSession,
    rememberSessionChat,
    rememberActiveRoute,
    forgetSession,
    saveThreads,
  } = store;

  /**
   * Automatic topic renames are only allowed in private chats. In groups the
   * topic name is owned by the humans, so we never rewrite it behind their back.
   */
  const canRenameTopic = (chatId: number): boolean => chatId >= 0;

  // A tab only ever shows one session. When its owner changes, detach the old
  // session from this route (finalize its status card here) but keep the
  // session tracked so background events and reply-to routing still work.
  //
  // Detach != stop: a detached session that is still working must keep its
  // status card alive and must still deliver its final answer to the chat and
  // topic it was started in. Only `stopped` (explicit Stop) suppresses output.
  const retireSession = async (chatId: number, previous: ChatSession, opts?: { forget?: boolean; interrupt?: boolean }) => {
    const forget = opts?.forget === true;
    const interrupt = opts?.interrupt === true || forget;
    // A live session (status card open and not finished) is still producing
    // events; detaching it must not silence it.
    const live = !!previous.statusMessageId && !previous.statusFinished;
    if (forget) {
      previous.stopped = true;
      previous.detached = false;
    } else {
      previous.detached = true;
    }
    if (forget || !live) {
      if (previous.typingTimer) {
        clearInterval(previous.typingTimer);
        previous.typingTimer = undefined;
      }
      if (previous.statusTimer) {
        clearInterval(previous.statusTimer);
        previous.statusTimer = undefined;
      }
    }
    if (interrupt) await oc.interrupt(previous.sessionId).catch(() => {});
    // Drop any pending backoff retry for this session.
    clearPublishTimers?.(previous.sessionId);
    // A finished card left behind by a tab switch becomes static history: strip
    // its live indicators and buttons so only the active card carries controls.
    if (!forget && !live && previous.transcriptMessageId) {
      await cleanupCard?.(chatId, previous.transcriptMessageId).catch(() => {});
    }
    if (forget && previous.statusMessageId) {
      await tg
        .editRichMessage(chatId, previous.statusMessageId, "⏹ <b>Session closed</b>", {
          ...store.threadOptsFor(previous),
          reply_markup: { inline_keyboard: [] },
        })
        .catch(() => {});
      previous.statusMessageId = undefined;
    }
    // Close the topic when the session is permanently retired (best-effort).
    if (forget && (previous.threadId ?? previous.targetThreadId)) {
      const tid = (previous.threadId ?? previous.targetThreadId)!;
      await tg.closeForumTopic(chatId, tid).catch(() => {});
    }
    // Remove route bindings for this session in this chat context; keep in-memory
    // state for event handling unless explicitly forgotten.
    if (!forget) {
      for (const [key, cs] of sessionsByThread) if (cs.sessionId === previous.sessionId) sessionsByThread.delete(key);
      for (const [cid, cs] of sessionsByChat) if (cs.sessionId === previous.sessionId) sessionsByChat.delete(cid);
      const affectedRoutes = new Set<string>();
      for (const [k, v] of store.activeSessionByRoute) {
        if (v === previous.sessionId) {
          store.activeSessionByRoute.delete(k);
          affectedRoutes.add(k);
        }
      }
      for (const [key, sessions] of store.activeSessionsByRoute) if (sessions.delete(previous.sessionId)) affectedRoutes.add(key);
      // A group topic can keep working with another active session instead of
      // losing its current tab when one of them is detached.
      for (const key of affectedRoutes) store.promoteActiveSessionForRoute(key);
      store.saveActiveSessions();
      saveThreads();
      logger.info("sessions", "session.detached", { sessionId: previous.sessionId, chatId, wasLive: live });
      return;
    }
    forgetSession(previous.sessionId);
  };

  async function createNewSession(chatId: number, silentOrDirectory?: boolean | string | { silent?: boolean; threadId?: number; directory?: string; dir?: string; path?: string; repo?: string }, threadIdArg?: number, directoryArg?: string | { directory?: string; dir?: string; path?: string; repo?: string }): Promise<ChatSession | undefined> {
    let silent = false;
    let threadId = threadIdArg;
    let directoryInput: string | { directory?: string; dir?: string; path?: string; repo?: string } | undefined = directoryArg;
    if (typeof silentOrDirectory === "boolean") {
      silent = silentOrDirectory;
    } else if (typeof silentOrDirectory === "string") {
      directoryInput = silentOrDirectory;
    } else if (silentOrDirectory && typeof silentOrDirectory === "object") {
      if (typeof (silentOrDirectory as { silent?: unknown }).silent === "boolean") silent = (silentOrDirectory as { silent?: boolean }).silent as boolean;
      if ((silentOrDirectory as { threadId?: unknown }).threadId !== undefined) threadId = (silentOrDirectory as { threadId?: number }).threadId;
      directoryInput = (silentOrDirectory as { directory?: string; dir?: string; path?: string; repo?: string }) ?? directoryInput;
    }
    let directory: string;
    const normalizedDir =
      typeof directoryInput === "string"
        ? directoryInput
        : directoryInput
          ? directoryInput.directory ?? directoryInput.dir ?? directoryInput.path ?? directoryInput.repo
          : undefined;
    // Any user-supplied directory is confined to REPOS_DIRECTORY (or the
    // configured OpenCode directory). Without this, `/new /` or `/new ~/.ssh`
    // would make the whole filesystem "inside" the session's safe path.
    directory = confineSessionDirectory(config, normalizedDir);
    let model: { id: string; providerID: string; variant?: string } | undefined;
    try {
      const sessions = await oc.client.session.list();
      const list = (((sessions as { data?: unknown })?.data ?? (Array.isArray(sessions) ? sessions : [])) as unknown[]) as Array<{ model?: { id?: string; providerID?: string; variant?: string }; time?: { updated?: number } }>;
      const latest = [...list].sort((a: { time?: { updated?: number } }, b: { time?: { updated?: number } }) => (b?.time?.updated ?? 0) - (a?.time?.updated ?? 0))[0];
      if (latest?.model?.id && latest?.model?.providerID) model = { id: latest.model.id as string, providerID: latest.model.providerID as string, variant: latest.model.variant };
    } catch {
      // ignore
    }
    if (!model) model = await oc.defaultModel(directory);
    const session = await oc.createSession({ title: "Telegram session", directory, model, agent: "build" });
    const _s = session as { id?: string; sessionID?: string; data?: { id?: string } } | undefined;
    const sessionId = (_s?.id ?? _s?.sessionID ?? _s?.data?.id) as string;
    const title = (session as { title?: string })?.title ?? "Telegram session";
    const cs: ChatSession = { sessionId, directory, model, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, targetChatId: chatId, cotBuffer: "", cotCount: 0 };
    cs.topicTitle = store.topicTitleBySession.get(sessionId);
    refreshContextWindow(oc, cs, model);

    let targetThread = threadId;
    if (targetThread === undefined && topicsEnabled && chatId > 0) {
      try {
        const iconEmojiId = await tg.getDefaultTopicIconEmojiId().catch(() => undefined);
        const topic = await tg.createForumTopic(chatId, title.slice(0, 120), iconEmojiId);
        targetThread = topic.message_thread_id;
      } catch {
        // Topic creation may fail in non-forum chats; fall back to general chat.
      }
    }

    if (targetThread !== undefined) {
      cs.threadId = targetThread;
      cs.targetThreadId = targetThread;
      const route = store.routeKey(chatId, targetThread);
      // One topic = one session only in private chats. In groups a topic can
      // hold several sessions, so creating one must not retire the previous.
      const previous = sessionsByThread.get(route);
      if (previous && previous.sessionId !== sessionId && chatId >= 0) await retireSession(chatId, previous);
      for (const [key, existing] of sessionsByThread) if (key !== route && existing.sessionId === sessionId) sessionsByThread.delete(key);
      if (chatId >= 0) {
        for (const [sid, tid] of threadBySession) if (tid === targetThread && sid !== sessionId && (store.chatBySession.get(sid) ?? chatId) === chatId) threadBySession.delete(sid);
      }
      sessionsByThread.set(route, cs);
      threadBySession.set(sessionId, targetThread);
      saveThreads();
      cs.topicTitle = store.topicTitleBySession.get(sessionId);
      if (canRenameTopic(chatId) && cs.topicTitle !== title.slice(0, 120)) {
        try {
          await tg.editForumTopic(chatId, targetThread, title.slice(0, 120));
          cs.topicTitle = title.slice(0, 120);
          store.rememberTopicTitle(sessionId, title.slice(0, 120));
        } catch {
          // Topic titles are cosmetic; never block session creation on them.
        }
      } else {
        cs.topicTitle = title.slice(0, 120);
      }
    } else {
      const prev = sessionsByChat.get(chatId);
      if (prev && prev.sessionId !== sessionId && chatId >= 0) await retireSession(chatId, prev);
      sessionsByChat.set(chatId, cs);
    }

    sessionsById.set(sessionId, cs);
    rememberSessionChat(sessionId, chatId);
    rememberActiveRoute(chatId, targetThread, sessionId);
    if (!silent) {
      const sent = await tg
        .sendRichMessage(
          chatId,
          `${projectEmoji(directory)} <b>New session created</b>\n<code>${esc(sessionId)}</code>\nmodel: ${esc(model?.providerID ?? "")}/${esc(model?.id ?? "")}${model?.variant ? " (" + esc(model.variant) + ")" : ""}\ndir: <code>${esc(directory)}</code>`,
          threadOpts(targetThread),
        )
        .catch(() => undefined);
      if (sent?.message_id) store.rememberMessageSession(chatId, sent.message_id, sessionId);
    }
    return cs;
  }

  async function resolveThread(chatId: number, sessionId: string, threadId?: number, topicsEnabled?: boolean, title?: string): Promise<number | undefined> {
    let targetThread = threadId;
    if (targetThread === undefined && chatId > 0) {
      const mappedThread = threadBySession.get(sessionId);
      if (mappedThread !== undefined && (store.chatBySession.get(sessionId) ?? chatId) === chatId) {
        targetThread = mappedThread;
      }
    }
    if (targetThread === undefined && topicsEnabled && chatId > 0) {
      let topicTitle = title;
      if (topicTitle === undefined) {
        try {
          const session = await oc.client.session.get({ sessionID: sessionId });
          const s = session as { title?: string };
          topicTitle = (s?.title || sessionId).slice(0, 120);
        } catch {
          topicTitle = sessionId.slice(0, 120);
        }
      }
      try {
        const iconEmojiId = await tg.getDefaultTopicIconEmojiId().catch(() => undefined);
        const topic = await tg.createForumTopic(chatId, topicTitle, iconEmojiId);
        targetThread = topic.message_thread_id;
      } catch {
        // Topic creation may fail in non-forum chats; fall back to general chat.
      }
    }
    return targetThread;
  }

  async function bindTab(chatId: number, cs: ChatSession, targetThread?: number, opts?: { preserveTarget?: boolean }): Promise<void> {
    // A running session keeps answering where its prompt was sent, so its
    // target chat/topic must not be rewritten while it works.
    const preserveTarget = opts?.preserveTarget === true;
    if (targetThread !== undefined) {
      if (!preserveTarget) {
        cs.threadId = targetThread;
        cs.targetThreadId = targetThread;
      }
      const route = store.routeKey(chatId, targetThread);
      const previous = sessionsByThread.get(route);
      if (previous && previous.sessionId !== cs.sessionId && chatId >= 0) await retireSession(chatId, previous);
      for (const [key, existing] of sessionsByThread) {
        if (key !== route && existing.sessionId === cs.sessionId) sessionsByThread.delete(key);
      }
      // One topic = one session only in private chats; group topics keep every
      // session they have hosted so reply-to can still route to them.
      if (chatId >= 0) {
        for (const [sid, tid] of threadBySession) if (tid === targetThread && sid !== cs.sessionId && (store.chatBySession.get(sid) ?? chatId) === chatId) threadBySession.delete(sid);
      }
      sessionsByThread.set(route, cs);
      if (!preserveTarget) threadBySession.set(cs.sessionId, targetThread);
      saveThreads();
    } else {
      for (const [key, existing] of sessionsByThread) if (existing.sessionId === cs.sessionId) sessionsByThread.delete(key);
      const prev = sessionsByChat.get(chatId);
      if (prev && prev.sessionId !== cs.sessionId && chatId >= 0) await retireSession(chatId, prev);
      sessionsByChat.set(chatId, cs);
    }
  }

  async function syncTitle(chatId: number, cs: ChatSession, title: string, threadId?: number): Promise<number | undefined> {
    let targetThread = cs.targetThreadId ?? cs.threadId;
    if (targetThread === undefined) return targetThread;
    if (cs.topicTitle === title) return targetThread;
    if (!canRenameTopic(chatId)) return targetThread;
    try {
      await tg.editForumTopic(chatId, targetThread, title);
      cs.topicTitle = title;
      store.rememberTopicTitle(cs.sessionId, title);
    } catch {
      if (threadId === undefined) {
        try {
          const iconEmojiId = await tg.getDefaultTopicIconEmojiId().catch(() => undefined);
          const topic = await tg.createForumTopic(chatId, title, iconEmojiId);
          const oldTarget = targetThread;
          if (oldTarget !== undefined) sessionsByThread.delete(store.routeKey(chatId, oldTarget));
          threadBySession.delete(cs.sessionId);
          const newTarget = topic.message_thread_id;
          if (oldTarget !== undefined) activeSessionByRoute.delete(routeKey(chatId, oldTarget));
          cs.threadId = newTarget;
          cs.targetThreadId = newTarget;
          sessionsByThread.set(store.routeKey(chatId, newTarget), cs);
          threadBySession.set(cs.sessionId, newTarget);
          saveThreads();
          targetThread = newTarget;
        } catch {
          // keep the previous binding
        }
      }
    }
    return targetThread;
  }

  async function activateSession(chatId: number, sessionId: string, silent = true, threadId?: number): Promise<ChatSession | undefined> {
    let s: { location?: { directory?: string }; directory?: string; model?: { id: string; providerID: string; variant?: string }; title?: string } | undefined;
    let getError: unknown;
    try {
      s = await oc.client.session.get({ sessionID: sessionId }) as typeof s;
    } catch (err) {
      getError = err;
    }
    // The SDK may resolve with an error object instead of throwing, and during
    // a provider outage OpenCode reports "not found" for a session that is
    // still persisted locally. Use local state in either case.
    const looksMissing = !!getError || !s || !!(s as { error?: unknown }).error || !(s as { id?: string }).id;
    if (looksMissing) {
      const local = sessionsById.get(sessionId);
      const knownLocally = !!local || store.chatBySession.has(sessionId) || store.threadBySession.has(sessionId);
      if (!knownLocally) throw (getError ?? new Error(`Session not found: ${sessionId}`));
      s = { directory: local?.directory, title: local?.topicTitle ?? store.topicTitleBySession.get(sessionId) };
    }
    const directory = s?.location?.directory ?? s?.directory;
    const model = s?.model ? { id: s.model.id, providerID: s.model.providerID, variant: s.model.variant } : undefined;
    const fetchedTitle = String((s as { title?: string })?.title ?? "").trim().slice(0, 120);
    const title = fetchedTitle || sessionId;

    // Reuse the existing in-memory object when possible so tool details and
    // status state survive session restoration/switching.
    const existing = sessionsById.get(sessionId);
    const cs: ChatSession = existing ?? { sessionId, directory, model, buffer: "", reasoningBuffer: "", toolCalls: [], toolCallDetails: [], stopped: false, targetChatId: chatId, cotBuffer: "", cotCount: 0, topicTitle: store.topicTitleBySession.get(sessionId) };
    cs.sessionId = sessionId;
    cs.directory = directory;
    cs.model = model;
    // Resolve context window for the active model (cached, best-effort).
    refreshContextWindow(oc, cs, model);
    // A session with an open status card is still working: keep its buffers,
    // its target chat/topic and its "detached" flag so the card keeps
    // updating where the user started it.
    const busy = !!cs.statusMessageId && !cs.statusFinished;
    cs.detached = false;
    if (!busy) {
      cs.stopped = false;
      cs.targetChatId = chatId;
      cs.buffer = "";
      cs.reasoningBuffer = "";
      cs.toolCalls = [];
      cs.toolCallDetails = [];
      cs.activity = createTurnActivity();
      cs.sentArtifacts = new Set();
    }
    store.rememberSessionChat(sessionId, chatId);
    store.rememberLastChat(sessionId, chatId);
    // Prefer the title OpenCode currently reports over a stale stored one so
    // connecting immediately shows the real session name in the card header.
    cs.topicTitle = fetchedTitle || store.topicTitleBySession.get(sessionId) || cs.topicTitle;
    // Restore persisted COT (finished-turn reasoning history) if not already in memory.
    if (!cs.cotBuffer) cs.cotBuffer = store.getCotBuffer(sessionId) ?? "";
    if (!cs.cotCount) cs.cotCount = store.getCotCount(sessionId) ?? 0;

    // If this session was already tracked, retire its old status message so it
    // doesn't keep a stale Stop button when the session moves to another tab.
    const stale = sessionsById.get(sessionId);
    if (stale && stale !== cs) {
      if (stale.statusTimer) {
        clearInterval(stale.statusTimer);
        stale.statusTimer = undefined;
      }
      await finishStatus(chatId, stale).catch(() => {});
    }

    let targetThread = await resolveThread(chatId, sessionId, threadId, topicsEnabled, title);

    await bindTab(chatId, cs, targetThread, { preserveTarget: busy });

    if (targetThread !== undefined) {
      const newThread = await syncTitle(chatId, cs, title, threadId);
      if (newThread !== undefined) targetThread = newThread;
    }

    sessionsById.set(sessionId, cs);
    rememberSessionChat(sessionId, chatId);
    rememberActiveRoute(chatId, targetThread, sessionId);
    // The group fallback ("last session the user interacted with") must follow
    // explicit activations too, not only prompts.
    store.rememberLastInteracted(chatId, targetThread, sessionId);
    // A running session keeps answering where its prompt was sent.
    if (!busy) store.rememberDelivery(sessionId, chatId, targetThread);
    // In unified mode, keep the pinned dashboard (M1) aligned with the active session.
    if (settings?.get(chatId).displayMode === "unified" && dashboard) {
      await dashboard.ensure(chatId, targetThread, cs, { working: busy }).catch(() => {});
    }
    if (!silent) {
      const lastPrompt = store.lastPromptBySession.get(sessionId);
      const cot = store.getCotBuffer(sessionId);
      let text = `${sessionHeader(cs)}${projectEmoji(directory)} <b>Active session</b>\n<code>${esc(sessionId)}</code>\n${esc(title)}\nmodel: ${esc(model ? model.providerID + "/" + model.id : "default")}\ndir: <code>${esc(directory ?? "n/a")}</code>`;
      if (lastPrompt) text += `\n\n<b>Último prompt:</b> ${esc(clampText(lastPrompt, 200))}`;
      if (cot) text += `\n<b>COT:</b> ${esc(clampText(cot, 200))}`;
      const sent = await tg
        .sendRichMessage(chatId, text, {
          ...threadOpts(targetThread),
          reply_markup: {
            inline_keyboard: [
              [
                { text: "🧠 Models", callback_data: `panel:ms:${sessionId}` },
                { text: "📊 Status", callback_data: "panel:status" },
                { text: "🏠 Panel", callback_data: "panel:home" },
              ],
            ],
          },
        })
        .catch(() => undefined);
      if (sent?.message_id) store.rememberMessageSession(chatId, sent.message_id, sessionId);
    }
    return cs;
  }

  // Rebind the session that this exact tab had before a restart. Never creates.
  const restoreActiveSession = async (chatId: number, threadId?: number): Promise<ChatSession | undefined> => {
    const existing = getActiveSession(chatId, threadId);
    if (existing) return existing;

    // Restore the persisted binding for this exact tab.
    const mapped = activeSessionByRoute.get(routeKey(chatId, threadId));
    if (mapped) {
      logger.info("sessions", "restore.attempt", { sessionId: mapped, chatId, threadId });
      try {
        await activateSession(chatId, mapped, true, threadId);
        return getActiveSession(chatId, threadId);
      } catch (err) {
        const msg = String((err as { message?: string })?.message ?? err);
        const notFound = /session not found/i.test(msg) || (err as { _tag?: string })?._tag === "SessionNotFoundError" || (err as { name?: string })?.name === "SessionNotFoundError";
        if (notFound) {
          // The session no longer exists on the server; drop the stale binding
          // so we stop retrying and the user can create a new one.
          logger.warn("sessions", "restore.forget_binding", { sessionId: mapped, chatId, threadId, error: msg });
          console.warn("[session] session gone, forgetting binding", mapped);
          store.forgetSession(mapped);
          activeSessionByRoute.delete(routeKey(chatId, threadId));
          sessionsByThread.delete(routeKey(chatId, threadId));
          sessionsByChat.delete(chatId);
          saveThreads();
          return undefined;
        }
        // Keep the persisted binding on transient failures so a restart
        // does not silently unlink the session; the next interaction retries.
        logger.warn("sessions", "restore.failed_keep_binding", { sessionId: mapped, chatId, threadId, error: msg });
        console.error("[session] restore failed (keeping binding)", mapped, err);
        return getActiveSession(chatId, threadId);
      }
    }

    // One-time migration for installs that predate active.json: threads.json
    // already records which session belongs to each topic. Also try every
    // session still marked active in this route, so a group with several tabs
    // recovers even when the latest one cannot be restored.
    const activeIds = [...(store.activeSessionsByRoute.get(routeKey(chatId, threadId)) ?? [])];
    const threadCandidates = threadId !== undefined
      ? [...threadBySession.entries()]
        .filter(([sid, tid]) => tid === threadId && (store.chatBySession.get(sid) ?? chatId) === chatId)
        .map(([sid]) => sid)
      : [];
    const candidates = [...new Set([...activeIds, ...threadCandidates])];
    for (const sid of candidates) {
      try {
        await activateSession(chatId, sid, true, threadId);
        return getActiveSession(chatId, threadId);
      } catch {
        // try the next candidate
      }
    }

    return undefined;
  };

  // Used only when a prompt needs a session: reuse the tab binding or create a
  // dedicated session. Commands use restoreActiveSession so they never spawn
  // sessions as a side effect.
  /**
   * Resolve a session for /retry even when the current tab has no binding.
   * Falls back to the most recently used session in this chat (any topic) that
   * has a recorded prompt, so /retry works from the General topic too.
   */
  const resolveSessionForRetry = async (chatId: number, threadId?: number): Promise<ChatSession | undefined> => {
    const direct = await restoreActiveSession(chatId, threadId);
    if (direct) return direct;
    const candidates = [...store.sessionsById.values()]
      .filter((cs) => cs.targetChatId === chatId || store.lastChatBySession.get(cs.sessionId) === chatId)
      .sort((a, b) => (b.promptStartTime ?? 0) - (a.promptStartTime ?? 0));
    for (const cs of candidates) {
      try {
        const activated = await activateSession(chatId, cs.sessionId, true, threadId);
        if (activated) return activated;
      } catch {
        // Try the next candidate.
      }
    }
    return undefined;
  };

  const ensureActiveSession = async (chatId: number, threadId?: number): Promise<ChatSession | undefined> => {
    const restored = await restoreActiveSession(chatId, threadId);
    if (restored) return restored;
    // In groups, do not silently spawn sessions on replies; require an
    // explicit activation to avoid cross-project surprises.
    if (chatId < 0) return undefined;
    await createNewSession(chatId, true, threadId);
    return getActiveSession(chatId, threadId);
  };

  // OpenCode renames sessions automatically (e.g. after the first prompt).
  // Mirror that title into the Telegram tab so both always match.
  const syncTopicTitle = async (chatId: number, s: ChatSession) => {
    const threadId = s.targetThreadId ?? s.threadId ?? store.threadBySession.get(s.sessionId);
    try {
      const res = await oc.client.session.get({ sessionID: s.sessionId });
      const title = String((res as { title?: string })?.title ?? "").trim().slice(0, 120);
      if (!title) { logger.breadcrumb("sessions", "syncTopicTitle.skip", { sessionId: s.sessionId, reason: "empty-title" }); return; }
      // Mirror OpenCode's title into the card header EVEN WHEN there is no
      // Telegram topic to rename. Previously this returned early on no-thread
      // and the header fell back to the directory basename (e.g. the user saw
      // "zig-ai-clean" instead of the real session title "AtlasKV").
      if (s.topicTitle !== title) {
        s.topicTitle = title;
        store.rememberTopicTitle(s.sessionId, title);
      }
      // No forum topic in this chat: nothing to rename. Expected, not a warning.
      if (!threadId) { logger.debug("sessions", "syncTopicTitle.skip(no-thread)", s.sessionId); return; }
      s.threadId = threadId;
      s.targetThreadId = threadId;
      // Always attempt the rename (idempotent on Telegram's side): the cached
      // topicTitle may be stale (e.g. after testing or a bot switch).
      const targetChat = s.targetChatId ?? chatId;
      if (!canRenameTopic(targetChat)) return;
      await tg.editForumTopic(targetChat, threadId, title);
      logger.breadcrumb("sessions", "syncTopicTitle.done", { sessionId: s.sessionId, threadId, title });
    } catch {
      // Cosmetic only: never fail a turn because a topic title could not be updated.
    }
  };

  const cleanupStaleSessions = async (maxAgeDays = 30): Promise<void> => {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    try {
      const res = await oc.client.session.list({ limit: 500, order: "desc" });
      const list = ((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as Array<{ id?: string; time?: { updated?: number } }>;
      for (const s of list) {
        const id = s?.id;
        const updated = s?.time?.updated ?? 0;
        if (id && updated && updated < cutoff) {
          try { await oc.archiveSession(id, true); } catch { /* ignore */ }
        }
      }
    } catch (err) {
      console.error("[cleanup] stale sessions failed", err);
    }
  };
  const listRepoDirectoriesForConfig = (): string[] => listRepoDirectories(config);

  const cleanupStaleAttachments = async (maxAgeDays = 1): Promise<void> => {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const root = "/tmp/opencode/attachments";
    try {
      const entries = readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = join(root, entry.name);
        let files;
        try { files = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const f of files) {
          if (!f.isFile()) continue;
          const fp = join(dir, f.name);
          try {
            const st = statSync(fp);
            if (st.mtimeMs < cutoff) rmSync(fp, { force: true });
          } catch { /* ignore */ }
        }
      }
    } catch { /* root may not exist */ }
  };

  return { createNewSession, activateSession, retireSession, restoreActiveSession, resolveSessionForRetry, ensureActiveSession, syncTopicTitle, cleanupStaleSessions, cleanupStaleAttachments, resolveThread, bindTab, syncTitle, getReposDirectory: () => getReposDirectory(config), listRepoDirectories: listRepoDirectoriesForConfig };
}
