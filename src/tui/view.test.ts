import { describe, expect, it, vi } from "vitest"

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import { renderWideContent } from "./view"

describe("renderWideContent", () => {
  it("wraps content in a text element instead of returning a bare string", () => {
    const node = renderWideContent("line 1\nline 2") as unknown as {
      type: string
      props: { children: { type: string; props: { children: string } } }
    }

    expect(typeof node).toBe("object")
    expect(node.type).toBe("box")
    expect(node.props.children.type).toBe("text")
    expect(node.props.children.props.children).toBe("line 1\nline 2")
  })
})
