// Purpose: Render custom TUI dialog cards matching OpenCode's DialogLayout, pure keyboard dispatchers, and footer badge elements as host-native OpenTUI elements.
// Data & Logic Flow: Panel flows pass props and theme tokens into renderInfoView/renderAlertView/renderConfirmView/renderPromptView/renderLoginCodeView (all sharing renderDialogCardShell with inset 3 and a raised edge-to-edge footer band without negative margins), while keyboard events flow through resolve*KeyAction pure dispatchers.
// Key Components: DIALOG_CARD_INSET, DialogCardTheme, DialogFooterActionItem, InfoViewKeyEvent, resolveInfoKeyAction, resolveConfirmKeyAction, resolveLoginCodeKeyAction, resolveAlertKeyAction, renderWideContent, renderInfoView, renderAlertView, renderConfirmView, renderPromptView, renderLoginCodeView, renderProfileBadge
/** @jsxImportSource @opentui/solid */

import { createComponent, createMemo, createRenderEffect, createSignal, For, getOwner, onCleanup } from "solid-js"
import { useKeyboard, type JSX } from "@opentui/solid"
import type { Plugin } from "@opencode/plugin/tui"

type BadgeColor = Plugin.Context["theme"]["text"]["muted"]

export const DIALOG_CARD_INSET = 3

export interface DialogCardTheme {
  readonly textBase?: BadgeColor
  readonly textMuted?: BadgeColor
  readonly textWarning?: BadgeColor
  readonly footerBg?: BadgeColor
  readonly actionPrimaryBg?: BadgeColor
  readonly actionPrimaryText?: BadgeColor
}

export interface DialogFooterActionItem {
  readonly title: string | (() => string)
  readonly key: string
  readonly onTrigger?: () => void
}

export interface SettingChoiceOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly current?: boolean
  readonly recommended?: boolean
  readonly locked?: boolean
  readonly lockedReason?: string
}

export interface DashboardMenuOption {
  readonly value: string
  readonly title: string
  readonly description?: string
}

export interface SelectListOption {
  readonly value: string
  readonly title: string
  readonly description?: string
}

export interface SelectListAction {
  readonly id: string
  readonly key: string
  readonly title: string
  readonly onTrigger: () => void
}

export type SelectListKeyResult =
  | { readonly kind: "prev" | "next" | "select" | "cancel" }
  | { readonly kind: "action"; readonly id: string }

interface ScrollBoxRef {
  readonly y?: number
  readonly height?: number
  getChildren?(): ReadonlyArray<{ readonly y: number; readonly height?: number }>
  scrollBy?(delta: number): void
  scrollTo?(position: number): void
  scrollChildIntoView?(
    child: unknown,
    options?: { readonly align?: "nearest" | "start" | "end"; readonly inset?: number },
  ): void
}

interface FocusInputRef {
  readonly isDestroyed?: boolean
  readonly value?: string
  readonly editorView?: { setScrollMargin?(margin: number): void }
  focus(): void
  gotoLineEnd?(): void
}

interface HighlightBoxRef {
  backgroundColor?: unknown
}

interface HighlightTextRef {
  fg?: unknown
}

export interface InfoViewKeyEvent {
  readonly name: string
  readonly ctrl?: boolean
  readonly meta?: boolean
  readonly option?: boolean
  readonly super?: boolean
  readonly shift?: boolean
}

type HandledKeyEvent = InfoViewKeyEvent & {
  readonly defaultPrevented?: boolean
  preventDefault(): void
  stopPropagation(): void
}

function hasModifier(key: InfoViewKeyEvent): boolean {
  return key.ctrl === true || key.meta === true || key.option === true || key.super === true
}

function isCopyShortcut(key: InfoViewKeyEvent): boolean {
  if (key.name.toLowerCase() !== "c") return false
  const isAltC = (key.meta === true || key.option === true) && key.ctrl !== true && key.super !== true
  const isCtrlShiftC =
    key.ctrl === true && key.shift === true && key.meta !== true && key.option !== true && key.super !== true
  return isAltC || isCtrlShiftC
}

/** Pure key dispatcher for view-only info dialogs. Plain single keys are
 * dispatched from `bindings`; modified keys are ignored unless they match the
 * copy shortcut (`alt+c` / `ctrl+shift+c`) and `"copy"` is bound as an action,
 * mirroring `resolveAlertKeyAction`. */
export function resolveInfoKeyAction<Action extends string>(
  key: InfoViewKeyEvent,
  bindings: Readonly<Record<string, Action>>,
): Action | undefined {
  if (isCopyShortcut(key)) {
    const copyAction = "copy" as Action
    for (const action of Object.values(bindings)) {
      if (action === copyAction) return action
    }
    return undefined
  }
  if (hasModifier(key)) return undefined
  return Object.prototype.hasOwnProperty.call(bindings, key.name) ? bindings[key.name] : undefined
}

/** Pure key dispatcher for two-button confirmation cards. */
export function resolveConfirmKeyAction(
  key: InfoViewKeyEvent,
  focused: "cancel" | "confirm",
): { action?: "confirm" | "cancel"; nextFocused?: "cancel" | "confirm" } {
  if (hasModifier(key)) return {}
  const name = key.name.toLowerCase()
  if (name === "left" || name === "h") return { nextFocused: "cancel" }
  if (name === "right" || name === "l") return { nextFocused: "confirm" }
  if (name === "tab") return { nextFocused: focused === "confirm" ? "cancel" : "confirm" }
  if (name === "up" || name === "k" || name === "down" || name === "j") {
    return { nextFocused: focused === "confirm" ? "cancel" : "confirm" }
  }
  if (name === "return") return { action: focused }
  if (name === "escape") return { action: "cancel" }
  if (name === "y") return { action: "confirm" }
  if (name === "n") return { action: "cancel" }
  return {}
}

