import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PermissionStore, buildGlobalAllowed } from "../src/permissions.js";
import { getDatabase } from "../src/db.js";

const TEST_ROOT = "/tmp/opencode";
let root: string;
beforeEach(() => { root = mkdtempSync(join(TEST_ROOT, "ocg-perm-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("PermissionStore", () => {
  test("defaults to inherit + writable", () => {
    const s = new PermissionStore(join(root, "data"));
    const p = s.get("1:2");
    expect(p.readOnly).toBe(false);
    expect(p.inherit).toBe(true);
    expect(p.allowedUsers).toEqual([]);
  });

  test("canPrompt inherits global allowlist when empty", () => {
    const s = new PermissionStore(join(root, "data"));
    const global = new Set([1, 2]);
    expect(s.canPrompt("1:2", 1, global)).toBe(true);
    expect(s.canPrompt("1:2", 99, global)).toBe(false);
  });

  test("read-only blocks everyone", () => {
    const s = new PermissionStore(join(root, "data"));
    const global = new Set([1]);
    s.setReadOnly("1:2", true);
    expect(s.canPrompt("1:2", 1, global)).toBe(false);
    expect(s.isReadOnly("1:2")).toBe(true);
  });

  test("explicit allowedUsers override inherit", () => {
    const s = new PermissionStore(join(root, "data"));
    const global = new Set([1, 2]);
    s.addUser("1:2", 3, "operator");
    s.set("1:2", { inherit: false });
    expect(s.canPrompt("1:2", 3, global)).toBe(true);
    expect(s.canPrompt("1:2", 1, global)).toBe(false);
  });

  test("isAdmin falls back to global admin and keeps it after adding one", () => {
    const s = new PermissionStore(join(root, "data"));
    expect(s.isAdmin("1:2", 5, 5)).toBe(true);
    expect(s.isAdmin("1:2", 6, 5)).toBe(false);
    s.addUser("1:2", 7, "admin");
    expect(s.isAdmin("1:2", 7, 5)).toBe(true);
    expect(s.isAdmin("1:2", 5, 5)).toBe(true);
  });

  test("removeUser drops from both lists", () => {
    const s = new PermissionStore(join(root, "data"));
    s.addUser("1:2", 9, "operator");
    s.addUser("1:2", 9, "admin");
    s.removeUser("1:2", 9);
    const p = s.get("1:2");
    expect(p.allowedUsers).not.toContain(9);
    expect(p.adminUsers).not.toContain(9);
  });

  test("persists and reloads", () => {
    const s = new PermissionStore(join(root, "data"));
    s.addUser("1:2", 42, "operator");
    s.setReadOnly("1:2", true);
    const reloaded = new PermissionStore(join(root, "data"));
    expect(reloaded.get("1:2").allowedUsers).toContain(42);
    expect(reloaded.get("1:2").readOnly).toBe(true);
  });

  test("resolves @usernames to numeric IDs", () => {
    const s = new PermissionStore(join(root, "data"));
    s.rememberUser(123, "@Juan_Perez");
    expect(s.resolveUser("@juan_perez")).toBe(123);
    expect(s.resolveUser("Juan_Perez")).toBe(123);
    expect(s.resolveUser("123")).toBe(123);
    expect(s.resolveUser("@desconocido")).toBeUndefined();
    // Telegram IDs fit in 52 bits; a huge numeric token must not become a user.
    expect(s.resolveUser("99999999999999999999")).toBeUndefined();
  });

  test("labels users with their username when known", () => {
    const s = new PermissionStore(join(root, "data"));
    s.rememberUser(123, "juan");
    s.addUser("1:2", 123, "operator");
    expect(s.label(123)).toBe("@juan");
    expect(s.label(999)).toBe("999");
    const panel = s.renderPanel("1:2");
    expect(panel.html).toContain("@juan");
  });

  test("username mapping persists across instances", () => {
    const dataDir = join(root, "data");
    new PermissionStore(dataDir).rememberUser(77, "ana");
    expect(new PermissionStore(dataDir).resolveUser("@ana")).toBe(77);
  });

  test("panel shows @username on remove buttons", () => {
    const s = new PermissionStore(join(root, "data"));
    s.rememberUser(42, "maria");
    s.addUser("1:2", 42, "operator");
    const kb = s.renderPanel("1:2").keyboard.flat();
    const remove = kb.find((b) => b.callback_data === "permui:remove:42");
    expect(remove?.text).toContain("@maria");
  });

  test("adding an operator does not lock out the global allowlist", () => {
    const s = new PermissionStore(join(root, "data"));
    const global = new Set([1, 2]);
    s.addUser("1:2", 3, "operator");
    expect(s.canPrompt("1:2", 3, global)).toBe(true);
    expect(s.canPrompt("1:2", 1, global)).toBe(true);
    expect(s.canPrompt("1:2", 99, global)).toBe(false);
    s.set("1:2", { inherit: false });
    expect(s.canPrompt("1:2", 1, global)).toBe(false);
  });

  test("global admin stays admin after a thread admin is added", () => {
    const s = new PermissionStore(join(root, "data"));
    s.addUser("1:2", 7, "admin");
    expect(s.isAdmin("1:2", 5, 5)).toBe(true);
    expect(s.isAdmin("1:2", 7, 5)).toBe(true);
    expect(s.isAdmin("1:2", 8, 5)).toBe(false);
  });

  test("accepts an unseen @username as a pending grant until the user writes", () => {
    const s = new PermissionStore(join(root, "data"));
    const added = s.addUserByUsername("1:2", "@Nuevo_User", "operator");
    expect(added.pending).toBe("nuevo_user");
    expect(added.userId).toBeUndefined();
    expect(s.listPendingUsers("1:2")).toEqual([{ username: "nuevo_user", role: "operator" }]);
    // Nothing is granted yet: the numeric ID is still unknown.
    expect(s.get("1:2").allowedUsers).toEqual([]);

    // A grant in another route must not leak into this one.
    expect(s.claimPendingUser("9:9", 555, "nuevo_user")).toBeUndefined();
    expect(s.claimPendingUser("1:2", 555, "@Nuevo_User")).toBe("operator");
    expect(s.get("1:2").allowedUsers).toContain(555);
    expect(s.listPendingUsers("1:2")).toEqual([]);
  });

  test("adding a now-known @username clears its stale pending grant", () => {
    const s = new PermissionStore(join(root, "data"));
    s.addUserByUsername("1:2", "@ana", "operator");
    s.rememberUser(9, "ana");
    s.addUserByUsername("1:2", "@ana", "admin");
    expect(s.listPendingUsers("1:2")).toEqual([]);
    expect(s.isAdmin("1:2", 9)).toBe(true);
  });

  test("claiming a pending grant never downgrades an existing role", () => {
    const s = new PermissionStore(join(root, "data"));
    s.addUserByUsername("1:2", "@ana", "operator");
    s.addUser("1:2", 9, "admin");
    expect(s.claimPendingUser("1:2", 9, "ana")).toBe("admin");
    expect(s.isAdmin("1:2", 9)).toBe(true);
    expect(s.listPendingUsers("1:2")).toEqual([]);
  });

  test("claiming a pending admin grant upgrades an existing operator", () => {
    const s = new PermissionStore(join(root, "data"));
    // The ID was granted numerically before the @username was ever seen.
    s.addUser("1:2", 9, "operator");
    s.addUserByUsername("1:2", "@ana", "admin");
    expect(s.claimPendingUser("1:2", 9, "ana")).toBe("admin");
    expect(s.isAdmin("1:2", 9)).toBe(true);
    expect(s.listPendingUsers("1:2")).toEqual([]);
  });

  test("addUserByUsername adds a known @username immediately", () => {
    const s = new PermissionStore(join(root, "data"));
    s.rememberUser(123, "known");
    const added = s.addUserByUsername("1:2", "@known", "admin");
    expect(added.userId).toBe(123);
    expect(s.isAdmin("1:2", 123)).toBe(true);
    expect(s.listPendingUsers("1:2")).toEqual([]);
  });

  test("pending grants persist across instances and can be removed", () => {
    const dataDir = join(root, "data");
    new PermissionStore(dataDir).addUserByUsername("1:2", "futuro", "admin");
    const reloaded = new PermissionStore(dataDir);
    expect(reloaded.listPendingUsers("1:2")).toEqual([{ username: "futuro", role: "admin" }]);
    expect(reloaded.removePendingUser("1:2", "@futuro")).toBe(true);
    expect(reloaded.listPendingUsers("1:2")).toEqual([]);
  });

  test("expired pending grants are ignored and pruned", () => {
    const dataDir = join(root, "data");
    const s = new PermissionStore(dataDir);
    s.addUserByUsername("1:2", "viejo", "operator");
    const db = getDatabase(dataDir);
    db.run("UPDATE permission_pending SET created_at = ? WHERE username = ?", Date.now() - 8 * 24 * 60 * 60_000, "viejo");
    expect(s.listPendingUsers("1:2")).toEqual([]);
    expect(s.claimPendingUser("1:2", 555, "viejo")).toBeUndefined();
    expect(s.get("1:2").allowedUsers).toEqual([]);
  });

  test("re-adding an expired @username refreshes its timestamp", () => {
    const dataDir = join(root, "data");
    const s = new PermissionStore(dataDir);
    s.addUserByUsername("1:2", "ana", "operator");
    const db = getDatabase(dataDir);
    db.run("UPDATE permission_pending SET created_at = ? WHERE username = ?", Date.now() - 8 * 24 * 60 * 60_000, "ana");
    s.addUserByUsername("1:2", "ana", "admin");
    expect(s.listPendingUsers("1:2")).toEqual([{ username: "ana", role: "admin" }]);
    expect(s.claimPendingUser("1:2", 777, "ana")).toBe("admin");
  });

  test("buildGlobalAllowed parses config", () => {
    const g = buildGlobalAllowed({ ADMIN_TELEGRAM_USER_ID: 5, ALLOWED_TELEGRAM_USER_IDS: "1,2,x" });
    expect(g.has(5)).toBe(true);
    expect(g.has(1)).toBe(true);
    expect(g.has(2)).toBe(true);
    expect(g.size).toBe(3);
  });
});
