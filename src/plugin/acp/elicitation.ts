// Purpose: Map agy elicitation schemas to OpenCode form fields and map submitted answers back to elicitation content.
// Data & Logic Flow: mapElicitationSchema folds a plain `<base>_other` string companion into its options field as an inline custom row, then maps oneOf to string select, array.anyOf to multiselect, string to plain; mapFormAnswer routes custom answers back to `<base>_other`.
// Key Components: AcpFormField interface, mapElicitationSchema, mapProperty, mapConstOption, mapFormAnswer.

export interface AcpFormField {
  key: string
  type: "string" | "multiselect"
  title?: string
  description?: string
  required?: boolean
  options?: { value: string; label: string }[]
  custom?: boolean
}

const MAX_TAB_TITLE_LENGTH = 24

function isTabSafeTitle(title: string | undefined): boolean {
  return (
    title !== undefined &&
    title.trim().length > 0 &&
    title.length <= MAX_TAB_TITLE_LENGTH &&
    !title.includes("?")
  )
}

/**
 * Map an agy `elicitation/create` `requestedSchema` to OpenCode form fields.
 *
 * Each property of `requestedSchema.properties` is mapped in declaration order:
 * - a property with `oneOf` of `{ const, title }` entries becomes a `string`
 *   field whose options use the `const` value and the `title` label;
 * - a property of type `array` with `items.anyOf` becomes a `multiselect`
 *   field with the same option mapping;
 * - any other `string` property becomes a plain `string` field;
 * - any other type reports `{ error: "unsupported schema" }` instead of guessing.
 *
 * A plain `string` property keyed `<base>_other` whose `<base>` sibling maps to
 * an options field is folded into that field as its inline custom row
 * (`custom: true`) so the free-text answer stays on the same question screen.
 *
 * A visible (non-folded) field keeps its `title` when it is non-empty, at most
 * 24 characters long, and contains no `?` (preserving any separate `description`
 * as well). Otherwise, when a title or description is present, the field gets a
 * sequential short tab header (`Q1`, `Q2`, ...) and `description` holds the
 * full question text (the original title if present, else the description).
 * Folded `<base>_other` companions do not consume a `Q` number.
 *
 * A property listed in `requestedSchema.required` is marked `required: true`.
 */
export function mapElicitationSchema(
  requestedSchema: Record<string, unknown>,
): { fields: AcpFormField[] } | { error: string } {
  if (requestedSchema === null || typeof requestedSchema !== "object") {
    return { error: "unsupported schema" }
  }
  const properties = requestedSchema["properties"]
  if (
    properties === null ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  ) {
    return { error: "unsupported schema" }
  }
  const required = requestedSchema["required"]
  const requiredList: string[] = []
  if (Array.isArray(required)) {
    for (const item of required) {
      if (typeof item === "string") {
        requiredList.push(item)
      }
    }
  }
  const fields: AcpFormField[] = []
  for (const [key, property] of Object.entries(
    properties as Record<string, unknown>,
  )) {
    const field = mapProperty(key, property, requiredList.includes(key))
    if ("error" in field) {
      return field
    }
    fields.push(field)
  }
  const byKey = new Map(fields.map((field) => [field.key, field]))
  const folded = new Set<string>()
  for (const field of fields) {
    if (field.type !== "string" || field.options !== undefined) continue
    if (!field.key.endsWith("_other")) continue
    const base = byKey.get(field.key.slice(0, -"_other".length))
    if (base?.options === undefined || base.options.length === 0) continue
    base.custom = true
    folded.add(field.key)
  }
  const visibleFields =
    folded.size === 0 ? fields : fields.filter((field) => !folded.has(field.key))
  let questionNumber = 0
  for (const field of visibleFields) {
    if (isTabSafeTitle(field.title)) continue
    const hasTitle = field.title !== undefined && field.title.trim().length > 0
    const hasDescription =
      field.description !== undefined && field.description.trim().length > 0
    if (!hasTitle && !hasDescription) continue
    questionNumber += 1
    field.description = hasTitle ? field.title : field.description
    field.title = `Q${questionNumber}`
  }
  return { fields: visibleFields }
}

function mapProperty(
  key: string,
  property: unknown,
  required: boolean,
): AcpFormField | { error: string } {
  if (property === null || typeof property !== "object") {
    return { error: "unsupported schema" }
  }
  const record = property as Record<string, unknown>
  const title = record["title"]
  const fieldTitle = typeof title === "string" ? title : undefined
  const description = record["description"]
  const fieldDescription =
    typeof description === "string" && description.trim().length > 0
      ? description
      : undefined
  const descriptionPatch =
    fieldDescription !== undefined ? { description: fieldDescription } : {}

  // oneOf of { const, title } -> single-select string field.
  const oneOf = record["oneOf"]
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    const options: { value: string; label: string }[] = []
    for (const option of oneOf) {
      const mapped = mapConstOption(option)
      if (!mapped) {
        return { error: "unsupported schema" }
      }
      options.push(mapped)
    }
    return { key, type: "string", title: fieldTitle, ...descriptionPatch, required, options }
  }

  // type array with items.anyOf -> multiselect field.
  if (record["type"] === "array") {
    const items = record["items"]
    if (items !== null && typeof items === "object" && !Array.isArray(items)) {
      const anyOf = (items as Record<string, unknown>)["anyOf"]
      if (Array.isArray(anyOf) && anyOf.length > 0) {
        const options: { value: string; label: string }[] = []
        for (const option of anyOf) {
          const mapped = mapConstOption(option)
          if (!mapped) {
            return { error: "unsupported schema" }
          }
          options.push(mapped)
        }
        return {
          key,
          type: "multiselect",
          title: fieldTitle,
          ...descriptionPatch,
          required,
          options,
        }
      }
    }
    return { error: "unsupported schema" }
  }

  // any other string property -> plain string field.
  if (record["type"] === "string") {
    return { key, type: "string", title: fieldTitle, ...descriptionPatch, required }
  }

  return { error: "unsupported schema" }
}

function mapConstOption(option: unknown): { value: string; label: string } | undefined {
  if (option === null || typeof option !== "object") {
    return undefined
  }
  const record = option as Record<string, unknown>
  const value = record["const"]
  if (typeof value !== "string") {
    return undefined
  }
  const title = record["title"]
  return { value, label: typeof title === "string" ? title : value }
}

/**
 * Map a submitted form answer back to the elicitation `content` that agy
 * expects: single-select as the `const` string, multi-select as an array of
 * `const` values, free text as-is. Unknown keys are dropped.
 */
export function mapFormAnswer(
  fields: AcpFormField[],
  answer: Record<string, unknown>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (const field of fields) {
    if (!(field.key in answer)) continue
    const value = answer[field.key]
    if (!field.custom || field.options === undefined) {
      content[field.key] = value
      continue
    }
    const optionValues = new Set(field.options.map((option) => option.value))
    if (field.type === "multiselect") {
      const items = Array.isArray(value) ? value : []
      const selected = items.filter((item) => typeof item === "string" && optionValues.has(item))
      const customText = items
        .filter((item) => typeof item === "string" && !optionValues.has(item))
        .join(", ")
      if (selected.length > 0) content[field.key] = selected
      if (customText) content[`${field.key}_other`] = customText
      continue
    }
    if (typeof value !== "string") {
      content[field.key] = value
      continue
    }
    if (optionValues.has(value)) {
      content[field.key] = value
      continue
    }
    if (value) content[`${field.key}_other`] = value
  }
  return content
}