/** Pure key dispatcher for the combined login URL and authorization code card. */
export function resolveLoginCodeKeyAction(
  key: InfoViewKeyEvent,
): "copy" | "submit" | "cancel" | undefined {
  if (isCopyShortcut(key)) return "copy"
  if (hasModifier(key)) return undefined
  const name = key.name.toLowerCase()
  if (name === "return") return "submit"
  if (name === "escape") return "cancel"
  return undefined
}

/** Pure key dispatcher for setting choice cards with keyboard navigation. */
export function resolveSettingChoiceKeyAction(
  key: InfoViewKeyEvent,
): "prev" | "next" | "select" | "cancel" | undefined {
  if (hasModifier(key)) return undefined
  const name = key.name.toLowerCase()
  if (name === "up" || name === "k") return "prev"
  if (name === "down" || name === "j") return "next"
  if (name === "return") return "select"
  if (name === "escape") return "cancel"
  return undefined
}

/** Pure key dispatcher for the main dashboard menu card. */
export function resolveDashboardMenuKeyAction(
  key: InfoViewKeyEvent,
  hasOpenRepo = false,
): "prev" | "next" | "select" | "open-repo" | "cancel" | undefined {
  const base = resolveSettingChoiceKeyAction(key)
  if (base !== undefined) return base
  if (hasOpenRepo && !hasModifier(key) && key.name.toLowerCase() === "o") {
    return "open-repo"
  }
  return undefined
}

/** Case-insensitive substring filter over option title and description. */
export function filterSelectListOptions(
  options: readonly SelectListOption[],
  query: string,
): readonly SelectListOption[] {
  const needle = query.trim().toLowerCase()
  if (needle === "") return options
  return options.filter((option) => `${option.title} ${option.description ?? ""}`.toLowerCase().includes(needle))
}

function matchesKeyChord(key: InfoViewKeyEvent, chord: string): boolean {
  const parts = chord
    .toLowerCase()
    .split("+")
    .filter((part) => part.length > 0)
  const expectedKey = parts.at(-1)
  if (expectedKey === undefined || key.name.toLowerCase() !== expectedKey) return false
  const wantsCtrl = parts.includes("ctrl")
  const wantsAlt = parts.includes("alt") || parts.includes("meta") || parts.includes("option")
  const wantsShift = parts.includes("shift")
  const hasAlt = key.meta === true || key.option === true
  return (
    (key.ctrl === true) === wantsCtrl &&
    hasAlt === wantsAlt &&
    (key.shift === true) === wantsShift &&
    key.super !== true
  )
}

/** Pure key dispatcher for searchable select list cards (navigation, select, cancel, and action chords). */
export function resolveSelectListKeyAction(
  key: InfoViewKeyEvent,
  actions: readonly Pick<SelectListAction, "id" | "key">[] = [],
): SelectListKeyResult | undefined {
  for (const action of actions) {
    if (matchesKeyChord(key, action.key)) {
      return { kind: "action", id: action.id }
    }
  }
  if (key.ctrl === true && key.meta !== true && key.option !== true && key.super !== true) {
    const name = key.name.toLowerCase()
    if (name === "p") return { kind: "prev" }
    if (name === "n") return { kind: "next" }
    return undefined
  }
  if (hasModifier(key)) return undefined
  const name = key.name.toLowerCase()
  if (name === "up") return { kind: "prev" }
  if (name === "down") return { kind: "next" }
  if (name === "return") return { kind: "select" }
  if (name === "escape") return { kind: "cancel" }
  return undefined
}

/** Pure key dispatcher for alert cards with optional copy and single-key bindings. */
export function resolveAlertKeyAction(
  key: InfoViewKeyEvent,
  extraBindings?: Readonly<Record<string, string>>,
): string | undefined {
  if (isCopyShortcut(key)) {
    if (extraBindings === undefined) return undefined
    if (Object.prototype.hasOwnProperty.call(extraBindings, "alt+c")) return extraBindings["alt+c"]
    if (Object.prototype.hasOwnProperty.call(extraBindings, "ctrl+shift+c")) return extraBindings["ctrl+shift+c"]
    if (Object.values(extraBindings).includes("copy")) return "copy"
    return undefined
  }
  if (hasModifier(key)) return undefined
  const name = key.name.toLowerCase()
  if (name === "return" || name === "escape") return "ok"
  if (extraBindings === undefined) return undefined
  return resolveInfoKeyAction(key, extraBindings)
}

// tsconfig.json uses jsx: "react-jsx" (no babel-preset-solid), so passing a
// signal accessor directly lets @opentui/solid's insert() bind it inside
// createRenderEffect for live terminal updates.
function reactiveText(value: string | (() => string)): string {
  return value as unknown as string
}

function renderFooterActionItem(item: DialogFooterActionItem, theme?: DialogCardTheme) {
  return (
    <box
      flexDirection="row"
      paddingLeft={1}
      paddingRight={1}
      flexShrink={0}
      onMouseUp={item.onTrigger}
    >
      <text fg={theme?.textBase}>{reactiveText(item.title)}</text>
      <text fg={theme?.textMuted}>{" " + item.key}</text>
    </box>
  )
}

