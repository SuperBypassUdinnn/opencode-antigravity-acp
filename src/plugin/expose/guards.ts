// Purpose: Shared lightweight runtime guards for expose and ACP bridge modules.
// Data & Logic Flow: pure predicate/normalization helpers validated at JSON/env boundaries without host dependencies.
// Key Components: isRecord, nonEmptyString

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
