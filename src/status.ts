import { t } from "./i18n.js";
import { sessionsCallback } from "./callback-data.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSession, CardView } from "./types.js";
import { pendingEditsKey, type SessionStore } from "./store.js";
import { collapseFlagsFor, type ChatSettings } from "./settings.js";
import { isEditTool, isTodoTool, extractEditFile, formatEditDiff, editStats } from "./editutil.js";
import { clampText, colorDiff, copyTextButton, esc, isFormTool, markdownToHtml, sessionHeader, shortSessionId, stripAgentMonologue, stripRestatedPrompt, threadOpts, toolIcon, truncate, truncateMiddle } from "./util.js";
import { throttleGap } from "./ratethrottle.js";
import { RICH_MESSAGE_LIMIT, STATUS_BACKGROUND_GAP_MS, STATUS_MIN_UPDATE_GAP_MS } from "./constants.js";
import { dtrace, debugTraceEnabled } from "./debuglog.js";
import { hasPendingUserPrompt } from "./events.js";
import { renderResourceBlock } from "./resources.js";
import { recordTurnStatFromSession } from "./stats.js";
import { activityModeFor, closeOpen, createTurnActivity, renderActivity } from "./activity.js";
import { renderTodos } from "./todos.js";
import { capDiff, detectTestRun, getToolSummary, isShellTool, lastReasoning, parseToolInput, relativeEditPath, renderLiveAnswer, renderToolStats, renderVirtualShell, renderThinkingBottom, renderLatestToolBottom, renderTurnReceipt, renderTurnFooter, renderBusBlock, renderSkillBlock, shortToolArg, summarizeEdits, turnTelemetry, StatusDeps } from "./status-render.js";

export type StatusManager = ReturnType<typeof createStatusManager>;

/** Whether the card shows the compact activity section at all. */
function showActivitySection(settings: ChatSettings): boolean {
  return settings.showThinking || settings.showTools || settings.showLatestThought;
}

/** Show which subagent sessions belong to this turn, not just a counter. */
function renderSubagentBlock(s: ChatSession, store: SessionStore | undefined): string {
  const subs = store?.getActiveSubagents?.(s.sessionId);
  if (!subs?.total) return "";
  const head = `🤖 <b>Subagentes (${subs.total})</b>${subs.busy ? ` · ${subs.busy} activo${subs.busy === 1 ? "" : "s"}` : ""}`;
  const lines = subs.children.map((c) => {
    const icon = c.busy ? "⏳" : "✅";
    const title = c.title?.trim() ? ` · ${esc(truncateMiddle(c.title.trim(), 60))}` : "";
    return `<p>${icon} <code>ID: ${esc(shortSessionId(c.sessionId))}</code>${title}${c.busy ? " activo" : ""}</p>`;
  });
  return `<blockquote>${head}${lines.join("")}</blockquote>`;
}

/**
 * Accumulate every answer produced in the current turn. OpenCode ends a
 * streamed step before each tool call, so `s.buffer` alone shows only the last
 * fragment; the completed fragments are already stored as `answer` transcript
 * blocks. Showing both keeps the whole answer visible while the turn works.
 */
function liveAnswerHtml(s: ChatSession, store: SessionStore | undefined, cap: number): { html: string; preview: string } | undefined {
  const blocks = store?.getTranscript?.(s.sessionId) ?? [];
  // Only blocks explicitly stamped with this turn. Untagged answers come from
  // older/restored turns and otherwise show up in every new card.
  const parts = blocks
    .filter((b) => b.kind === "answer" && s.turnSeq !== undefined && b.turn === s.turnSeq)
    .map((b) => b.text.trim())
    .filter(Boolean);
  const streaming = s.buffer?.trim() ?? "";
  if (streaming && !parts.some((p) => streaming.startsWith(p.slice(0, 100)))) parts.push(streaming);
  const combined = parts.join("\n\n").trim();
  if (!combined) return undefined;
  return {
    html: renderLiveAnswer(combined, cap),
    preview: combined.split("\n").map((l) => l.trim()).find(Boolean) ?? "",
  };
}

/** One collapsible section with every edited file, rendered inside the card. */
function renderEditSection(chatId: number, s: ChatSession, settings: ChatSettings, store?: SessionStore): string {
  const snap = s.transcriptMessageId ? store?.getPendingEditsSnapshot?.(chatId, s.transcriptMessageId) : undefined;
  const details = snap?.edits?.length ? snap.edits : s.toolCallDetails.filter((d) => isEditTool(d.name, d.input));
  if (!details.length) return "";
  const collapsed = s.editsCollapsed !== false;
  const rows = [`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:edits:${esc(s.sessionId)}">✏️ Cambios (${details.length}) ${collapsed ? "▸" : "▾"}</tg-button></tg-button-row>`];
  if (!collapsed) {
    const blocks = details.map((d, idx) => {
      const file = relativeEditPath(s, extractEditFile(d.input) ?? `edit ${idx + 1}`);
      const { added, removed } = editStats(d.input);
      const diff = capDiff(formatEditDiff(d.input, settings.diffStyle, s.directory), 12);
      return `<p>✏️ <b>${esc(file)}</b> · +${added} −${removed}</p>` +
        (diff.trim() ? `<blockquote><pre><code class="language-diff">${colorDiff(diff)}</code></pre></blockquote>` : "") +
        `<tg-button-row align="left"><tg-button type="callback_data" style="link" data="editfile:${idx}">📄 Abrir</tg-button></tg-button-row>`;
    });
    rows.push(`<blockquote>${blocks.join("\n")}</blockquote>`);
  }
  return rows.join("");
}