function renderDialogCardShell(props: {
  readonly title: string
  readonly subtitle?: string
  readonly theme?: DialogCardTheme
  readonly onClose?: () => void
  readonly footerActions?: readonly DialogFooterActionItem[]
  readonly footerHint?: string
  readonly footerChildren?: JSX.Element
  readonly children: JSX.Element
}) {
  const hasActions = props.footerActions !== undefined && props.footerActions.length > 0
  const hasHint = props.footerHint !== undefined && props.footerHint !== ""
  const hasFooterChildren = props.footerChildren !== undefined
  const hasFooter = hasActions || hasHint || hasFooterChildren
  const footerContent = hasFooterChildren
    ? props.footerChildren
    : hasActions
      ? props.footerActions!.map((item) => renderFooterActionItem(item, props.theme))
      : <text fg={props.theme?.textMuted}>{props.footerHint}</text>

  // OpenCode's Dialog wrapper already provides top padding (1 row unless tight),
  // so the card root omits extra paddingTop to match native DialogLayout screens.
  return (
    <box flexDirection="column" gap={1} paddingBottom={hasFooter ? 0 : 1}>
      <box
        flexDirection="column"
        paddingLeft={DIALOG_CARD_INSET}
        paddingRight={DIALOG_CARD_INSET}
        gap={1}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={props.theme?.textBase}>{props.title}</text>
          <text fg={props.theme?.textMuted} flexShrink={0} onMouseUp={props.onClose}>esc</text>
        </box>
        {props.subtitle !== undefined ? (
          <text fg={props.theme?.textMuted} wrapMode="word">{props.subtitle}</text>
        ) : null}
        {props.children}
      </box>
      {hasFooter ? (
        <box
          flexDirection="row"
          justifyContent="flex-end"
          flexWrap="wrap"
          columnGap={2}
          paddingLeft={DIALOG_CARD_INSET - 1}
          paddingRight={DIALOG_CARD_INSET - 1}
          paddingTop={1}
          paddingBottom={1}
          backgroundColor={props.theme?.footerBg}
        >
          {footerContent}
        </box>
      ) : null}
    </box>
  )
}

// Renders custom dialog content as an OpenTUI text element. OpenTUI rejects a
// bare string at the dialog root ("rendered bare text; wrap it in <text>"), so
// `dialog.show` content must be real JSX. The panels stay host-agnostic and
// pass this adapter for the doctor data view.
export function renderWideContent(content: string) {
  return (
    <box flexDirection="column" paddingLeft={DIALOG_CARD_INSET} paddingRight={DIALOG_CARD_INSET}>
      <text>{content}</text>
    </box>
  )
}

/** Renders a view-only dialog card (no Search bar, no selectable list rows) with
 * plain single-key shortcuts and a right-aligned edge-to-edge footer band. */
export function renderInfoView<Action extends string>(props: {
  readonly title: string
  readonly subtitle?: string
  readonly lines: readonly string[]
  readonly bindings: Readonly<Record<string, Action>>
  readonly footerHint?: string
  readonly footerActions?: readonly DialogFooterActionItem[]
  readonly theme?: DialogCardTheme
  readonly onClose?: () => void
  readonly onAction: (action: Action) => void
}) {
  useKeyboard((key) => {
    const action = resolveInfoKeyAction(key, props.bindings)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    props.onAction(action)
  })
  return renderDialogCardShell({
    title: props.title,
    subtitle: props.subtitle,
    theme: props.theme,
    onClose: props.onClose,
    footerActions: props.footerActions,
    footerHint: props.footerHint,
    children: <text fg={props.theme?.textMuted} wrapMode="word">{props.lines.join("\n")}</text>,
  })
}

/** Renders an alert dialog card with optional extra footer actions and copy/single-key bindings. */
export function renderAlertView(props: {
  readonly title: string
  readonly message: string
  readonly okLabel?: string
  readonly extraActions?: readonly DialogFooterActionItem[]
  readonly bindings?: Readonly<Record<string, string>>
  readonly theme?: DialogCardTheme
  readonly onOk: () => void
  readonly onExtraAction?: (action: string) => void
}) {
  useKeyboard((key) => {
    const action = resolveAlertKeyAction(key, props.bindings)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    if (action === "ok") {
      props.onOk()
      return
    }
    props.onExtraAction?.(action)
  })
  const footerActions: DialogFooterActionItem[] = [
    ...(props.extraActions ?? []),
    { title: props.okLabel ?? "ok", key: "enter", onTrigger: props.onOk },
  ]
  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onOk,
    footerActions,
    children: <text fg={props.theme?.textMuted} wrapMode="word">{props.message}</text>,
  })
}

/** Renders a two-button confirmation dialog card with focus highlighting and keyboard navigation. */
export function renderConfirmView(props: {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly defaultFocused?: "confirm" | "cancel"
  readonly theme?: DialogCardTheme
  readonly onResult: (confirmed: boolean) => void
}) {
  const [focused, setFocused] = createSignal<"confirm" | "cancel">(props.defaultFocused ?? "confirm")
  let cancelBoxRef: HighlightBoxRef | undefined
  let cancelTextRef: HighlightTextRef | undefined
  let confirmBoxRef: HighlightBoxRef | undefined
  let confirmTextRef: HighlightTextRef | undefined
  const applyFocusStyles = (active: "confirm" | "cancel") => {
    if (cancelBoxRef !== undefined) {
      cancelBoxRef.backgroundColor = active === "cancel" ? props.theme?.actionPrimaryBg : undefined
    }
    if (cancelTextRef !== undefined) {
      cancelTextRef.fg = active === "cancel" ? props.theme?.actionPrimaryText : props.theme?.textMuted
    }
    if (confirmBoxRef !== undefined) {
      confirmBoxRef.backgroundColor = active === "confirm" ? props.theme?.actionPrimaryBg : undefined
    }
    if (confirmTextRef !== undefined) {
      confirmTextRef.fg = active === "confirm" ? props.theme?.actionPrimaryText : props.theme?.textMuted
    }
  }
  if (getOwner() !== null) {
    createRenderEffect(() => {
      applyFocusStyles(focused())
    })
  }
  useKeyboard((key) => {
    const result = resolveConfirmKeyAction(key, focused())
    if (result.nextFocused !== undefined) {
      key.preventDefault()
      key.stopPropagation()
      setFocused(result.nextFocused)
      applyFocusStyles(result.nextFocused)
      return
    }
    if (result.action !== undefined) {
      key.preventDefault()
      key.stopPropagation()
      props.onResult(result.action === "confirm")
    }
  })
  const initialFocused = props.defaultFocused ?? "confirm"
  const footerChildren = [
    <box
      paddingLeft={1}
      paddingRight={1}
      flexShrink={0}
      backgroundColor={initialFocused === "cancel" ? props.theme?.actionPrimaryBg : undefined}
      ref={(node: HighlightBoxRef) => {
        cancelBoxRef = node
        node.backgroundColor = focused() === "cancel" ? props.theme?.actionPrimaryBg : undefined
      }}
      onMouseUp={() => props.onResult(false)}
    >
      <text
        fg={initialFocused === "cancel" ? props.theme?.actionPrimaryText : props.theme?.textMuted}
        ref={(node: HighlightTextRef) => {
          cancelTextRef = node
          node.fg = focused() === "cancel" ? props.theme?.actionPrimaryText : props.theme?.textMuted
        }}
      >
        {props.cancelLabel ?? "Cancel"}
      </text>
    </box>,
    <box
      paddingLeft={1}
      paddingRight={1}
      flexShrink={0}
      backgroundColor={initialFocused === "confirm" ? props.theme?.actionPrimaryBg : undefined}
      ref={(node: HighlightBoxRef) => {
        confirmBoxRef = node
        node.backgroundColor = focused() === "confirm" ? props.theme?.actionPrimaryBg : undefined
      }}
      onMouseUp={() => props.onResult(true)}
    >
      <text
        fg={initialFocused === "confirm" ? props.theme?.actionPrimaryText : props.theme?.textMuted}
        ref={(node: HighlightTextRef) => {
          confirmTextRef = node
          node.fg = focused() === "confirm" ? props.theme?.actionPrimaryText : props.theme?.textMuted
        }}
      >
        {props.confirmLabel ?? "Confirm"}
      </text>
    </box>,
  ]
  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: () => props.onResult(false),
    footerChildren,
    children: <text fg={props.theme?.textMuted} wrapMode="word">{props.message}</text>,
  })
}

