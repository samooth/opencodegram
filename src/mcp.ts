import { fitCallbackValue } from "./callback-data.js";
import { readFile } from "node:fs/promises";
import type { OpenCodeBridge } from "./opencode.js";
import { fileErrorMessage, prepareDocument, resolveSafePath } from "./files/index.js";
import { esc } from "./util.js";

export type McpServerInfo = {
  name: string;
  status: string;
  title?: string;
  error?: string;
};

export type McpResourceInfo = {
  server: string;
  name: string;
  uri: string;
  description?: string;
  mimeType?: string;
};

type McpServerRaw = {
  status?: string | { status?: unknown; error?: unknown };
  error?: unknown;
};
function serverStatus(server: McpServerRaw): { status: string; error?: string } {
  const raw = server?.status;
  const status = (typeof raw === "object" && raw !== null ? raw.status : raw) ?? "unknown";
  const error = (typeof raw === "object" && raw !== null ? raw.error : undefined) ?? server?.error;
  return { status: String(status), error: error === undefined ? undefined : String(error) };
}

export function mcpStatusEmoji(status: string): string {
  switch (status) {
    case "connected":
      return "✅";
    case "pending":
      return "⏳";
    case "disabled":
      return "⛔";
    case "failed":
      return "❌";
    case "needs_auth":
      return "🔐";
    default:
      return "•";
  }
}

