// Purpose: Build script that writes assets/antigravity.schema.json from the plugin's Zod config schema.
// Data & Logic Flow: reads AntigravityConfigSchema and SETTINGS, converts the schema to JSON Schema, strips required, injects descriptions, and writes the file.
// Key Components: AntigravityConfigSchema, SETTINGS, writeFileSync, console.log

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityConfigSchema, SETTINGS } from "../src/plugin/config/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outputPath = join(__dirname, "../assets/antigravity.schema.json");

// Use zod v4's built-in toJSONSchema method
const rawSchema = AntigravityConfigSchema.toJSONSchema({
  unrepresentable: "any",
  override: (_ctx) => undefined, // Use default handling
}) as Record<string, unknown>;

// Remove the "required" array since all fields have defaults and are optional
// This preserves backwards compatibility with the draft-07 schema behavior
delete rawSchema.required;

// Descriptions come from the setting registry (single source, spec Section 4.1)
const props = rawSchema.properties as Record<string, Record<string, unknown>> | undefined;
if (props) {
  for (const def of SETTINGS) {
    const prop = props[def.key];
    if (prop) {
      prop.description = def.description;
    }
  }
  if (props["$schema"]) {
    props["$schema"].description = "JSON Schema reference for IDE support.";
  }
}

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(rawSchema, null, 2) + "\n");

console.log(`Schema written to ${outputPath}`);
