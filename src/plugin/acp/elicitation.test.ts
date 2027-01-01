// Purpose: Tests mapElicitationSchema and mapFormAnswer, translating agy elicitation schemas into OpenCode form fields and back again.
// Data & Logic Flow: string or array properties map to select, multiselect, or string fields, or report an unsupported-schema error; answers map back, dropping unknown keys.
// Key Components: mapElicitationSchema, mapFormAnswer, AcpFormField, oneOf const options, multiselect arrays.

import { describe, expect, it } from "vitest"
import type { AcpFormField } from "./elicitation"
import { mapElicitationSchema, mapFormAnswer } from "./elicitation"

describe("mapElicitationSchema", () => {
  it("maps a single-select question to a string field with options", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Pick one",
          oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
        },
      },
      required: ["q1"],
    })
    expect(result).toEqual({
      fields: [
        {
          key: "q1",
          type: "string",
          title: "Pick one",
          required: true,
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        },
      ],
    })
  })

  it("maps an array question to a multiselect field", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        q2: { type: "array", items: { anyOf: [{ const: "x", title: "X" }] } },
      },
    })
    expect("error" in result).toBe(false)
    if ("error" in result) throw new Error("unexpected unsupported schema")
    expect(result.fields[0]?.type).toBe("multiselect")
  })

  it("maps the free-text companion key to an optional string field", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: { q3_other: { type: "string", title: "Other" } },
    })
    expect("error" in result).toBe(false)
    if ("error" in result) throw new Error("unexpected unsupported schema")
    expect(result.fields[0]).toMatchObject({ key: "q3_other", type: "string" })
  })

  it("folds a single-select Other companion into an inline custom row", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Pick one",
          oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
        },
        q1_other: { type: "string", title: "Other" },
      },
    })
    expect(result).toEqual({
      fields: [
        {
          key: "q1",
          type: "string",
          title: "Pick one",
          required: false,
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
          custom: true,
        },
      ],
    })
  })

  it("folds a multiselect Other companion into an inline custom row", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        q2: {
          type: "array",
          title: "Pick many",
          items: { anyOf: [{ const: "x", title: "X" }] },
        },
        q2_other: { type: "string", title: "Other" },
      },
    })
    expect(result).toEqual({
      fields: [
        {
          key: "q2",
          type: "multiselect",
          title: "Pick many",
          required: false,
          options: [{ value: "x", label: "X" }],
          custom: true,
        },
      ],
    })
  })

  it("does not fold an Other companion when the base property has no options", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        q1: { type: "string", title: "Free text" },
        q1_other: { type: "string", title: "Other" },
      },
    })
    expect(result).toEqual({
      fields: [
        { key: "q1", type: "string", title: "Free text", required: false },
        { key: "q1_other", type: "string", title: "Other", required: false },
      ],
    })
  })

  it("reports an unsupported schema instead of guessing", () => {
    const result = mapElicitationSchema({ type: "object", properties: { q4: { type: "number" } } })
    expect("error" in result).toBe(true)
  })

  it("assigns short Q tab headers for long or question titles and preserves full text in description", () => {
    const firstQuestion = "Kalau lagi fokus kerja atau ngoding, minuman andalan kamu apa?"
    const secondQuestion = "Prefer hot or iced?"
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        drink: {
          type: "string",
          title: firstQuestion,
          oneOf: [{ const: "coffee", title: "Coffee" }, { const: "tea", title: "Tea" }],
        },
        drink_other: {
          type: "string",
          title: "Other drink option if not listed above?",
        },
        temp: {
          type: "string",
          title: secondQuestion,
        },
      },
      required: ["drink"],
    })
    expect(result).toEqual({
      fields: [
        {
          key: "drink",
          type: "string",
          title: "Q1",
          description: firstQuestion,
          required: true,
          options: [
            { value: "coffee", label: "Coffee" },
            { value: "tea", label: "Tea" },
          ],
          custom: true,
        },
        {
          key: "temp",
          type: "string",
          title: "Q2",
          description: secondQuestion,
          required: false,
        },
      ],
    })
  })

  it("preserves both short non-question title and separate description", () => {
    const result = mapElicitationSchema({
      type: "object",
      properties: {
        mode: {
          type: "array",
          title: "Build mode",
          description: "Choose one or more target environments",
          items: { anyOf: [{ const: "dev", title: "Dev" }] },
        },
        notes: {
          type: "string",
          description: "Optional context for the selected target",
        },
      },
    })
    expect(result).toEqual({
      fields: [
        {
          key: "mode",
          type: "multiselect",
          title: "Build mode",
          description: "Choose one or more target environments",
          required: false,
          options: [{ value: "dev", label: "Dev" }],
        },
        {
          key: "notes",
          type: "string",
          title: "Q1",
          description: "Optional context for the selected target",
          required: false,
        },
      ],
    })
  })
})

describe("mapFormAnswer", () => {
  it("maps a form answer back to the elicitation content", () => {
    const fields: AcpFormField[] = [
      { key: "q1", type: "string", options: [{ value: "a", label: "A" }] },
      { key: "q2", type: "multiselect", options: [{ value: "x", label: "X" }] },
      { key: "q1_other", type: "string" },
    ]
    expect(mapFormAnswer(fields, { q1: "a", q2: ["x"], q1_other: "typed" })).toEqual({
      q1: "a",
      q2: ["x"],
      q1_other: "typed",
    })
  })

  it("drops answer entries for unknown keys", () => {
    const fields: AcpFormField[] = [{ key: "q1", type: "string" }]
    expect(mapFormAnswer(fields, { q1: "a", q2: "ignored" })).toEqual({ q1: "a" })
  })

  it("routes a folded single-select custom answer to its companion key", () => {
    const fields: AcpFormField[] = [
      { key: "q1", type: "string", options: [{ value: "a", label: "A" }], custom: true },
    ]
    expect(mapFormAnswer(fields, { q1: "typed" })).toEqual({ q1_other: "typed" })
    expect(mapFormAnswer(fields, { q1: "a" })).toEqual({ q1: "a" })
  })

  it("splits a folded multiselect custom answer into options and its companion key", () => {
    const fields: AcpFormField[] = [
      { key: "q2", type: "multiselect", options: [{ value: "x", label: "X" }], custom: true },
    ]
    expect(mapFormAnswer(fields, { q2: ["x", "typed"] })).toEqual({ q2: ["x"], q2_other: "typed" })
    expect(mapFormAnswer(fields, { q2: ["typed"] })).toEqual({ q2_other: "typed" })
  })
})
