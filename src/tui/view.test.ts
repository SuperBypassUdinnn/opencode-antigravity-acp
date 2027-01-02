// Purpose: Unit tests for src/tui/view.tsx covering OpenTUI JSX dialog card layouts, theme colors, zero negative margins, and pure key dispatchers.
// Data & Logic Flow: vitest mocks the @opentui/solid runtime and jsx-dev-runtime, exercises resolve*KeyAction dispatchers and render*View components, and asserts layout props, wrapping, mouse handlers, and keyboard behavior.
// Key Components: DIALOG_CARD_INSET, renderWideContent, renderInfoView, renderAlertView, renderConfirmView, renderPromptView, renderLoginCodeView, resolveInfoKeyAction, resolveConfirmKeyAction, resolveLoginCodeKeyAction, resolveAlertKeyAction

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createRoot } from "solid-js"

type KeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  shift?: boolean
  defaultPrevented?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const keyboardHandlers: KeyHandler[] = []

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: KeyHandler) => {
    keyboardHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import {
  DIALOG_CARD_INSET,
  filterSelectListOptions,
  formatRepoLinkLines,
  renderAlertView,
  renderConfirmView,
  renderDashboardMenuView,
  renderInfoView,
  renderLoginCodeView,
  renderPromptView,
  renderSelectListView,
  renderSettingChoiceView,
  renderWideContent,
  resolveAlertKeyAction,
  resolveConfirmKeyAction,
  resolveDashboardMenuKeyAction,
  resolveInfoKeyAction,
  resolveLoginCodeKeyAction,
  resolveSelectListKeyAction,
} from "./view"

interface MockNode {
  type: string
  props: Record<string, unknown> & { children?: unknown }
}

const THEME = {
  textBase: "#ffffff" as never,
  textMuted: "#999999" as never,
  footerBg: "#222222" as never,
  actionPrimaryBg: "#3b82f6" as never,
  actionPrimaryText: "#000000" as never,
}

function collectNodes(value: unknown, predicate: (node: MockNode) => boolean, out: MockNode[] = []): MockNode[] {
  if (typeof value === "function") {
    return collectNodes((value as () => unknown)(), predicate, out)
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, predicate, out)
    return out
  }
  if (value !== null && typeof value === "object" && "type" in value && "props" in value) {
    const node = value as MockNode
    if (predicate(node)) out.push(node)
    collectNodes(node.props.children, predicate, out)
  }
  return out
}

function assertNoNegativeMargins(root: unknown): void {
  const offenders = collectNodes(root, (node) => {
    for (const key of ["margin", "marginTop", "marginBottom", "marginLeft", "marginRight"]) {
      const value = node.props[key]
      if (typeof value === "number" && value < 0) return true
    }
    return false
  })
  expect(offenders).toEqual([])
}

function textOf(node: MockNode): string {
  const children = node.props.children
  if (typeof children === "string") return children
  if (typeof children === "function") return String((children as () => unknown)())
  if (Array.isArray(children)) return children.filter((c) => typeof c === "string").join("")
  return ""
}

function makeKey(overrides: Partial<Parameters<KeyHandler>[0]> & { name: string }) {
  const event = {
    ctrl: false,
    meta: false,
    option: false,
    super: false,
    shift: false,
    defaultPrevented: false,
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true
    }),
    stopPropagation: vi.fn(),
    ...overrides,
  }
  return event
}

beforeEach(() => {
  keyboardHandlers.length = 0
})

