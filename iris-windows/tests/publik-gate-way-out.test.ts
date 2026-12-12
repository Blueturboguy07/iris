import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSignedIn, raiseTheGate, setAppWaitingForTheGate, type GateAction, type GateScreen, type GateUI } from "../src/main/publik";

/**
 * The pay box's way out, end to end through `ensureSignedIn` (blind test r2,
 * owner decision 6). No real home folder and no network: HOME is a temporary
 * folder, the key comes from PUBLIK_API_KEY, usage counting is off, and
 * GET /wallet is a stub that answers "signed in, no plan, $0.00".
 */
const wallet = {
  claim_state: "claimed",
  claim_url: null,
  account: { handle: "tester" },
  plan: { kind: "none", label: null },
  balance_micros: 0,
  top_up_url: "https://publikhq.com/wallet/add",
  linked_at: "2026-12-12T00:00:00Z",
};

let home: string;
const saved = { HOME: process.env.HOME, PUBLIK_API_KEY: process.env.PUBLIK_API_KEY, PUBLIK_TELEMETRY: process.env.PUBLIK_TELEMETRY };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "iris-gate-"));
  process.env.HOME = home;
  process.env.PUBLIK_API_KEY = "pk_test_gate";
  process.env.PUBLIK_TELEMETRY = "0";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(wallet), { status: 200, headers: { "content-type": "application/json" } })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  setAppWaitingForTheGate(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

function scriptedUI(answers: Array<GateAction | "hang">): GateUI & { shown: GateScreen[]; opened: string[] } {
  const shown: GateScreen[] = [];
  const opened: string[] = [];
  return {
    shown,
    opened,
    show(screen) {
      shown.push(screen);
      const next = answers.shift() ?? "own_key";
      return next === "hang" ? new Promise<GateAction>(() => undefined) : Promise.resolve(next);
    },
    openUrl(url) {
      opened.push(url);
    },
  };
}

describe("the pay box's way out", () => {
  it("Install the app without Iris: opens Direct install for the app, closes the box, stores no choice", async () => {
    setAppWaitingForTheGate("cue");
    const ui = scriptedUI(["without_iris"]);
    const gate = await ensureSignedIn(ui);
    expect(ui.shown.map((s) => s.title)).toEqual(["Choose how to pay for AI"]);
    expect(ui.opened).toEqual(["https://publikhq.com/cue?download=auto"]);
    expect(gate.choice).toBeNull();
    expect(existsSync(join(home, "Library", "Application Support", "publik", "apps", "iris.json"))).toBe(false);
  });

  it("the X (later): closes the box, opens nothing, never Add credit", async () => {
    const ui = scriptedUI(["later"]);
    const gate = await ensureSignedIn(ui);
    expect(ui.opened).toEqual([]);
    expect(gate.choice).toBeNull();
  });

  it("a link during the gate shows the same box again, in front", async () => {
    const ui = scriptedUI(["hang", "own_key"]);
    const done = ensureSignedIn(ui);
    await vi.waitFor(() => expect(ui.shown.length).toBe(1));
    raiseTheGate();
    const gate = await done;
    expect(ui.shown.map((s) => s.title)).toEqual(["Choose how to pay for AI", "Choose how to pay for AI"]);
    expect(gate.choice).toBe("own_key");
  });
});
