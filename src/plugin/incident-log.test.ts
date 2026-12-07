import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { incidentLogPath, logPluginIncident } from "./incident-log";

describe("incident log", () => {
  it("appends a JSONL line with timestamp, event, and fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-incident-"));
    const now = new Date("2026-12-07T07:22:40.812Z");

    logPluginIncident("tos_block", { index: 25, reason: "TOS_VIOLATION" }, { dir, now });

    const lines = readFileSync(incidentLogPath(dir, now), "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry.event).toBe("tos_block");
    expect(entry.ts).toBe("2026-12-07T07:22:40.812Z");
    expect(entry.index).toBe(25);
  });

  it("appends one line per incident and names the file by UTC month", () => {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-incident-"));
    const now = new Date("2026-12-07T07:22:40.812Z");

    logPluginIncident("tos_block", { index: 25 }, { dir, now });
    logPluginIncident("verification_required", { index: 5 }, { dir, now });

    expect(incidentLogPath(dir, now)).toMatch(/incidents-2026-12\.jsonl$/);
    const lines = readFileSync(incidentLogPath(dir, now), "utf-8").trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("never throws when the directory is unwritable", () => {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-incident-"));
    chmodSync(dir, 0o500);
    try {
      expect(() => logPluginIncident("tos_block", {}, { dir })).not.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