/** Renders a choice dialog card for boolean/enum settings with full detail,
 * per-option explanations, recommendation hints, and locked-option guards. */
export function renderSettingChoiceView(props: {
  readonly title: string
  readonly description?: string
  readonly options: readonly SettingChoiceOption[]
  readonly initialValue?: string
  readonly theme?: DialogCardTheme
  readonly onSelect: (value: string) => void
  readonly onCancel: () => void
}) {
  const initialIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.initialValue),
  )
  const [focusedIndex, setFocusedIndex] = createSignal(initialIndex)
  const [lockedFeedback, setLockedFeedback] = createSignal<string | undefined>(undefined)

  const trySelect = (index: number) => {
    const option = props.options[index]
    if (option === undefined) return
    if (option.locked === true) {
      setFocusedIndex(index)
      setLockedFeedback(option.lockedReason ?? `${option.label} is locked on this OpenCode host.`)
      return
    }
    props.onSelect(option.value)
  }

  useKeyboard((key) => {
    const action = resolveSettingChoiceKeyAction(key)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    if (action === "cancel") {
      props.onCancel()
      return
    }
    if (action === "prev") {
      if (props.options.length === 0) return
      setLockedFeedback(undefined)
      setFocusedIndex((idx) => (idx - 1 + props.options.length) % props.options.length)
      return
    }
    if (action === "next") {
      if (props.options.length === 0) return
      setLockedFeedback(undefined)
      setFocusedIndex((idx) => (idx + 1) % props.options.length)
      return
    }
    trySelect(focusedIndex())
  })

  const rowNodes: Array<HighlightBoxRef | undefined> = []
  if (getOwner() !== null) {
    createRenderEffect(() => {
      const active = focusedIndex()
      for (let i = 0; i < rowNodes.length; i += 1) {
        const node = rowNodes[i]
        if (node === undefined) continue
        node.backgroundColor = i === active ? props.theme?.footerBg : undefined
      }
    })
  }

  const children = (
    <box flexDirection="column" gap={1}>
      {props.description !== undefined ? (
        <text fg={props.theme?.textMuted} wrapMode="word">{props.description}</text>
      ) : null}
      <box flexDirection="column">
        {props.options.map((option, idx) => {
          const tags: string[] = []
          if (option.current === true) tags.push("current")
          if (option.recommended === true) tags.push("recommended")
          if (option.locked === true) tags.push("locked")
          const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : ""
          const isLocked = option.locked === true
          return (
            <box
              flexDirection="column"
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={idx === initialIndex ? props.theme?.footerBg : undefined}
              ref={(node: HighlightBoxRef) => {
                rowNodes[idx] = node
                node.backgroundColor = focusedIndex() === idx ? props.theme?.footerBg : undefined
              }}
              onMouseUp={() => trySelect(idx)}
            >
              <box flexDirection="row">
                <text fg={isLocked ? props.theme?.textMuted : props.theme?.textBase}>
                  {reactiveText(() => (focusedIndex() === idx ? "> " : "  "))}
                </text>
                <text fg={isLocked ? props.theme?.textMuted : props.theme?.textBase}>
                  {`${option.label}${suffix}`}
                </text>
              </box>
              {option.description !== undefined && option.description !== "" ? (
                <box paddingLeft={2}>
                  <text fg={props.theme?.textMuted} wrapMode="word">{option.description}</text>
                </box>
              ) : null}
            </box>
          )
        })}
      </box>
      <text fg={props.theme?.textMuted} wrapMode="word">{reactiveText(() => lockedFeedback() ?? "")}</text>
    </box>
  )

  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onCancel,
    footerActions: [
      { title: "move", key: "up/down" },
      { title: "select", key: "enter", onTrigger: () => trySelect(focusedIndex()) },
    ],
    children,
  })
}

const MEDIUM_CARD_CONTENT_WIDTH = 52
const INLINE_REPO_LABEL_MAX_WIDTH = MEDIUM_CARD_CONTENT_WIDTH - "GitHub: ".length
// Matches OpenTUI native OT_ATTR_UNDERLINE (TextAttributes.UNDERLINE).
const TEXT_ATTR_UNDERLINE = 8

interface AttrTextRef {
  attributes?: number
}

