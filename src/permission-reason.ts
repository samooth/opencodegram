import type { BotDeps } from "./context.js";
import { esc } from "./util.js";

export const PERMISSION_REASON_TIMEOUT_MS = 2 * 60_000;

function reasonRouteKey(deps: BotDeps, chatId: number, threadId: number | undefined): string {
  return deps.store.routeKey(chatId, threadId);
}

function clearTimeoutHandle(info: { timeoutHandle?: ReturnType<typeof setTimeout> }): void {
  if (info.timeoutHandle) clearTimeout(info.timeoutHandle);
  info.timeoutHandle = undefined;
}

/** Reject a pending permission and forward an optional user reason as `message`. */
export async function rejectPermissionWithReason(
  deps: BotDeps,
  requestId: string,
  reason?: string,
  requestedBy?: number,
): Promise<boolean> {
  const info = deps.pendingPermissions.get(requestId);
  if (!info || info.decided) return false;
  if (requestedBy !== undefined && info.requestedBy !== undefined && info.requestedBy !== requestedBy) return false;

  const routeKey = reasonRouteKey(deps, info.chatId, info.threadId);
  info.decided = true;
  clearTimeoutHandle(info);

  try {
    await deps.oc.replyPermission(info.sessionId, requestId, "reject", reason?.trim() || undefined);
  } catch (err) {
    // Keep the permission retryable. A failed Telegram-agnostic OpenCode reply
    // must not erase the pending request or pretend it was rejected.
    info.decided = false;
    schedulePermissionReasonTimeout(deps, requestId);
    throw err;
  }

  if (deps.awaitingReason.get(routeKey) === requestId) deps.awaitingReason.delete(routeKey);
  deps.pendingPermissions.delete(requestId);

  if (info.messageId) {
    const reasonHtml = reason?.trim() ? `\nReason: ${esc(reason.trim())}` : "";
    await deps.tg
      .editRichMessage(info.chatId, info.messageId, `<b>Permission rejected</b>\n<i>${esc(info.label)}</i>\n<code>${esc(info.resource)}</code>${reasonHtml}`)
      .catch(() => {});
  }
  return true;
}

export async function consumePermissionReason(
  deps: BotDeps,
  chatId: number,
  threadId: number | undefined,
  requestedBy: number | undefined,
  reason: string,
): Promise<boolean> {
  const key = reasonRouteKey(deps, chatId, threadId);
  const requestId = deps.awaitingReason.get(key);
  if (!requestId) return false;
  const info = deps.pendingPermissions.get(requestId);
  if (info?.requestedBy !== undefined && info.requestedBy !== requestedBy) return false;
  return await rejectPermissionWithReason(deps, requestId, reason, requestedBy);
}

export function schedulePermissionReasonTimeout(deps: BotDeps, requestId: string, timeoutMs = PERMISSION_REASON_TIMEOUT_MS): void {
  const info = deps.pendingPermissions.get(requestId);
  if (!info || info.decided) return;
  clearTimeoutHandle(info);
  info.timeoutHandle = setTimeout(() => {
    void rejectPermissionWithReason(deps, requestId).catch((err) => {
      console.warn("[permission] reject-with-reason timeout failed", err);
    });
  }, timeoutMs);
}
