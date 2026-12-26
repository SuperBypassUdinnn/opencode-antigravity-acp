// Purpose: On-demand subprocess runner for agy admin commands (agy usage --json, agy login --status, agy login) with bounded timeout and captured streams.
// Data & Logic Flow: runCommand spawns the child with ignored stdin and piped streams, kills on timeout, and returns a CommandResult (code, stdout, stderr) instead of throwing.
// Key Components: runCommand, CommandRunInput, CommandResult, KILLED_CODE

/**
 * On-demand subprocess runner for agy admin commands (`agy usage --json`,
 * `agy login --status`, `agy login`).
 *
 * The child's stdin is ignored so no input is ever piped into agy, a bounded
 * timeout kills the child so a hung command cannot block the plugin forever,
 * and a nonzero exit is returned as a result (code plus captured streams)
 * instead of throwing. Command output is captured but never logged by this
 * module, so no token or credential material is written to plugin logs.
 * Paths are passed as argv entries (no shell), so paths with spaces are safe
 * when the caller builds `args` as an array.
 */

import { spawn, type ChildProcess } from "node:child_process"

export interface CommandRunInput {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/** A killed child is reported with the conventional "128 + signal" code. */
const KILLED_CODE = 128 + 9 // SIGKILL

export async function runCommand(input: CommandRunInput): Promise<CommandResult> {
  const { command, args, cwd, env, timeoutMs = 60_000 } = input
  let child: ChildProcess | null = null
  let killedByTimeout = false
  const timer = setTimeout(() => {
    killedByTimeout = true
    child?.kill("SIGKILL")
  }, timeoutMs)

  try {
    let childPromise: Promise<ChildProcess>
    try {
      childPromise = Promise.resolve(
        spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }),
      )
    } catch (err) {
      clearTimeout(timer)
      return {
        code: 127,
        stdout: "",
        stderr: String(err ?? "spawn failed"),
      }
    }
    child = await childPromise

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout!.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr!.on("data", (chunk: Buffer) => stderrChunks.push(chunk))

    const code = await new Promise<number>((resolve) => {
      child!.on("exit", (exitCode, signal) => {
        resolve(signal !== null ? KILLED_CODE : exitCode ?? 0)
      })
      child!.on("error", () => resolve(1))
    })

    return {
      code: killedByTimeout ? KILLED_CODE : code,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    }
  } finally {
    clearTimeout(timer)
  }
}