interface ClickMouseEvent {
  readonly modifiers?: {
    readonly ctrl?: boolean
    readonly alt?: boolean
    readonly shift?: boolean
  }
}

/** Splits a repository URL onto clean lines (preferring `/` boundaries) that fit beside
 * `"GitHub: "` inside a medium (60-col) card while preserving the entire URL verbatim. */
export function formatRepoLinkLines(
  url: string,
  maxWidth: number = INLINE_REPO_LABEL_MAX_WIDTH,
): readonly string[] {
  if (url.length <= maxWidth) return [url]
  const lines: string[] = []
  let rest = url
  while (rest.length > maxWidth) {
    const windowSlice = rest.slice(0, maxWidth + 1)
    const slashIdx = windowSlice.lastIndexOf("/")
    const breakAt = slashIdx > 0 && slashIdx < maxWidth ? slashIdx + 1 : maxWidth
    lines.push(rest.slice(0, breakAt))
    rest = rest.slice(breakAt)
  }
  if (rest.length > 0) lines.push(rest)
  return lines
}

function renderRepoLinkRow(repoUrl: string, theme?: DialogCardTheme, onOpenRepo?: () => void) {
  const lines = formatRepoLinkLines(repoUrl)
  const [hovered, setHovered] = createSignal(false)
  let leaveTimer: ReturnType<typeof setTimeout> | undefined
  if (getOwner() !== null) {
    onCleanup(() => {
      if (leaveTimer !== undefined) {
        clearTimeout(leaveTimer)
        leaveTimer = undefined
      }
    })
  }
  const textNodes: Array<AttrTextRef | undefined> = []
  const applyHover = (active: boolean) => {
    setHovered(active)
    const attrs = active ? TEXT_ATTR_UNDERLINE : 0
    for (const node of textNodes) {
      if (node !== undefined) node.attributes = attrs
    }
  }
  const enterHover = () => {
    if (leaveTimer !== undefined) {
      clearTimeout(leaveTimer)
      leaveTimer = undefined
    }
    applyHover(true)
  }
  const leaveHover = () => {
    if (leaveTimer !== undefined) clearTimeout(leaveTimer)
    leaveTimer = setTimeout(() => {
      leaveTimer = undefined
      applyHover(false)
    }, 0)
  }
  if (getOwner() !== null) {
    createRenderEffect(() => {
      const attrs = hovered() ? TEXT_ATTR_UNDERLINE : 0
      for (const node of textNodes) {
        if (node !== undefined) node.attributes = attrs
      }
    })
  }
  // Ignore modified clicks (e.g. ctrl+click) so the terminal's own hyperlink
  // handler and onMouseUp do not open the same URL twice.
  const handleClick = onOpenRepo !== undefined
    ? (event?: ClickMouseEvent) => {
        if (event?.modifiers?.ctrl || event?.modifiers?.alt || event?.modifiers?.shift) return
        onOpenRepo()
      }
    : undefined
  return (
    <box flexDirection="row">
      <text fg={theme?.textMuted} flexShrink={0}>{"GitHub: "}</text>
      <box flexDirection="column" flexGrow={1} alignItems="flex-start">
        {lines.map((line, idx) => (
          <text
            fg={theme?.textMuted}
            attributes={0}
            width={line.length}
            wrapMode="none"
            ref={(node: AttrTextRef) => {
              textNodes[idx] = node
              node.attributes = hovered() ? TEXT_ATTR_UNDERLINE : 0
            }}
            onMouseOver={enterHover}
            onMouseOut={leaveHover}
            onMouseUp={handleClick}
          >
            <a href={repoUrl}>{line}</a>
          </text>
        ))}
      </box>
    </box>
  )
}

/** Renders the main dashboard menu card with navigable areas, credit/repo link,
 * and an optional upstream-only fork-upgrade recommendation notice. */
export function renderDashboardMenuView(props: {
  readonly title: string
  readonly options: readonly DashboardMenuOption[]
  readonly initialValue?: string
  readonly creditLines?: readonly string[]
  readonly repoUrl?: string
  readonly noticeLines?: readonly string[]
  readonly theme?: DialogCardTheme
  readonly onSelect: (value: string) => void
  readonly onOpenRepo?: () => void
  readonly onCancel: () => void
}) {
  const initialIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.initialValue),
  )
  const [focusedIndex, setFocusedIndex] = createSignal(initialIndex)

  const selectAt = (index: number) => {
    const option = props.options[index]
    if (option === undefined) return
    props.onSelect(option.value)
  }

  useKeyboard((key) => {
    const action = resolveDashboardMenuKeyAction(key, props.onOpenRepo !== undefined)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    if (action === "cancel") {
      props.onCancel()
      return
    }
    if (action === "open-repo") {
      props.onOpenRepo?.()
      return
    }
    if (action === "prev") {
      if (props.options.length === 0) return
      setFocusedIndex((idx) => (idx - 1 + props.options.length) % props.options.length)
      return
    }
    if (action === "next") {
      if (props.options.length === 0) return
      setFocusedIndex((idx) => (idx + 1) % props.options.length)
      return
    }
    selectAt(focusedIndex())
  })

  const rowNodes: Array<HighlightBoxRef | undefined> = []
  if (getOwner() !== null) {
    createRenderEffect(() => {
      const active = focusedIndex()
      for (let i = 0; i < rowNodes.length; i += 1) {
        const node = rowNodes[i]
        if (node === undefined) continue
        node.backgroundColor = i === active ? props.theme?.footerBg : undefined
      }
    })
  }

  const creditLines = props.creditLines ?? []
  const noticeLines = props.noticeLines ?? []
  const hasRepoUrl = props.repoUrl !== undefined && props.repoUrl !== ""
  const footerActions: DialogFooterActionItem[] = [
    { title: "move", key: "up/down" },
    { title: "select", key: "enter", onTrigger: () => selectAt(focusedIndex()) },
  ]
  if (props.onOpenRepo !== undefined) {
    footerActions.push({ title: "repo", key: "o", onTrigger: () => props.onOpenRepo?.() })
  }

  const children = (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        {props.options.map((option, idx) => (
          <box
            flexDirection="column"
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={idx === initialIndex ? props.theme?.footerBg : undefined}
            ref={(node: HighlightBoxRef) => {
              rowNodes[idx] = node
              node.backgroundColor = focusedIndex() === idx ? props.theme?.footerBg : undefined
            }}
            onMouseUp={() => selectAt(idx)}
          >
            <box flexDirection="row">
              <text fg={props.theme?.textBase}>
                {reactiveText(() => (focusedIndex() === idx ? "> " : "  "))}
              </text>
              <text fg={props.theme?.textBase}>{option.title}</text>
            </box>
            {option.description !== undefined && option.description !== "" ? (
              <box paddingLeft={2}>
                <text fg={props.theme?.textMuted} wrapMode="word">{option.description}</text>
              </box>
            ) : null}
          </box>
        ))}
      </box>
      {creditLines.length > 0 || hasRepoUrl || noticeLines.length > 0 ? (
        <box flexDirection="column" paddingLeft={1} paddingRight={1}>
          {creditLines.map((line) => (
            <text fg={props.theme?.textMuted} wrapMode="word">{line}</text>
          ))}
          {hasRepoUrl ? renderRepoLinkRow(props.repoUrl!, props.theme, props.onOpenRepo) : null}
          {noticeLines.length > 0 ? (
            <box flexDirection="column" paddingTop={creditLines.length > 0 || hasRepoUrl ? 1 : 0}>
              {noticeLines.map((line) => (
                <text fg={props.theme?.textWarning ?? props.theme?.textBase} wrapMode="word">{line}</text>
              ))}
            </box>
          ) : null}
        </box>
      ) : null}
    </box>
  )

  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onCancel,
    footerActions,
    children,
  })
}

