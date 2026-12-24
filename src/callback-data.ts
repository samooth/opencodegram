/**
 * Telegram Bot API §6: `callback_data` is limited to 1-64 BYTES (UTF-8).
 *
 * `fitCallbackValue` returns `prefix + value` when it fits; otherwise it stores
 * `value` in a short-lived in-memory registry and returns a short opaque ref.
 * `resolveCallbackValue` transparently recovers the real value at click time.
 *
 * Refs are best-effort for long values: a restart between rendering a keyboard
 * and clicking it makes an over-long value expire; short payloads need no
 * registry and work as before. The registry is bounded and TTL-pruned.
 */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

type CallbackRef = { value: string; createdAt: number };

const REF_PREFIX = "~";
const REF_TTL_MS = 30 * 60_000;
const REF_MAX = 500;
const refs = new Map<string, CallbackRef>();

function pruneRefs(): void {
  const cutoff = Date.now() - REF_TTL_MS;
  for (const [key, ref] of refs) {
    if (ref.createdAt < cutoff) refs.delete(key);
  }
  while (refs.size > REF_MAX) {
    const oldest = refs.keys().next();
    if (oldest.done) break;
    refs.delete(oldest.value);
  }
}

function makeRefId(): string {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${REF_PREFIX}${id}`;
}

export function fitCallbackValue(prefix: string, value: string, maxBytes = 64): string {
  const raw = String(value ?? "");
  const full = `${prefix}${raw}`;
  if (byteLength(full) <= maxBytes) return full;
  pruneRefs();
  let key = `${prefix}${makeRefId()}`;
  while (refs.has(key)) key = `${prefix}${makeRefId()}`;
  refs.set(key, { value: raw, createdAt: Date.now() });
  pruneRefs();
  return key;
}

export function resolveCallbackValue(prefix: string, value: string): string {
  const token = String(value ?? "");
  if (!token.startsWith(REF_PREFIX)) return token;
  pruneRefs();
  const hit = refs.get(`${prefix}${token}`);
  return hit?.value ?? token;
}

/** Prefix for opening the sessions picker scoped to a session's repository. */
export const SESSIONS_CALLBACK_PREFIX = "panel:sessions:";

/** Callback data for a Sessions button: scoped to the session when known. */
export function sessionsCallback(sessionId?: string): string {
  return sessionId ? fitCallbackValue(SESSIONS_CALLBACK_PREFIX, sessionId) : "panel:sessions";
}

/** Prefix used to stash folder (repo) names too long for a callback. */
export const SESSION_FOLDER_TOKEN = "sf:";

export function folderCallbackToken(folder: string): string {
  return fitCallbackValue(SESSION_FOLDER_TOKEN, folder);
}

export function resolveFolderCallbackToken(token: string): string {
  const bare = token.startsWith(SESSION_FOLDER_TOKEN) ? token.slice(SESSION_FOLDER_TOKEN.length) : token;
  return resolveCallbackValue(SESSION_FOLDER_TOKEN, bare);
}
