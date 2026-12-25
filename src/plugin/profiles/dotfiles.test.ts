// Purpose: Unit tests for src/plugin/profiles/dotfiles.ts covering the empty S1 allowlist, blocked env variables, dotfile linking rules, and profile environment construction.
// Data & Logic Flow: vitest suites create temp real/profile homes, call linkProfileDotfiles and buildProfileEnvironment, and assert linked/skipped paths, env mutations, and token-storage pinning.
// Key Components: SAFE_DOTFILE_ALLOWLIST, S1_BLOCKED_ENV_VARIABLES, linkProfileDotfiles, buildProfileEnvironment, DotfileLinkSpec

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { buildProfileEnvironment, linkProfileDotfiles, S1_BLOCKED_ENV_VARIABLES, SAFE_DOTFILE_ALLOWLIST, type DotfileLinkSpec } from "./dotfiles";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-dotfiles-test-"));
  roots.push(root);
  return root;
}

function makeFile(filePath: string, content: string): void {
  mkdirSync(dirnameOf(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function dirnameOf(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  return lastSlash === -1 ? "." : filePath.slice(0, lastSlash);
}

const EXCLUDED_SPEC_PATHS = [
  ".ssh",
  ".config/antigravity",
  ".config/gcloud",
  ".aws",
  ".kube",
  ".docker/config.json",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".bash_history",
  ".zsh_history",
];

describe("SAFE_DOTFILE_ALLOWLIST", () => {
  it("is empty because S1 approved no dotfiles", () => {
    expect(SAFE_DOTFILE_ALLOWLIST).toHaveLength(0);
  });

  it("contains none of the excluded paths from spec Section 6.2", () => {
    const listed = new Set(SAFE_DOTFILE_ALLOWLIST.map((spec) => spec.relativePath));
    for (const excluded of EXCLUDED_SPEC_PATHS) {
      expect(listed.has(excluded)).toBe(false);
    }
  });
});

describe("S1_BLOCKED_ENV_VARIABLES", () => {
  it("always includes HOME and the ruled credential/state variables", () => {
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("XDG_CONFIG_HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("XDG_DATA_HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("XDG_STATE_HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("XDG_CACHE_HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("GEMINI_HOME");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("GEMINI_API_KEY");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("GOOGLE_API_KEY");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("GOOGLE_CLOUD_PROJECT");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("AGY_ADC_AUTH");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("AGY_ACCOUNT");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("AGY_CLI_TOKEN_SEEDED");
    expect(S1_BLOCKED_ENV_VARIABLES).toContain("ANTIGRAVITY_PROJECT_ID");
  });
});

describe("linkProfileDotfiles", () => {
  it("links an exact regular file without copying its contents", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    writeFileSync(join(realHome, ".bashrc"), "alias ag=ls", "utf8");

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".bashrc", reason: "shell rc" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([join(profileHome, ".bashrc")]);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(profileHome, ".bashrc"))).toBe(true);
    // A hard link shares the inode: no file contents were copied.
    expect(statSync(join(realHome, ".bashrc")).ino).toBe(statSync(join(profileHome, ".bashrc")).ino);
  });

  it("links an exact directory", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    makeFile(join(realHome, ".config/foo/rc"), "rc");

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".config/foo", reason: "app config" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([join(profileHome, ".config/foo")]);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(profileHome, ".config/foo/rc"))).toBe(true);
  });

  it("skips missing sources", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".bashrc", reason: "shell rc" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([]);
    expect(result.skipped).toEqual([{ path: join(profileHome, ".bashrc"), reason: "missing" }]);
  });

  it("skips excluded credential paths even when allowlisted", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    makeFile(join(realHome, ".ssh/id_ed25519"), "key");

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".ssh", reason: "ssh keys" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([]);
    expect(result.skipped).toEqual([{ path: join(profileHome, ".ssh"), reason: "excluded" }]);
    expect(existsSync(join(profileHome, ".ssh"))).toBe(false);
  });

  it("rejects symlinked sources instead of following them out of the real home", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    writeFileSync(join(root, "outside.txt"), "secret", "utf8");
    symlinkSync(join(root, "outside.txt"), join(realHome, ".bashrc"));

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".bashrc", reason: "shell rc" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([]);
    expect(result.skipped).toEqual([{ path: join(profileHome, ".bashrc"), reason: "symlink" }]);
    expect(existsSync(join(profileHome, ".bashrc"))).toBe(false);
  });

  it("creates real intermediate directories and never links to ancestors", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    makeFile(join(realHome, ".config/nested/deep/rc"), "rc");

    const allowlist: readonly DotfileLinkSpec[] = [{ relativePath: ".config/nested/deep/rc", reason: "nested rc" }];
    const result = await linkProfileDotfiles({ profileHome, realHome, allowlist });

    expect(result.linked).toEqual([join(profileHome, ".config/nested/deep/rc")]);
    expect(result.skipped).toEqual([]);
    const intermediate = join(profileHome, ".config/nested/deep");
    const intermediateStat = lstatSync(intermediate);
    expect(intermediateStat.isDirectory()).toBe(true);
    expect(intermediateStat.isSymbolicLink()).toBe(false);
  });

  it("links nothing when no allowlist is injected", async () => {
    const root = makeRoot();
    const realHome = join(root, "real-home");
    const profileHome = join(root, "profile-home");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    writeFileSync(join(realHome, ".bashrc"), "alias ag=ls", "utf8");

    const result = await linkProfileDotfiles({ profileHome, realHome });

    expect(result.linked).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(readdirSync(profileHome)).toEqual([]);
  });
});