/** Renders a searchable, scrollable select list card with right-aligned footer actions. */
export function renderSelectListView(props: {
  readonly title: string
  readonly options: readonly SelectListOption[]
  readonly initialValue?: string
  readonly placeholder?: string
  readonly emptyMessage?: string
  readonly compactRows?: boolean
  readonly actions?: readonly SelectListAction[]
  readonly theme?: DialogCardTheme
  readonly onSelect: (value: string) => void
  readonly onCancel: () => void
}) {
  const [query, setQuery] = createSignal("")
  const filtered = createMemo(() => filterSelectListOptions(props.options, query()))
  const initialIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.initialValue),
  )
  const [focusedIndex, setFocusedIndex] = createSignal(initialIndex)
  let inputRef: FocusInputRef | undefined
  let scrollRef: ScrollBoxRef | undefined

  const scrollToFocused = (index: number) => {
    if (scrollRef === undefined) return
    const target = scrollRef.getChildren?.()[index]
    if (target === undefined) return
    if (typeof scrollRef.scrollChildIntoView === "function") {
      scrollRef.scrollChildIntoView(target, { align: "nearest" })
      if (index === 0) scrollRef.scrollTo?.(0)
      return
    }
    if (typeof scrollRef.y !== "number" || typeof scrollRef.height !== "number") return
    const relativeY = target.y - scrollRef.y
    const targetHeight = typeof target.height === "number" && target.height > 0 ? target.height : 1
    const bottomY = relativeY + targetHeight
    if (bottomY > scrollRef.height) {
      scrollRef.scrollBy?.(bottomY - scrollRef.height)
    } else if (relativeY < 0) {
      scrollRef.scrollBy?.(relativeY)
      if (index === 0) scrollRef.scrollTo?.(0)
    }
  }

  const moveFocus = (delta: number) => {
    const items = filtered()
    if (items.length === 0) return
    const next = (focusedIndex() + delta + items.length) % items.length
    setFocusedIndex(next)
    scrollToFocused(next)
  }

  const selectAt = (index: number) => {
    const option = filtered()[index]
    if (option === undefined) return
    props.onSelect(option.value)
  }

  const extraActions = props.actions ?? []
  const handleKey = (key: HandledKeyEvent) => {
    const result = resolveSelectListKeyAction(key, extraActions)
    if (result === undefined) return
    key.preventDefault()
    key.stopPropagation()
    if (result.kind === "cancel") {
      props.onCancel()
      return
    }
    if (result.kind === "prev") {
      moveFocus(-1)
      return
    }
    if (result.kind === "next") {
      moveFocus(1)
      return
    }
    if (result.kind === "select") {
      selectAt(focusedIndex())
      return
    }
    if (result.kind === "action") {
      const matched = extraActions.find((action) => action.id === result.id)
      matched?.onTrigger()
    }
  }

  useKeyboard((key) => {
    if (key.defaultPrevented) return
    handleKey(key)
  })

  const footerActions: DialogFooterActionItem[] = [
    { title: "move", key: "up/down" },
    { title: "select", key: "enter", onTrigger: () => selectAt(focusedIndex()) },
    ...extraActions.map((action) => ({
      title: action.title,
      key: action.key,
      onTrigger: action.onTrigger,
    })),
  ]

  const rows = createComponent(For, {
    get each() {
      return filtered()
    },
    fallback: (
      <box paddingLeft={1} paddingRight={1}>
        <text fg={props.theme?.textMuted} wrapMode="word">
          {props.options.length === 0 && props.emptyMessage !== undefined && props.emptyMessage !== ""
            ? props.emptyMessage
            : "No matching items"}
        </text>
      </box>
    ),
    children: (option: SelectListOption, idx: () => number) => {
      let rowBoxRef: HighlightBoxRef | undefined
      if (getOwner() !== null) {
        createRenderEffect(() => {
          if (rowBoxRef !== undefined) {
            rowBoxRef.backgroundColor = focusedIndex() === idx() ? props.theme?.footerBg : undefined
          }
        })
      }
      if (props.compactRows === true) {
        return (
          <box
            flexDirection="row"
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={focusedIndex() === idx() ? props.theme?.footerBg : undefined}
            ref={(node: HighlightBoxRef) => {
              rowBoxRef = node
              node.backgroundColor = focusedIndex() === idx() ? props.theme?.footerBg : undefined
            }}
            onMouseMove={() => setFocusedIndex(idx())}
            onMouseUp={() => props.onSelect(option.value)}
          >
            <text fg={props.theme?.textBase} flexShrink={0}>
              {reactiveText(() => (focusedIndex() === idx() ? "> " : "  "))}
            </text>
            <text fg={props.theme?.textBase} flexShrink={0}>{option.title}</text>
            {option.description !== undefined && option.description !== "" ? (
              <box flexGrow={1} paddingLeft={1}>
                <text fg={props.theme?.textMuted} wrapMode="word">{option.description}</text>
              </box>
            ) : null}
          </box>
        )
      }
      return (
        <box
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={focusedIndex() === idx() ? props.theme?.footerBg : undefined}
          ref={(node: HighlightBoxRef) => {
            rowBoxRef = node
            node.backgroundColor = focusedIndex() === idx() ? props.theme?.footerBg : undefined
          }}
          onMouseMove={() => setFocusedIndex(idx())}
          onMouseUp={() => props.onSelect(option.value)}
        >
          <box flexDirection="row">
            <text fg={props.theme?.textBase} flexShrink={0}>
              {reactiveText(() => (focusedIndex() === idx() ? "> " : "  "))}
            </text>
            <box flexGrow={1}>
              <text fg={props.theme?.textBase} wrapMode="word">{option.title}</text>
            </box>
          </box>
          {option.description !== undefined && option.description !== "" ? (
            <box paddingLeft={2}>
              <text fg={props.theme?.textMuted} wrapMode="word">{option.description}</text>
            </box>
          ) : null}
        </box>
      )
    },
  })

  const children = (
    <box flexDirection="column" gap={1}>
      <box
        flexDirection="row"
        paddingLeft={1}
        paddingRight={1}
        height={1}
        backgroundColor={props.theme?.footerBg}
      >
        <input
          ref={(r: FocusInputRef) => {
            inputRef = r
            r.editorView?.setScrollMargin?.(0)
            setTimeout(() => {
              if (!inputRef || r.isDestroyed) return
              r.editorView?.setScrollMargin?.(0)
              r.focus()
            }, 1)
          }}
          flexGrow={1}
          focused={true}
          placeholder={props.placeholder ?? "Search"}
          placeholderColor={props.theme?.textMuted}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          textColor={props.theme?.textBase}
          focusedTextColor={props.theme?.textBase}
          cursorColor={props.theme?.textBase}
          onInput={(next) => {
            setQuery(next)
            setFocusedIndex(0)
            scrollRef?.scrollTo?.(0)
          }}
          onSubmit={() => selectAt(focusedIndex())}
          onKeyDown={handleKey}
        />
      </box>
      <scrollbox
        maxHeight={12}
        horizontalScrollbarOptions={{ visible: false }}
        verticalScrollbarOptions={{
          showArrows: false,
          trackOptions: {
            foregroundColor: props.theme?.textMuted,
            backgroundColor: props.theme?.footerBg,
          },
        }}
        ref={(node: ScrollBoxRef) => {
          scrollRef = node
          if (initialIndex > 0) {
            setTimeout(() => {
              if (scrollRef !== node) return
              scrollToFocused(focusedIndex())
            }, 1)
          }
        }}
      >
        {rows}
      </scrollbox>
    </box>
  )

  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onCancel,
    footerActions,
    children,
  })
}