describe("key dispatchers", () => {
  it("resolveInfoKeyAction dispatches bound plain keys and ignores modified or unbound keys", () => {
    const bindings = { r: "refresh", s: "switch" } as const
    expect(resolveInfoKeyAction({ name: "r" }, bindings)).toBe("refresh")
    expect(resolveInfoKeyAction({ name: "s" }, bindings)).toBe("switch")
    expect(resolveInfoKeyAction({ name: "r", ctrl: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "s", meta: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "s", option: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "s", super: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "x" }, bindings)).toBeUndefined()
  })

  it("resolveInfoKeyAction dispatches plain c and the copy shortcuts when copy is bound", () => {
    const bindings = { r: "refresh", c: "copy" } as const
    expect(resolveInfoKeyAction({ name: "c" }, bindings)).toBe("copy")
    expect(resolveInfoKeyAction({ name: "c", meta: true }, bindings)).toBe("copy")
    expect(resolveInfoKeyAction({ name: "c", option: true }, bindings)).toBe("copy")
    expect(resolveInfoKeyAction({ name: "c", ctrl: true, shift: true }, bindings)).toBe("copy")
    // Modified c without shift, or a modified non-copy key, must not trigger copy.
    expect(resolveInfoKeyAction({ name: "c", ctrl: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "r", meta: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "x" }, bindings)).toBeUndefined()
  })

  it("resolveConfirmKeyAction handles navigation, confirm, cancel, and ignores modifiers", () => {
    expect(resolveConfirmKeyAction({ name: "left" }, "confirm")).toEqual({ nextFocused: "cancel" })
    expect(resolveConfirmKeyAction({ name: "h" }, "confirm")).toEqual({ nextFocused: "cancel" })
    expect(resolveConfirmKeyAction({ name: "right" }, "cancel")).toEqual({ nextFocused: "confirm" })
    expect(resolveConfirmKeyAction({ name: "l" }, "cancel")).toEqual({ nextFocused: "confirm" })
    expect(resolveConfirmKeyAction({ name: "tab" }, "confirm")).toEqual({ nextFocused: "cancel" })
    expect(resolveConfirmKeyAction({ name: "tab" }, "cancel")).toEqual({ nextFocused: "confirm" })
    expect(resolveConfirmKeyAction({ name: "up" }, "confirm")).toEqual({ nextFocused: "cancel" })
    expect(resolveConfirmKeyAction({ name: "k" }, "confirm")).toEqual({ nextFocused: "cancel" })
    expect(resolveConfirmKeyAction({ name: "down" }, "cancel")).toEqual({ nextFocused: "confirm" })
    expect(resolveConfirmKeyAction({ name: "j" }, "cancel")).toEqual({ nextFocused: "confirm" })
    expect(resolveConfirmKeyAction({ name: "return" }, "confirm")).toEqual({ action: "confirm" })
    expect(resolveConfirmKeyAction({ name: "return" }, "cancel")).toEqual({ action: "cancel" })
    expect(resolveConfirmKeyAction({ name: "escape" }, "confirm")).toEqual({ action: "cancel" })
    expect(resolveConfirmKeyAction({ name: "y" }, "cancel")).toEqual({ action: "confirm" })
    expect(resolveConfirmKeyAction({ name: "n" }, "confirm")).toEqual({ action: "cancel" })
    expect(resolveConfirmKeyAction({ name: "y", ctrl: true }, "cancel")).toEqual({})
    expect(resolveConfirmKeyAction({ name: "return", meta: true }, "confirm")).toEqual({})
    expect(resolveConfirmKeyAction({ name: "x" }, "confirm")).toEqual({})
  })

  it("resolveLoginCodeKeyAction handles alt+c, ctrl+shift+c, return, escape, and ignores plain c", () => {
    expect(resolveLoginCodeKeyAction({ name: "c", meta: true })).toBe("copy")
    expect(resolveLoginCodeKeyAction({ name: "C", meta: true })).toBe("copy")
    expect(resolveLoginCodeKeyAction({ name: "c", option: true })).toBe("copy")
    expect(resolveLoginCodeKeyAction({ name: "c", ctrl: true, shift: true })).toBe("copy")
    expect(resolveLoginCodeKeyAction({ name: "C", ctrl: true, shift: true })).toBe("copy")
    expect(resolveLoginCodeKeyAction({ name: "c", ctrl: true })).toBeUndefined()
    expect(resolveLoginCodeKeyAction({ name: "c", meta: true, ctrl: true })).toBeUndefined()
    expect(resolveLoginCodeKeyAction({ name: "c" })).toBeUndefined()
    expect(resolveLoginCodeKeyAction({ name: "return" })).toBe("submit")
    expect(resolveLoginCodeKeyAction({ name: "escape" })).toBe("cancel")
    expect(resolveLoginCodeKeyAction({ name: "return", ctrl: true })).toBeUndefined()
    expect(resolveLoginCodeKeyAction({ name: "escape", meta: true })).toBeUndefined()
  })

  it("resolveAlertKeyAction handles ok, copy shortcuts, and extra single-key bindings", () => {
    expect(resolveAlertKeyAction({ name: "return" })).toBe("ok")
    expect(resolveAlertKeyAction({ name: "escape" })).toBe("ok")
    expect(resolveAlertKeyAction({ name: "c", meta: true })).toBeUndefined()
    expect(resolveAlertKeyAction({ name: "c", meta: true }, { copy: "copy" })).toBe("copy")
    expect(resolveAlertKeyAction({ name: "c", option: true }, { "alt+c": "copy" })).toBe("copy")
    expect(resolveAlertKeyAction({ name: "c", ctrl: true, shift: true }, { "alt+c": "copy" })).toBe("copy")
    expect(resolveAlertKeyAction({ name: "o" }, { o: "open", copy: "copy" })).toBe("open")
    expect(resolveAlertKeyAction({ name: "o", ctrl: true }, { o: "open" })).toBeUndefined()
  })
})

describe("renderWideContent", () => {
  it("wraps content in a text element with DIALOG_CARD_INSET padding", () => {
    const node = renderWideContent("line 1\nline 2") as unknown as MockNode
    expect(node.type).toBe("box")
    expect(node.props.paddingLeft).toBe(DIALOG_CARD_INSET)
    expect(node.props.paddingRight).toBe(DIALOG_CARD_INSET)
    const child = node.props.children as MockNode
    expect(child.type).toBe("text")
    expect(child.props.children).toBe("line 1\nline 2")
  })
})

