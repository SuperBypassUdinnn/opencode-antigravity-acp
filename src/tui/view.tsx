// Purpose: Render custom TUI dialog content as a host-native OpenTUI element so dialog.show never receives a bare string.
// Data & Logic Flow: formatDoctorReport output enters renderWideContent and returns a JSX box containing a text child through the @opentui/solid jsx runtime.
// Key Components: renderWideContent
/** @jsxImportSource @opentui/solid */

// Renders custom dialog content as an OpenTUI text element. OpenTUI rejects a
// bare string at the dialog root ("rendered bare text; wrap it in <text>"), so
// `dialog.show` content must be real JSX. The panels stay host-agnostic and
// pass this adapter for the doctor data view.
export function renderWideContent(content: string) {
  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2}>
      <text>{content}</text>
    </box>
  )
}
