/** A task item as emitted by OpenCode's `todo.updated` event. */
export type TodoItem = {
  content: string;
  /** pending | in_progress | completed | cancelled */
  status: string;
  /** high | medium | low */
  priority: string;
};

const STATUS_ICON: Record<string, string> = {
  completed: "✅",
  in_progress: "🔄",
  pending: "⬜",
  cancelled: "🚫",
};

/**
 * Render a compact TODO checklist as Telegram rich HTML.
 * Cancelled items are always hidden. In card mode (`hideCompleted`) finished
 * items disappear too, so a completed checklist stops cluttering the card.
 */
export function renderTodos(todos: TodoItem[], opts?: { hideCompleted?: boolean }): string {
  const visible = todos.filter((t) => t.status !== "cancelled");
  if (!visible.length) return "";
  const completed = visible.filter((t) => t.status === "completed").length;
  const items = opts?.hideCompleted ? visible.filter((t) => t.status !== "completed") : visible;
  if (!items.length) return "";
  const heading = opts?.hideCompleted
    ? `📋 Tareas (${items.length} pendiente${items.length === 1 ? "" : "s"})`
    : `📋 Tareas (${completed}/${visible.length})`;
  const lines = [`<h3>${heading}</h3>`, "<ul>"];
  for (const t of items) {
    const icon = STATUS_ICON[t.status] ?? "⬜";
    const checked = t.status === "completed" ? " checked" : "";
    lines.push(`<li><input type="checkbox"${checked}/> ${icon} ${escapeTodo(t.content)}</li>`);
  }
  lines.push("</ul>");
  return lines.join("\n");
}

function escapeTodo(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
