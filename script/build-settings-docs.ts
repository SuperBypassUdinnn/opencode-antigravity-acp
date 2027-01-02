// Purpose: Build script that writes docs/SETTINGS.md settings reference from the setting registry and TUI setting metadata.
// Data & Logic Flow: reads SETTINGS and formatDashboardSettingName, renders a markdown table of keys, TUI dashboard names, defaults, channels, and scopes plus obsolete keys, and writes docs/SETTINGS.md.
// Key Components: SETTINGS, formatDashboardSettingName, writeFileSync, console.log

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS } from "../src/plugin/config/schema.js";
import { formatDashboardSettingName } from "../src/tui/setting-metadata.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outputPath = join(__dirname, "../docs/SETTINGS.md");

const lines: string[] = [];
lines.push("# Settings Reference");
lines.push("");
lines.push("All settings live in the `antigravity.json` user or project config file. The");
lines.push("setting registry (`src/plugin/config/registry.ts`) is the single source for");
lines.push("this table, the Zod schema, the defaults, and `assets/antigravity.schema.json`.");
lines.push("");
lines.push("Precedence (lowest to highest): schema defaults, user config, project config.");
lines.push("`accounts`, `default_account`, and `acp_home_mirror` are user-config only: if present");
lines.push("in a project config they are ignored and reported by doctor. Other valid project");
lines.push("keys still apply, and project configs are never auto-written by the plugin.");
lines.push("");
lines.push("Keys marked `risky` change security-sensitive behavior and require explicit");
lines.push("confirmation before saving in the settings editor. The **TUI Dashboard** column");
lines.push("maps each JSON key to its label inside `/ag` -> **Settings** (or notes when a");
lines.push("lifecycle key is managed outside the Settings editor).");
lines.push("");
lines.push("| Key | TUI Dashboard | Default | Channel | Applies | Status | Since | Scope | Risk | Description |");
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const def of SETTINGS) {
  const dashboardName = formatDashboardSettingName(def.key);
  lines.push(
    `| \`${def.key}\` | ${dashboardName} | \`${JSON.stringify(def.defaultValue)}\` | ${def.channel} | ${def.applies} | ${def.status} | ${def.since ?? "-"} | ${def.scope} | ${def.risk ?? "-"} | ${def.description} |`,
  );
}
lines.push("");
lines.push("## Obsolete keys");
lines.push("Every native key removed in v2 and every profile-era key retired in v3");
lines.push("(account rotation and selection, quota thresholds, signature cache, retries,");
lines.push("thinking and recovery, payload sanitization, native envelopes, automatic");
lines.push("updates, custom log directories, profile cap, built-in slot name, and the");
lines.push("separate footer profile toggle) is obsolete. They are not silently written");
lines.push("back on ordinary v3 saves and are not advertised in this table.");
lines.push("");
writeFileSync(outputPath, lines.join("\n") + "\n");

console.log(`Settings docs written to ${outputPath}`);
