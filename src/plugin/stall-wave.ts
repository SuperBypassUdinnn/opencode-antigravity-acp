/**
 * Stall-wave circuit breaker for upstream response-header latency.
 *
 * Purpose:
 *     During a Google-side stall wave, requests receive no response headers
 *     for the full stall-guard window (30s), and account rotation cannot
 *     help - fresh accounts stall identically. Without a breaker the retry
 *     loop pays 30s per attempt across the whole pool (observed 2026-12-08:
 *     92 header-stalls in one session, 2-4 per minute for ~30 minutes, across
 *     carbon/high/xhigh tiers alike). This breaker fails fast once a wave is
 *     detected and re-opens on its own when the window ages out.
 *
 * Data & Logic Flow:
 *     plugin.ts records every header-phase stall via recordStall(); at the
 *     top of the retry loop stallWaveState() reports whether the pool is
 *     currently inside a wave. State lives in a globalThis Symbol.for slot
 *     so hot-reloaded module instances share one breaker.
 *
 * Key Components:
 *     recordStall, stallWaveState, resetStallWaveForTests.
 */

export interface StallWaveState {
  /** True when stalls within the window reached the threshold. */
  blocked: boolean;
  /** Epoch ms until which the wave should keep failing fast; 0 when open. */
  blockUntil: number;
  /** Stall count inside the current window. */
  stalls: number;
  /** True only on the push that crossed the threshold (trip edge). */
  tripped: boolean;
}

const THRESHOLD = 4;
const WINDOW_MS = 180_000;

const STATE_SYMBOL = Symbol.for("opencode-antigravity-auth.stall-wave");
interface WaveState {
  stalls: number[];
}
function state(): WaveState {
  const holder = globalThis as typeof globalThis & { [STATE_SYMBOL]?: WaveState };
  if (!holder[STATE_SYMBOL]) {
    holder[STATE_SYMBOL] = { stalls: [] };
  }
  return holder[STATE_SYMBOL]!;
}

function evaluate(stalls: number[], now: number): StallWaveState {
  const recent = stalls.filter((ts) => now - ts < WINDOW_MS);
  const blocked = recent.length >= THRESHOLD;
  const last = recent.length > 0 ? Math.max(...recent) : 0;
  return {
    blocked,
    blockUntil: blocked ? last + WINDOW_MS : 0,
    stalls: recent.length,
    tripped: false,
  };
}

/** Record one header-phase stall and report the resulting wave state. */
export function recordStall(now = Date.now()): StallWaveState {
  const s = state();
  const before = evaluate(s.stalls, now);
  // Prune on write: the array never grows past the window's live entries.
  s.stalls = s.stalls.filter((ts) => now - ts < WINDOW_MS);
  s.stalls.push(now);
  const after = evaluate(s.stalls, now);
  // Trip edge: this push crossed the threshold.
  return { ...after, tripped: after.blocked && !before.blocked };
}

/** Evaluate the current wave state without recording anything. */
export function stallWaveState(now = Date.now()): StallWaveState {
  return evaluate(state().stalls, now);
}

export function resetStallWaveForTests(): void {
  state().stalls.length = 0;
}