export async function listMcpServers(oc: OpenCodeBridge, directory?: string): Promise<McpServerInfo[]> {
  const res = await oc.client.mcp.list(directory ? ({ location: { directory } } as unknown as Parameters<typeof oc.client.mcp.list>[0]) : undefined);
  const list = ((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[];
  return (list as Array<McpServerRaw & { name?: string; id?: string; title?: string }>).map((server) => ({
    name: server.name ?? server.id ?? "unnamed",
    status: serverStatus(server).status,
    title: server.title,
    error: serverStatus(server).error,
  }));
}

export async function connectMcpServer(oc: OpenCodeBridge, name: string, directory?: string): Promise<void> {
  await oc.client.mcp.connect({ server: name, location: directory ? { directory } : undefined } as unknown as Parameters<typeof oc.client.mcp.connect>[0]);
}

export async function disconnectMcpServer(oc: OpenCodeBridge, name: string, directory?: string): Promise<void> {
  await oc.client.mcp.disconnect({ server: name, location: directory ? { directory } : undefined } as unknown as Parameters<typeof oc.client.mcp.disconnect>[0]);
}

export async function removeMcpServer(oc: OpenCodeBridge, name: string, directory?: string): Promise<void> {
  await oc.client.mcp.remove({ server: name, location: directory ? { directory } : undefined } as unknown as Parameters<typeof oc.client.mcp.remove>[0]);
}

export async function listMcpResources(oc: OpenCodeBridge, directory?: string): Promise<{ resources: McpResourceInfo[]; templates: McpResourceInfo[] }> {
  const res = await oc.client.mcp.resource.catalog(directory ? ({ location: { directory } } as unknown as Parameters<typeof oc.client.mcp.resource.catalog>[0]) : undefined);
  const data = ((res as { data?: unknown })?.data ?? res ?? {}) as { resources?: unknown[]; templates?: unknown[] };
  const resources = Array.isArray(data.resources) ? data.resources : [];
  const templates = Array.isArray(data.templates) ? data.templates : [];
  return {
    resources: (resources as Array<{ server?: string; name?: string; uri?: string; description?: string; mimeType?: string }>).map((item) => ({
      server: item.server ?? "",
      name: item.name ?? "",
      uri: item.uri ?? "",
      description: item.description,
      mimeType: item.mimeType,
    })),
    templates: (templates as Array<{ server?: string; name?: string; uri?: string; uriTemplate?: string; description?: string; mimeType?: string }>).map((item) => ({
      server: item.server ?? "",
      name: item.name ?? "",
      uri: item.uriTemplate ?? item.uri ?? "",
      description: item.description,
      mimeType: item.mimeType,
    })),
  };
}

export async function readMcpResource(uri: string, directory?: string): Promise<{ text?: string; buffer?: Buffer; mimeType?: string; error?: string }> {
  if (/^https?:\/\//i.test(uri)) {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { error: "Unsupported URI scheme." };
      const { lookup } = await import("node:dns/promises");
      const host = parsed.hostname;
      const blocked = (ip: string) => {
        const lower = ip.toLowerCase();
        // Strip an IPv4-mapped IPv6 prefix before testing.
        const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : lower;
        if (mapped === "127.0.0.1" || mapped === "::1" || mapped === "0.0.0.0" || mapped === "::") return true;
        if (mapped === "169.254.169.254") return true;
        // IPv4 private ranges (incl. CGNAT 100.64.0.0/10).
        if (mapped.startsWith("10.") || mapped.startsWith("192.168.") || mapped.startsWith("169.254.") || mapped === "0.0.0.0") return true;
        if (mapped.startsWith("100.") && Number(mapped.split(".")[1]) >= 64 && Number(mapped.split(".")[1]) <= 127) return true;
        const m = mapped.match(/^172\.(\d+)\./);
        if (m) { const o = Number(m[1]); if (o >= 16 && o <= 31) return true; }
        if (mapped.startsWith("0.") || mapped.startsWith("224.") || mapped.startsWith("240.") || mapped.startsWith("255.")) return true;
        // IPv6 ULA/link-local/multicast/loopback.
        if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:") || lower.startsWith("ff") || lower === "::" || lower.startsWith("::1")) return true;
        return false;
      };
      if (host === "localhost" || host.endsWith(".localhost")) return { error: "Blocked host." };
      const resolved = await lookup(host);
      if (blocked(resolved.address)) return { error: "Blocked host (private/loopback)." };
      // Pin DNS to the already-validated IP so a re-resolution cannot swap it
      // for a private address (DNS rebinding). TLS cert validation is preserved.
      const { default: http } = await import("node:http");
      const { default: https } = await import("node:https");
      const pinnedAgent = parsed.protocol === "https:"
        ? new https.Agent({ lookup: (_h, _o, cb) => cb(null, resolved.address, resolved.family) })
        : new http.Agent({ lookup: (_h, _o, cb) => cb(null, resolved.address, resolved.family) });
      const response = await fetch(uri, { redirect: "error", agent: pinnedAgent } as RequestInit);
      if (!response.ok) return { error: `HTTP ${response.status}` };
      const contentType = response.headers.get("content-type") ?? "";
      const reader = response.body?.getReader();
      if (!reader) return { error: "No body." };
      const chunks: Uint8Array[] = [];
      let total = 0;
      const MAX = 2_000_000;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX) { reader.cancel(); return { error: "Resource too large." }; }
        chunks.push(value);
      }
      const bufs = chunks.map((c) => Buffer.from(c));
      const text = Buffer.concat(bufs).toString("utf8");
      return { text, mimeType: contentType };
    } catch (err) {
      return { error: String(err) };
    }
  }
  if (/^file:\/\//i.test(uri)) {
    try {
      const filePath = decodeURIComponent(uri.replace(/^file:\/\//i, ""));
      const safe = await resolveSafePath(directory ?? process.cwd(), filePath);
      const doc = await prepareDocument(safe.base, safe.relative || filePath);
      const data = await readFile(doc.absolute);
      const text = data.toString("utf8");
      if (data.includes(0)) return { buffer: data, mimeType: "application/octet-stream" };
      return { text, mimeType: "text/plain" };
    } catch (err) {
      return { error: fileErrorMessage(err) };
    }
  }
  return { error: "Unsupported URI scheme. Use /mcp resources to inspect it in OpenCode." };
}

/** Directory chosen when a route rendered its current MCP keyboard. */
const renderedDirectoryByRoute = new Map<string, string>();

export function mcpRouteKey(chatId: number, threadId?: number): string {
  return `${chatId}:${threadId ?? 0}`;
}

export function renderedMcpDirectory(chatId: number, threadId: number | undefined, fallback: string): string {
  return renderedDirectoryByRoute.get(mcpRouteKey(chatId, threadId)) ?? fallback;
}

export async function renderMcpList(
  oc: OpenCodeBridge,
  directory: string,
  sourceKey?: string,
): Promise<{ text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> }> {
  if (sourceKey) renderedDirectoryByRoute.set(sourceKey, directory);
  const servers = await listMcpServers(oc, directory);
  const text = `<b>Servidores MCP</b>\n${formatMcpServers(servers)}\n\n<i>Directorio: ${esc(directory)}</i>`;
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = servers.map((server) => {
    const buttons: Array<{ text: string; callback_data: string }> = [];
    if (server.status === "connected") buttons.push({ text: "Desconectar", callback_data: fitCallbackValue("mcp:disconnect:", server.name) });
    else buttons.push({ text: "Conectar", callback_data: fitCallbackValue("mcp:connect:", server.name) });
    buttons.push({ text: "Eliminar", callback_data: fitCallbackValue("mcp:remove:", server.name) });
    return buttons;
  });
  keyboard.push([{ text: "Recursos", callback_data: "mcp:resources" }, { text: "🏠 Panel", callback_data: "panel:home" }]);
  return { text, keyboard };
}
export function formatMcpServers(servers: McpServerInfo[]): string {
  if (!servers.length) return "No MCP servers configured.";
  return servers
    .map((server) => `${mcpStatusEmoji(server.status)} <b>${esc(server.name)}</b>${server.title ? " — " + esc(server.title) : ""}\n   status: <code>${esc(server.status)}</code>${server.error ? "\n   error: " + esc(server.error) : ""}`)
    .join("\n\n");
}
