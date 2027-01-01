// Purpose: Strict-mode host-side inbound deid scanner with restored-span exclusion.
// Data & Logic Flow: createDeidScanner locates well-formed and loose placeholder shapes left-to-right, restores known shapes via engine.restoreShape(shape, true) while tracking protected output intervals, collects vault value spans + secret pattern spans + unrestorable shape spans on the restored text, drops matches overlapping protected spans, merges remaining overlaps, and replaces them right-to-left with DEID_REDACTION_MARKER; throws degrade to engine.restore(text, true) with at most one onScanFailure callback.
// Key Components: DEID_REDACTION_MARKER, createDeidScanner

import { findSecretSpans, type CompiledSecretPrefix } from "./secrets"
import { looseShapeRegex, wellFormedShapeRegex } from "./shape-patterns"
import type { DeidEngine } from "./transform"

export const DEID_REDACTION_MARKER = "[REDACTED:deid]"

interface Span {
  start: number
  end: number
}

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end
}

function collectRegexSpans(text: string, re: RegExp, out: Span[]): void {
  re.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const length = match[0].length
    if (length === 0) {
      re.lastIndex += 1
      continue
    }
    out.push({ start: match.index, end: match.index + length })
  }
}

function locateShapes(text: string): Span[] {
  const candidates: Span[] = []
  collectRegexSpans(text, wellFormedShapeRegex(), candidates)
  collectRegexSpans(text, looseShapeRegex(), candidates)
  if (candidates.length === 0) return []
  candidates.sort((a, b) => a.start - b.start || b.end - a.end)
  const result: Span[] = []
  for (const span of candidates) {
    const last = result[result.length - 1]
    if (!last || span.start >= last.end) {
      result.push(span)
    }
  }
  return result
}

function mergeSpans(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const first = spans[0]
  if (first === undefined) return []
  const merged: Span[] = [{ start: first.start, end: first.end }]
  for (let i = 1; i < spans.length; i += 1) {
    const next = spans[i]
    const last = merged[merged.length - 1]
    if (next === undefined || last === undefined) continue
    if (next.start < last.end) {
      if (next.end > last.end) {
        last.end = next.end
      }
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

export function createDeidScanner(
  engine: DeidEngine,
  customPrefixes: CompiledSecretPrefix[],
  onScanFailure?: () => void,
): { restoreAndScan(text: string): string } {
  let failureReported = false

  function reportFailure(): void {
    if (failureReported) return
    failureReported = true
    try {
      onScanFailure?.()
    } catch {
      // Diagnostic callback failure must not prevent restore-only degradation.
    }
  }

  function restoreAndScan(text: string): string {
    try {
      if (text.length === 0) return text

      const shapes = locateShapes(text)
      const protectedSpans: Span[] = []
      const unrestorableSpans: Span[] = []
      let working: string

      if (shapes.length === 0) {
        working = text
      } else {
        const parts: string[] = []
        let cursor = 0
        let outLen = 0
        for (const shape of shapes) {
          if (shape.start > cursor) {
            const gap = text.slice(cursor, shape.start)
            parts.push(gap)
            outLen += gap.length
          }
          const raw = text.slice(shape.start, shape.end)
          const replacement = engine.restoreShape(raw, true)
          const outStart = outLen
          parts.push(replacement)
          outLen += replacement.length
          if (replacement !== raw) {
            protectedSpans.push({ start: outStart, end: outLen })
          } else {
            unrestorableSpans.push({ start: outStart, end: outLen })
          }
          cursor = shape.end
        }
        if (cursor < text.length) {
          parts.push(text.slice(cursor))
        }
        working = parts.join("")
      }

      const candidates: Span[] = []
      for (const span of engine.findValueSpans(working)) {
        candidates.push({ start: span.index, end: span.index + span.length })
      }
      for (const span of findSecretSpans(working, customPrefixes)) {
        candidates.push({ start: span.index, end: span.index + span.length })
      }
      for (const span of unrestorableSpans) {
        candidates.push(span)
      }

      const filtered = candidates.filter(
        (candidate) => !protectedSpans.some((prot) => overlaps(candidate, prot)),
      )
      if (filtered.length === 0) return working

      const merged = mergeSpans(filtered)
      let result = working
      for (let i = merged.length - 1; i >= 0; i -= 1) {
        const span = merged[i]
        if (span === undefined) continue
        result = result.slice(0, span.start) + DEID_REDACTION_MARKER + result.slice(span.end)
      }
      return result
    } catch {
      reportFailure()
      return engine.restore(text, true)
    }
  }

  return { restoreAndScan }
}
