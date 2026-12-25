// Purpose: Barrel re-export of AntigravityTuiPlugin and its default export from src/tui for the /antigravity dashboard command.
// Data & Logic Flow: tui.ts re-exports the AntigravityTuiPlugin surface so consumers can import the TUI plugin from the package root.
// Key Components: AntigravityTuiPlugin

export { AntigravityTuiPlugin, default } from "./src/tui"