export function createStatusManager({ tg, threadOptsFor, getSettings, pendingEdits, rememberCot, rememberStatusMessage, forgetStatusMessage, store, transcript, dashboard, mcpEvents, ocActiveSessionIds }: StatusDeps) {
  // Live snapshots only seed the edit buttons of the latest cards. Bound the map
  // like the persisted store does; otherwise a long-lived process accumulates
  // one ChatSession per finished turn forever.
  const LIVE_PENDING_EDITS_MAX = 100;
  const rememberLiveEdits = (key: string, s: ChatSession): void => {
    pendingEdits.delete(key);
    pendingEdits.set(key, s);
    while (pendingEdits.size > LIVE_PENDING_EDITS_MAX) {
      const oldest = pendingEdits.keys().next();
      if (oldest.done) break;
      pendingEdits.delete(oldest.value);
    }
  };

  /**
   * Live strip for the session card. Latest tool and thought are shown at the
   * bottom of the message (above resource indicators) for readability.
   */
  /**
   * TODO checklist, only on the turn where the list changed. It used to be
   * repeated on every card edit, cluttering the view with stale tasks.
   */
  const todosForCard = (s: ChatSession): string => {
    const todos = store?.getTodos?.(s.sessionId) ?? [];
    if (!todos.length) return "";
    const signature = JSON.stringify(todos);
    if (signature !== s.lastTodosSignature) {
      s.lastTodosSignature = signature;
      s.todosChangedTurn = s.turnSeq;
    }
    if (s.todosChangedTurn !== s.turnSeq) return "";
    return renderTodos(todos, { hideCompleted: true });
  };

  const renderLiveParts = (s: ChatSession, settings: ChatSettings, unified: boolean): { top: string; bottom: string } => {
    // Compact mode (phone) has a tight budget. Cap each block so ALL sections
    // stay visible instead of slicing the whole strip to its tail (which used
    // to hide reasoning/activity/shell and leave only the partial text).
    const activityMode = activityModeFor(settings);
    const customActivity = activityMode !== "grouped";
    const compact = settings.compactCard && !s.cardMenuExpanded && !s.readingMode;
    const reasoningCap = compact ? 220 : 600;
    // Timeline layouts use link buttons with full markup per row, so their
    // compact budget is larger than the grouped quote budget.
    const activityCap = compact ? (customActivity ? 900 : 220) : (customActivity ? 1600 : 450);
    const shellCap = compact ? 200 : 400;
    // Blocks hidden via their link give their budget to the answer, so hiding
    // reasoning/thoughts/shell makes more room for the user-visible text.
    const hiddenBudget =
      (s.reasoningCollapsed ? reasoningCap : 0) +
      (s.thoughtsCollapsed && !customActivity ? activityCap : 0) +
      (s.shellCollapsed ? shellCap : 0);
    const basePartial = settings.cardVerbosity === "low" ? 200 : settings.cardVerbosity === "high" ? 800 : (unified ? 600 : 400);
    const partialCap = basePartial + hiddenBudget;
    const lines: string[] = [];
    // Header (name · id · model · 🎯turn) is added by the transcript manager.
    // Right below it: the prompt. The live clock/context/speed goes at the
    // very bottom with the tool stats.
    const telemetry = turnTelemetry(s, Date.now(), settings.showTokenSpeed);
    // Use the prompt bound to THIS turn by beginTurn(), not the global
    // lastPromptBySession (which can be overwritten by non-user events and
    // showed the assistant's own previous answer in the card).
    const prompt = (s.turnSeq !== undefined ? store?.getTurnPrompt?.(s.sessionId, s.turnSeq) : undefined)
      ?? store?.lastPromptBySession.get(s.sessionId);
    const liveState = s.stopped ? "⏹" : s.lastTurnError ? "⚠️" : "⏳";
    if (prompt?.trim()) lines.push(`<p><i>${liveState} ${esc(truncateMiddle(prompt.trim(), 100))}</i></p>`);
    // Each live section is its OWN collapsible block, so the user can follow
    // thoughts, reasoning and tools independently as they stream in.
    // 💭 Pensamiento (compact activity: thoughts, reads, tools) goes first;
    // the model's raw reasoning stays right below it.
    // The dedicated shell block owns shell entries: hide them here to avoid
    // printing the same commands twice.
    const activityVisible = showActivitySection(settings);
    const timelineOwnsShells = customActivity && activityVisible && !!s.activity?.entries.some((e) => e.kind === "shell");
    const activityBlock = renderActivity(s.activity, settings.cardVerbosity, false, Date.now(), s.activityExpanded === true, settings.showShell, activityMode, s.sessionId);
    if (activityBlock && activityVisible) {
      if (customActivity) {
        lines.push(compact ? clampText(activityBlock, activityCap).replace(/\n…$/, "") : activityBlock);
      } else {
        const collapsed = s.thoughtsCollapsed === true;
        lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:thoughts:${s.sessionId}">💭 Pensamiento ${collapsed ? "▸" : "▾"}</tg-button></tg-button-row>`);
        if (!collapsed) {
          // renderActivity has its own budget; in compact mode cap it here so
          // thoughts stay as a short preview instead of being deleted later.
          lines.push(compact ? clampText(activityBlock, activityCap).replace(/\n…$/, "") : activityBlock);
        } else {
          // Always show at least the counts summary so thoughts are visible
          // even when the detailed rows are folded away.
          const summary = activityBlock.match(/^<p>[\s\S]*?<\/p>/)?.[0] ?? "";
          if (summary) lines.push(summary);
          const preview = stripAgentMonologue(s.activity?.entries.filter((e) => e.kind === "thought").slice(-1)[0]?.detail?.trim() ?? "");
          if (preview) lines.push(`<blockquote expandable><i>${esc(truncateMiddle(preview, 140))}</i></blockquote>`);
        }
      }
    }
    // 🧠 Razonamiento (live reasoning buffer, streamed from the model).
    const liveReasoning = stripAgentMonologue(s.reasoningBuffer.trim());
    const reasoningNote = "🔒 <i>Razonamiento no disponible: cifrado por el proveedor.</i>";
    if (settings.showThinking && s.reasoningUnavailable && !liveReasoning) lines.push(reasoningNote);
    if (settings.showThinking && liveReasoning) {
      const collapsed = s.reasoningCollapsed === true;
      lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:reasoning:${s.sessionId}">🧠 Razonamiento ${collapsed ? "▸" : "▾"}</tg-button></tg-button-row>`);
      if (!collapsed) {
        const tail = liveReasoning.slice(-reasoningCap);
        lines.push(`<blockquote>${markdownToHtml(tail)}</blockquote>`);
      } else {
        // Keep a one-line preview: a collapsed section with zero content made
        // the user feel reasoning/thoughts were missing entirely.
        const preview = liveReasoning.split("\n").filter(Boolean).pop() ?? "";
        if (preview) lines.push(`<blockquote expandable>${esc(truncateMiddle(preview, 120))}</blockquote>`);
      }
    }
    if (!activityBlock && !s.reasoningBuffer.trim()) {
      // Fallback for sessions created before per-turn activity was tracked.
      const thinking = renderThinkingBottom(s, settings);
      if (thinking) lines.push(settings.cardVerbosity === "low" ? `<blockquote expandable>${thinking}</blockquote>` : thinking);
      const shell = renderLatestToolBottom(s, settings);
      if (shell) lines.push(settings.cardVerbosity === "low" ? `<blockquote expandable>${shell}</blockquote>` : shell);
    }
    // Subagents (forks) running in background — new in OpenCode 2.3.0.
    const subagents = renderSubagentBlock(s, store);
    if (subagents) lines.push(subagents);
    // Recent MCP events (experimental, 2.3.0).
    const mcpEvts = mcpEvents?.get(s.sessionId);
    if (mcpEvts?.length) {
      const latest = mcpEvts[mcpEvts.length - 1];
      lines.push(`<blockquote expandable>🔌 MCP · ${esc(latest.server)}\n${esc(latest.text)}</blockquote>`);
    }
    if (s.detached && !s.stopped) {
      lines.push(`<p><i>🔀 En segundo plano · <code>ID: ${esc(shortSessionId(s.sessionId))}</code> sigue respondiendo aquí. Usa «🔀 Enfocar» para volver a la pestaña.</i></p>`);
    }
    // 4. TODO checklist for the session (from todo.updated events).
    const todosBlock = todosForCard(s);
    if (todosBlock) lines.push(todosBlock);
    // ⚡ Virtual shell: visible while working (unless showShell is off), even
    // when empty, so the tool transcript slot is there from the first token.
    // New presets already render shell calls in their activity timeline.
    if (settings.showShell && !timelineOwnsShells) {
      const shellDetails = s.toolCallDetails.filter((d) => (d.name || "").toLowerCase() !== "skill" && !isTodoTool(d.name) && !isFormTool(d.name));
      const count = shellDetails.length;
      if (count) {
        const collapsed = s.shellCollapsed === true;
        const label = collapsed ? `⚡ Shell (${count}) ▸` : `⚡ Shell (${count}) ▾`;
        lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:shell:${s.sessionId}">${label}</tg-button></tg-button-row>`);
        if (!collapsed) {
          const shellText = renderVirtualShell(shellDetails, shellCap);
          lines.push(`<blockquote><pre language='bash'>${esc(shellText)}</pre></blockquote>`);
        }
      } else {
        lines.push(`<blockquote expandable>⚡ Shell (0)\n<pre language='bash'>$ Trabajando…</pre></blockquote>`);
      }
      // Clear affordance for "send blocking tools to background" (Ctrl+B):
      // a link-style button right under the shell, ONLY while the turn is
      // actively running commands. It disappears on the finished card.
      if (!s.statusFinished && !s.stopped && s.toolCallDetails.length > 0) {
        lines.push('<tg-button-row align="left"><tg-button type="callback_data" style="link" data="panel:bg">Enviar comando a segundo plano</tg-button></tg-button-row>');
      }
    }
    // Respuesta LAST among the work blocks: reasoning → thoughts → shell →
    // answer. Unlike the old one-shot partial text, this section ACCUMULATES
    // every streamed answer in the turn (each tool call ends one step and
    // resets the buffer), so the answer never disappears mid-turn.
    if (settings.showPartialText) {
      const answerHtml = liveAnswerHtml(s, store, partialCap);
      if (answerHtml) {
        const collapsed = s.answerCollapsed === true;
        lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:answer:${s.sessionId}">💬 Respuesta ${collapsed ? "▸" : "▾"}</tg-button></tg-button-row>`);
        if (!collapsed) lines.push(answerHtml.html);
        else if (answerHtml.preview) lines.push(`<blockquote expandable><i>${esc(truncateMiddle(answerHtml.preview, 140))}</i></blockquote>`);
      }
    }
    // Skills and bus traffic are tool-derived blocks: they follow showTools.
    if (settings.showTools) {
      const skills = renderSkillBlock(s.toolCallDetails);
      if (skills) lines.push(skills);
      const bus = renderBusBlock(s.toolCallDetails, s.sessionId, s.busCollapsed);
      if (bus) lines.push(bus);
    }
    // Toolcall statistics + clock/prompt live in `bottom`, which the card
    // layout treats as protected tail (it trims history, never this). Putting
    // them here also keeps a SINGLE message id at the very bottom.
    const cardId = s.transcriptMessageId ?? s.statusMessageId;
    const idSuffix = debugTraceEnabled && cardId ? ` · #${cardId}` : "";
    const toolStats = renderToolStats(s.toolCallDetails);
    const telemetryLine = telemetry.length ? `<p><i>${esc(telemetry.join(" · "))}</i></p>` : "";
    // No toolcalls and nothing else to say: omit the counter instead of "🔧 0".
    const statsText = `${toolStats}${idSuffix}`;
    const statsLine = `${telemetryLine}${statsText ? `<p><i>${statsText}</i></p>` : ""}`;
    // Compact: shrink the strip instead of DELETING sections. Dropping the
    // reasoning/thought lines made the user think those never happened.
    let top = lines.join("");
    const compactTopCap = customActivity ? 1700 : 1100;
    if (compact && top.length > compactTopCap) top = clampText(top, compactTopCap).replace(/\n…$/, "");
    return {
      top,
      bottom: statsLine,
    };
  };


  /**
   * Finished card strip. The reading order follows /settings:
   * Pensamiento → Razonamiento → Respuesta, with the "Listo" receipt as a
   * compact footer so the answer is never buried under a status badge.
   */
  const renderDoneStrip = (chatId: number, s: ChatSession, settings: ChatSettings): { top: string; tail: string } => {
    // The answer is the POINT of the turn but must appear AFTER the shell
    // virtual and the "✅ Listo" receipt (per user request). Activity and
    // reasoning stay collapsed context blocks above it.
    // Only embed the answer if it belongs to THIS turn — a stale answer from
    // the previous turn must not be shown on a new prompt's card.
    const answerIsCurrent = s.lastFinalTurn === undefined || s.lastFinalTurn === s.turnSeq;
    const answerEmbedded = settings.showFinalInCard && answerIsCurrent && !!s.lastFinalText?.trim();
    const lines: string[] = [];
    // Same top block as the live card: the prompt. Telemetry goes last.
    const donePrompt = (s.turnSeq !== undefined ? store?.getTurnPrompt?.(s.sessionId, s.turnSeq) : undefined)
      ?? store?.lastPromptBySession.get(s.sessionId);
    const doneTelemetry = turnTelemetry(s, Date.now(), settings.showTokenSpeed);
    const doneState = s.stopped ? "⏹" : s.lastTurnError ? "⚠️" : "✅";
    if (donePrompt?.trim()) lines.push(`<p><i>${doneState} ${esc(truncateMiddle(donePrompt.trim(), 100))}</i></p>`);
    else lines.push(`<p><i>${doneState} ${s.stopped ? "Parado" : s.lastTurnError ? "Falló" : "Lista"}</i></p>`);
    // One state indicator only: the bold receipt at the bottom.
    // 1) Pensamiento (compact activity, collapsed).
    const doneActivityMode = activityModeFor(settings);
    const customDoneActivity = doneActivityMode !== "grouped";
    const doneActivityVisible = showActivitySection(settings);
    const doneTimelineOwnsShells = customDoneActivity && doneActivityVisible && !!s.activity?.entries.some((e) => e.kind === "shell");
    if (doneActivityVisible) {
      if (customDoneActivity) {
        const doneActivity = renderActivity(s.activity, settings.cardVerbosity, true, Date.now(), s.activityExpanded === true, settings.showShell, doneActivityMode, s.sessionId);
        if (doneActivity) lines.push(clampText(doneActivity, 8000).replace(/\n…$/, ""));
      } else {
        const tc = s.thoughtsDoneCollapsed === true;
        lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:done:thoughts:${s.sessionId}">💭 Pensamiento ${tc ? "▸" : "▾"}</tg-button></tg-button-row>`);
        if (!tc) {
          // Keep the actual thought text. "low" verbosity used here made
          // detailCap = 0, so toggling back showed only labels with no content.
          const doneActivity = renderActivity(s.activity, settings.cardVerbosity, true, Date.now(), s.activityExpanded === true, settings.showShell, doneActivityMode, s.sessionId);
          if (doneActivity) lines.push(clampText(doneActivity, 8000).replace(/\n…$/, ""));
        } else {
          const preview = stripAgentMonologue(s.activity?.entries.filter((e) => e.kind === "thought").slice(-1)[0]?.detail?.trim() ?? "");
          if (preview) lines.push(`<blockquote expandable><i>${esc(truncateMiddle(preview, 140))}</i></blockquote>`);
        }
      }
    }

    // 2) Razonamiento (collapsed, below Pensamiento).
    const reasoning = lastReasoning(s);
    if (settings.showThinking && s.reasoningUnavailable && !reasoning) lines.push("🔒 <i>Razonamiento no disponible: cifrado por el proveedor.</i>");
    if (settings.showThinking && reasoning) {
      const rc = s.reasoningDoneCollapsed === true;
      lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:done:reasoning:${s.sessionId}">🧠 Razonamiento ${rc ? "▸" : "▾"}</tg-button></tg-button-row>`);
      if (!rc) {
        // Each COT entry gets its own native collapsible sub-block.
        const entries = reasoning.split(/\n{2,}---\n{2,}|\n---\n/).filter((e) => e.trim());
        const budget = answerEmbedded ? 10000 : 16000;
        const shown = entries.length > 1 ? entries.map((e) => `<blockquote expandable>${markdownToHtml(truncateMiddle(e.trim(), budget))}</blockquote>`).join("\n") : `<blockquote>${markdownToHtml(truncateMiddle(reasoning.trim(), budget))}</blockquote>`;
        lines.push(shown);
      }
    }

    const doneSubagents = renderSubagentBlock(s, store);
    if (doneSubagents) lines.push(doneSubagents);

    // 3) Shell virtual (all toolcalls as `$ <cmd>` lines).
    const virtualDetails = s.toolCallDetails.filter((detail) => !isEditTool(detail.name, detail.input) && (detail.name || "").toLowerCase() !== "skill" && !isTodoTool(detail.name) && !isFormTool(detail.name));
    if (settings.showShell && virtualDetails.length && !doneTimelineOwnsShells) {
      const sc = s.shellDoneCollapsed === true;
      lines.push(`<tg-button-row align="left"><tg-button type="callback_data" style="link" data="block:done:shell:${s.sessionId}">⚡ Shell (${virtualDetails.length}) ${sc ? "▸" : "▾"}</tg-button></tg-button-row>`);
      if (!sc) {
        const shellText = renderVirtualShell(virtualDetails, 8000);
        lines.push(`<blockquote><pre language='bash'>${esc(shellText)}</pre></blockquote>`);
      }
    }

    // 4) Respuesta (answer) — visible directly, below the shell.
    const rawAnswer = answerIsCurrent ? (s.lastFinalText?.trim() ?? "") : "";
    if (answerEmbedded && rawAnswer) {
      // The answer is the point of the turn: never truncate it.
      lines.push(`<h4>${t("answer", settings.locale)}</h4>${markdownToHtml(rawAnswer)}`);
    }

    const todosBlock = todosForCard(s);
    if (todosBlock) lines.push(todosBlock);
    if (s.detached) lines.push("<p><i>🔀 En segundo plano · otra sesión ocupa la pestaña.</i></p>");
    const doneSkills = settings.showTools ? renderSkillBlock(s.toolCallDetails) : "";
    if (doneSkills) lines.push(doneSkills);
    const doneEdits = renderEditSection(chatId, s, settings, store);
    if (doneEdits) lines.push(doneEdits);
    const doneBus = settings.showTools ? renderBusBlock(s.toolCallDetails, s.sessionId, s.busCollapsed) : "";
    if (doneBus) lines.push(doneBus);
    // Receipt keeps only the outcome (edits/test); prompt and telemetry are
    // already at the top, exactly like the live card.
    const edits = summarizeEdits(s, s.toolCallDetails);
    const test = detectTestRun(s.toolCallDetails);
    lines.push(renderTurnReceipt({
      showState: false,
      stopped: s.stopped,
      error: s.lastTurnError,
      edits: edits.files ? edits : undefined,
      test,
      telemetry: [],
    }));
    // A card can be marked finished by the auto-finish path (publishCard)
    // without finishStatus ever running. Give it a timestamp once so the
    // footer never shows "—" for duration / speed on a completed turn.
    if (s.statusFinished && !s.turnFinishedAt) s.turnFinishedAt = Date.now();
    const finishedAt = s.turnFinishedAt ?? 0;
    const startedAt = s.promptStartTime ?? 0;
    const streamedAt = s.turnFirstStreamedAt ?? 0;
    const doneTelemetryLine = doneTelemetry.length ? `<p><i>${esc(doneTelemetry.join(" · "))}</i></p>` : "";
    const doneStats = renderToolStats(s.toolCallDetails);
    const doneCardIdForStats = s.transcriptMessageId ?? s.statusMessageId;
    const doneIdSuffix = debugTraceEnabled && doneCardIdForStats ? ` · #${doneCardIdForStats}` : "";
    // Same rule as the live card: no counter when the turn had no toolcalls.
    const doneStatsText = `${doneStats}${doneIdSuffix}`;
    // The telemetry/stats/footer tail is PROTECTED: the compact cap trims work
    // blocks, never the numbers at the bottom (expanding the shell used to push
    // them past the layout limit and they disappeared).
    const tail = [
      doneStatsText ? `${doneTelemetryLine}<p><i>${doneStatsText}</i></p>` : doneTelemetryLine,
      renderTurnFooter({
        mode: settings.displayMode === "unified" ? "Unificado" : "Build",
        model: s.model,
        durationMs: finishedAt && startedAt ? Math.max(0, finishedAt - startedAt) : 0,
        speedWindowMs: streamedAt && finishedAt > streamedAt ? finishedAt - streamedAt : undefined,
        outputTokens: s.turnOutputTokens ?? s.lastOutputTokens ?? 0,
        firstStreamedAt: s.turnFirstStreamedAt,
        promptStartTime: s.promptStartTime,
        tools: s.toolCallDetails.length,
      }),
    ].filter(Boolean).join("");

    return { top: lines.join(""), tail };
  };

  /**
   * Publish the session card (M2). In unified mode the card carries the live
   * content without resource indicators (those live in M1) and streams the
   * latest thought at the bottom for readability.
   */
  const publishCard = async (chatId: number, s: ChatSession): Promise<void> => {
    // Central throttle: EVERY caller (events, callbacks, timers) must respect
    // the per-chat cadence. Without this, publishers bypassed updateStatus's
    // gap and triggered Telegram 429 "retry after" storms.
    const nowPub = Date.now();
    const gap = throttleGap(chatId, STATUS_MIN_UPDATE_GAP_MS);
    if (s._lastPublishAt && nowPub - s._lastPublishAt < gap && !s.statusFinished) {
      // Schedule one coalesced follow-up instead of dropping the update.
      if (!s._publishScheduled) {
        s._publishScheduled = true;
        setTimeout(() => { s._publishScheduled = false; void publishCard(chatId, s).catch(() => {}); }, gap - (nowPub - s._lastPublishAt) + 20);
      }
      return;
    }
    s._lastPublishAt = nowPub;
    dtrace("card", "publish", { sessionId: s.sessionId, chatId, page: s.transcriptPage, turnSeq: s.turnSeq, follow: s.transcriptFollow, finished: s.statusFinished, cardMsgId: s.transcriptMessageId });
    // Cards are published for every chat now (linear mode disabled): one
    // paginated message per session, edited in place, with header/buttons/resources.
    if (!transcript) return;
    const settings = getSettings(chatId);
    const unified = settings.displayMode === "unified";
    const reading = s.readingMode === true;
    const compact = settings.compactCard && !s.cardMenuExpanded && !reading;
    // Trust OpenCode's authoritative active list: a session that is idle there
    // must never show "Trabajando…" or a Stop button, even if local state still
    // has statusFinished=false (e.g. a detached session or a missed text.ended).
    if (!s.statusFinished && !s.stopped && store?.getActiveSession) {
      try {
        const active = await ocActiveSessionIds?.();
        // Do NOT auto-finish while a user prompt is still pending a reply:
        // OpenCode reports a queued session as idle until it starts working,
        // and finishing here would show stale history instead of "working".
        if (active && !active.has(s.sessionId) && !hasPendingUserPrompt(s.sessionId)) {
          s.statusFinished = true;
          s.turnFinishedAt ??= Date.now();
          if (s.statusTimer) { clearInterval(s.statusTimer); s.statusTimer = undefined; }
          s.statusMessageId = undefined;
          forgetStatusMessage(s.sessionId);
        }
      } catch { /* ignore */ }
    }
    s.cardView = { compact, reading, showResources: !unified && settings.showResourceUsage, unified } satisfies CardView;
    // P1.1: the compact card keeps the receipt readable but never blows past
    // the 1.200-character budget; detail lives in ▾ Más / ▾ Detalles.
    // With the answer already in the strip, skip the duplicate answer block
    // in the transcript page (the full answer stays reachable via 📖 Leer).
    // The strip embeds the answer when showFinalInCard is on; otherwise the
    // answer stays in the transcript page (there is no second message).
    const hideAnswer = !reading && !!s.lastFinalText?.trim() && settings.showFinalInCard;
    // Expanded detail (chosen in Settings) must not be cut by the compact cap.
    // The final answer embedded in the strip is never cut (the transcript
    // protects it too); everything else is capped: expanded detail is bounded
    // anyway by the layout limit, and an overlong strip used to lose its tail.
    const answerInStrip = !!s.lastFinalText?.trim() && settings.showFinalInCard;
    const cap = (html: string): string => {
      if (!(compact && s.statusFinished) || html.length <= 650 || answerInStrip) return html;
      return clampText(html, 650).replace(/\n…$/, "");
    };
    // Tool stats line for paths that do not build the full strip: every mode
    // must keep the calls visible at the bottom.
    const statsTail = (): string => {
      const stats = renderToolStats(s.toolCallDetails);
      const cardId = s.transcriptMessageId ?? s.statusMessageId;
      const suffix = debugTraceEnabled && cardId ? ` · #${cardId}` : "";
      const text = `${stats}${suffix}`;
      return text ? `<p><i>${text}</i></p>` : "";
    };
    if (reading) {
      await transcript.publish(chatId, s, { ...s.cardView, extraTop: "", extraBottom: statsTail(), working: false, sectionsExpanded: settings.sectionsExpanded });
    } else if (s.statusFinished) {
      await transcript.publish(chatId, s, {
        ...s.cardView,
        sectionsExpanded: settings.sectionsExpanded,
        extraTop: (() => { const done = renderDoneStrip(chatId, s, settings); return cap(done.top) + done.tail; })(),
        working: false,
        answerInCard: hideAnswer,
        // Reasoning, tools and speed are already in the strip; never print them
        // twice (the virtual shell lives in extraTop).
        hideKinds: settings.showTools ? ["thinking", "tools", "meta"] : ["thinking", "meta"],
      });
    } else {
      const parts = renderLiveParts(s, settings, unified);
      await transcript.publish(chatId, s, {
        ...s.cardView,
        sectionsExpanded: settings.sectionsExpanded,
        extraTop: cap(parts.top),
        extraBottom: cap(parts.bottom),
        working: true,
      });
    }
    if (unified && dashboard) {
      const now = Date.now();
      if (!s.dashboardLastUpdate || now - s.dashboardLastUpdate > 6000) {
        s.dashboardLastUpdate = now;
        await dashboard.update(chatId, s.targetThreadId ?? s.threadId, s, { working: !s.statusFinished }).catch((err) => console.warn("[status] dashboard.update failed", err?.message ?? err));
      }
    }
  };

  const startStatus = async (chatId: number, s: ChatSession) => {
    const settings = getSettings(chatId);
    const unified = settings.displayMode === "unified";
    s.statusFinished = false;
    if (s.statusTimer) { clearInterval(s.statusTimer); s.statusTimer = undefined; }
    if (s.statusEditPromise) await s.statusEditPromise.catch(() => {});
    s.statusEditPromise = undefined;
    s.statusEditing = false;
    if (s.deltaFlushTimer) { clearTimeout(s.deltaFlushTimer); s.deltaFlushTimer = undefined; }
    // Bump the generation so late deltas from the previous turn are discarded
    // instead of writing their text into this turn's buffers.
    s.turnGeneration = (s.turnGeneration ?? 0) + 1;
    s.buffer = "";
    s.reasoningBuffer = "";
    // Clear the COT/reasoning history so lastReasoning() cannot show the
    // previous turn's reasoning (the assistant's own answer) on this card.
    s.cotBuffer = "";
    s.cotCount = 0;
    s.toolCalls = [];
    s.toolCallDetails = [];
    s.activity = createTurnActivity();
    // The visibility toggles decide which blocks exist; the expand toggles
    // decide how each section starts folded. One helper keeps the live card,
    // the finished card and the settings panel in agreement.
    Object.assign(s, collapseFlagsFor(settings, store?.getSessionCollapse?.(s.sessionId)));
    // Each turn starts with the answer visible: the user asked to follow it
    // live instead of watching it vanish on every tool call.
    s.answerCollapsed = false;
    s.readingMode = false;
    s.cardMenuExpanded = false;
    s.lastViewedTurn = undefined;
    // A detail drill-down belongs to one turn's edit snapshot. Keeping the old
    // message id makes later turns edit that stale message with new diffs.
    s.detailMessageId = undefined;
    if (s.resourcesCollapsed === undefined) s.resourcesCollapsed = true;
    s.turnOutputTokens = 0;
    s.turnInputTokens = 0;
    s.turnReasoningTokens = 0;
    s.turnCacheReadTokens = 0;
    s.turnCacheWriteTokens = 0;
    s.turnCost = 0;
    s.turnFirstStreamedAt = undefined;
    s.turnFinishedAt = undefined;
    s.lastTurnError = undefined;
    s.stopped = false;
    s.transcriptPage = undefined;
    // Keep the previous turn's final answer reference so the "Respuesta"
    // button stays available; the card content itself is reset via transcriptPage.
    s.lastFinalMessageId = undefined;
    s.lastFinalTelegramMessageId = undefined;
    s.statusLastUpdate = Date.now();
    // Turn identity and final-delivery markers belong to the TURN, not to the
    // entry point that started it. Reset them here so every path (messages,
    // custom buttons, ensureLiveStatus, retries) gets a fresh dedupe key.
    s.promptStartTime = Date.now();
    s.lastFinalDeliveredPromptStart = undefined;
    s.lastFinalSentAt = undefined;
    s.lastFinalSeparatedPromptStart = undefined;
    s.textEndedHandled = undefined;
    s.reasoningUnavailable = undefined;
    // Keep the previous final-answer message id for rapid-final editing; do
    // not delete it here (deleting on new turn surprised users and removed
    // content they wanted to keep). The new turn's card starts fresh via
    // refloat + pageBreak, so the old tail does not linger in the live view.
    try {
      if (unified && dashboard) {
        await dashboard.ensure(chatId, s.targetThreadId ?? s.threadId, s, { working: true }).catch((err) => console.warn("[status] dashboard.ensure failed", err?.message ?? err));
      }
      if (transcript) {
        // Drain any publish still in flight from the previous turn BEFORE we
        // detach the old card: otherwise that edit lands after refloat and
        // creates a stray/duplicate message with stale content.
        await transcript.awaitDrain?.(s.sessionId);
        // Every turn gets its own card created immediately at the bottom, with
        // live streaming while working. Unified and "única" (refloat) replace
        // the previous card (single message per session); "conservar" keeps the
        // finished card as history; "fija" keeps editing the same card in place.
        store?.beginTurn?.(s);
        // beginTurn resets collapse flags to false; apply the profile's
        // expansion preferences (and this session's remembered overrides)
        // after it so the presets actually take effect.
        Object.assign(s, collapseFlagsFor(settings, store?.getSessionCollapse?.(s.sessionId)));
        s.transcriptFollow = true;
        // Respect the user's cardBehavior. With "tarjeta nueva" (refloat) each
        // turn gets its own message — forcing fixed here broke that choice and
        // left stale message ids that Telegram then refused to edit.
        if (unified || settings.cardBehavior !== "fixed") {
          await transcript.refloat(chatId, s, { keep: settings.cardBehavior === "refloat_keep" });
        }
        await publishCard(chatId, s).catch((err) => console.warn("[status] publishCard failed", err?.message ?? err));
        if (s.transcriptMessageId) {
          s.statusMessageId = s.transcriptMessageId;
          rememberStatusMessage(s.sessionId, chatId, s.targetThreadId ?? s.threadId, s.transcriptMessageId);
        }
        return;
      }
      const opts = threadOptsFor(s);
      const lines: string[] = [];
      lines.unshift(sessionHeader(s).trimEnd());
      lines.push("⏳ <b>Trabajando…</b>\n<i>Esperando a OpenCode</i>");
      if (settings.showResourceUsage) lines.push("<hr/>", renderResourceBlock(s, { theme: settings.cardTheme }));
      const customBtns = store?.getCustomButtons?.(chatId) ?? [];
      const btnRows = customBtns.map((b: { label: string }, i: number) => [{ text: b.label.slice(0, 64), callback_data: `btn:${i}` }]);
      const keyboard = [
        [{ text: "⏹ Detener", callback_data: "panel:stop" }],
        ...btnRows,
      ];
      const sent = await tg.sendRichMessage(chatId, clampText(lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd(), RICH_MESSAGE_LIMIT), {
        ...opts,
        reply_markup: { inline_keyboard: keyboard },
      });
      s.statusMessageId = sent.message_id;
      rememberStatusMessage(s.sessionId, chatId, s.targetThreadId ?? s.threadId, sent.message_id);
    } catch (err: unknown) {
      console.error("[status]", err);
    }
  };

  const updateStatus = async (chatId: number, s: ChatSession, force = false) => {
    if (s.statusFinished) return;
    if (!s.statusMessageId && !s.transcriptMessageId) return;
    if (s.statusEditing) { s.statusPendingUpdate = true; return; }
    const opts = threadOptsFor(s);
    const settings = getSettings(chatId);
    const now = Date.now();
    // A session that lost its route (another session took over the tab) keeps
    // updating its card, but at a slower cadence to avoid Telegram rate limits.
    // Forced updates are throttled too in that case. The gap also scales up
    // adaptively while Telegram is rate-limiting this chat (429s).
    const baseGap = s.detached ? STATUS_BACKGROUND_GAP_MS : STATUS_MIN_UPDATE_GAP_MS;
    const minGap = throttleGap(chatId, baseGap);
    if (s.statusLastUpdate && now - s.statusLastUpdate < minGap) {
      if (s.detached || !force) return;
    }
    s.statusEditing = true;
    s.statusLastUpdate = now;
    try {
      if (transcript) {
        await publishCard(chatId, s).catch((err) => console.warn("[status] publishCard failed", err?.message ?? err));
        return;
      }
      const header = sessionHeader(s).trimEnd();
      const statusLine = s.stopped ? "<h4>⏹ Detenido</h4>" : "<h4>⏳ Trabajando…</h4>";
      const telemetry = turnTelemetry(s, Date.now(), settings.showTokenSpeed);
      const telemetryLine = telemetry.length ? `<p><i>${esc(telemetry.join(" · "))}</i></p>` : "";
      const backgroundNote = s.detached && !s.stopped
        ? "<i>🔀 Esta sesión sigue en segundo plano (otra sesión ocupa la pestaña).</i>"
        : "";

      const editDetails = s.toolCallDetails.filter((detail) => isEditTool(detail.name, detail.input));

      let latestToolBlock = "";
      const lastTool = s.toolCallDetails.length ? s.toolCallDetails[s.toolCallDetails.length - 1] : null;
      if (settings.showTools && settings.showLatestTool && lastTool) {
        const toolName = lastTool.name;
        const shell = isShellTool(toolName);
        const statusEmoji = lastTool.status === "success" ? "✅" : lastTool.status === "failed" ? "❌" : "⏳";
        const summary = getToolSummary(toolName, lastTool.input);
        const argPart = summary.arg ? ` <code>${esc(shortToolArg(summary.arg, 70))}</code>` : "";
        const parts = [`${statusEmoji} <b>Última herramienta:</b> ${toolIcon(toolName)} <b>${esc(toolName)}</b>${argPart}`];
        if (shell && summary.arg && settings.showToolInput) {
          parts.push(`<pre language='bash'>$ ${esc(truncate(summary.arg, 220))}</pre>`);
        } else if (!shell && settings.showToolInput && !summary.arg && lastTool.input) {
          const p = parseToolInput(lastTool.input);
          if (p) {
            const hint = Object.entries(p)
              .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
              .slice(0, 2)
              .map(([k, v]) => `${k}=${truncate(String(v), 50)}`)
              .join(" ");
            if (hint) parts.push(`<i>${esc(hint)}</i>`);
          }
        }
        latestToolBlock = parts.join("\n");
      }

      let latestThoughtBlock = "";
      if (settings.showThinking && settings.showLatestThought && s.reasoningBuffer.trim()) {
        const reasoningLines = s.reasoningBuffer.trim().split(/\n+/).filter(Boolean);
        const lastThought = stripAgentMonologue(reasoningLines.length ? reasoningLines[reasoningLines.length - 1] : s.reasoningBuffer.trim());
        latestThoughtBlock = `💭 <b>Último pensamiento:</b>\n<blockquote expandable><mark>${esc(clampText(lastThought, 240))}</mark></blockquote>`;
      }

      let shellBlock = "";
      const virtualDetails = s.toolCallDetails.filter((detail) => !isEditTool(detail.name, detail.input) && (detail.name || "").toLowerCase() !== "skill" && !isTodoTool(detail.name) && !isFormTool(detail.name));
      if (settings.showTools && settings.showShell && virtualDetails.length) {
        const shellText = renderVirtualShell(virtualDetails, 180);
        shellBlock = `<blockquote${settings.shellExpanded ? "" : " expandable"}>⚡ Shell (${virtualDetails.length})\n<pre language='bash'>${esc(shellText)}</pre></blockquote>`;
      }

      let toolsBlock = "";
      if (settings.showTools && !virtualDetails.length && !editDetails.length && s.toolCalls.length) {
        toolsBlock = "🔧 " + esc(s.toolCalls.slice(-6).join(", "));
      }

      let editsLine = "";
      if (settings.showTools && editDetails.length) {
        const stats = editDetails.map((detail) => {
          const { file, added, removed } = editStats(detail.input);
          return `${file.split("/").pop() ?? file} (+${added}/-${removed})`;
        });
        editsLine = `✏️ Cambios (${editDetails.length}): ${esc(stats.join(", "))}`;
      }

      let partialBlock = "";
      if (settings.showPartialText && s.buffer.trim()) {
        const txt = s.buffer.trim().slice(-Math.min(settings.partialTextLines, 1000));
        partialBlock = "<pre>" + esc(txt) + "</pre>";
      }

      const parts = [
        header,
        statusLine,
        telemetryLine,
        backgroundNote,
        latestToolBlock,
        latestThoughtBlock,
        shellBlock,
        toolsBlock,
        editsLine,
        partialBlock,
      ].filter(Boolean);

      const finalText = clampText(parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trimEnd(), RICH_MESSAGE_LIMIT);

      const customBtns = store?.getCustomButtons?.(chatId) ?? [];
      const btnRows = customBtns.map((b: { label: string }, i: number) => [{ text: b.label.slice(0, 64), callback_data: `btn:${i}` }]);
      const editKeyboard = [
        [{ text: "⏹ Detener", callback_data: "panel:stop" }],
        ...btnRows,
      ];
      const edit = tg.editRichMessage(chatId, s.statusMessageId!, finalText, {
        ...opts,
        reply_markup: { inline_keyboard: editKeyboard },
      });
      s.statusEditPromise = edit.then(
        () => undefined,
        () => undefined,
      );
      await edit;
    } catch (err: unknown) {
      console.error("[status]", err);
    } finally {
      s.statusEditing = false;
      s.statusEditPromise = undefined;
      if (s.statusPendingUpdate) {
        s.statusPendingUpdate = false;
        // Coalesce queued edits instead of dropping them.
        void updateStatus(chatId, s, true).catch((err) => console.warn("[status]", err?.message ?? err));
      }
    }
  };

  /** Freeze the status card. Stop disappears; thinking/tools stay collapsible. */
  const finishStatus = async (chatId: number, s: ChatSession) => {
    if (s.statusFinished) {
      // Idempotent: step.ended and text.ended may both close the same turn.
      if (s.statusTimer) {
        clearInterval(s.statusTimer);
        s.statusTimer = undefined;
      }
      s.statusMessageId = undefined;
      forgetStatusMessage(s.sessionId);
      return;
    }
    if (s.statusTimer) {
      clearInterval(s.statusTimer);
      s.statusTimer = undefined;
    }
    if (s.deltaFlushTimer) { clearTimeout(s.deltaFlushTimer); s.deltaFlushTimer = undefined; }
    s.statusFinished = true;
    s.turnFinishedAt ??= Date.now();
    if (s.activity) closeOpen(s.activity);
    // Persist one row per finished turn (idempotent upsert; text.ended may
    // enrich it later with the final answer length).
    try {
      const promptText = store?.lastPromptBySession?.get?.(s.sessionId);
      recordTurnStatFromSession(s, chatId, s.targetThreadId ?? s.threadId, {
        promptChars: promptText?.length ?? 0,
        dataDir: store?.dataDir,
      });
    } catch (err) {
      console.warn("[stats] recordTurnStat failed", err);
    }
    if (s.statusEditPromise) {
      await s.statusEditPromise.catch((err) => console.warn("[status]", err?.message ?? err));
      s.statusEditPromise = undefined;
    }
    const settings = getSettings(chatId);
    // Optional 🎉 on a successful turn (opt-in, default off). The idempotent
    // early return above prevents reacting twice for the same turn.
    const doneId = s.transcriptMessageId ?? s.statusMessageId;
    if (settings.celebrateOnDone && !s.stopped && !s.lastTurnError && doneId !== undefined) {
      tg.setMessageReaction(chatId, doneId, "🎉").catch((err) => console.warn("[status] celebrate failed", err));
    }
    const editDetails = s.toolCallDetails.filter((detail) => isEditTool(detail.name, detail.input));

    if (transcript) {
      // Append the turn output to the session transcript: the card is edited
      // in place, so no extra message is sent for thinking or tools.
      const fullThinking = !s.stopped && s.reasoningBuffer.trim() ? s.reasoningBuffer.trim() : "";
      if (fullThinking) {
        // The reasoning is markdown: render it so code blocks and emphasis
        // keep their rich text inside the card.
        const renderThinking = (chunk: string) =>
          `<blockquote expandable>🧠 Razonamiento
${markdownToHtml(chunk)}</blockquote>`;
        // Models often restate the prompt inside their reasoning; showing it
        // again duplicates information the user already sent.
        const cleanThinking = stripRestatedPrompt(fullThinking, store?.lastPromptBySession.get(s.sessionId));
        transcript.addBlock(s, "thinking", renderThinking(cleanThinking), cleanThinking, renderThinking);
        // Persist as COT history (larger cap to avoid losing context).
        const prev = s.cotBuffer?.trim() ? s.cotBuffer.trim() + "\n\n---\n\n" : "";
        let next = prev + fullThinking;
        if (next.length > 16000) next = next.slice(next.length - 16000);
        s.cotBuffer = next;
        s.cotCount = (s.cotCount ?? 0) + 1;
        rememberCot(s.sessionId, next, s.cotCount);
        s.reasoningBuffer = "";
      }
      // NOTE: the virtual shell is rendered in the card strip (renderDoneStrip)
      // so it updates in place instead of being duplicated here. Only edits
      // get their own transcript block (diffs).
      // Drop any stale page the user was browsing mid-turn so the finished
      // answer is the one on screen (no need to tap "⏭ Última").
      s.transcriptFollow = true;
      s.transcriptPage = undefined;
      const unified = settings.displayMode === "unified";
      // Edits live INSIDE the session card as a transcript block: one message
      // per turn, no separate "Edits" message to navigate back from. The same
      // table + per-file expandable diff presentation is kept. The block is
      // appended BEFORE publishing so the finished card already shows it.
      let editSnapshot: Array<ChatSession["toolCallDetails"][number]> | undefined;
      // finishStatus can run more than once per turn (step.ended, session.idle,
      // auto-finish). Adding the edit block each time repeated the same
      // "✏️ src/file.zig" in later pages/messages. Add it ONCE per turn.
      if (editDetails.length && s.lastEditBlockTurn !== (s.turnSeq ?? -1)) {
        const editLines: string[] = [];
        const tableRows: string[] = [];
        const plainFiles: string[] = [];
        for (const detail of editDetails) {
          const file = relativeEditPath(s, extractEditFile(detail.input) ?? `edit ${editLines.length + 1}`);
          const { added, removed } = editStats(detail.input);
          tableRows.push(`<tr><td><code>${esc(file)}</code></td><td>+${added}</td><td>-${removed}</td></tr>`);
          const diff = formatEditDiff(detail.input, settings.diffStyle, s.directory);
          const capped = capDiff(diff, 12);
          editLines.push(`✏️ <b>${esc(file)}</b>${diff.trim() ? `\n<blockquote expandable><pre><code class="language-diff">${colorDiff(capped)}</code></pre></blockquote>` : ""}`);
          plainFiles.push(file);
        }
        const table = `<table><tr><th>Archivo</th><th>+</th><th>-</th></tr>${tableRows.join("")}</table>`;
        const html = `<h4>✏️ Cambios (${editDetails.length})</h4>\n${table}\n${editLines.join("\n")}`;
        editSnapshot = editDetails.map((d) => ({ ...d }));
        transcript.addBlock(s, "tools", html, `Cambios (${editDetails.length}): ${plainFiles.join(", ")}`);
        s.lastEditBlockTurn = s.turnSeq ?? -1;
      }
      // Keep the finished card attached: it holds the final answer and stays
      // navigable (pagination). The next turn start decides whether it is
      // replaced (única), preserved (conservar) or kept editing in place (fija).
      await publishCard(chatId, s).catch((err) => console.warn("[status] publishCard failed", err?.message ?? err));
      // The card stays alive for pagination; only the live status ends.
      s.statusMessageId = undefined;
      forgetStatusMessage(s.sessionId);
      if (unified && dashboard) {
        await dashboard.update(chatId, s.targetThreadId ?? s.threadId, s, { working: false }).catch((err) => console.warn("[status] dashboard.update failed", err?.message ?? err));
      }
      // Register the snapshot under the id the card ended up with: publishing
      // may have created a new card, and the per-file buttons read it by
      // chat+message.
      const finalCardId = s.transcriptMessageId;
      if (editSnapshot && finalCardId) {
        store?.rememberPendingEdits(chatId, finalCardId, s.sessionId, editSnapshot);
        rememberLiveEdits(pendingEditsKey(chatId, finalCardId), s);
      }
      return;
    }

    forgetStatusMessage(s.sessionId);
    if (s.statusMessageId) {
      const messageId = s.statusMessageId;
      s.expandedEditIndex = undefined;
      if (editDetails.length) {
        rememberLiveEdits(pendingEditsKey(chatId, messageId), s);
        store?.rememberPendingEdits(chatId, messageId, s.sessionId, editDetails.map((d) => ({ ...d })));
      }
      const fullThinking = (!s.stopped && s.reasoningBuffer.trim()) ? s.reasoningBuffer.trim() : "";
      const text = clampText(renderFinished(s, settings, !fullThinking || !settings.showThinking), RICH_MESSAGE_LIMIT);
      const keyboard = finishedKeyboard(editDetails, undefined, s, messageId, settings.locale);
      await tg
        .editRichMessage(chatId, messageId, text, {
          ...threadOptsFor(s),
          reply_markup: { inline_keyboard: keyboard },
        })
        .catch((err) => console.error("[status] finish edit FAILED", messageId, err));
      if (fullThinking) {
        const prev = s.cotBuffer?.trim() ? s.cotBuffer.trim() + "\n\n---\n\n" : "";
        let next = prev + fullThinking;
        if (next.length > 16000) next = next.slice(next.length - 16000);
        s.cotBuffer = next;
        s.cotCount = (s.cotCount ?? 0) + 1;
        rememberCot(s.sessionId, next, s.cotCount);
        s.reasoningBuffer = "";
      }
      s.statusMessageId = undefined;
    }
  };

  const renderFinished = (target: ChatSession, settings: ChatSettings, inlineThinking = true): string => {
    const previousCot = target.cotBuffer?.trim() ?? "";
    const lines: string[] = [];
    lines.unshift(sessionHeader(target, undefined, settings.showSessionNameInStatus).trimEnd());
    if (settings.showCot && previousCot) {
      const cot = previousCot.slice(-3500);
      lines.push(`<blockquote expandable>🧾 COT (${target.cotCount ?? 0})
${esc(cot)}</blockquote>`);
    }
    // Reading order: Pensamiento → Razonamiento → Respuesta. The receipt goes
    // at the very end so the answer is the last thing the user reads.
    if (!settings.compactFinal) {
      if (showActivitySection(settings)) {
        // Finished card: the detail rows follow the same expand flag as the
        // live card, and shell entries stay in the shell block below.
        const activityBlock = renderActivity(target.activity, settings.cardVerbosity, true, Date.now(), target.activityExpanded === true, settings.showShell, activityModeFor(settings), target.sessionId);
        if (activityBlock) lines.push(activityBlock);
      }
      if (inlineThinking && settings.showThinking && !target.stopped && target.reasoningBuffer.trim()) {
        const r = target.reasoningBuffer.trim();
        lines.push(`<blockquote expandable>🧠 Razonamiento
${esc(r)}</blockquote>`);
      }
      const virtualDetails = target.toolCallDetails.filter((detail) => !isEditTool(detail.name, detail.input) && !isTodoTool(detail.name));
      const editDetails = target.toolCallDetails.filter((detail) => isEditTool(detail.name, detail.input));
      if (settings.showShell && virtualDetails.length) {
        const shellText = renderVirtualShell(virtualDetails, 8000);
        lines.push(`<blockquote${settings.shellExpanded ? "" : " expandable"}>⚡ Shell (${virtualDetails.length})\n<pre language='bash'>${esc(shellText)}</pre></blockquote>`);
      }
      if (settings.showTools && editDetails.length) {
        const editLines = [`✏️ Cambios: ${editDetails.length}`];
        for (const detail of editDetails) {
          const file = relativeEditPath(target, extractEditFile(detail.input) ?? "edit");
          const diff = formatEditDiff(detail.input, settings.diffStyle, target.directory);
          const capped = capDiff(diff, 15);
          editLines.push(`✏️ <b>${esc(file)}</b>`);
          if (diff.trim()) {
            editLines.push(`<blockquote expandable><pre><code class="language-diff">${colorDiff(capped)}</code></pre></blockquote>`);
          }
        }
        lines.push(editLines.join("\n"));
      }
    }
    if (target.compacting) {
      lines.push("📦 <b>Compacting context…</b>");
    } else if (target.compactionError?.trim()) {
      lines.push(`📦 <b>Compaction failed</b>\n<i>${esc(target.compactionError.trim().slice(0, 240))}</i>`);
    } else if (target.compactionSummary?.trim()) {
      const sum = target.compactionSummary.trim();
      if (sum.length > 220) lines.push(`<blockquote expandable>📦 <b>Compaction</b>
${esc(sum.slice(0, 2000))}</blockquote>`);
      else lines.push(`📦 <b>Compaction</b>: ${esc(sum)}`);
    }
    if (settings.showFinalInCard && target.lastFinalText?.trim()) {
      lines.push(`<h4>${t("answer", settings.locale)}</h4>${markdownToHtml(target.lastFinalText.trim().slice(0, 2200))}`);
    }
    let resourceBlock = "";
    if (settings.showResourceUsage) {
      resourceBlock = renderResourceBlock(target, { history: settings.resourceHistory, theme: settings.cardTheme });
      lines.push(resourceBlock);
    }
    // Tool stats as a compact icon line at the very bottom (above the receipt).
    const toolStats = renderToolStats(target.toolCallDetails);
    if (toolStats) lines.push(`<p><i>${esc(toolStats)}</i></p>`);
    // Receipt as a quiet footer, after the answer and the indicators.
    lines.push(target.stopped ? "⏹ <b>Detenido</b>" : "✅ <b>Listo</b>");
    if (settings.showResourceUsage) {
      const full = lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
      if (full.length > RICH_MESSAGE_LIMIT && resourceBlock) {
        const without = full.replace(resourceBlock, "").replace(/\n{3,}/g, "\n\n").trimEnd();
        const headMax = RICH_MESSAGE_LIMIT - resourceBlock.length - 5;
        return without.slice(0, Math.max(0, headMax)) + "\n…\n" + resourceBlock;
      }
      return full;
    }
    return lines.join("\n");
  };

  const finishedKeyboard = (editDetails: ChatSession["toolCallDetails"], expandedEditIndex: number | undefined, target: ChatSession, messageId?: number, locale: ChatSettings["locale"] = "es"): Array<Array<{ text: string; callback_data?: string; copy_text?: { text: string } }>> => {
    const keyboard: Array<Array<{ text: string; callback_data?: string; copy_text?: { text: string } }>> = [];
    editDetails.forEach((detail: ChatSession["toolCallDetails"][number], index: number) => {
      const file = relativeEditPath(target, extractEditFile(detail.input) ?? `edit ${index + 1}`);
      const label = expandedEditIndex === index ? `✏️ ${file} ▾` : `✏️ ${file}`;
      keyboard.push([{ text: label.slice(0, 64), callback_data: `edit:${index}` }]);
    });
    if (editDetails.length && messageId !== undefined) {
      keyboard.push([
        { text: "📄 Diffs completos", callback_data: `edits:full:${messageId}` },
        { text: "📦 Descargar .patch", callback_data: `patch:${messageId}` },
      ]);
      const plain = plainDiff(editDetails, "unified", target.directory);
      const native = copyTextButton(0, "📋 Copiar diff", plain);
      if (native) keyboard.push([native]);
    }
    keyboard.push([
      { text: "🧠 Modelo", callback_data: `panel:ms:${target.sessionId}` },
      { text: t("sessions", locale), callback_data: sessionsCallback(target.sessionId) },
    ]);
    return keyboard;
  };

  /** P1.4: a plain unified patch assembled from the turn's edit snapshots. */
  const plainDiff = (
    editDetails: ChatSession["toolCallDetails"],
    style: ChatSettings["diffStyle"],
    directory?: string,
  ): string => {
    const blocks = editDetails.map((detail) => {
      const file = relativeEditPath({ directory } as ChatSession, extractEditFile(detail.input) ?? "edit");
      return formatEditDiff(detail.input, style, directory).trim() || `--- ${file}\n+++ ${file}`;
    });
    return blocks.join("\n\n") + "\n";
  };

  /** Expanded-file toggle for edit messages, keyed by chatId:messageId. */
  const editToggles = new Map<string, number | undefined>();

  /**
   * Resolve the edit snapshot for a message: the live session when available,
   * otherwise the persisted snapshot (survives new turns and restarts).
   */
  const resolveEditsFor = (chatId: number, messageId: number): { s?: ChatSession; edits: Array<ChatSession["toolCallDetails"][number]>; directory?: string; header: string; threadId?: number; snapshotId?: string } | undefined => {
    const snap = store?.getPendingEditsSnapshot(chatId, messageId);
    if (!snap) return undefined;
    const key = pendingEditsKey(chatId, messageId);
    let s = pendingEdits.get(key) ?? store?.findSessionById(snap.sessionId);
    if (s) rememberLiveEdits(key, s);
    const edits = (snap.edits?.length ? snap.edits : s?.toolCallDetails.filter((detail) => isEditTool(detail.name, detail.input)) ?? []) as Array<ChatSession["toolCallDetails"][number]>;
    if (!edits.length) return undefined;
    const header = s ? sessionHeader(s).trimEnd() : `📌 <code>ID: ${esc(shortSessionId(snap.sessionId))}</code>\n`;
    return { s, edits, directory: s?.directory, header, threadId: s?.targetThreadId ?? s?.threadId, snapshotId: snap.sessionId };
  };

  const showEditDiff = async (chatId: number, messageId: number, index: number): Promise<boolean> => {
    const resolved = resolveEditsFor(chatId, messageId);
    if (!resolved || !resolved.edits[index]) return false;
    const toggleKey = `${chatId}:${messageId}`;
    const next = editToggles.get(toggleKey) === index ? undefined : index;
    editToggles.set(toggleKey, next);
    if (editToggles.size > 200) {
      const oldest = editToggles.keys().next().value;
      if (oldest !== undefined) editToggles.delete(oldest);
    }
    if (resolved.s) resolved.s.expandedEditIndex = next;
    const settings = getSettings(chatId);
    const lines: string[] = [resolved.header, `<h4>Cambios (${resolved.edits.length})</h4>`];
    resolved.edits.forEach((detail, i) => {
      const file = relativeEditPath(resolved.s as ChatSession, extractEditFile(detail.input) ?? `edit ${i + 1}`);
      const diff = formatEditDiff(detail.input, settings.diffStyle, resolved.directory);
      const expanded = next === i;
      lines.push(`✏️ <b>${esc(file)}</b>${expanded ? " ▾" : ""}`);
      if (diff.trim()) {
        // The expanded file shows the full diff; the rest stay capped.
        lines.push(`<blockquote expandable><pre><code class="language-diff">${colorDiff(expanded ? diff : capDiff(diff, 12))}</code></pre></blockquote>`);
      }
    });
    const keyboard = finishedKeyboard(resolved.edits, next, (resolved.s ?? ({ sessionId: resolved.snapshotId ?? "unknown", directory: resolved.directory } as unknown as ChatSession)), messageId, settings.locale);
    const opts = resolved.s ? threadOptsFor(resolved.s) : threadOpts(resolved.threadId);
    await tg.editRichMessage(chatId, messageId, clampText(lines.join("\n"), RICH_MESSAGE_LIMIT), {
      ...opts,
      reply_markup: { inline_keyboard: keyboard },
    }).catch((err) => console.warn("[status]", err?.message ?? err));
    return true;
  };

  const sendFullDiffs = async (chatId: number, messageId: number, threadId?: number): Promise<boolean> => {
    const resolved = resolveEditsFor(chatId, messageId);
    if (!resolved) return false;
    const settings = getSettings(chatId);
    // P1.4: PR-style review — one summary table with +/− counts, then the
    // per-file diffs and their actions.
    const rows = resolved.edits.map((detail) => {
      const file = relativeEditPath(resolved.s as ChatSession, extractEditFile(detail.input) ?? "edit");
      const { added, removed } = editStats(detail.input);
      return `<tr><td><code>${esc(file)}</code></td><td>+${added}</td><td>−${removed}</td></tr>`;
    });
    const table = `<table><tr><th>Archivo</th><th>+</th><th>−</th></tr>${rows.join("")}</table>`;
    const parts: string[] = [];
    for (const detail of resolved.edits) {
      const file = relativeEditPath(resolved.s as ChatSession, extractEditFile(detail.input) ?? "edit");
      const diff = formatEditDiff(detail.input, settings.diffStyle, resolved.directory);
      parts.push(`✏️ <b>${esc(file)}</b>\n<blockquote expandable><pre><code class="language-diff">${colorDiff(diff)}</code></pre></blockquote>`);
    }
    const full = `${resolved.header}\n<b>Revisión de cambios</b> (${resolved.edits.length})\n${table}\n\n${parts.join("\n\n")}`;
    const fallback = resolved.s ?? ({ sessionId: resolved.snapshotId ?? "unknown", directory: resolved.directory } as unknown as ChatSession);
    const reviewKeyboard = finishedKeyboard(resolved.edits, undefined, fallback, messageId, settings.locale);
    reviewKeyboard.push([{ text: "📦 Descargar .patch", callback_data: `patch:${messageId}` }]);
    const plain = plainDiff(resolved.edits, "unified", resolved.directory);
    const nativeCopy = copyTextButton(0, "📋 Copiar diff", plain);
    if (nativeCopy) reviewKeyboard.push([nativeCopy]);
    else reviewKeyboard.push([{ text: "📋 Copiar diff", callback_data: `copy:diff:${fallback.sessionId}:${messageId}` }]);
    const opts = { ...threadOpts(threadId ?? resolved.threadId), reply_markup: { inline_keyboard: reviewKeyboard } };
    if (full.length <= 3800) {
      await tg.sendRichMessage(chatId, full, opts).catch((err) => console.warn("[status]", err?.message ?? err));
    } else {
      let remaining = full;
      let first = true;
      while (remaining.length > 3800) {
        let cut = remaining.lastIndexOf("\n", 3800);
        if (cut < 1900) cut = 3800;
        await tg.sendRichMessage(chatId, remaining.slice(0, cut), first ? opts : threadOpts(threadId ?? resolved.threadId)).catch((err) => console.warn("[status]", err?.message ?? err));
        first = false;
        remaining = remaining.slice(cut).trimStart();
      }
      if (remaining) await tg.sendRichMessage(chatId, remaining, first ? opts : threadOpts(threadId ?? resolved.threadId)).catch((err) => console.warn("[status]", err?.message ?? err));
    }
    return true;
  };

  /** P1.4: resolve a persisted edit snapshot into a plain patch (for copy). */
  const plainDiffFor = (chatId: number, messageId: number): string | undefined => {
    const resolved = resolveEditsFor(chatId, messageId);
    if (!resolved) return undefined;
    return plainDiff(resolved.edits, "unified", resolved.directory);
  };

  /** P1.4: send the turn's edits as a ready-to-apply .patch document. */
  const sendPatch = async (chatId: number, messageId: number, threadId?: number): Promise<boolean> => {
    const resolved = resolveEditsFor(chatId, messageId);
    if (!resolved) return false;
    const body = plainDiff(resolved.edits, "unified", resolved.directory);
    try {
      const dir = join(tmpdir(), "opencode", "exports");
      mkdirSync(dir, { recursive: true });
      const name = `${sessionHeader(resolved.s).replace(/<[^>]+>/g, "").trim().replace(/[^\w-]+/g, "-").slice(0, 40) || "session"}-${messageId}.patch`;
      const path = join(dir, name.replace(/[^\w.-]/g, "_"));
      writeFileSync(path, body, "utf8");
      await tg.sendDocument(chatId, path, name, `📦 <b>Patch</b> · ${resolved.edits.length} archivo(s)\n<i>Aplica con: git apply archivo.patch</i>`, {
        ...threadOpts(threadId ?? resolved.threadId),
        parse_mode: "HTML",
      });
      return true;
    } catch (err) {
      console.warn("[status] patch failed", err);
      return false;
    }
  };

  /**
   * Open a file's diff in a reusable drill-down message, leaving the session
   * card untouched (the card is the single source of truth for the turn).
   */
  const showEditDetail = async (chatId: number, messageId: number, index: number): Promise<boolean> => {
    const resolved = resolveEditsFor(chatId, messageId);
    const detail = resolved?.edits[index];
    if (!resolved || !detail) return false;
    const settings = getSettings(chatId);
    const file = relativeEditPath(resolved.s as ChatSession, extractEditFile(detail.input) ?? `edit ${index + 1}`);
    const diff = formatEditDiff(detail.input, settings.diffStyle, resolved.directory);
    const { added, removed } = editStats(detail.input);
    const text = `${resolved.header}<h4>✏️ ${esc(file)} <i>+${added}/-${removed}</i></h4>\n<blockquote expandable><pre><code class="language-diff">${colorDiff(diff)}</code></pre></blockquote>`;
    const target = resolved.s ?? ({ sessionId: resolved.snapshotId ?? "unknown", directory: resolved.directory } as unknown as ChatSession);
    const keyboard = finishedKeyboard(resolved.edits, index, target, resolved.s?.detailMessageId ?? messageId, settings.locale);
    const opts = resolved.s ? threadOptsFor(resolved.s) : threadOpts(resolved.threadId);
    const html = clampText(text, RICH_MESSAGE_LIMIT);
    const markup = { reply_markup: { inline_keyboard: keyboard } };
    if (resolved.s?.detailMessageId) {
      await tg.editRichMessage(chatId, resolved.s.detailMessageId, html, { ...opts, ...markup }).catch((err) => console.warn("[status]", err?.message ?? err));
    } else {
      const sent = await tg.sendRichMessage(chatId, html, { ...opts, ...markup }).catch(() => undefined);
      if (sent?.message_id && resolved.s) {
        resolved.s.detailMessageId = sent.message_id;
        store?.rememberMessageSession(chatId, sent.message_id, resolved.s.sessionId);
        store?.rememberPendingEdits(chatId, sent.message_id, resolved.s.sessionId, resolved.edits);
      }
    }
    return true;
  };

  return { startStatus, updateStatus, finishStatus, publishCard, showEditDiff, showEditDetail, sendFullDiffs, sendPatch, plainDiffFor };
}
