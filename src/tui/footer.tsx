/**
 * Compact status claim for the `prompt.footer.status` slot.
 *
 * One short line per session footer: active/default profile, login state, and
 * any bench, mirroring the wireframe slot screen. Data comes from the status
 * dashboard RPC only; pages call `notifyStatusChanged()` after profile or
 * bench mutations so mounted footers reload.
 */

import { createEffect, createSignal, on, onCleanup } from "solid-js"
import type { SlotClaim } from "@opencode/plugin/tui/context"

import { fetchStatus, footerSummaryLine } from "./panels"
import { dashboardContext, type DashboardEnv } from "./registry"

const refreshListeners = new Set<() => void>()

/** Ask every mounted footer instance to reload its status line. */
export function notifyStatusChanged(): void {
  for (const listener of [...refreshListeners]) listener()
}

/** Builds the slot claim appended to `prompt.footer.status`. */
export function createFooterClaim(env: DashboardEnv): SlotClaim {
  const ctx = dashboardContext(env)
  return {
    append: "prompt.footer.status",
    render: (input) => {
      const [line, setLine] = createSignal("ag: loading status...")
      const refresh = async (): Promise<void> => {
        try {
          setLine(footerSummaryLine(await fetchStatus(ctx, input.sessionID)))
        } catch {
          setLine("ag: status unavailable")
        }
      }
      refreshListeners.add(refresh)
      onCleanup(() => {
        refreshListeners.delete(refresh)
      })
      createEffect(
        on(
          () => input.sessionID,
          () => {
            void refresh()
          },
        ),
      )
      return <text>{line()}</text>
    },
  }
}
