import type { BotDeps } from "./context.js";
import type { TelegramUpdate } from "./telegram.js";
import { join } from "node:path";
import { handleCallback } from "./callbacks.js";
import { handleMessage } from "./messages.js";
import { handleWidgetQuery } from "./widgets.js";
import { CALLBACK_ACK_WATCHDOG_MS, POLL_BACKOFF_MS } from "./constants.js";
import { dtrace } from "./debuglog.js";
import { jsonRead, jsonWrite } from "./db.js";

let stopRequested = false;
export function requestStopPolling(): void { stopRequested = true; }

export async function processUpdate(deps: BotDeps, update: TelegramUpdate): Promise<void> {
  const { metrics } = deps;
  const updId = update.update_id;
  dtrace("upd", "process", { updateId: updId, msg: !!update.message, cb: !!update.callback_query, widget: !!update.widget_query });
  try {
    if (update.widget_query || update.shared_widget_query) {
      await handleWidgetQuery(deps, (update.widget_query ?? update.shared_widget_query)! as any);
      return;
    }
    if (update.callback_query) {
      const started = Date.now();
      // The tap expires within seconds and the button spins until it is
      // answered. Handlers usually answer themselves with a useful toast; if
      // one takes too long, answer silently so the spinner stops. A later
      // specific answer is a no-op (TelegramClient dedupes answered queries).
      const ack = setTimeout(() => {
        void deps.tg.answerCallbackQuery(update.callback_query!.id).catch(() => {});
      }, CALLBACK_ACK_WATCHDOG_MS);
      try {
        await handleCallback(deps, update.callback_query);
      } finally {
        clearTimeout(ack);
      }
      const elapsed = Date.now() - started;
      if (elapsed > 2000) {
        console.warn("[callbacks] slow handler", { data: update.callback_query.data, elapsed });
        metrics?.recordError?.(`slow callback ${update.callback_query.data}: ${elapsed}ms`);
      }
      return;
    }

    if (update.message) {
      await handleMessage(deps, update.message);
    }
  } catch (err) {
    console.error("[update]", err);
    metrics?.recordError(String(err));
  }
}

const chatQueues = new Map<string, Promise<void>>();
const callbackQueues = new Map<string, Promise<void>>();
/** Every dispatched update, including callbacks and widgets, in flight. */
const inFlight = new Set<Promise<void>>();

/**
 * Dispatch one polled update without ever blocking the polling loop.
 *
 * Messages are serialized per chat/topic so two rapid prompts cannot race on
 * the same ChatSession object (that caused duplicated, lost and cross-turn
 * answers). Callbacks have their OWN queue: a button tap must not wait behind
 * a slow message handler (voice transcription, prompt dispatch) until Telegram
 * expires the query. Callbacks still serialize among themselves per route.
 *
 * `onSettled` is invoked once the update handler has actually finished; the
 * polling loop uses it to confirm the offset only AFTER processing, so a
 * crash cannot silently drop a prompt whose offset was already persisted.
 */
export function dispatchPolledUpdate(
  deps: BotDeps,
  update: TelegramUpdate,
  onSettled?: () => void,
): void {
  const chatId = update.callback_query?.message?.chat?.id ?? update.message?.chat?.id ?? update.widget_query?.chat?.id ?? 0;
  const threadId = update.callback_query?.message?.message_thread_id ?? update.message?.message_thread_id ?? 0;
  const key = `${chatId}:${threadId}`;
  const settle = () => { try { onSettled?.(); } catch { /* never break the queue */ } };

  let task: Promise<void>;
  if (update.message || update.callback_query) {
    const queues = update.callback_query ? callbackQueues : chatQueues;
    const previous = queues.get(key) ?? Promise.resolve();
    task = previous
      .then(() => processUpdate(deps, update))
      .then(settle, (err) => { console.error("[update]", err); settle(); });
    queues.set(key, task);
    void task.then(() => {
      if (queues.get(key) === task) queues.delete(key);
    });
  } else {
    task = processUpdate(deps, update).then(settle, (err) => { console.error("[update]", err); settle(); });
  }
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
}

/** Telegram long-polling loop. Dispatches callbacks and messages. */
export async function startPolling(deps: BotDeps): Promise<void> {
  const { tg, metrics, store } = deps;
  // A loop restarted in the same process (tests, mode switch) must poll again.
  stopRequested = false;
  const botId = deps.me?.id as number | undefined;
  const offsetFile = join(store.dataDir, "telegram_offset.json");
  let offset = loadOffset(offsetFile, botId);
  const seen = new Set<number>();

  // Updates settle out of order across chats (each route has its own queue):
  // never move the persisted offset backwards or Telegram would replay an
  // already-processed update after a restart.
  let persistedOffset = -1;
  const saveOffset = (value: number) => {
    if (value <= persistedOffset) return;
    persistedOffset = value;
    try {
      jsonWrite(offsetFile, { offset: value, botId }, false);
    } catch (err) {
      console.error("[poll] could not persist offset", err);
    }
  };

  // Persist bot identity even when no updates arrive yet, so future bot changes
  // can be detected reliably.
  saveOffset(offset);

  // Let any stale long-poll connection from a previous process expire before
  // we start polling (avoids 409 Conflict on restart).
  await new Promise((r) => setTimeout(r, 3000));

  let consecutiveFailures = 0;
  while (!stopRequested) {
    let updates: Awaited<ReturnType<typeof tg.getUpdates>> = [];
    try {
      updates = await tg.getUpdates(offset, 5);
      consecutiveFailures = 0;
      dtrace("poll", "getUpdates", { askedOffset: offset, returned: updates.length, ids: updates.map((u) => u.update_id) });
    } catch (err) {
      consecutiveFailures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[poll] getUpdates failed (${consecutiveFailures}): ${msg}`);
      metrics?.recordError(msg);
      const wait = Math.min(30000, POLL_BACKOFF_MS * Math.pow(2, Math.min(consecutiveFailures - 1, 4)));
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }

    for (const u of updates) {
      // Skip updates that were already confirmed before a restart and
      // duplicates that Telegram may redeliver. This prevents replaying an
      // old user prompt after a reload.
      if (u.update_id < offset || seen.has(u.update_id)) continue;
      offset = u.update_id + 1;
      seen.add(u.update_id);
      if (seen.size > 2000) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      const confirmed = offset;
      metrics?.inc("updates");
      dtrace("poll", "dispatch", { updateId: u.update_id, confirmedOffset: confirmed });
      dispatchPolledUpdate(deps, u, () => { dtrace("poll", "settled", { updateId: u.update_id }); saveOffset(confirmed); });
    }
  }
}

function loadOffset(file: string, botId?: number): number {
  try {
    const parsed = jsonRead<{ offset?: unknown; botId?: unknown }>(file, "poll");
    if (!parsed) return 0;
    const storedBotId = Number(parsed?.botId);
    if (botId && Number.isFinite(storedBotId) && storedBotId > 0 && storedBotId !== botId) {
      console.warn(`[poll] telegram bot changed (${storedBotId} -> ${botId}); resetting update offset`);
      return 0;
    }
    const value = Number(parsed?.offset);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** Wait for in-flight update handlers to finish (used on shutdown). */
export async function drainPolledUpdates(): Promise<void> {
  const pending = [...chatQueues.values(), ...inFlight];
  await Promise.allSettled(pending);
}
