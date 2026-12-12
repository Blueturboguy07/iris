import type { GateAction, GateScreen } from "./publik";

/**
 * How a gate screen becomes an Electron message box, and how its answer comes
 * back (blind test r2).
 *
 * A message box with no cancel button answers its X and Escape as button 0.
 * On "Choose how to pay for AI" that was "Get a plan", so closing the box
 * opened Add credit. On the pay screens a last button, "Not now", is the
 * cancel button: the X, Escape and "Not now" answer "later", which closes the
 * box. The sign-in and "not reachable" screens keep their one button.
 */
export const GATE_CLOSE_LABEL = "Not now";

export function gateBox(screen: GateScreen): { labels: string[]; cancelId?: number; defaultId?: number } {
  const labels = screen.buttons.map((button) => button.label);
  if (screen.id !== "choose") return { labels };
  labels.push(GATE_CLOSE_LABEL);
  return { labels, defaultId: 0, cancelId: labels.length - 1 };
}

export function gateActionForResponse(screen: GateScreen, response: number): GateAction {
  return screen.buttons[response]?.action ?? (screen.id === "choose" ? "later" : screen.buttons[0]!.action);
}
