// Purpose: Build script that writes docs/SETTINGS.md settings reference from the setting registry.
// Data & Logic Flow: reads SETTINGS, renders a markdown table of keys/defaults/channels/scopes plus obsolete keys, and writes docs/SETTINGS.md.
// Key Components: SETTINGS, writeFileSync, console.log

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS } from "../src/plugin/config/schema.js";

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
lines.push("`profiles`, `default_profile`, and `max_profiles` are user-config only: if present");
lines.push("in a project config they are ignored and reported by doctor. Other valid project");
lines.push("keys still apply, and project configs are never auto-written by the plugin.");
lines.push("");
lines.push("Keys marked `risky` change security-sensitive behavior and require explicit");
lines.push("confirmation before saving in the settings editor.");
lines.push("");
lines.push("| Key | Default | Channel | Applies | Status | Since | Scope | Risk | Description |");
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const def of SETTINGS) {
  lines.push(
    `| \`${def.key}\` | \`${JSON.stringify(def.defaultValue)}\` | ${def.channel} | ${def.applies} | ${def.status} | ${def.since ?? "-"} | ${def.scope} | ${def.risk ?? "-"} | ${def.description} |`,
  );
}
lines.push("");
lines.push("## Obsolete keys");
lines.push("Every native key removed in v2 is obsolete: account rotation and selection,");
lines.push("quota thresholds, signature cache, retries, thinking and recovery, payload");
lines.push("sanitization, native envelopes, automatic updates, and custom log directories.");
lines.push("They are not silently written back on ordinary v2 saves and are not advertised");
lines.push("in this table.");
lines.push("");
writeFileSync(outputPath, lines.join("\n") + "\n");

console.log(`Settings docs written to ${outputPath}`);
