import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { configureFileSink, createLogger } from "./logger"

describe("logger diagnostics file sink", () => {
  it("appends warn and error entries as JSONL and skips info and debug", () => {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-logger-"))
    try {
      configureFileSink(dir)
      const log = createLogger("test")

      log.info("informational")
      log.debug("debugging")
      log.warn("first warning", { key: "value" })
      log.error("second failure")

      const lines = readFileSync(join(dir, "diagnostics.log"), "utf8").trim().split("\n")
      expect(lines).toHaveLength(2)
      const warn = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(warn["level"]).toBe("warn")
      expect(warn["service"]).toBe("antigravity.test")
      expect(warn["message"]).toBe("first warning")
      expect(warn["extra"]).toEqual({ key: "value" })
      const error = JSON.parse(lines[1]!) as Record<string, unknown>
      expect(error["level"]).toBe("error")
      expect(error["message"]).toBe("second failure")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("never throws when the sink directory is unusable", () => {
    const dir = mkdtempSync(join(tmpdir(), "antigravity-logger-"))
    const filePath = join(dir, "occupied")
    writeFileSync(filePath, "not a directory", "utf8")
    try {
      expect(() => configureFileSink(filePath)).not.toThrow()
      expect(() => createLogger("test").warn("still delivered")).not.toThrow()
      expect(existsSync(join(filePath, "diagnostics.log"))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
