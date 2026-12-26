# Commands

## Sessions

- `/start`, `/help` — panel.
- `/status`, `/session` — active-sessions card for this chat: route a session into
  this topic, open its card or stop its turn from the buttons.
- `/sessions [page]` — list and switch sessions.
- `/use [session_id]` — switch by ID; without ID shows the list.
- `/target` — show a card of active sessions in this chat/topic; tap one to send
  the **next prompt** there (one-shot, does not change the tab’s active session).
- `/new` — create a session in a new topic (or the current topic).
- `/stop`, `/abort` — stop the active turn.
- `/cancel` — cancel a pending action (permission reason, active turn).
- `/unlink` — disconnect all sessions from this group (keeps session data).
- `/todos` — show the task checklist for the active session (OpenCode's
  `todo.updated` event or the `todowrite` tool in 2.3.0).
- `/retry` — re-run the last prompt (useful after rate limits). Works from any
  topic in the chat: if the current tab has no session it falls back to the most
  recently used session in that chat.
- `/buttons` — manage custom reply buttons (admin only): list, add, remove, clear.
- `/fork`, `/rename <title>`, `/archive`, `/unarchive`, `/delete`,
  `/delete confirm`, `/deletesessions` — bulk session cleanup.

## Models and agents

- `/models`, `/model` — model picker, free models first, variant selection.
- `/agents`, `/agent` — agent picker; `/goal` — run the goal agent (multi-step tasks).

## Settings and permissions

`/settings` opens a button panel; it takes no arguments. Roles and maintenance
actions are also reachable by button (`🔐 Permisos`, `➕ Añadir usuario`, `🗄 Datos`).

- `/settings` — per-chat behavior:
  - **Presets**: `Minimal` (collapsed activity stats link, collapsed Shell
    block and full answer; tap the stats to open the timeline), `Balanceado`
    (stats + compact chronological timeline; tap a thought or the Shell block
    to expand it), `Detallado` (grouped by type, expanded), `Terminal` (flat
    chronological activity log before the answer). Timeline presets toggle
    through callback-backed link buttons instead of nested expandable
    blockquotes, which Telegram does not support. Wherever shell commands are
    shown, every preset uses the same `⚡ Shell (N)` link and bash code block as
    `Detallado`.
  - **Display**: `displayMode` (`unified` = pinned dashboard M1 + conversation
    M2, or `flexible`), card behavior (`fixed` / `refloat` / `refloat_keep`),
    answer-in-card, sections expanded, TUI prompts and locale.
  - **Card details**: resources, theme, diff style, preview/history, token speed,
    compact card, thinking/tool toggles and celebration.
  - In unified mode, M2 streams the live strip; long answers can be opened with
    **`📄 Respuesta`** or delivered as separate messages when configured.
- `/permissions` — granular ACLs for the current thread/topic (admin only):
  `readonly on|off`, `inherit on|off`, `add @usuario|id [operator|admin]`,
  `remove @usuario|id`. Users are shown as `@username` in the panel; the bot
  learns usernames from messages/buttons. Replying to someone with
  `/permissions add [operator|admin]` grants the role to that person directly.
  Operators may prompt, switch models and approve tool permissions (including
  «Always»); only admins can manage permissions, settings, `/ops`, dangerous
  commands and the database VACUUM.
- `⚡ Comandos` (in `🏠 Panel`) lists OpenCode **and** bot commands as inline
  buttons (`botcmd:`), so no slash command needs to be typed to discover or run
  a feature. Dangerous commands are deliberately excluded from buttons.

## Operations

- `/ops` — admin-only card with runtime health: uptime, memory, disk,
  OpenCode version, Telegram 429 counters, active adaptive throttles, last
  error and all metrics counters. Buttons: `♻️ Reset métricas`,
  `🔄 Refrescar`.

## Session card

The session card (M2) keyboard offers:

- **◀ / N/M ⊞ / ▶** — page navigation; `⊞` opens a page picker grid (jump to
  any page; the picker closes itself after choosing).
- **⏭ Última** — jump back to the live page after browsing.
- **📄 Respuesta** — full final answer as message(s).
- **📥 Exportar** — choose a format: HTML (styled document), Markdown,
  JSON-LD (schema.org dataset with metadata + training pairs) or JSONL (one
  OpenAI-style chat object per turn, ideal for fine-tuning). Exports include
  user prompts per turn and render Markdown as safe HTML.
- **📝 Diff (N)** — full diffs of the edits made during the turn (shown when
  the turn touched files; survives new turns and restarts).

## MCP

- `/mcp`, `/mcp list` — list MCP servers with status.
- `/mcp connect <name>` / `/mcp disconnect <name>` / `/mcp remove <name>` —
  manage servers.
- `/mcp resources` — list resources and templates.
- `/mcp read <uri>` — read a resource (HTTP/file URIs supported).

## Files and media

- Send a photo/document/audio/voice/video — attach it to the active session.
- Voice notes and audio are transcribed locally when a transcriber is configured;
  the transcript is shown and used as the prompt.
- `/file <path>` — send a local file (inside the session directory, ≤ 45 MB).
- `/ls [path] [-a]` — browse a directory with inline buttons; `-a` shows hidden
  entries and `⬆ Up` navigates to the parent. Each file has a `📄` preview and a
  `📎 Send` action that uploads it as a document.
- `/find <text> [-a]` — search names and paths recursively (skips
  `node_modules`, `.git` and build caches by default); results can also be
  previewed or sent as documents.
- `/read <path> [start_line]` — preview a UTF-8 text file with line numbers;
  binary files are sent as documents automatically.
- `/tree [path]` — show a directory tree.
- `/zip [path]` — archive a file or directory and send it as a document (≤ 45 MB;
  excludes `node_modules`, `.git`, `dist` and caches).
- `/diff` — diff summary and per-file patches.

All file commands resolve symlinks and confine the real target to the active
session directory. External symlinks are shown as `🔗` but cannot be opened.
After a turn, files reported by OpenCode are also sent automatically as
documents.

## Context and usage

- `/context` — token window, usage and recent messages.
- `/search <término>` — busca en el historial de la sesión y muestra resultados con página y highlight.
- `/sync` — show a single card with the last turn of the session (header,
  prompt and last answer), the same layout used by **Conectar**.
- `/compact` — compact session history.
- `/usage` — global usage and cost.
- `/vcs` — branch and changed-file count.
- `/vcs diff [--cached]` — show working tree or staged diff.
- `/branches` — list branches.
- `/branch <name>` or `/branch switch <name>` — switch branch.
- `/stage <path>` — stage a file.
- `/unstage <path>` — unstage a file.
- `/commit <message>` — ask for confirmation.
- `/commit confirm <message>` — commit staged changes.
- `/worktrees` — list worktrees.
- `/worktree list|create <name> [branch]|remove <directory>|switch <directory>` —
  manage and switch worktrees.
- `/forms`, `/formreply <form_id> <json>` — pending forms and answers. Forms with
  options also get inline buttons for selecting and submitting answers.
- `/web` — private Mission Control page (token-protected); groups get inline buttons only.
- `/commands` — OpenCode command table plus this bot command list.
- Any other text — prompt the active session.
- Any other `/name args` — run the OpenCode command in the active session.
