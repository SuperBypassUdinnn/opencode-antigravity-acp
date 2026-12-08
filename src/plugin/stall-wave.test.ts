import { beforeEach, describe, expect, it } from "vitest";

import { recordStall, resetStallWaveForTests, stallWaveState } from "./stall-wave";

const NOW = 1_800_000_000_000;

describe("stall-wave circuit breaker", () => {
  beforeEach(() => {
    resetStallWaveForTests();
  });

  it("stays open below the threshold", () => {
    for (let i = 0; i < 3; i++) {
      const state = recordStall(NOW + i * 1000);
      expect(state.blocked).toBe(false);
    }
    expect(stallWaveState(NOW + 4000).blocked).toBe(false);
  });

  it("trips at the threshold and blocks until the window elapses", () => {
    const trips: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const state = recordStall(NOW + i * 1000);
      trips.push(state.tripped);
      if (i < 3) expect(state.blockUntil).toBe(0);
    }
    // Trip edge fires exactly once, on the fourth push.
    expect(trips).toEqual([false, false, false, true]);

    const state = stallWaveState(NOW + 5000);
    expect(state.blocked).toBe(true);
    expect(state.stalls).toBe(4);
    // Blocked until the last stall ages out of the window.
    expect(state.blockUntil).toBe(NOW + 3000 + 180_000);

    // Past the window the breaker re-opens on its own.
    expect(stallWaveState(NOW + 3000 + 180_000 + 1).blocked).toBe(false);
  });

  it("does not count stalls older than the window", () => {
    recordStall(NOW - 10 * 60_000);
    recordStall(NOW - 9 * 60_000);
    recordStall(NOW - 8 * 60_000);
    const state = recordStall(NOW);
    // Only one stall inside the window: no trip despite 4 recorded overall.
    expect(state.blocked).toBe(false);
    expect(state.stalls).toBe(1);
  });
});
