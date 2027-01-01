// Purpose: Unit tests for strict deid settings resolution, strict posture summary, and list normalization.
// Data & Logic Flow: vitest cases import constants and helpers from strict-settings.ts and verify default resolution, empty-list disable, replacement semantics, posture projection, and trim/lowercase/leading-dot/dedupe normalization.
// Key Components: DEFAULT_STRICT_MEDIA_EXTENSIONS, BUILTIN_EXFIL_TOOL_NAMES, resolveStrictMediaList, buildStrictPosture, normalizeStringList

import { describe, expect, it } from "vitest"
import {
  BUILTIN_EXFIL_TOOL_NAMES,
  DEFAULT_STRICT_MEDIA_EXTENSIONS,
  buildStrictPosture,
  normalizeStringList,
  resolveStrictMediaList,
} from "./strict-settings"

describe("strict-settings", () => {
  it("resolves the built-in default list", () => {
    expect(DEFAULT_STRICT_MEDIA_EXTENSIONS).toEqual([
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "bmp",
      "svg",
      "heic",
      "so",
      "dylib",
      "dll",
      "exe",
      "bin",
      "wasm",
      "pdf",
      "zip",
      "7z",
      "gz",
      "tar",
    ])
    expect(BUILTIN_EXFIL_TOOL_NAMES).toEqual([
      "web_search",
      "web_fetch",
      "browser_open",
      "search_web",
      "read_url_content",
      "read_url",
      "open_url",
    ])
    const resolved = resolveStrictMediaList([...DEFAULT_STRICT_MEDIA_EXTENSIONS])
    expect(resolved).toEqual({
      list: DEFAULT_STRICT_MEDIA_EXTENSIONS,
      source: "default",
    })
    expect(resolved.list).toBe(DEFAULT_STRICT_MEDIA_EXTENSIONS)
  })

  it("an empty configured list disables media deny", () => {
    expect(resolveStrictMediaList([])).toEqual({
      list: [],
      source: "off",
    })
  })

  it("a configured list replaces the default with source setting", () => {
    const custom = ["png", "pdf"]
    expect(resolveStrictMediaList(custom)).toEqual({
      list: custom,
      source: "setting",
    })
  })

  it("normalizeStringList trims lowercases strips leading dots and dedupes", () => {
    expect(
      normalizeStringList(["  PNG ", "", ".jpg", "   ", "png", "JPG", "..WebP", "web_search"]),
    ).toEqual(["png", "jpg", "webp", "web_search"])
  })

  it("buildStrictPosture projects the media source, count, and armed scan status", () => {
    expect(buildStrictPosture(DEFAULT_STRICT_MEDIA_EXTENSIONS, true)).toEqual({
      denyRulesArmed: true,
      mediaListSource: "default",
      mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
      inboundScan: "active",
    })
    expect(buildStrictPosture(["png"], false)).toEqual({
      denyRulesArmed: false,
      mediaListSource: "setting",
      mediaExtensionCount: 1,
      inboundScan: "off",
    })
    expect(buildStrictPosture([], false)).toEqual({
      denyRulesArmed: false,
      mediaListSource: "off",
      mediaExtensionCount: 0,
      inboundScan: "off",
    })
  })
})
