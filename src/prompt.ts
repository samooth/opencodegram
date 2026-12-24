import type { BotDeps, SendFn } from "./context.js";
import { sessionsCallback } from "./callback-data.js";
import { t, type Locale } from "./i18n.js";
import type { ChatSession } from "./types.js";
import { esc, sessionHeader } from "./util.js";
import { logger } from "./logger.js";
import { cancelAutoRetry, notePromptSent } from "./autoretry.js";
import { clearRetryNotice, preparePromptTurn } from "./events.js";
import { STATUS_EDIT_INTERVAL_MS } from "./constants.js";

/** Report a prompt/turn error with a model-switch button when it looks like a limit. */
async function reportPromptError(
  deps: BotDeps,
  chatId: number,
  s: ChatSession,
  text: string,
  send: SendFn,
): Promise<void> {
  const errMsg = String(text);
  const isLimit = /limit|usage|quota|provider|subscribe|free/i.test(errMsg);
  const loc: Locale = deps.settings?.get?.(chatId)?.locale === "en" ? "en" : "es";
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [[
    { text: "🧠 Cambiar modelo", callback_data: `panel:ms:${s.sessionId}` },
    { text: t("sessions", loc), callback_data: sessionsCallback(s.sessionId) },
  ]];
  const opts = isLimit
    ? { ...deps.store.threadOptsFor(s), reply_markup: { inline_keyboard: keyboard } }
    : deps.store.threadOptsFor(s);
  const sent = await send(`${sessionHeader(s)}❌ ${esc(errMsg)}`, opts) as { message_id?: number } | undefined;
  if (sent?.message_id) deps.store.rememberMessageSession(chatId, sent.message_id, s.sessionId);
}

/**
 * Mark the session busy, start the status card and dispatch the prompt.
 * Errors are reported in the same tab without rejecting the caller.
 *
 * Every manual prompt entry point (Telegram message, media, retry button,
 * /retry, custom reply buttons and the prompt queued behind a session picker)
 * MUST go through this funnel so turn bookkeeping is identical.
 */
export async function startPrompt(
  deps: BotDeps,
  chatId: number,
  replyThread: number | undefined,
  s: ChatSession,
  text: string,
  send: SendFn,
  files?: Array<{ uri: string; name: string }>,
): Promise<void> {
  const { oc, store, status } = deps;
  const { startStatus, updateStatus, finishStatus } = status;
  try {
    // Do NOT cancel an in-progress turn here: OpenCode serialises prompts per
    // session and emits one text.ended per prompt. Cancelling made each new
    // prompt discard the previous turn's answer (the user saw "no response").
    preparePromptTurn(deps, chatId, replyThread, s, text);
    notePromptSent(s.sessionId, text);
    // A manual prompt supersedes any pending auto-retry: cancel it and drop its
    // notice message so the new turn does not race with a stale retry (which
    // used to duplicate the previous turn and interleave the rate-limit warning).
    cancelAutoRetry(s.sessionId);
    clearRetryNotice(s.sessionId);
    await startStatus(chatId, s);
    if (s.statusMessageId) store.rememberMessageSession(chatId, s.statusMessageId, s.sessionId);
    s.statusTimer = setInterval(() => {
      updateStatus(chatId, s).catch((err) => logger.warn("messages", "status update failed", String(err)));
    }, STATUS_EDIT_INTERVAL_MS);
    void oc.prompt(s.sessionId, text, files).catch(async (err) => {
      if (s.statusTimer) {
        clearInterval(s.statusTimer);
        s.statusTimer = undefined;
      }
      await finishStatus(chatId, s).catch((err) => logger.warn("messages", "finishStatus failed", String(err)));
      await reportPromptError(deps, chatId, s, String(err), send);
    });
  } catch (err) {
    if (s.statusTimer) {
      clearInterval(s.statusTimer);
      s.statusTimer = undefined;
    }
    await finishStatus(chatId, s).catch((err) => logger.warn("messages", "finishStatus failed", String(err)));
    await reportPromptError(deps, chatId, s, String(err), send);
  }
}
