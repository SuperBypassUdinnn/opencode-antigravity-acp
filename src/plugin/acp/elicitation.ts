// Purpose: Map agy elicitation schemas to OpenCode form fields and map submitted answers back to elicitation content.
// Data & Logic Flow: mapElicitationSchema maps properties: oneOf to string select, array.anyOf to multiselect, string to plain.
// Key Components: AcpFormField interface, mapElicitationSchema, mapProperty, mapConstOption, mapFormAnswer.

export interface AcpFormField {
  key: string
  type: "string" | "multiselect"
  title?: string
  description?: string
  required?: boolean
  options?: { value: string; label: string }[]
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
  return { fields }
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
    return { key, type: "string", title: fieldTitle, required, options }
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
          required,
          options,
        }
      }
    }
    return { error: "unsupported schema" }
  }

  // any other string property -> plain string field.
  if (record["type"] === "string") {
    return { key, type: "string", title: fieldTitle, required }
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
    if (field.key in answer) {
      content[field.key] = answer[field.key]
    }
  }
  return content
}