/** Renders a single-line prompt dialog card with a focused input and submit footer action. */
export function renderPromptView(props: {
  readonly title: string
  readonly description?: string
  readonly placeholder?: string
  readonly initialValue?: string
  readonly theme?: DialogCardTheme
  readonly onSubmit: (value: string) => void
  readonly onCancel: () => void
}) {
  const [value, setValue] = createSignal(props.initialValue ?? "")
  let hasInput = false
  let inputRef: FocusInputRef | undefined
  const submit = (raw?: string) => {
    if (raw !== undefined) {
      props.onSubmit(raw)
      return
    }
    props.onSubmit(hasInput ? value() : (inputRef?.value ?? value()))
  }
  const handleKey = (key: HandledKeyEvent) => {
    if (hasModifier(key)) return
    const name = key.name.toLowerCase()
    if (name === "escape") {
      key.preventDefault()
      key.stopPropagation()
      props.onCancel()
      return
    }
    if (name === "return") {
      key.preventDefault()
      key.stopPropagation()
      submit()
    }
  }
  useKeyboard((key) => {
    if (key.defaultPrevented) return
    handleKey(key)
  })
  const children = (
    <box flexDirection="column" gap={1}>
      {props.description !== undefined ? (
        <text fg={props.theme?.textMuted} wrapMode="word">{props.description}</text>
      ) : null}
      <box
        flexDirection="row"
        paddingLeft={1}
        paddingRight={1}
        height={1}
        backgroundColor={props.theme?.footerBg}
      >
        <input
          ref={(r: FocusInputRef) => {
            inputRef = r
            r.editorView?.setScrollMargin?.(0)
            setTimeout(() => {
              if (!inputRef || r.isDestroyed) return
              r.editorView?.setScrollMargin?.(0)
              r.focus()
              r.gotoLineEnd?.()
            }, 1)
          }}
          flexGrow={1}
          focused={true}
          placeholder={props.placeholder}
          placeholderColor={props.theme?.textMuted}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          textColor={props.theme?.textBase}
          focusedTextColor={props.theme?.textBase}
          cursorColor={props.theme?.textBase}
          value={props.initialValue}
          onInput={(next) => {
            hasInput = true
            setValue(next)
          }}
          onSubmit={(next) => {
            hasInput = true
            setValue(next)
            submit(next)
          }}
          onKeyDown={handleKey}
        />
      </box>
    </box>
  )
  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onCancel,
    footerActions: [{ title: "submit", key: "enter", onTrigger: () => submit() }],
    children,
  })
}