describe("renderInfoView", () => {
  it("renders edge-to-edge card with inset 3, theme colors, right-aligned footer actions, and no negative margins", () => {
    const actions: string[] = []
    const onRefreshClick = vi.fn()
    const onClose = vi.fn()
    const bindings = { r: "refresh", s: "switch" } as const

    const node = renderInfoView({
      title: "Quota - default",
      subtitle: "quota cache fresh",
      lines: ["Gemini Models", "  1w: 30.16% remaining"],
      bindings,
      footerActions: [
        { title: "refresh", key: "r", onTrigger: onRefreshClick },
        { title: "switch", key: "s" },
      ],
      theme: THEME,
      onClose,
      onAction: (action) => actions.push(action),
    }) as unknown as MockNode

    expect(node.type).toBe("box")
    // OpenCode's Dialog wrapper owns the 1-row top padding, so card shells omit duplicate paddingTop.
    expect(node.props.paddingTop).toBeUndefined()
    assertNoNegativeMargins(node)

    const [contentBox, footerBox] = node.props.children as MockNode[]
    expect(contentBox?.props.paddingLeft).toBe(3)
    expect(contentBox?.props.paddingRight).toBe(3)
    expect(footerBox?.props.justifyContent).toBe("flex-end")
    expect(footerBox?.props.backgroundColor).toBe(THEME.footerBg)
    expect(footerBox?.props.paddingLeft).toBe(2)
    expect(footerBox?.props.paddingRight).toBe(2)

    const texts = collectNodes(node, (n) => n.type === "text")
    expect(texts.find((t) => textOf(t) === "Quota - default")?.props.fg).toBe(THEME.textBase)
    expect(texts.find((t) => textOf(t) === "quota cache fresh")?.props.fg).toBe(THEME.textMuted)
    const escText = texts.find((t) => textOf(t) === "esc")
    expect(escText?.props.fg).toBe(THEME.textMuted)
    ;(escText?.props.onMouseUp as () => void)()
    expect(onClose).toHaveBeenCalledTimes(1)

    const bodyText = texts.find((t) => textOf(t).includes("Gemini Models"))
    expect(bodyText?.props.fg).toBe(THEME.textMuted)
    expect(bodyText?.props.wrapMode).toBe("word")

    const actionBoxes = collectNodes(footerBox?.props.children, (n) => n.type === "box")
    expect(actionBoxes.length).toBe(2)
    ;(actionBoxes[0]?.props.onMouseUp as () => void)()
    expect(onRefreshClick).toHaveBeenCalledTimes(1)

    const actionTexts = collectNodes(actionBoxes[0], (n) => n.type === "text")
    expect(actionTexts.map(textOf)).toEqual(["refresh", " r"])
    expect(actionTexts[0]?.props.fg).toBe(THEME.textBase)
    expect(actionTexts[1]?.props.fg).toBe(THEME.textMuted)

    const keyR = makeKey({ name: "r" })
    const keyS = makeKey({ name: "s" })
    keyboardHandlers[0]!(keyR)
    keyboardHandlers[0]!(keyS)
    expect(actions).toEqual(["refresh", "switch"])
    expect(keyR.preventDefault).toHaveBeenCalledTimes(1)
    expect(keyS.stopPropagation).toHaveBeenCalledTimes(1)
  })

  it("falls back to footerHint text when footerActions are not supplied", () => {
    const node = renderInfoView({
      title: "Status",
      lines: ["Line 1"],
      bindings: {},
      footerHint: "r refresh",
      theme: THEME,
      onAction: () => {},
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const [, footerBox] = node.props.children as MockNode[]
    const hintText = footerBox?.props.children as MockNode
    expect(hintText.type).toBe("text")
    expect(textOf(hintText)).toBe("r refresh")
    expect(hintText.props.fg).toBe(THEME.textMuted)
  })
})

describe("renderAlertView", () => {
  it("renders message, extra actions, ok action, and dispatches keyboard events", () => {
    const onOk = vi.fn()
    const onExtraAction = vi.fn()
    const onCopyClick = vi.fn()

    const node = renderAlertView({
      title: "Verification required",
      message: "Open the verification link to continue.",
      okLabel: "close",
      extraActions: [{ title: "copy url", key: "alt+c", onTrigger: onCopyClick }],
      bindings: { "alt+c": "copy", o: "open" },
      theme: THEME,
      onOk,
      onExtraAction,
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const texts = collectNodes(node, (n) => n.type === "text")
    expect(texts.find((t) => textOf(t) === "Verification required")?.props.fg).toBe(THEME.textBase)
    expect(texts.find((t) => textOf(t) === "Open the verification link to continue.")?.props.fg).toBe(THEME.textMuted)

    const copyKey = makeKey({ name: "c", option: true })
    const openKey = makeKey({ name: "o" })
    const okKey = makeKey({ name: "return" })
    keyboardHandlers[0]!(copyKey)
    keyboardHandlers[0]!(openKey)
    keyboardHandlers[0]!(okKey)

    expect(onExtraAction).toHaveBeenCalledWith("copy")
    expect(onExtraAction).toHaveBeenCalledWith("open")
    expect(onOk).toHaveBeenCalledTimes(1)
  })
})

describe("renderConfirmView", () => {
  it("renders confirm/cancel buttons and dispatches navigation, y/n, esc, enter, and click", () => {
    const onResult = vi.fn()
    const node = renderConfirmView({
      title: "Delete account",
      message: "Remove account work?",
      confirmLabel: "Delete",
      cancelLabel: "Keep",
      defaultFocused: "confirm",
      theme: THEME,
      onResult,
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const [, footerBox] = node.props.children as MockNode[]
    expect(footerBox?.props.justifyContent).toBe("flex-end")
    expect(footerBox?.props.backgroundColor).toBe(THEME.footerBg)
    const buttons = collectNodes(footerBox?.props.children, (n) => n.type === "box")
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.props.backgroundColor).toBeUndefined()
    expect(buttons[1]?.props.backgroundColor).toBe(THEME.actionPrimaryBg)

    ;(buttons[0]?.props.onMouseUp as () => void)()
    ;(buttons[1]?.props.onMouseUp as () => void)()
    expect(onResult).toHaveBeenNthCalledWith(1, false)
    expect(onResult).toHaveBeenNthCalledWith(2, true)

    keyboardHandlers[0]!(makeKey({ name: "left" }))
    keyboardHandlers[0]!(makeKey({ name: "return" }))
    keyboardHandlers[0]!(makeKey({ name: "y" }))
    keyboardHandlers[0]!(makeKey({ name: "n" }))
    keyboardHandlers[0]!(makeKey({ name: "escape" }))

    expect(onResult).toHaveBeenNthCalledWith(3, false)
    expect(onResult).toHaveBeenNthCalledWith(4, true)
    expect(onResult).toHaveBeenNthCalledWith(5, false)
    expect(onResult).toHaveBeenNthCalledWith(6, false)
  })

  it("defaults focus to the cancel button when defaultFocused is cancel", () => {
    const onResult = vi.fn()
    const node = renderConfirmView({
      title: "Delete account",
      message: "Remove account work?",
      confirmLabel: "Delete",
      cancelLabel: "Cancel",
      defaultFocused: "cancel",
      theme: THEME,
      onResult,
    }) as unknown as MockNode

    const [, footerBox] = node.props.children as MockNode[]
    const buttons = collectNodes(footerBox?.props.children, (n) => n.type === "box")
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.props.backgroundColor).toBe(THEME.actionPrimaryBg)
    expect(buttons[1]?.props.backgroundColor).toBeUndefined()

    keyboardHandlers[0]!(makeKey({ name: "return" }))
    expect(onResult).toHaveBeenCalledWith(false)
  })

  it("defaults focus to the confirm button when defaultFocused is confirm or unset", () => {
    const onResult = vi.fn()
    const node = renderConfirmView({
      title: "Delete account",
      message: "Remove account work?",
      confirmLabel: "Delete",
      cancelLabel: "Cancel",
      theme: THEME,
      onResult,
    }) as unknown as MockNode

    const [, footerBox] = node.props.children as MockNode[]
    const buttons = collectNodes(footerBox?.props.children, (n) => n.type === "box")
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.props.backgroundColor).toBeUndefined()
    expect(buttons[1]?.props.backgroundColor).toBe(THEME.actionPrimaryBg)

    keyboardHandlers[0]!(makeKey({ name: "return" }))
    expect(onResult).toHaveBeenCalledWith(true)
  })

  it("moves box backgroundColor and text fg reactively when navigation keys change focus", () => {
    const onResult = vi.fn()
    createRoot((dispose) => {
      const node = renderConfirmView({
        title: "Migrate user config to v3",
        message: "Rewrite user config?",
        confirmLabel: "Migrate",
        cancelLabel: "Cancel",
        theme: THEME,
        onResult,
      }) as unknown as MockNode

      const [, footerBox] = node.props.children as MockNode[]
      const buttons = collectNodes(footerBox?.props.children, (n) => n.type === "box")
      const cancelBoxNode = buttons[0]!
      const confirmBoxNode = buttons[1]!
      const cancelTextNode = collectNodes(cancelBoxNode, (n) => n.type === "text")[0]!
      const confirmTextNode = collectNodes(confirmBoxNode, (n) => n.type === "text")[0]!

      const cancelBox = { backgroundColor: undefined as unknown }
      const confirmBox = { backgroundColor: undefined as unknown }
      const cancelText = { fg: undefined as unknown }
      const confirmText = { fg: undefined as unknown }

      ;(cancelBoxNode.props.ref as (el: typeof cancelBox) => void)(cancelBox)
      ;(confirmBoxNode.props.ref as (el: typeof confirmBox) => void)(confirmBox)
      ;(cancelTextNode.props.ref as (el: typeof cancelText) => void)(cancelText)
      ;(confirmTextNode.props.ref as (el: typeof confirmText) => void)(confirmText)

      expect(cancelBox.backgroundColor).toBeUndefined()
      expect(cancelText.fg).toBe(THEME.textMuted)
      expect(confirmBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(confirmText.fg).toBe(THEME.actionPrimaryText)

      keyboardHandlers[0]!(makeKey({ name: "left" }))
      expect(cancelBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(cancelText.fg).toBe(THEME.actionPrimaryText)
      expect(confirmBox.backgroundColor).toBeUndefined()
      expect(confirmText.fg).toBe(THEME.textMuted)

      keyboardHandlers[0]!(makeKey({ name: "right" }))
      expect(cancelBox.backgroundColor).toBeUndefined()
      expect(cancelText.fg).toBe(THEME.textMuted)
      expect(confirmBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(confirmText.fg).toBe(THEME.actionPrimaryText)

      keyboardHandlers[0]!(makeKey({ name: "tab" }))
      expect(cancelBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(cancelText.fg).toBe(THEME.actionPrimaryText)
      expect(confirmBox.backgroundColor).toBeUndefined()
      expect(confirmText.fg).toBe(THEME.textMuted)

      keyboardHandlers[0]!(makeKey({ name: "down" }))
      expect(confirmBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(confirmText.fg).toBe(THEME.actionPrimaryText)

      keyboardHandlers[0]!(makeKey({ name: "up" }))
      expect(cancelBox.backgroundColor).toBe(THEME.actionPrimaryBg)
      expect(cancelText.fg).toBe(THEME.actionPrimaryText)

      keyboardHandlers[0]!(makeKey({ name: "return" }))
      expect(onResult).toHaveBeenCalledWith(false)
      dispose()
    })
  })
})

describe("renderPromptView", () => {
  it("renders description, focused input, submit footer action, and handles enter/escape", () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()

    const node = renderPromptView({
      title: "Set agy_path",
      description: "Path to the agy executable.",
      placeholder: "agy",
      initialValue: "/usr/bin/agy",
      theme: THEME,
      onSubmit,
      onCancel,
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const input = collectNodes(node, (n) => n.type === "input")[0]
    expect(input).toBeDefined()
    expect(input?.props.focused).toBe(true)
    expect(input?.props.flexGrow).toBe(1)
    expect(input?.props.value).toBe("/usr/bin/agy")
    expect(input?.props.placeholder).toBe("agy")
    expect(input?.props.textColor).toBe(THEME.textBase)
    expect(input?.props.focusedTextColor).toBe(THEME.textBase)
    expect(input?.props.cursorColor).toBe(THEME.textBase)
    expect(input?.props.backgroundColor).toBe("transparent")
    expect(input?.props.focusedBackgroundColor).toBe("transparent")

    const inputWrap = collectNodes(
      node,
      (n) => n.type === "box" && n.props.backgroundColor === THEME.footerBg && n.props.height === 1,
    )[0]
    expect(inputWrap?.props.flexDirection).toBe("row")
    expect(inputWrap?.props.paddingLeft).toBe(1)
    expect(inputWrap?.props.paddingRight).toBe(1)

    vi.useFakeTimers()
    try {
      const focusSpy = vi.fn()
      const gotoLineEndSpy = vi.fn()
      const setScrollMarginSpy = vi.fn()
      ;(input?.props.ref as (el: {
        isDestroyed?: boolean
        editorView?: { setScrollMargin?(margin: number): void }
        focus(): void
        gotoLineEnd?(): void
      }) => void)({
        isDestroyed: false,
        editorView: { setScrollMargin: setScrollMarginSpy },
        focus: focusSpy,
        gotoLineEnd: gotoLineEndSpy,
      })
      expect(setScrollMarginSpy).toHaveBeenCalledWith(0)
      vi.advanceTimersByTime(10)
      expect(setScrollMarginSpy).toHaveBeenCalledTimes(2)
      expect(focusSpy).toHaveBeenCalledTimes(1)
      expect(gotoLineEndSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }

    ;(input?.props.onInput as (v: string) => void)("/opt/agy")
    const enterKey = makeKey({ name: "return" })
    ;(input?.props.onKeyDown as KeyHandler)(enterKey)
    expect(onSubmit).toHaveBeenCalledWith("/opt/agy")
    expect(enterKey.preventDefault).toHaveBeenCalledTimes(1)

    ;(input?.props.onInput as (v: string) => void)("")
    ;(input?.props.onKeyDown as KeyHandler)(makeKey({ name: "return" }))
    expect(onSubmit).toHaveBeenCalledWith("")

    const fallbackEsc = makeKey({ name: "escape" })
    keyboardHandlers[0]!(fallbackEsc)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe("renderLoginCodeView", () => {
  it("wraps URL with char wrapMode, binds copy/submit/cancel on both onKeyDown and useKeyboard", () => {
    const onCopyUrl = vi.fn()
    const onSubmit = vi.fn()
    const onCancel = vi.fn()

    const node = renderLoginCodeView({
      title: "Add account",
      intro: "Open this sign-in URL in a browser:",
      url: "https://accounts.google.com/o/oauth2/auth?very=long",
      statusMessage: "Browser opened automatically. Paste the code below.",
      theme: THEME,
      onCopyUrl,
      onSubmit,
      onCancel,
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const texts = collectNodes(node, (n) => n.type === "text")
    const urlText = texts.find((t) => textOf(t).startsWith("https://accounts.google.com"))
    expect(urlText?.props.fg).toBe(THEME.textBase)
    expect(urlText?.props.wrapMode).toBe("char")
    expect(texts.find((t) => textOf(t).includes("Browser opened automatically"))?.props.fg).toBe(THEME.textMuted)

    const input = collectNodes(node, (n) => n.type === "input")[0]
    expect(input?.props.id).toBe("antigravity-login-code")
    expect(input?.props.focused).toBe(true)
    expect(input?.props.flexGrow).toBe(1)
    expect(input?.props.textColor).toBe(THEME.textBase)
    expect(input?.props.focusedTextColor).toBe(THEME.textBase)
    expect(input?.props.cursorColor).toBe(THEME.textBase)
    expect(input?.props.backgroundColor).toBe("transparent")
    expect(input?.props.focusedBackgroundColor).toBe("transparent")
    expect(input?.props.value).toBeUndefined()

    const inputWrap = collectNodes(
      node,
      (n) => n.type === "box" && n.props.backgroundColor === THEME.footerBg && n.props.height === 1,
    )[0]
    expect(inputWrap?.props.flexDirection).toBe("row")

    const focusSpy = vi.fn()
    const setScrollMarginSpy = vi.fn()
    ;(input?.props.ref as (el: {
      isDestroyed?: boolean
      editorView?: { setScrollMargin?(margin: number): void }
      focus(): void
    }) => void)({
      isDestroyed: false,
      editorView: { setScrollMargin: setScrollMarginSpy },
      focus: focusSpy,
    })
    expect(setScrollMarginSpy).toHaveBeenCalledWith(0)

    const inputKeyDown = input?.props.onKeyDown as KeyHandler
    const altC = makeKey({ name: "c", option: true })
    inputKeyDown(altC)
    expect(onCopyUrl).toHaveBeenCalledTimes(1)
    expect(altC.preventDefault).toHaveBeenCalledTimes(1)
    expect(altC.stopPropagation).toHaveBeenCalledTimes(1)

    const plainC = makeKey({ name: "c" })
    inputKeyDown(plainC)
    expect(onCopyUrl).toHaveBeenCalledTimes(1)
    expect(plainC.preventDefault).not.toHaveBeenCalled()

    // Submit ignores blank trimmed values.
    const blankSubmit = makeKey({ name: "return" })
    inputKeyDown(blankSubmit)
    expect(onSubmit).not.toHaveBeenCalled()

    ;(input?.props.onInput as (v: string) => void)("  4/abc-code  ")
    const validSubmit = makeKey({ name: "return" })
    inputKeyDown(validSubmit)
    expect(onSubmit).toHaveBeenCalledWith("4/abc-code")

    // Global useKeyboard respects defaultPrevented and handles ctrl+shift+c + esc.
    keyboardHandlers[0]!(altC)
    expect(onCopyUrl).toHaveBeenCalledTimes(1)

    const ctrlShiftC = makeKey({ name: "c", ctrl: true, shift: true })
    keyboardHandlers[0]!(ctrlShiftC)
    expect(onCopyUrl).toHaveBeenCalledTimes(2)

    const escKey = makeKey({ name: "escape" })
    keyboardHandlers[0]!(escKey)
    expect(onCancel).toHaveBeenCalledTimes(1)

    const [, footerBox] = node.props.children as MockNode[]
    const footerActions = collectNodes(footerBox?.props.children, (n) => n.type === "box")
    expect(footerActions).toHaveLength(2)
    ;(footerActions[0]?.props.onMouseUp as () => void)()
    expect(onCopyUrl).toHaveBeenCalledTimes(3)
    ;(footerActions[1]?.props.onMouseUp as () => void)()
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it("exposes reactive copy feedback label and status when onCopyUrl returns true or false", async () => {
    vi.useFakeTimers()
    try {
      const onCopyUrl = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
      const node = renderLoginCodeView({
        title: "Add account",
        intro: "Open:",
        url: "https://example.com/auth",
        statusMessage: "Initial status.",
        theme: THEME,
        onCopyUrl,
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
      }) as unknown as MockNode

      const input = collectNodes(node, (n) => n.type === "input")[0]
      const focusSpy = vi.fn()
      ;(input?.props.ref as (el: { isDestroyed?: boolean; focus(): void }) => void)({
        isDestroyed: false,
        focus: focusSpy,
      })
      vi.advanceTimersByTime(10)
      expect(focusSpy).toHaveBeenCalledTimes(1)

      const [, footerBox] = node.props.children as MockNode[]
      const footerActions = collectNodes(footerBox?.props.children, (n) => n.type === "box")
      const copyTitle = () => {
        const textNode = collectNodes(footerActions[0], (n) => n.type === "text")[0]
        return textNode ? textOf(textNode) : ""
      }
      const statusTexts = collectNodes(node, (n) => n.type === "text")
      const statusNode = statusTexts.find((t) => textOf(t) === "Initial status.")
      expect(statusNode).toBeDefined()
      expect(copyTitle()).toBe("copy url")
      ;(footerActions[0]?.props.onMouseUp as () => void)()
      expect(copyTitle()).toBe("copied!")
      expect(statusNode ? textOf(statusNode) : "").toBe("Copied URL to clipboard.")
      vi.advanceTimersByTime(2_000)
      expect(copyTitle()).toBe("copy url")

      ;(footerActions[0]?.props.onMouseUp as () => void)()
      expect(copyTitle()).toBe("copy failed")
      expect(statusNode ? textOf(statusNode) : "").toBe("Clipboard unavailable; copy the URL manually.")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("renderSettingChoiceView", () => {
  it("indents wrapped option descriptions inside a padded box aligned with the option label", () => {
    const node = renderSettingChoiceView({
      title: "Set Compaction Strategy",
      description: "Choose where compaction runs.",
      options: [
        {
          value: "in-place",
          label: "in-place",
          description: "Reuse the loaded primary session with tool-free gating and automatic aux fallback.",
          current: true,
          recommended: true,
        },
      ],
      initialValue: "in-place",
      theme: THEME,
      onSelect: vi.fn(),
      onCancel: vi.fn(),
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    const padded = collectNodes(node, (n) => n.type === "box" && n.props.paddingLeft === 2)
    const descBox = padded.find((box) =>
      collectNodes(box, (n) => n.type === "text" && textOf(n).startsWith("Reuse the loaded primary session")).length > 0,
    )
    expect(descBox).toBeDefined()
    const descText = collectNodes(descBox, (n) => n.type === "text")[0]
    expect(descText ? textOf(descText) : "").toBe(
      "Reuse the loaded primary session with tool-free gating and automatic aux fallback.",
    )
    expect(descText?.props.wrapMode).toBe("word")
  })
})

describe("renderDashboardMenuView", () => {
  it("renders indented clickable repo link, optional upstream notice, and handles keyboard navigation + open-repo", () => {
    expect(resolveDashboardMenuKeyAction({ name: "o" }, true)).toBe("open-repo")
    expect(resolveDashboardMenuKeyAction({ name: "o" }, false)).toBeUndefined()
    expect(resolveDashboardMenuKeyAction({ name: "j" }, true)).toBe("next")

    const onSelect = vi.fn()
    const onOpenRepo = vi.fn()
    const onCancel = vi.fn()
    const node = renderDashboardMenuView({
      title: "Antigravity dashboard",
      options: [
        { value: "status", title: "Status", description: "session: alice@example.com" },
        { value: "fork-upgrade", title: "Upgrade to Fork", description: "Switch to fork" },
      ],
      initialValue: undefined,
      repoUrl: "https://github.com/example/repo",
      noticeLines: ["Running on stock OpenCode. Select Upgrade to Fork above."],
      theme: { ...THEME, textWarning: "#e5c07b" as never },
      onSelect,
      onOpenRepo,
      onCancel,
    }) as unknown as MockNode

    assertNoNegativeMargins(node)
    expect(node.props.paddingTop).toBeUndefined()
    const rendered = collectNodes(node, (n) => n.type === "text" || n.type === "a").map(textOf).join("\n")
    expect(rendered).toContain("GitHub: ")
    expect(rendered).toContain("https://github.com/example/repo")
    expect(rendered).toContain("Running on stock OpenCode.")
    expect(rendered).toContain("repo")

    const noticeBox = collectNodes(
      node,
      (n) =>
        n.type === "box" &&
        n.props.paddingTop === 1 &&
        collectNodes(n, (c) => c.type === "text" && textOf(c).includes("Running on stock OpenCode.")).length > 0,
    )[0]
    expect(noticeBox).toBeDefined()
    const noticeText = collectNodes(noticeBox, (c) => c.type === "text")[0]
    expect(noticeText?.props.fg).toBe("#e5c07b")

    const link = collectNodes(node, (n) => n.type === "a")[0]
    expect(link?.props.href).toBe("https://github.com/example/repo")
    expect(textOf(link!)).toBe("https://github.com/example/repo")

    keyboardHandlers[0]!(makeKey({ name: "o" }))
    expect(onOpenRepo).toHaveBeenCalledTimes(1)

    keyboardHandlers[0]!(makeKey({ name: "down" }))
    keyboardHandlers[0]!(makeKey({ name: "return" }))
    expect(onSelect).toHaveBeenCalledWith("fork-upgrade")
  })

  it("keeps the full GitHub URL split cleanly at slash boundaries, underlines all lines only on hover, and ignores ctrl+click in onMouseUp", () => {
    const longUrl = "https://github.com/example-owner-name/opencode-antigravity-provider"
    expect(formatRepoLinkLines("https://github.com/example/repo")).toEqual([
      "https://github.com/example/repo",
    ])
    expect(formatRepoLinkLines(longUrl)).toEqual([
      "https://github.com/example-owner-name/",
      "opencode-antigravity-provider",
    ])

    const onOpenRepo = vi.fn()
    vi.useFakeTimers()
    try {
      createRoot((dispose) => {
        const node = renderDashboardMenuView({
          title: "Antigravity dashboard",
          options: [{ value: "status", title: "Status", description: "ok" }],
          repoUrl: longUrl,
          theme: THEME,
          onSelect: vi.fn(),
          onOpenRepo,
          onCancel: vi.fn(),
        }) as unknown as MockNode

        const links = collectNodes(node, (n) => n.type === "a")
        expect(links).toHaveLength(2)
        expect(links.map(textOf).join("")).toBe(longUrl)
        for (const link of links) {
          expect(link.props.href).toBe(longUrl)
          expect(link.props.style).toBeUndefined()
          expect(textOf(link).length).toBeLessThanOrEqual(44)
        }
        const linkTexts = collectNodes(
          node,
          (n) => n.type === "text" && collectNodes(n, (c) => c.type === "a").length > 0,
        )
        expect(linkTexts).toHaveLength(2)
        // Tight hit-box: container aligns start with no hover handler; each text width matches its line length.
        const linkColumn = collectNodes(
          node,
          (n) => n.type === "box" && n.props.flexDirection === "column" && n.props.alignItems === "flex-start",
        )[0]
        expect(linkColumn).toBeDefined()
        expect(linkColumn?.props.onMouseOver).toBeUndefined()
        expect(linkColumn?.props.onMouseOut).toBeUndefined()
        expect(linkTexts[0]?.props.width).toBe("https://github.com/example-owner-name/".length)
        expect(linkTexts[1]?.props.width).toBe("opencode-antigravity-provider".length)
        expect(linkTexts[0]?.props.wrapMode).toBe("none")
        expect(linkTexts[1]?.props.wrapMode).toBe("none")
        const refs = [{ attributes: -1 }, { attributes: -1 }]
        ;(linkTexts[0]!.props.ref as (n: { attributes: number }) => void)(refs[0]!)
        ;(linkTexts[1]!.props.ref as (n: { attributes: number }) => void)(refs[1]!)
        // Not hovered: no underline on either line.
        expect(refs.map((r) => r.attributes)).toEqual([0, 0])

        // Hovering line 2 underlines both lines simultaneously.
        ;(linkTexts[1]!.props.onMouseOver as () => void)()
        expect(refs.map((r) => r.attributes)).toEqual([8, 8])

        // Moving from line 2 to line 1 keeps both underlined with no flicker.
        ;(linkTexts[1]!.props.onMouseOut as () => void)()
        ;(linkTexts[0]!.props.onMouseOver as () => void)()
        vi.runAllTimers()
        expect(refs.map((r) => r.attributes)).toEqual([8, 8])

        // Leaving the link clears underline on both lines.
        ;(linkTexts[0]!.props.onMouseOut as () => void)()
        vi.runAllTimers()
        expect(refs.map((r) => r.attributes)).toEqual([0, 0])

        // Ctrl+click is ignored by onMouseUp (left to terminal handler); plain click opens once.
        ;(linkTexts[0]!.props.onMouseUp as (event?: { modifiers?: { ctrl?: boolean } }) => void)({
          modifiers: { ctrl: true },
        })
        expect(onOpenRepo).not.toHaveBeenCalled()
        ;(linkTexts[1]!.props.onMouseUp as (event?: { modifiers?: { ctrl?: boolean } }) => void)({
          modifiers: { ctrl: false },
        })
        expect(onOpenRepo).toHaveBeenCalledTimes(1)
        dispose()
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("renderSelectListView", () => {
  it("filters options, dispatches arrow/enter/esc/chord actions, and renders a right-aligned footer", () => {
    const options = [
      { value: "alpha", title: "alpha@example.com - default", description: "verified" },
      { value: "beta", title: "beta@example.com", description: "needs verification" },
    ]
    expect(filterSelectListOptions(options, "")).toHaveLength(2)
    expect(filterSelectListOptions(options, "verification").map((o) => o.value)).toEqual(["beta"])

    expect(resolveSelectListKeyAction({ name: "down" })).toEqual({ kind: "next" })
    expect(resolveSelectListKeyAction({ name: "up" })).toEqual({ kind: "prev" })
    expect(resolveSelectListKeyAction({ name: "p", ctrl: true })).toEqual({ kind: "prev" })
    expect(resolveSelectListKeyAction({ name: "n", ctrl: true })).toEqual({ kind: "next" })
    expect(resolveSelectListKeyAction({ name: "g", ctrl: true }, [{ id: "add", key: "ctrl+g" }])).toEqual({
      kind: "action",
      id: "add",
    })
    expect(resolveSelectListKeyAction({ name: "a" })).toBeUndefined()

    const onSelect = vi.fn()
    const onCancel = vi.fn()
    const onAdd = vi.fn()
    createRoot((dispose) => {
      const node = renderSelectListView({
        title: "Accounts",
        options,
        compactRows: true,
        actions: [{ id: "add", key: "ctrl+g", title: "Add account", onTrigger: onAdd }],
        theme: THEME,
        onSelect,
        onCancel,
      }) as unknown as MockNode

      assertNoNegativeMargins(node)
      expect(node.props.paddingTop).toBeUndefined()
      const [, footerBox] = node.props.children as MockNode[]
      expect(footerBox?.props.justifyContent).toBe("flex-end")
      const footerText = collectNodes(footerBox, (n) => n.type === "text").map(textOf).join(" ")
      expect(footerText).toContain("move")
      expect(footerText).toContain("up/down")
      expect(footerText).toContain("select")
      expect(footerText).toContain("enter")
      expect(footerText).toContain("Add account")
      expect(footerText).toContain("ctrl+g")

      keyboardHandlers[0]!(makeKey({ name: "g", ctrl: true }))
      expect(onAdd).toHaveBeenCalledTimes(1)

      keyboardHandlers[0]!(makeKey({ name: "down" }))
      keyboardHandlers[0]!(makeKey({ name: "return" }))
      expect(onSelect).toHaveBeenCalledWith("beta")

      keyboardHandlers[0]!(makeKey({ name: "escape" }))
      expect(onCancel).toHaveBeenCalledTimes(1)
      dispose()
    })
  })

  it("aligns compact row indentation without row gap, enables auto vertical scrollbar, renders emptyMessage, and scrolls full multi-line items into view", () => {
    createRoot((dispose) => {
      const compactNode = renderSelectListView({
        title: "Accounts",
        options: [{ value: "a", title: "alice@example.com", description: "verified" }],
        compactRows: true,
        theme: THEME,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      }) as unknown as MockNode

      const scrollbox = collectNodes(compactNode, (n) => n.type === "scrollbox")[0]
      expect(scrollbox?.props.horizontalScrollbarOptions).toEqual({ visible: false })
      expect(scrollbox?.props.verticalScrollbarOptions).toMatchObject({
        showArrows: false,
        trackOptions: {
          foregroundColor: THEME.textMuted,
          backgroundColor: THEME.footerBg,
        },
      })

      const row = collectNodes(compactNode, (n) => n.type === "box" && n.props.flexDirection === "row" && n.props.paddingLeft === 1 && n.props.paddingRight === 1 && typeof n.props.onMouseUp === "function")[0]
      expect(row).toBeDefined()
      expect(row!.props.gap).toBeUndefined()
      const descBox = collectNodes(row, (n) => n.type === "box" && n.props.flexGrow === 1)[0]
      expect(descBox).toBeDefined()
      expect(descBox!.props.paddingLeft).toBe(1)
      dispose()
    })

    createRoot((dispose) => {
      const emptyNode = renderSelectListView({
        title: "Accounts",
        options: [],
        emptyMessage: "No Antigravity accounts configured. Press ctrl+g to add an account.",
        theme: THEME,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      }) as unknown as MockNode
      const fallbackText = collectNodes(emptyNode, (n) => n.type === "text").map(textOf).join(" ")
      expect(fallbackText).toContain("Press ctrl+g to add an account.")
      dispose()
    })

    // Test height-aware scrolling when moving down to a multi-line option (fallback path + scrollChildIntoView path).
    keyboardHandlers.length = 0
    const scrolledBy: number[] = []
    const childTargets = [
      { y: 0, height: 3 },
      { y: 3, height: 4 },
      { y: 7, height: 4 },
      { y: 11, height: 4 },
    ]
    createRoot((dispose) => {
      const node = renderSelectListView({
        title: "Settings",
        options: [
          { value: "k0", title: "K0", description: "desc 0" },
          { value: "k1", title: "K1", description: "desc 1" },
          { value: "k2", title: "K2", description: "desc 2" },
          { value: "k3", title: "K3", description: "desc 3" },
        ],
        theme: THEME,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      }) as unknown as MockNode
      const sb = collectNodes(node, (n) => n.type === "scrollbox")[0]
      const sbRef = sb?.props.ref as (node: unknown) => void
      sbRef({
        y: 0,
        height: 12,
        getChildren: () => childTargets,
        scrollBy: (delta: number) => scrolledBy.push(delta),
        scrollTo: vi.fn(),
      })
      keyboardHandlers[0]!(makeKey({ name: "down" })) // idx 1: bottomY=7 <= 12
      keyboardHandlers[0]!(makeKey({ name: "down" })) // idx 2: bottomY=11 <= 12
      keyboardHandlers[0]!(makeKey({ name: "down" })) // idx 3: y=11 < 12, bottomY=15 > 12 -> scrollBy(3)
      expect(scrolledBy).toEqual([3])
      dispose()
    })

    keyboardHandlers.length = 0
    const scrollChildIntoView = vi.fn()
    createRoot((dispose) => {
      const node = renderSelectListView({
        title: "Settings",
        options: [
          { value: "k0", title: "K0", description: "desc 0" },
          { value: "k1", title: "K1", description: "desc 1" },
        ],
        theme: THEME,
        onSelect: vi.fn(),
        onCancel: vi.fn(),
      }) as unknown as MockNode
      const sb = collectNodes(node, (n) => n.type === "scrollbox")[0]
      const sbRef = sb?.props.ref as (node: unknown) => void
      sbRef({
        y: 0,
        height: 12,
        getChildren: () => childTargets,
        scrollChildIntoView,
        scrollTo: vi.fn(),
      })
      keyboardHandlers[0]!(makeKey({ name: "down" }))
      expect(scrollChildIntoView).toHaveBeenCalledWith(childTargets[1], { align: "nearest" })
      dispose()
    })
  })
})