describe("buildProfileEnvironment", () => {
  const baseHome = "/home/user";

  it("sets HOME to the profile home", () => {
    const env = buildProfileEnvironment({ baseEnv: { FOO: "bar" }, profileHome: "/state/profiles/alpha/home" });
    expect(env.HOME).toBe("/state/profiles/alpha/home");
  });

  it("removes every blocked variable", () => {
    const baseEnv: Record<string, string> = { FOO: "bar" };
    for (const variable of S1_BLOCKED_ENV_VARIABLES) {
      baseEnv[variable] = "redirect-value";
    }
    const env = buildProfileEnvironment({ baseEnv, profileHome: "/state/profiles/alpha/home" });
    for (const variable of S1_BLOCKED_ENV_VARIABLES) {
      if (variable === "HOME") {
        // HOME is deliberately set to the profile home.
        continue;
      }
      expect(env[variable]).toBeUndefined();
    }
  });

  it("retains unrelated host variables", () => {
    const env = buildProfileEnvironment({ baseEnv: { FOO: "bar", NODE_ENV: "test" }, profileHome: "/state/profiles/alpha/home" });
    expect(env.FOO).toBe("bar");
    expect(env.NODE_ENV).toBe("test");
  });

  it("never falls back to the real HOME", () => {
    const env = buildProfileEnvironment({ baseEnv: {}, profileHome: "/state/profiles/alpha/home" });
    expect(env.HOME).toBe("/state/profiles/alpha/home");
    expect(env.HOME).not.toBe(baseHome);
  });

  it("does not mutate the base environment", () => {
    const baseEnv: Record<string, string> = { HOME: "/home/user", XDG_CONFIG_HOME: "/home/user/.config", FOO: "bar" };
    const before = { ...baseEnv };
    buildProfileEnvironment({ baseEnv, profileHome: "/state/profiles/alpha/home" });
    expect(baseEnv).toEqual(before);
  });

  it("honors an injected blocked variables list", () => {
    const env = buildProfileEnvironment({
      baseEnv: { HOME: "/home/user", FOO: "bar", SECRET: "s3cret" },
      profileHome: "/state/profiles/alpha/home",
      blockedVariables: ["FOO"],
    });
    expect(env.HOME).toBe("/state/profiles/alpha/home");
    expect(env.FOO).toBeUndefined();
    expect(env.SECRET).toBe("s3cret");
  });

  it("pins the file-token-storage env for named profiles (non-default HOME)", () => {
    const env = buildProfileEnvironment({
      baseEnv: { FOO: "bar" },
      profileHome: "/state/profiles/alpha/home",
      isDefaultHome: false,
    });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    expect(env.HOME).toBe("/state/profiles/alpha/home");
  });

  it("leaves the builtin default-HOME environment byte-identical (no pin)", () => {
    const env = buildProfileEnvironment({
      baseEnv: { FOO: "bar" },
      profileHome: "/home/user",
      isDefaultHome: true,
    });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(env.HOME).toBe("/home/user");
  });

  it("applies the pin when isDefaultHome is unset for a named profile home", () => {
    const env = buildProfileEnvironment({
      baseEnv: { FOO: "bar" },
      profileHome: "/state/profiles/alpha/home",
    });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
  });
});
