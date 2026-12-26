// Purpose: Unit tests for src/tui/view.tsx covering the OpenTUI JSX element shape returned by renderWideContent.
// Data & Logic Flow: vitest mocks the @opentui/solid jsx-dev-runtime, calls renderWideContent, and asserts a box element wraps a text element with the original content.
// Key Components: renderWideContent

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