/** Renders the combined sign-in URL and authorization code input card with copy/submit/cancel bindings. */
export function renderLoginCodeView(props: {
  readonly title: string
  readonly intro: string
  readonly url: string
  readonly codePrompt?: string
  readonly placeholder?: string
  readonly statusMessage?: string
  readonly copyHint?: string
  readonly theme?: DialogCardTheme
  readonly onCopyUrl: () => boolean | void
  readonly onSubmit: (code: string) => void
  readonly onCancel: () => void
}) {
  const [code, setCode] = createSignal("")
  const [copyFeedback, setCopyFeedback] = createSignal<string | undefined>(undefined)
  const [copyLabel, setCopyLabel] = createSignal<string>("copy url")
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined
  let inputRef: FocusInputRef | undefined
  if (getOwner() !== null) {
    onCleanup(() => {
      if (copyResetTimer !== undefined) {
        clearTimeout(copyResetTimer)
        copyResetTimer = undefined
      }
    })
  }
  const triggerCopy = () => {
    const copied = props.onCopyUrl()
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer)
      copyResetTimer = undefined
    }
    if (copied === true) {
      setCopyFeedback("Copied URL to clipboard.")
      setCopyLabel("copied!")
      copyResetTimer = setTimeout(() => {
        setCopyLabel("copy url")
        copyResetTimer = undefined
      }, 2_000)
    } else if (copied === false) {
      setCopyFeedback("Clipboard unavailable; copy the URL manually.")
      setCopyLabel("copy failed")
      copyResetTimer = setTimeout(() => {
        setCopyLabel("copy url")
        copyResetTimer = undefined
      }, 2_000)
    }
  }
  const submit = (raw?: string) => {
    const candidate = raw ?? (code() !== "" ? code() : (inputRef?.value ?? ""))
    const trimmed = candidate.trim()
    if (trimmed === "") return
    props.onSubmit(trimmed)
  }
  const handleKey = (key: HandledKeyEvent) => {
    const action = resolveLoginCodeKeyAction(key)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    if (action === "copy") {
      triggerCopy()
      return
    }
    if (action === "cancel") {
      props.onCancel()
      return
    }
    submit()
  }
  useKeyboard((key) => {
    if (key.defaultPrevented) return
    handleKey(key)
  })
  const displayedStatus = () => copyFeedback() ?? props.statusMessage ?? ""
  const children = (
    <box flexDirection="column" gap={1}>
      <text fg={props.theme?.textMuted} wrapMode="word">{props.intro}</text>
      <text fg={props.theme?.textBase} wrapMode="char">{props.url}</text>
      <text fg={props.theme?.textMuted} wrapMode="word">{reactiveText(displayedStatus)}</text>
      <text fg={props.theme?.textMuted} wrapMode="word">
        {props.codePrompt ?? "Paste the authorization code below:"}
      </text>
      <box
        flexDirection="row"
        paddingLeft={1}
        paddingRight={1}
        height={1}
        backgroundColor={props.theme?.footerBg}
      >
        <input
          id="antigravity-login-code"
          ref={(r: FocusInputRef) => {
            inputRef = r
            r.editorView?.setScrollMargin?.(0)
            setTimeout(() => {
              if (!inputRef || r.isDestroyed) return
              r.editorView?.setScrollMargin?.(0)
              r.focus()
            }, 1)
          }}
          flexGrow={1}
          focused={true}
          placeholder={props.placeholder ?? "Authorization code"}
          placeholderColor={props.theme?.textMuted}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          textColor={props.theme?.textBase}
          focusedTextColor={props.theme?.textBase}
          cursorColor={props.theme?.textBase}
          onInput={(next) => setCode(next)}
          onSubmit={(next) => {
            setCode(next)
            submit(next)
          }}
          onKeyDown={handleKey}
        />
      </box>
    </box>
  )
  return renderDialogCardShell({
    title: props.title,
    theme: props.theme,
    onClose: props.onCancel,
    footerActions: [
      { title: () => copyLabel(), key: props.copyHint ?? "alt+c", onTrigger: triggerCopy },
      { title: "submit", key: "enter", onTrigger: () => submit() },
    ],
    children,
  })
}

/** Renders the clickable active-account footer badge and optional clickable
 * quota segment using semantic theme colors. */
export function renderProfileBadge(props: {
  readonly text?: string
  readonly color?: BadgeColor
  readonly onClick?: () => void
  readonly quotaText?: string
  readonly quotaColor?: BadgeColor
  readonly separatorColor?: BadgeColor
  readonly onQuotaClick?: () => void
}) {
  const hasAccount = props.text !== undefined && props.text !== ""
  const hasQuota = props.quotaText !== undefined && props.quotaText !== ""
  if (hasAccount && hasQuota) {
    return (
      <box flexDirection="row" flexShrink={0}>
        <box flexShrink={0} onMouseUp={props.onClick}>
          <text fg={props.color}>{props.text}</text>
        </box>
        <text fg={props.separatorColor ?? props.color}>{" · "}</text>
        <box flexShrink={0} onMouseUp={props.onQuotaClick}>
          <text fg={props.quotaColor ?? props.color}>{props.quotaText}</text>
        </box>
      </box>
    )
  }
  if (hasAccount) {
    return (
      <box flexShrink={0} onMouseUp={props.onClick}>
        <text fg={props.color}>{props.text}</text>
      </box>
    )
  }
  if (hasQuota) {
    return (
      <box flexShrink={0} onMouseUp={props.onQuotaClick}>
        <text fg={props.quotaColor ?? props.color}>{`ag: ${props.quotaText}`}</text>
      </box>
    )
  }
  return null
}
