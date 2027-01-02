// Purpose: Unit tests for cleanupLegacyAccounts: absent-file no-op, verified purge, backups, and failure preservation.
// Key Components: cleanupLegacyAccounts suites over temp config dirs with hash/mode verification.
// Data & Logic Flow: Vitest suites run cleanupLegacyAccounts against temp config dirs, assert backup path/mode/hash match the original, the original is unlinked on success, results contain no emails/tokens, and failures preserve the original with a reported reason.
// Key Components: cleanupLegacyAccounts, LegacyAccountsResult

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { cleanupLegacyAccounts } from "./legacy-accounts";
import { resolvePluginPaths } from "../paths";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-legacy-test-"));
  roots.push(root);
  return root;
}

function injectedEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home } as NodeJS.ProcessEnv;
}

function accountsPath(configDir: string): string {
  return join(configDir, "antigravity-accounts.json");
}

function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function sha256OfBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256OfFile(path: string): string {
  return sha256OfBuffer(readFileSync(path));
}

function writeAccounts(configDir: string, content: string): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(accountsPath(configDir), content, "utf-8");
}

function isEmptyDir(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).length === 0;
}

describe("cleanupLegacyAccounts absent file", () => {
  it("is a no-op and creates nothing", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);

    const result = await cleanupLegacyAccounts({ configDir, paths });

    expect(result).toEqual({ status: "absent" });
    if (existsSync(paths.stateDir)) {
      expect(isEmptyDir(paths.backupsDir)).toBe(true);
    }
  });
});

describe("cleanupLegacyAccounts successful purge", () => {
  it("copies with matching size and SHA-256, unlinks the original, and never leaks identities", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);
    const content = JSON.stringify({
      email: "user@example.com",
      access_token: "5d4896a36d531e6681027b5a",
      refresh_token: "5bab1416793a7d80a1a57625",
      quota: { reset: "2026-12-20T00:00:00Z" },
    });
    writeAccounts(configDir, content);
    const originalHash = sha256OfFile(accountsPath(configDir));
    const originalSize = statSync(accountsPath(configDir)).size;

    const result = await cleanupLegacyAccounts({ configDir, paths });

    expect(result.status).toBe("purged");
    const backup = (result as { status: "purged"; backup: { path: string; sha256: string; size: number } }).backup;
    expect(backup).toBeDefined();
    expect(backup.path.split("/").pop()).toMatch(/^antigravity-accounts-.*\.bak$/);
    expect(backup.path).toBe(join(paths.backupsDir, backup.path.split("/").pop()!));
    expect(backup.size).toBe(originalSize);
    expect(backup.sha256).toBe(originalHash);
    expect(sha256OfFile(backup.path)).toBe(originalHash);
    expect(fileMode(backup.path)).toBe(0o600);
    expect(fileMode(paths.backupsDir)).toBe(0o700);
    expect(existsSync(accountsPath(configDir))).toBe(false);

    const output = JSON.stringify(result);
    expect(output).not.toContain("user@example.com");
    expect(output).not.toContain("50a00efb1bae8c5e12359f");
    expect(output).not.toContain("2c2e55c4316d5a37ede510");
  });

  it("purges an invalid-JSON accounts file byte-for-byte without parsing it", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);
    const content = "{broken legacy accounts json";
    writeAccounts(configDir, content);

    const result = await cleanupLegacyAccounts({ configDir, paths });

    expect(result.status).toBe("purged");
    expect(sha256OfFile((result as { backup: { path: string } }).backup.path)).toBe(sha256OfBuffer(Buffer.from(content, "utf-8")));
    expect(existsSync(accountsPath(configDir))).toBe(false);
  });

  it("never deletes backups: a second cleanup finds nothing but keeps the backup", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);
    writeAccounts(configDir, "{}");

    const first = await cleanupLegacyAccounts({ configDir, paths });
    expect(first.status).toBe("purged");
    const backupPath = (first as { backup: { path: string } }).backup.path;

    const second = await cleanupLegacyAccounts({ configDir, paths });
    expect(second).toEqual({ status: "absent" });
    expect(existsSync(backupPath)).toBe(true);
  });
});

describe("cleanupLegacyAccounts failure preservation", () => {
  it("preserves the original when the backup cannot be written", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);
    mkdirSync(join(home, ".local", "state", "opencode-antigravity-provider"), { recursive: true });
    writeAccounts(configDir, "{}");
    // The backup target path is an existing file, so the backup directory cannot be created.
    writeFileSync(paths.backupsDir, "not a directory");

    const result = await cleanupLegacyAccounts({ configDir, paths });

    expect(result.status).toBe("preserved");
    expect((result as { reason: string }).reason).toBeDefined();
    expect(existsSync(accountsPath(configDir))).toBe(true);
  });

  it("preserves the original when the config directory is not writable", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    const paths = resolvePluginPaths(injectedEnv(home), home);
    writeAccounts(configDir, "{}");
    chmodSync(configDir, 0o500);

    try {
      const result = await cleanupLegacyAccounts({ configDir, paths });

      expect(result.status).toBe("preserved");
      expect((result as { reason: string }).reason).toBeDefined();
      expect(existsSync(accountsPath(configDir))).toBe(true);
    } finally {
      chmodSync(configDir, 0o700);
    }
  });
});
