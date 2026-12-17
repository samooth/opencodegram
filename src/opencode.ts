import { OpenCode } from "@opencode/client";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_LIST_CACHE_TTL_MS, SESSION_LIST_CACHE_TTL_MS } from "./constants.js";

const ATTACHMENT_MIME_BY_EXT = new Map<string, string>([
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".json", "application/json"],
  [".jsonl", "application/x-ndjson"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
  [".xml", "application/xml"],
  [".html", "text/html"],
  [".htm", "text/html"],
  [".css", "text/css"],
  [".pdf", "application/pdf"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".odt", "application/vnd.oasis.opendocument.text"],
  [".rtf", "application/rtf"],
  [".epub", "application/epub+zip"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
  [".heic", "image/heic"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".flac", "audio/flac"],
  [".opus", "audio/opus"],
  [".webm", "video/webm"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".avi", "video/x-msvideo"],
  [".mkv", "video/x-matroska"],
  [".zip", "application/zip"],
  [".gz", "application/gzip"],
  [".tar", "application/x-tar"],
  [".bz2", "application/x-bzip2"],
  [".xz", "application/x-xz"],
  [".7z", "application/x-7z-compressed"],
  [".tgz", "application/gzip"],
  [".log", "text/plain"],
  [".patch", "text/plain"],
  [".diff", "text/plain"],
  [".sql", "text/plain"],
  [".proto", "text/plain"],
  [".graphql", "text/plain"],
  [".ipynb", "application/x-ipynb+json"],
]);

/**
 * Convert a bot-local `file://` attachment into a self-contained OpenCode
 * `data:` attachment. This is what makes Docker work when bot + OpenCode are
 * separate containers, or OpenCode is on a remote VPS: no shared volume or
 * server-readable `/tmp`/`/workspace` path is required. Pass through inline and
 * remote attachments; reject anything else instead of accidentally sending a
 * meaningless local URI.
 */
export async function toOpenCodeAttachmentUri(uri: string, name?: string): Promise<string> {
  if (uri.startsWith("data:")) return uri;
  if (uri.startsWith("http://") || uri.startsWith("https://")) return uri;
  if (!uri.startsWith("file://")) throw new Error(`Unsupported attachment URI: ${uri}`);

  const path = fileURLToPath(uri); // rejects relative/non-file URLs instead of leaking local paths
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to read attachment in bot: ${uri}: ${msg}`);
  }
  const mime = ATTACHMENT_MIME_BY_EXT.get(extname(name || path).toLowerCase()) ?? "application/octet-stream";
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function resolveServerPassword(): string | undefined {
  if (process.env.OPENCODE_SERVER_PASSWORD) return process.env.OPENCODE_SERVER_PASSWORD;
  try {
    const raw = readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8");
    const parsed = JSON.parse(raw) as { password?: string };
    return parsed.password;
  } catch {
    return undefined;
  }
}

/** Sessions per page when listing: one page covers every active session today. */
const SESSION_LIST_LIMIT = 500;
/** Safety bound for the pagination loop (500 sessions per page). */
const SESSION_LIST_MAX_PAGES = 20;

export class OpenCodeBridge {
  readonly client;
  private sessionListCache: { data: unknown[]; expires: number } | null = null;
  private commandCache = new Map<string, { data: unknown[]; expires: number }>();
  private modelCache: { data: unknown[]; expires: number } | null = null;

  constructor(baseUrl: string, password?: string, username = "opencode") {
    const headers: Record<string, string> = {};
    if (password) headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    this.client = OpenCode.make({ baseUrl, headers });
  }

  async serverInfo() {
    return this.client.server.info();
  }

  async modelListCached(): Promise<unknown[]> {
    const now = Date.now();
    if (this.modelCache && now < this.modelCache.expires) return this.modelCache.data;
    try {
      const res = await this.client.model.list();
      const data = ((res as { data?: unknown[] })?.data ?? (Array.isArray(res) ? res : [])) as unknown[];
      this.modelCache = { data, expires: now + 60000 };
      return data;
    } catch {
      return this.modelCache?.data ?? [];
    }
  }

  async contextWindow(providerID: string, modelID: string): Promise<number | undefined> {
    const list = await this.modelListCached();
    const m = (list as Array<{ id?: string; modelID?: string; providerID?: string; limit?: { context?: number } }>).find((x) => (x.id === modelID || x.modelID === modelID) && x.providerID === providerID);
    return m?.limit?.context;
  }

  async listSessions(): Promise<unknown> {
    return this.client.session.list();
  }

  /** IDs of sessions whose agent is actually running. Missing = idle. */
  async activeSessionIds(): Promise<Set<string>> {
    try {
      const res = await this.client.session.active() as { data?: Record<string, unknown> } | Record<string, unknown>;
      const data = (res as { data?: Record<string, unknown> })?.data ?? res as Record<string, unknown>;
      return new Set(Object.keys(data ?? {}));
    } catch {
      return new Set();
    }
  }

  async listSessionsCached(ttlMs = SESSION_LIST_CACHE_TTL_MS): Promise<unknown[]> {
    const now = Date.now();
    if (this.sessionListCache && this.sessionListCache.expires > now) return this.sessionListCache.data;
    // Read every page: the server caps a page, and a single 100-item page hid
    // the repositories whose sessions were older than the newest ones.
    const all: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < SESSION_LIST_MAX_PAGES; page++) {
      const res = await this.client.session.list({ limit: SESSION_LIST_LIMIT, order: "desc", archived: false, ...(cursor ? { cursor } : {}) });
      const data = (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]);
      if (!data.length) break;
      for (const session of data) {
        const id = (session as { id?: string })?.id;
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        all.push(session);
      }
      cursor = (res as { cursor?: { next?: string | null } })?.cursor?.next ?? undefined;
      if (!cursor) break;
    }
    this.sessionListCache = { data: all, expires: now + ttlMs };
    return all;
  }

  invalidateModelCache(): void {
    this.modelCache = null;
  }

  async createSession(opts: { title?: string; directory?: string; model?: { id: string; providerID: string; variant?: string }; agent?: string } = {}) {
    return this.client.session.create({
      title: opts.title,
      location: opts.directory ? { directory: opts.directory } : undefined,
      model: opts.model ?? undefined,
      agent: opts.agent ?? undefined,
    });
  }

  async listCommands(directory?: string) {
    try {
      const res = await this.client.command.list(directory ? { location: { directory } } as unknown as Parameters<typeof this.client.command.list>[0] : undefined);
      return (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]) as unknown[];
    } catch {
      return [];
    }
  }

  async listCommandsCached(directory?: string, ttlMs = COMMAND_LIST_CACHE_TTL_MS): Promise<unknown[]> {
    const key = directory ?? "__default__";
    const now = Date.now();
    const cached = this.commandCache.get(key);
    if (cached && cached.expires > now) return cached.data;
    const data = await this.listCommands(directory);
    this.commandCache.set(key, { data, expires: now + ttlMs });
    return data;
  }

  async runCommand(sessionId: string, name: string, args: string) {
    return this.client.session.command({ sessionID: sessionId, name, text: args });
  }

  async defaultModel(directory?: string) {
    try {
      const res = await this.client.model.default(directory ? { location: { directory } } : undefined);
      const data = (res as { data?: { id?: string; providerID?: string; variants?: Array<{ id?: string }> } })?.data ?? res as { id?: string; providerID?: string; variants?: Array<{ id?: string }> };
      if (data?.id && data?.providerID) {
        return { id: data.id, providerID: data.providerID, variant: data.variants?.find((v: { id?: string }) => v.id === "max")?.id };
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  async prompt(sessionId: string, text: string, files?: Array<{ uri: string; name?: string }>) {
    const preparedFiles = files
      ? await Promise.all(files.map(async (file) => {
          if (!file.uri.startsWith("file://")) return file;
          return {
            ...file,
            uri: await toOpenCodeAttachmentUri(file.uri, file.name),
            source: { type: "inline" as const },
          };
        }))
      : undefined;
    return this.client.session.prompt({ sessionID: sessionId, text, files: preparedFiles });
  }

  async switchModel(sessionId: string, model: { id: string; providerID: string; variant?: string }) {
    return this.client.session.switchModel({ sessionID: sessionId, model });
  }

  async switchAgent(sessionId: string, agent: string) {
    return this.client.session.switchAgent({ sessionID: sessionId, agent });
  }

  async listAgents(directory?: string) {
    const res = await this.client.agent.list(directory ? { location: { directory } } as unknown as Parameters<typeof this.client.agent.list>[0] : undefined);
    return (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]) as unknown[];
  }

  async listSkills(directory?: string) {
    const res = await this.client.skill.list(directory ? { location: { directory } } as unknown as Parameters<typeof this.client.skill.list>[0] : undefined);
    return (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]) as unknown[];
  }

  async loadSkill(sessionId: string, id: string) {
    await this.client.session.skill({ sessionID: sessionId, id });
  }

  async forkSession(sessionId: string) {
    return this.client.session.fork({ sessionID: sessionId });
  }

  async renameSession(sessionId: string, title: string) {
    return this.client.session.update({ sessionID: sessionId, title });
  }

  async archiveSession(sessionId: string, archived: boolean) {
    return this.client.session.update({ sessionID: sessionId, archived });
  }

  async deleteSession(sessionId: string) {
    return this.client.session.remove({ sessionID: sessionId });
  }

  async compactSession(sessionId: string) {
    return this.client.session.compact({ sessionID: sessionId });
  }

  async context(sessionId: string) {
    return this.client.session.context({ sessionID: sessionId });
  }

  async listForms(sessionId: string) {
    return this.client.session.form.list({ sessionID: sessionId });
  }

  async replyForm(sessionId: string, formId: string, answer: Record<string, string | number | boolean | string[]>) {
    return this.client.session.form.reply({ sessionID: sessionId, formID: formId, answer });
  }

  /** Tell OpenCode the form was abandoned so the tool stops waiting. */
  async cancelForm(sessionId: string, formId: string, message?: string) {
    return this.client.session.form.cancel({ sessionID: sessionId, formID: formId, ...(message ? { message } : {}) });
  }

  async diff(sessionId: string) {
    return this.client.session.diff({ sessionID: sessionId });
  }

  async vcsStatus(directory?: string) {
    return this.client.vcs.status(directory ? { location: { directory } } as unknown as Parameters<typeof this.client.vcs.status>[0] : undefined);
  }

  async vcsBranches(directory?: string) {
    return this.client.vcs.branch.list(directory ? { location: { directory } } as unknown as Parameters<typeof this.client.vcs.branch.list>[0] : undefined);
  }

  async worktreeList(directory?: string) {
    const projectID = await this.projectID(directory);
    if (!projectID) return [];
    const res = await this.client.worktree.list({ projectID });
    return (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]) as unknown[];
  }

  async projectID(directory?: string) {
    const target = directory ?? process.cwd();
    const res = await this.client.project.list();
    const projects = (((res as { data?: unknown })?.data ?? (Array.isArray(res) ? res : [])) as unknown[]) as Array<{ id?: string; canonical?: string; directory?: string }>;
    const match = projects.find((project: { canonical?: string; directory?: string }) => project.canonical === target || project.directory === target);
    return match?.id;
  }

  async worktreeCreate(directory: string | undefined, name: string, branch?: string) {
    const projectID = await this.projectID(directory);
    if (!projectID) throw new Error("Project not found for this directory");
    const res = await this.client.worktree.create({ projectID, name, branch });
    return (res as { data?: unknown })?.data ?? res;
  }

  async worktreeRemove(directory: string | undefined, worktreeDirectory: string, force = false) {
    const projectID = await this.projectID(directory);
    if (!projectID) throw new Error("Project not found for this directory");
    await this.client.worktree.remove({ projectID, directory: worktreeDirectory, force });
  }

  async sessionMove(sessionId: string, directory: string) {
    await this.client.session.move({ sessionID: sessionId, directory });
  }

  async interrupt(sessionId: string) {
    return this.client.session.interrupt({ sessionID: sessionId });
  }

  /** Move blocking foreground tools to background (TUI Ctrl+B equivalent). */
  async background(sessionId: string) {
    return this.client.session.background({ sessionID: sessionId });
  }

  async replyPermission(sessionId: string, requestId: string, decision: "once" | "always" | "reject", message?: string) {
    return this.client.permission.reply({ sessionID: sessionId, requestID: requestId, decision, message });
  }

  events() {
    return this.client.event.subscribe();
  }
}