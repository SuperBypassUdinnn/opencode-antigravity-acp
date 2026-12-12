import { afterAll, describe, expect, it, vi } from "vitest";

// Bind to an OS-assigned port so tests never fight the real redirect port.
vi.mock("../constants.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../constants.ts")>(),
  ANTIGRAVITY_REDIRECT_URI: "http://127.0.0.1:0/oauth-callback",
}))

import { startOAuthListener, type OAuthListener } from "./server.ts";

const listeners: OAuthListener[] = [];
afterAll(async () => {
  for (const listener of listeners.splice(0)) await listener.close().catch(() => undefined);
});

function fetchCallback(listener: OAuthListener, query: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${listener.port}/oauth-callback?${query}`);
}

describe("OAuth listener lifecycle", () => {
  it("newest listener wins: starting a second closes the first", async () => {
    const first = await startOAuthListener();
    listeners.push(first);
    const firstClosed = first.waitForCallback().catch((error: Error) => error);

    const second = await startOAuthListener();
    listeners.push(second);
    const firstError = await firstClosed;
    expect((firstError as Error).message).toMatch(/closed/i);

    const done = second.waitForCallback();
    const response = await fetchCallback(second, "code=X");
    expect(response.status).toBe(200);
    expect((await done).searchParams.get("code")).toBe("X");
  });

  it("a timed-out listener stops holding the port", async () => {
    const stale = await startOAuthListener({ timeoutMs: 250 });
    await expect(stale.waitForCallback()).rejects.toThrow(/Timed out/);

    const fresh = await startOAuthListener();
    listeners.push(fresh);
    const done = fresh.waitForCallback();
    const response = await fetchCallback(fresh, "code=LATE");
    expect(response.status).toBe(200);
    expect((await done).searchParams.get("code")).toBe("LATE");
  });

  it("a state mismatch serves a recovery page with the callback URL and keeps waiting", async () => {
    const listener = await startOAuthListener({ expectedState: "s1" });
    listeners.push(listener);
    const done = listener.waitForCallback();

    // The browser callback belongs to a different attempt: instead of a
    // dead-end plain-text error, the page must carry the callback URL so the
    // user can copy-paste it into the prompt waiting in the terminal.
    const mismatch = await fetchCallback(listener, "code=X&state=s2");
    expect(mismatch.status).toBe(400);
    const page = await mismatch.text();
    expect(page).toContain("code=X");
    expect(page).toContain("state=s2");
    expect(page).toMatch(/paste/i);

    const matching = await fetchCallback(listener, "code=Y&state=s1");
    expect(matching.status).toBe(200);
    expect((await done).searchParams.get("code")).toBe("Y");
  });
});
