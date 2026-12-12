import { app, BrowserWindow, dialog, ipcMain, Notification, screen, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  createTray,
  observeAutopilotEventForTray,
  setTrayInstallActive,
  clearTrayYourTurn,
  setTrayPublikBalance,
} from "./tray";
import { startSelfUpdateWatch } from "./self-update";
import { SettingsStore } from "./settings";
import { CompanionManager } from "./companion";
import { AccountSession, configuredSupabaseProject } from "./account-session";
import {
  GuideDeepLink,
  IRIS_URL_SCHEME,
  parseIrisDeepLink,
} from "../services/deep-link-parser";
import { classifyExternalLink, refusalMessage } from "../services/external-links";
import { boundedCommandOutput, toolSpecFor } from "../services/tool-versions";
import { deleteRetiredSecrets, secretStorageIsAvailable } from "./secrets";
import { PublikSetup } from "./publik-setup";
import { ensureSignedIn, raiseTheGate, setAppWaitingForTheGate, type GateUI } from "./publik";
import { gateActionForResponse, gateBox } from "./gate-box";
import { openCodexLogin } from "./codex-session";
import { buildCanProvisionAutomatically } from "./publik-app-token";
import type { PublikBalanceView } from "../services/publik-balance";
import { AutopilotController, type FinishedInstall } from "./autopilot-controller";
import { guideBackedRecipeResolver } from "../services/autopilot/guide-recipe-resolver";
import type { InstallRecipe } from "../services/autopilot/recipe";
import type { FetchLike } from "../services/guide-service";
import { FixLadder, ModelFixProposer, hostsReachedByRecipe } from "../services/autopilot/fix-ladder";
import { defaultWatchExecutor } from "../services/autopilot/watch";
import { firstAvailableMaintainProvider } from "../services/maintain/model-provider";
import { RegistryRefreshingToolProbe, RealDetourClock } from "./setup-detour-host";
import { MaintainController, type MaintainHost } from "./maintain/controller";
import type { MaintainAskAnswer, MaintainIncidentSnapshot } from "../services/maintain/incident-coordinator";
import {
  SQUIRREL_HOOK_TIMEOUT_MS,
  relaunchIntentFromArgv,
  squirrelEventFromArgv,
  squirrelStartupPlan,
  squirrelUpdateExePath,
  type SquirrelStartupPlan,
} from "../services/launch-arguments";
import { FIRST_RUN_WINDOW_GEOMETRY, SETTINGS_WINDOW_GEOMETRY } from "../services/window-geometry";

/**
 * index.ts
 *
 * Windows shell for Iris: the publik gate, windows, tray, IPC, and the
 * `iris://` scheme.
 *
 * The command names handled here (`check_tool_version`, `take_pending_guide`,
 * `open_external`, ...) are the ones `src/renderer/guide/app.js` already
 * invokes — that file is the Tauri panel transplanted verbatim, so this process
 * answers the same vocabulary its Rust counterpart does.
 */

// MARK: - Squirrel.Windows install hooks
//
// This runs before anything else in the app: before the single-instance lock,
// before settings, before any window. Squirrel runs `iris.exe` with one of its
// `--squirrel-*` flags during install, update and uninstall and waits up to 15
// seconds for it; a hook run must do its one job and quit, never boot Iris.
// Until 0.9.15 nothing here handled them, so the installer made no Desktop or
// Start Menu shortcut and the install hook started the whole app. See
// `services/launch-arguments.ts` for the full story and the tested decisions.
//
// Handled inline rather than with the `electron-squirrel-startup` package:
// this app ships with zero runtime dependencies (package.json "dependencies"
// is empty and the asar carries none), the package is the same thirty lines,
// and doing it here lets the decisions be unit-tested, the shortcut locations
// be stated explicitly, and `--squirrel-firstrun` get its notice.

const squirrelPlan: SquirrelStartupPlan | null = (() => {
  if (process.platform !== "win32") return null;
  const event = squirrelEventFromArgv(process.argv);
  return event ? squirrelStartupPlan(event, path.basename(process.execPath)) : null;
})();

/** True for a launch that exists only to run a Squirrel hook and quit. */
const isSquirrelHookRun =
  squirrelPlan !== null &&
  (squirrelPlan.kind === "runUpdateExeThenQuit" || squirrelPlan.kind === "quitImmediately");

/** True on the first launch Squirrel makes right after installing. */
const isSquirrelFirstRun = squirrelPlan?.kind === "startAsFirstRun";

function runSquirrelHookThenQuit(plan: SquirrelStartupPlan): void {
  if (plan.kind !== "runUpdateExeThenQuit") {
    app.quit();
    return;
  }
  let finished = false;
  const quitOnce = () => {
    if (finished) return;
    finished = true;
    app.quit();
  };
  // Squirrel moves on after 15 seconds whether or not the hook exited; a hung
  // or missing Update.exe must not keep this process alive past that.
  setTimeout(quitOnce, SQUIRREL_HOOK_TIMEOUT_MS);
  try {
    const updateExe = spawn(squirrelUpdateExePath(process.execPath), plan.updateExeArguments, {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    // Waiting for it to finish (rather than quitting straight away) means the
    // shortcuts exist before Squirrel goes on to launch the installed app.
    updateExe.once("close", quitOnce);
    updateExe.once("error", (error) => {
      console.error(`Squirrel hook could not run Update.exe: ${error.message}`);
      quitOnce();
    });
  } catch (error) {
    console.error(`Squirrel hook could not run Update.exe: ${error instanceof Error ? error.message : String(error)}`);
    quitOnce();
  }
}

if (squirrelPlan && isSquirrelHookRun) runSquirrelHookThenQuit(squirrelPlan);

let chatWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let overlayWindows: BrowserWindow[] = [];

const settings = new SettingsStore();
const publikSetup = new PublikSetup(settings);
let firstRunWindow: BrowserWindow | null = null;
/** Mirrors the companion's probe, so settings can show the option honestly. */
let codexAvailableCached = false;
const account = new AccountSession(settings);
let companion: CompanionManager;
let maintain: MaintainController;
let cursorBuddyInterval: ReturnType<typeof setInterval> | null = null;

/** A guide link that arrived before the panel was ready to receive it. */
let pendingGuideDeepLink: GuideDeepLink | null = null;

/** True once Sign in with publik has resolved. Before that, no window opens. */
let gatePassed = false;
/** Links that arrived while the gate was up. They are delivered after it. */
const deepLinksHeldByTheGate: string[] = [];

// MARK: - Deep links

/**
 * Windows delivers a custom-scheme link by launching the app again with the URL
 * in argv, so a single-instance lock is what turns that second launch into a
 * message to the running app rather than a second Iris.
 */
const gotSingleInstanceLock = isSquirrelHookRun ? false : app.requestSingleInstanceLock();
if (isSquirrelHookRun) {
  // Quits on its own once Update.exe is done (see runSquirrelHookThenQuit).
} else if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const intent = relaunchIntentFromArgv(argv);
    if (intent.kind === "deepLinks") {
      // While the gate is up, a link waits. No window opens before sign-in.
      // The gate box comes to the front again, so the browser's "Open Iris"
      // gets a visible answer, and the app the link names is kept for the
      // pay box's "Install the app without Iris" (blind test r2).
      if (!gatePassed) {
        deepLinksHeldByTheGate.push(...intent.urls);
        rememberTheAppOfHeldLinks(intent.urls);
        raiseTheGate();
        return;
      }
      // Unchanged: a link is delivered, then the existing window is raised.
      for (const url of intent.urls) receiveDeepLink(url);
      focusExistingWindow();
      return;
    }
    // While the gate is up, the sign-in box is the only window. A second
    // launch opens nothing more.
    if (!gatePassed) return;
    // Anything else is a person opening Iris again — the Desktop or Start
    // Menu shortcut — while it already runs in the tray. Show them the chat.
    showChatWindow();
  });
  // macOS/Linux dev convenience; on Windows the argv path above is the real one.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (!gatePassed) {
      deepLinksHeldByTheGate.push(url);
      rememberTheAppOfHeldLinks([url]);
      raiseTheGate();
      return;
    }
    receiveDeepLink(url);
  });
}

/** The app of the last guide link among `urls`, for the gate's "Install the app without Iris". */
function rememberTheAppOfHeldLinks(urls: readonly string[]): void {
  for (const url of urls) {
    const result = parseIrisDeepLink(url);
    if (result.ok && result.link.kind === "guide") setAppWaitingForTheGate(result.link.guide.slug);
  }
}

function registerIrisScheme(): void {
  // Windows only. The dev machine is a Mac whose real iris:// handler is the
  // Swift /Applications/Iris.app, and setAsDefaultProtocolClient sets a *user
  // default handler override* that outranks that app — so running this Electron
  // build on the Mac (as CI-mirrored dev testing does) silently steals iris://,
  // and the website's "Open in Iris" then launches this shell instead of Iris.
  // On Windows this build IS the handler; there it must register. The open-url
  // handler above stays for the case where macOS still hands us a link.
  if (process.platform !== "win32") return;
  if (process.defaultApp && process.argv.length >= 2) {
    // In development the executable is Electron itself, so the registration has
    // to name the script too or Windows launches a bare Electron.
    app.setAsDefaultProtocolClient(IRIS_URL_SCHEME, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient(IRIS_URL_SCHEME);
  }
}

function receiveDeepLinksFromArgv(argv: string[]): void {
  for (const argument of argv) {
    if (argument.startsWith(`${IRIS_URL_SCHEME}://`)) receiveDeepLink(argument);
  }
}

function receiveDeepLink(url: string): void {
  const result = parseIrisDeepLink(url);
  if (!result.ok) {
    broadcast("iris-deep-link-rejected", result.rejection);
    return;
  }

  if (result.link.kind === "guide") {
    pendingGuideDeepLink = result.link.guide;
    openGuideWindow();
    broadcast("iris-guide-opened", result.link.guide);
    return;
  }

  account
    .completeSignIn(result.link.authCallback)
    .then(() => {
      broadcast("iris-account-changed", { signedIn: true });
    })
    .catch((error: unknown) => {
      broadcast("iris-account-error", error instanceof Error ? error.message : String(error));
    });
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

// MARK: - publik API balance

/** What the balance lines show right now, or null when publik API is not the
 *  provider answering (own Anthropic key, codex): nothing new then. */
function currentPublikBalanceView(): PublikBalanceView | null {
  return publikSetup.balanceView(companion.answersWithPublikApi());
}

/** Pushes the balance view to the tray and to every open window. */
function publishPublikBalance(): void {
  const view = currentPublikBalanceView();
  setTrayPublikBalance(view);
  broadcast("publik:balanceChanged", view);
}

/** Reads the balance again — at launch and when a window opens — but only
 *  while publik API answers, then publishes whatever is now true. */
async function refreshPublikBalanceIfAnswering(): Promise<PublikBalanceView | null> {
  if (companion.answersWithPublikApi()) await publikSetup.refreshBalance();
  publishPublikBalance();
  return currentPublikBalanceView();
}

function focusExistingWindow(): void {
  const window = chatWindow ?? BrowserWindow.getAllWindows().find((each) => !each.isDestroyed());
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * The one way Iris's chat is brought up — from the tray, from a second launch
 * (the Desktop or Start Menu shortcut), and from the first-run notice. Creates
 * it when it was closed, restores it when it was minimized, and brings it to
 * the front either way. The old second-launch path fell back to "any window",
 * which after the chat was closed meant a transparent click-through overlay:
 * the launch appeared to do nothing.
 */
function showChatWindow(): void {
  if (chatWindow && !chatWindow.isDestroyed()) {
    if (chatWindow.isMinimized()) chatWindow.restore();
    chatWindow.show();
    chatWindow.focus();
    return;
  }
  chatWindow = createChatWindow();
  chatWindow.on("closed", () => {
    chatWindow = null;
  });
}

/** Opens Settings, or brings the open one to the front. */
function showSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  settingsWindow = createSettingsWindow();
  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

/**
 * Shown once, on the launch Squirrel makes right after installing: where Iris
 * lives from now on. Iris is a tray app, and on Windows 11 a new tray icon is
 * tucked behind the ^ arrow, so without this the reader's only clue after
 * closing the chat was an icon they could not see.
 */
function showInstalledNotice(): void {
  if (!Notification.isSupported()) return;
  const notice = new Notification({
    title: "Iris is installed",
    body: "Open Iris any time from its icon on your desktop or in the Start menu. While it runs, it also sits in the system tray, near the clock.",
  });
  notice.on("click", () => showChatWindow());
  notice.show();
}

// MARK: - Cursor buddy

function startCursorBuddy(): void {
  if (cursorBuddyInterval) return;
  cursorBuddyInterval = setInterval(() => {
    if (overlayWindows.length === 0) return;
    const point = screen.getCursorScreenPoint();
    // Route the buddy to the overlay for the display that contains the cursor and
    // hide it on every other one. Coordinates are translated into that display's
    // local space, exactly as POINT tags are.
    const targetDisplay = screen.getDisplayNearestPoint(point);
    const displays = screen.getAllDisplays();
    const targetIndex = displays.findIndex((display) => display.id === targetDisplay.id);
    for (let index = 0; index < overlayWindows.length; index++) {
      const window = overlayWindows[index];
      if (!window || window.isDestroyed()) continue;
      if (index === targetIndex) {
        window.webContents.send(
          "overlay:cursor-buddy",
          point.x - targetDisplay.bounds.x,
          point.y - targetDisplay.bounds.y
        );
      } else {
        window.webContents.send("overlay:cursor-buddy-visible", false);
      }
    }
  }, 16);
}

function stopCursorBuddy(): void {
  if (cursorBuddyInterval) {
    clearInterval(cursorBuddyInterval);
    cursorBuddyInterval = null;
  }
  for (const window of overlayWindows) {
    if (window && !window.isDestroyed()) {
      window.webContents.send("overlay:cursor-buddy-visible", false);
    }
  }
}

// MARK: - Windows

const preloadPath = () => path.join(__dirname, "..", "preload", "index.js");
const rendererPath = (...segments: string[]) =>
  path.join(__dirname, "..", "..", "src", "renderer", ...segments);

/**
 * One transparent click-through overlay per display. The array index matches
 * `screen.getAllDisplays()`, which is also the order `ScreenCapture` uses, so a
 * POINT tag's `screen` field indexes into this array directly.
 */
function createOverlayWindows(): BrowserWindow[] {
  return screen.getAllDisplays().map((display, index) => createOverlayWindow(display, index));
}

function createOverlayWindow(display: Electron.Display, displayIndex: number): BrowserWindow {
  const { x, y, width, height } = display.bounds;

  const window = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  window.setIgnoreMouseEvents(true, { forward: true });
  window.setAlwaysOnTop(true, "screen-saver");
  void window.loadFile(rendererPath("overlay", "index.html"));

  // Windows sometimes drops always-on-top at show time, and `ready-to-show` does
  // not always fire for transparent windows — hence both paths.
  window.once("ready-to-show", () => {
    window.showInactive();
    window.setAlwaysOnTop(true, "screen-saver");
  });
  window.webContents.once("did-finish-load", () => {
    if (!window.isVisible()) {
      window.showInactive();
      window.setAlwaysOnTop(true, "screen-saver");
    }
  });
  window.webContents.on("console-message", (_event, level, message, line) => {
    console.log(`[overlay${displayIndex}:${level}] ${message} (line ${line})`);
  });

  return window;
}

function createChatWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 420,
    height: 550,
    resizable: true,
    show: false,
    frame: false,
    alwaysOnTop: settings.get("alwaysOnTop"),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  void window.loadFile(rendererPath("chat", "index.html"));
  window.once("ready-to-show", () => {
    window.show();
    if (settings.get("alwaysOnTop")) {
      // More reliable after show than as a constructor option, and Windows can
      // still reset it a moment later.
      window.setAlwaysOnTop(true, "screen-saver");
      setTimeout(() => {
        if (!window.isDestroyed()) window.setAlwaysOnTop(true, "screen-saver");
      }, 500);
    }
  });
  return window;
}

let guideWindow: BrowserWindow | null = null;

function openGuideWindow(): BrowserWindow {
  if (guideWindow && !guideWindow.isDestroyed()) {
    guideWindow.show();
    guideWindow.focus();
    return guideWindow;
  }

  guideWindow = new BrowserWindow({
    width: 420,
    height: 620,
    resizable: true,
    show: false,
    frame: false,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void guideWindow.loadFile(rendererPath("guide", "index.html"));
  guideWindow.once("ready-to-show", () => guideWindow?.show());
  guideWindow.on("closed", () => {
    guideWindow = null;
  });
  return guideWindow;
}

function createSettingsWindow(): BrowserWindow {
  const window = new BrowserWindow({
    // Resizable, with a minimum the page's layout is checked at — see
    // services/window-geometry.ts for the report that changed this.
    ...SETTINGS_WINDOW_GEOMETRY,
    show: false,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // No File/Edit/View menu bar: Electron's default one has nothing for a
  // settings form, and its View > Zoom is one way the page ends up wider than
  // the window. Typing, copy and paste in the fields do not need it.
  window.removeMenu();
  void window.loadFile(rendererPath("settings", "index.html"));
  window.once("ready-to-show", () => window.show());
  return window;
}

/**
 * The first-run window. Windows had no onboarding at all before this: a new
 * user met an empty chat box and a setup panel that only appeared once they had
 * already typed something and been refused.
 *
 * It is only ever opened when Iris genuinely cannot reach a model, so an
 * install that already has a key (or a reinstall over one) never sees it.
 */
function createFirstRunWindow(): BrowserWindow {
  const window = new BrowserWindow({
    ...FIRST_RUN_WINDOW_GEOMETRY,
    show: false,
    title: "Welcome to Iris",
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.removeMenu();
  void window.loadFile(rendererPath("first-run", "index.html"));
  window.once("ready-to-show", () => window.show());
  return window;
}

/**
 * Shows onboarding when, and only when, there is no way to reach a model. The
 * guided-install product works without one, so this must not become a gate in
 * front of the whole app.
 */
function openFirstRunWindowIfNeeded(): void {
  if (settings.get("hasCompletedFirstRun")) return;
  if (settings.isConfigured()) {
    settings.set("hasCompletedFirstRun", true);
    return;
  }
  if (firstRunWindow && !firstRunWindow.isDestroyed()) {
    firstRunWindow.focus();
    return;
  }
  firstRunWindow = createFirstRunWindow();
  firstRunWindow.on("closed", () => {
    firstRunWindow = null;
  });
}

// MARK: - The guide panel's native commands

async function checkToolVersion(tool: string): Promise<{
  tool: string;
  available: boolean;
  version: string;
}> {
  const spec = toolSpecFor(tool);
  if (!spec) throw new Error(`tool '${tool}' is not allowlisted`);
  const [executable, args] = spec;

  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { windowsHide: true, timeout: 10_000, shell: false },
      (error, stdout, stderr) => {
        const version = boundedCommandOutput(String(stdout), String(stderr));
        if (error && !version) {
          resolve({ tool, available: false, version: "" });
          return;
        }
        resolve({ tool, available: !error, version });
      }
    );
  });
}

/** Floats the guide panel to a screen corner. Shared by the `glide_iris` command
 *  and the autopilot's "float to a gate". */
function glideGuidePanel(anchor: string): void {
  if (!guideWindow || guideWindow.isDestroyed()) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const [windowWidth, windowHeight] = guideWindow.getSize();
  const margin = 24;
  const isRight = anchor.includes("right");
  const isBottom = anchor.includes("bottom");
  guideWindow.setPosition(
    isRight
      ? display.bounds.x + display.bounds.width - windowWidth - margin
      : display.bounds.x + margin,
    isBottom
      ? display.bounds.y + display.bounds.height - windowHeight - margin
      : display.bounds.y + margin,
    true
  );
}

/** Opens a link only if the external-link allowlist permits it, swallowing a
 *  refusal so a side effect (opening a sign-in page, opening the finished app)
 *  never throws out of the autopilot. */
function openExternalSafely(url: string): void {
  const classification = classifyExternalLink(url);
  if (classification.allowed) void shell.openExternal(classification.url);
}

let autopilotWindow: BrowserWindow | null = null;
let autopilot: AutopilotController | null = null;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const EYE_SIZE = 108;
const TERMINAL_WIDTH = 600;
const TERMINAL_HEIGHT = 460;

/** The eye's resting spot: the top-left corner of the current display. */
function autopilotEyeRect(): Rect {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const margin = 28;
  return { x: display.workArea.x + margin, y: display.workArea.y + margin, width: EYE_SIZE, height: EYE_SIZE };
}

/** The terminal's spot: centred on the current display. */
function autopilotTerminalRect(): Rect {
  const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  return {
    x: Math.round(x + (width - TERMINAL_WIDTH) / 2),
    y: Math.round(y + (height - TERMINAL_HEIGHT) / 2),
    width: TERMINAL_WIDTH,
    height: TERMINAL_HEIGHT,
  };
}

/** Animates a window's bounds to `to` with an ease-out, then runs `done`, so the
 *  window grows or shrinks in step with the renderer's eye<->terminal crossfade. */
function animateWindowBounds(window: BrowserWindow, to: Rect, durationMs: number, done?: () => void): void {
  const from = window.getBounds();
  const frames = Math.max(1, Math.round(durationMs / 16));
  let frame = 0;
  const timer = setInterval(() => {
    if (window.isDestroyed()) {
      clearInterval(timer);
      return;
    }
    frame += 1;
    const progress = Math.min(1, frame / frames);
    const eased = 1 - Math.pow(1 - progress, 3);
    window.setBounds({
      x: Math.round(from.x + (to.x - from.x) * eased),
      y: Math.round(from.y + (to.y - from.y) * eased),
      width: Math.round(from.width + (to.width - from.width) * eased),
      height: Math.round(from.height + (to.height - from.height) * eased),
    });
    if (progress >= 1) {
      clearInterval(timer);
      done?.();
    }
  }, 16);
}

/** Opens the autopilot as the Iris eye in the top-left, then glides it to centre
 *  and morphs it into the terminal (the renderer crossfades in step). Shown on
 *  `did-finish-load`, which — unlike `ready-to-show` — fires reliably for a
 *  transparent frameless window; the old code relied on `ready-to-show` and so
 *  the window opened but stayed invisible. */
function openAutopilotWindow(slug: string): BrowserWindow {
  if (autopilotWindow && !autopilotWindow.isDestroyed()) {
    autopilotWindow.show();
    autopilotWindow.focus();
    return autopilotWindow;
  }
  autopilotWindow = new BrowserWindow({
    ...autopilotEyeRect(),
    frame: false,
    transparent: true,
    resizable: false,
    show: false,
    hasShadow: false,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    webPreferences: { preload: preloadPath(), contextIsolation: true, nodeIntegration: false },
  });
  const win = autopilotWindow;
  // A run is now active, so the tray offers 'Stop the install' for its duration.
  setTrayInstallActive(true);
  void win.loadFile(rendererPath("autopilot", "index.html"), { query: { slug } });
  win.webContents.once("did-finish-load", () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
    // Let the eye sit a beat in the corner, then fly to centre and become the
    // terminal — the renderer crossfades on the same "morph" signal.
    setTimeout(() => {
      if (win.isDestroyed()) return;
      win.webContents.send("autopilot:morph", "terminal");
      animateWindowBounds(win, autopilotTerminalRect(), 520);
    }, 650);
  });
  win.on("closed", () => {
    autopilotWindow = null;
    autopilot?.dispose();
    // The run is over; drop the tray's 'Stop the install' item and any stale
    // "your turn" state.
    setTrayInstallActive(false);
    clearTrayYourTurn();
  });
  return win;
}

/** Morphs the terminal back into the eye, glides it to the top-left, then closes —
 *  the "turn back into the eye" finish. Called by the renderer once it is done. */
function collapseAutopilotWindow(): void {
  const win = autopilotWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send("autopilot:morph", "eye");
  animateWindowBounds(win, autopilotEyeRect(), 460, () => {
    setTimeout(() => {
      if (!win.isDestroyed()) win.close();
    }, 550);
  });
}

// MARK: - Maintain mode's ask card
//
// The one piece of UI maintain mode has: a small always-on-top card, bottom-
// right of the display the cursor is on — the notification corner, distinct
// from the autopilot's top-left eye so an install and an ask can never
// contend for the same spot. It appears the moment the coordinator has
// something to show (a pending ask, or a fix-status line after one was
// answered) and disappears the moment it does not — mirrored from Swift's
// `MaintainAskCard`, whose body "renders nothing when there is nothing to
// ask... which is almost always, by design." Unlike the overlay windows, this
// one is NOT click-through: the three answer buttons need real clicks, so it
// stays a small ordinary (if frameless, transparent, and non-activating on
// first appearance) window rather than joining `overlayWindows`.

let maintainWindow: BrowserWindow | null = null;
let maintainWindowReady = false;
let pendingMaintainSnapshot: MaintainIncidentSnapshot | null = null;

const MAINTAIN_CARD_WIDTH = 340;
/** Just tall enough for nothing — the window still exists at this height for
 *  an instant between `showInactive()` and the renderer's first real
 *  `maintain:resize` call, which happens within one animation frame of the
 *  card's content actually painting. */
const MAINTAIN_CARD_COLLAPSED_HEIGHT = 40;
const MAINTAIN_CARD_MAX_HEIGHT = 440;

/** Bottom-right of whatever display the cursor is on, sized to `height` and
 *  clamped to a sane range — the renderer measures its own content and calls
 *  back through `maintain:resize` (mirrors Swift's `clickyResizePanelToContent`
 *  notification, posted from `MaintainAskCard`'s `onAppear`/`onDisappear`). */
function maintainCardRect(height: number): Rect {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const margin = 24;
  const clampedHeight = Math.max(MAINTAIN_CARD_COLLAPSED_HEIGHT, Math.min(MAINTAIN_CARD_MAX_HEIGHT, Math.round(height)));
  return {
    x: display.workArea.x + display.workArea.width - MAINTAIN_CARD_WIDTH - margin,
    y: display.workArea.y + display.workArea.height - clampedHeight - margin,
    width: MAINTAIN_CARD_WIDTH,
    height: clampedHeight,
  };
}

function createMaintainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    ...maintainCardRect(MAINTAIN_CARD_COLLAPSED_HEIGHT),
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.setAlwaysOnTop(true, "screen-saver");
  void window.loadFile(rendererPath("maintain", "index.html"));
  window.webContents.once("did-finish-load", () => {
    maintainWindowReady = true;
    if (pendingMaintainSnapshot) {
      window.webContents.send("maintain:snapshot", pendingMaintainSnapshot);
      pendingMaintainSnapshot = null;
    }
  });
  window.on("closed", () => {
    maintainWindow = null;
    maintainWindowReady = false;
  });
  return window;
}

function maintainWindowInstance(): BrowserWindow {
  if (maintainWindow && !maintainWindow.isDestroyed()) return maintainWindow;
  maintainWindow = createMaintainWindow();
  return maintainWindow;
}

/** True exactly when the coordinator has nothing to show — the same
 *  condition `incident-coordinator.ts`'s own `currentSnapshot()` collapses
 *  to `EMPTY_SNAPSHOT` on. */
function maintainSnapshotIsEmpty(snapshot: MaintainIncidentSnapshot): boolean {
  return snapshot.pendingAsk === null && snapshot.fixStatusLine === null && snapshot.fixGuidanceSteps.length === 0;
}

function showMaintainCard(snapshot: MaintainIncidentSnapshot): void {
  const window = maintainWindowInstance();
  const currentHeight = window.isVisible() ? window.getBounds().height : MAINTAIN_CARD_COLLAPSED_HEIGHT;
  window.setBounds(maintainCardRect(currentHeight));
  if (maintainWindowReady) {
    window.webContents.send("maintain:snapshot", snapshot);
  } else {
    pendingMaintainSnapshot = snapshot;
  }
  if (!window.isVisible()) {
    // Inactive, like the overlay windows: an ask card that steals focus the
    // instant it appears would yank the keyboard out from under whatever the
    // reader was doing when the app crashed.
    window.showInactive();
    window.setAlwaysOnTop(true, "screen-saver");
  }
}

function hideMaintainCard(): void {
  if (maintainWindow && !maintainWindow.isDestroyed() && maintainWindow.isVisible()) {
    maintainWindow.hide();
  }
}

/** The host `MaintainController` pushes every observable state change
 *  through — the main-process half of the push/pull pair
 *  `incident-coordinator.ts`'s header describes. */
function maintainHost(): MaintainHost {
  return {
    emitSnapshot: (snapshot) => {
      if (maintainSnapshotIsEmpty(snapshot)) {
        hideMaintainCard();
      } else {
        showMaintainCard(snapshot);
      }
    },
  };
}

/** The one autopilot controller, built lazily. Its host turns runner events into
 *  the app-only side effects: streaming to the terminal, opening links, floating
 *  to a gate, and opening the finished app. */
/** The network the guide resolver reaches publik through — Electron's global
 *  `fetch`, narrowed to the injectable `FetchLike` shape so the resolver stays a
 *  pure, unit-tested module. Only the guides route is fetched, and only from the
 *  allowlisted publik/localhost origins `guide-service` enforces. */
const guideFetchImplementation: FetchLike = (url, init) =>
  globalThis.fetch(url, init as RequestInit);

/** The primary recipe resolver: fetch the app's publik guide, derive a recipe
 *  from its Windows branch, and fall back to the built-in `recipes.ts` table only
 *  when the fetch fails. This is what makes every guide with a Windows branch
 *  auto-installable without a code change. */
function productionRecipeResolver(slug: string): Promise<InstallRecipe | undefined> {
  return guideBackedRecipeResolver({
    apiBase: settings.get("publikBaseUrl"),
    fetchImplementation: guideFetchImplementation,
    // Desktop/local-web install for this computer; a mobile guide's branch is a
    // later concern threaded from the deep link's `branch=windows:android`.
    target: { platform: "windows" },
  })(slug);
}

function autopilotController(): AutopilotController {
  if (autopilot) return autopilot;
  autopilot = new AutopilotController({
    // The one-time "Let Iris take control?" consent, remembered across installs
    // via the persisted `autopilotAutonomyGranted` setting (revocable from the
    // settings window). Once granted, the whole vetted install runs hands-off.
    ensureAutonomyGranted: async () => {
      // The headed GUI e2e drives the autopilot with no one to click a modal, so
      // it pre-grants via IRIS_E2E (the same flag that unlocks the e2e-only guide
      // hook). The real granted/declined logic is unit-tested in
      // autopilot-controller.test.ts; a modal cannot be exercised headlessly.
      if (process.env.IRIS_E2E === "1") return true;
      if (settings.get("autopilotAutonomyGranted")) return true;
      const options = {
        type: "question" as const,
        buttons: ["Let Iris take control", "Not now"],
        defaultId: 0,
        cancelId: 1,
        message: "Let Iris take control of your PC?",
        detail:
          "Iris will run this install itself — installing the tools it needs, building the app, and setting it up — without asking you to approve each step. It never runs anything that would erase your disk, and you can turn this off anytime in Iris's settings.",
      };
      const parent = autopilotWindow && !autopilotWindow.isDestroyed() ? autopilotWindow : null;
      const result = parent
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
      const granted = result.response === 0;
      if (granted) settings.set("autopilotAutonomyGranted", true);
      return granted;
    },
    emitEvent: (event) => {
      broadcast("autopilot:event", event);
      // Drive the tray's "your turn" state (tooltip, menu item, toast) off the
      // same event stream — it raises when the run stops for the reader and
      // clears when it moves again. See `services/autopilot/your-turn.ts`.
      observeAutopilotEventForTray(event);
    },
    openExternal: (url) => openExternalSafely(url),
    floatToGate: (instruction, href) => {
      // Bring the terminal to the reader and open the page a sign-in step points
      // at; the renderer shows the instruction next to the eye. A model-located
      // glow at the exact field is a later refinement.
      const surface =
        autopilotWindow && !autopilotWindow.isDestroyed()
          ? autopilotWindow
          : guideWindow && !guideWindow.isDestroyed()
            ? guideWindow
            : null;
      if (surface) {
        surface.show();
        surface.focus();
      }
      if (href) openExternalSafely(href);
      broadcast("autopilot:gate", { instruction, href });
      // Then float the eye to the actual control the reader must use. A sign-in
      // page needs a moment to render before it can be found; a permission
      // prompt is already up. Best-effort — pointAtGate swallows its own errors.
      const pointingTarget = href ? `sign in on the page that just opened — ${instruction}` : instruction;
      const settleDelayMs = href ? 2500 : 800;
      setTimeout(() => void companion.pointAtGate(pointingTarget), settleDelayMs);
    },
    onFinished: (finishedInstall: FinishedInstall) => {
      // The one moment provenance is knowable for certain — a guide-source
      // clone maintain mode may later patch, versus a signed download it never
      // may. Recorded before anything opens, mirroring macOS's
      // `onGuideCompleted` → `recordInstallProvenance` ordering.
      maintain.recordInstallProvenance(finishedInstall);
      // Once it's done, the app just opens. A local_web app opens its URL; a
      // desktop app is left for the reader/inventory to launch (opening an
      // arbitrary exe path is deliberately not an autopilot side effect).
      const output = finishedInstall.output;
      if (output.type === "local_web") openExternalSafely(output.url);
      broadcast("autopilot:finished", output);
    },
    onAborted: () => {
      // The reader hit 'Stop': fold the terminal away so they are never left
      // with a window they can't get out of (macOS `onAutopilotDidStop`). The
      // window's own 'closed' handler clears the tray's run state.
      if (autopilotWindow && !autopilotWindow.isDestroyed()) autopilotWindow.close();
    },
  },
  // Keep the default shell factory (PowerShell on Windows), and inject the
  // guide-backed resolver as the primary path so `canInstall`/`start` answer
  // from the fetched guide, with the built-in table as the offline fallback.
  undefined,
  productionRecipeResolver,
  // The self-repair ladder, powered by the reader's own model key.
  buildFixLadderForRecipe,
  // The setup-recovery detour's real seams: a tool probe that re-reads the PATH
  // from the registry (so a tool the detour just installed is seen) and the wall
  // clock. Wiring them is what turns the detour on in production; the unit suite
  // leaves them out and injects fakes.
  { probe: new RegistryRefreshingToolProbe(), clock: new RealDetourClock() },
  // The watch executor for `verify`/watched steps. Its toolVersion rung — the
  // cheapest and most heavily-authored watch signal (every guide's `install-rust`
  // watches for `cargo`, every tools check for git/node) — is wired to the same
  // execFile-based `checkToolVersion` the `check_tool_version` IPC already uses,
  // so it can actually verify in production instead of the "not wired" default
  // that answers false forever. The visual capture/evaluation seams stay unwired
  // here (they need the screenshot pipeline + a model transport); side-signal
  // watching is fully live. Wrapped so a non-allowlisted tool — which
  // `checkToolVersion` throws on, though the executor already refuses one before
  // asking — can never escape as a rejection, only a quiet "not installed".
  () =>
    defaultWatchExecutor({
      isToolInstalled: async (tool: string) => {
        try {
          return (await checkToolVersion(tool)).available;
        } catch {
          return false;
        }
      },
    }));
  return autopilot;
}

/** Builds the self-repair ladder for one install. The proposer runs on the
 *  reader's OWN model key (the same BYO Anthropic/OpenAI seam maintain mode
 *  uses, never a publik host) via `firstAvailableMaintainProvider`; when no key
 *  is configured the proposer is undefined and the ladder degrades to "surface
 *  the failure at once with a clear reason" rather than hanging. Autonomy is
 *  granted here because an autopilot run is only ever constructed after the
 *  reader consented (see `start`). The funding is left at its default — the
 *  reader's own credential, the only funding a Windows fix ladder ever runs on
 *  (there is no funded proxy route for it) — so the per-install spend caps,
 *  which exist to bound publik's spend, never stop the ladder for money the
 *  reader alone is paying. */
function buildFixLadderForRecipe(recipe: InstallRecipe): FixLadder {
  const provider = firstAvailableMaintainProvider({
    readAnthropicApiKey: () => settings.getAnthropicApiKey(),
    readOpenAiApiKey: () => settings.getOpenAiApiKey(),
  });
  const proposer = provider ? new ModelFixProposer(provider) : undefined;
  return new FixLadder(
    proposer,
    recipe,
    hostsReachedByRecipe(recipe),
    {
      shellPath: process.platform === "win32" ? "powershell.exe" : process.env.SHELL ?? "/bin/zsh",
      operatingSystemVersion: `${os.type()} ${os.release()}`,
      architecture: os.arch(),
      knownToolVersions: [],
    },
    process.platform,
    true,
    confirmFixCommandWithReader,
  );
}

/** Asks the reader to approve one model-proposed repair the risk gate could not
 *  read from its text — an opaque `$(...)`/backtick shape, which trips a confirm
 *  tap at `model_proposed_fix` provenance even under the autonomy grant (opacity
 *  is judged before the grant short-circuits; see `risk.ts`). Without this
 *  wired, `FixLadder`'s `confirmFix` defaults to "always refuse", so a benign,
 *  mechanically-correct opaque fix could never run and the ladder would burn
 *  rungs declining fixes nobody was asked about. This is a real blocking prompt,
 *  the analog of macOS `askTheReaderToConfirm(isFromAFix: true)` — the same
 *  modal shape `ensureAutonomyGranted` uses above. */
async function confirmFixCommandWithReader(command: string, reason: string): Promise<boolean> {
  // The headless e2e has no one to answer a modal; decline rather than hang.
  // Declining is the safe direction — it just means an opaque fix is not run.
  if (process.env.IRIS_E2E === "1") return false;
  const options = {
    type: "question" as const,
    buttons: ["Run this repair", "Skip it"],
    defaultId: 1,
    cancelId: 1,
    message: "Iris found a repair it couldn't fully read. Run it?",
    detail: `${reason}\n\nThe repair Iris wants to run:\n${command}`,
  };
  const parent = autopilotWindow && !autopilotWindow.isDestroyed() ? autopilotWindow : null;
  const result = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return result.response === 0;
}

function handleGuideCommand(command: string, args: Record<string, unknown>): unknown {
  switch (command) {
    case "take_pending_guide": {
      // Taken, not read: a pending link is delivered exactly once, so reopening
      // the panel later does not silently reset the reader's place.
      const guide = pendingGuideDeepLink;
      pendingGuideDeepLink = null;
      return guide;
    }

    case "check_tool_version":
      return checkToolVersion(String(args.tool ?? ""));

    case "open_external": {
      const classification = classifyExternalLink(args.url);
      if (!classification.allowed) {
        // Refuse loudly. The panel turns this into a disabled control naming the
        // host rather than a button that appears to do nothing.
        throw new Error(refusalMessage(classification) ?? "Iris blocked that link.");
      }
      return shell.openExternal(classification.url);
    }

    case "quit_iris":
      app.quit();
      return null;

    case "hide_iris":
      guideWindow?.hide();
      return null;

    case "resize_iris": {
      const presetSizes: Record<string, { width: number; height: number }> = {
        collapsed: { width: 420, height: 220 },
        menu: { width: 420, height: 520 },
        guide: { width: 420, height: 620 },
      };
      const size = presetSizes[String(args.preset ?? "guide")] ?? presetSizes.guide;
      if (guideWindow && !guideWindow.isDestroyed()) {
        guideWindow.setSize(size.width, size.height, true);
      }
      return null;
    }

    case "glide_iris": {
      glideGuidePanel(String(args.anchor ?? "bottom-right"));
      return null;
    }

    // ── Autopilot (guided install) ──────────────────────────────────────────
    // The panel drives an install through these; the runner streams its progress
    // back on the `autopilot:event` channel (see `autopilotController`).
    case "autopilot_open":
      // Opens the animated terminal window, which then calls `autopilot_start`.
      openAutopilotWindow(String(args.slug ?? ""));
      return null;

    case "autopilot_collapse":
      // The renderer finished; morph the terminal back into the eye and close.
      collapseAutopilotWindow();
      return null;

    case "autopilot_can_install":
      return autopilotController().canInstall(String(args.slug ?? ""));

    case "autopilot_start":
      return autopilotController().start(String(args.slug ?? ""));

    case "autopilot_confirm":
      return autopilotController().confirm(Boolean(args.approved));

    case "autopilot_reader_done":
      return autopilotController().readerFinished();

    case "autopilot_retry":
      // The reader chose "Try again" on a surfaced (self-repair-exhausted) step.
      return autopilotController().retry();

    case "autopilot_continue_past":
      // The reader chose "Continue past it" on a surfaced step.
      return autopilotController().continuePast();

    case "autopilot_abort":
      // The red 'Stop': kill the running step's process tree and end the run.
      // The host's `onAborted` folds the window away.
      return autopilotController().abort();

    case "foreground_app_identity":
      // Windows has no cross-process foreground-app API without a native module.
      // Returning null keeps the guide panel's watch strip honest instead of
      // inventing an answer; `app.js` already renders that case.
      return null;

    case "e2e_open_settings": {
      // TEST-ONLY, gated behind `IRIS_E2E=1`, so it never affects shipped
      // behaviour: outside the e2e suite this command does not exist and falls
      // through to the same "unknown command" error as any other. The headed
      // GUI e2e suite (`tests/gui-e2e/`) needs to open the Settings window from
      // CDP — a native tray click is not reachable over the DevTools protocol —
      // and there is otherwise no renderer-facing way in. See
      // `tests/gui-e2e/README.md`.
      if (process.env.IRIS_E2E !== "1") {
        throw new Error(`unknown Iris command '${command}'`);
      }
      showSettingsWindow();
      return null;
    }

    default:
      throw new Error(`unknown Iris command '${command}'`);
  }
}

// MARK: - IPC

function setupIPC(): void {
  ipcMain.handle("chat:query", async (_event, text: string) => companion.processQuery(text));

  // Read by the chat window right after `chat:query` rejects: the clean
  // sentence, and the one "Add credit" link when the failure was a 402. An
  // invoke rejection carries only a (prefixed) message, so the link has to
  // come back this way.
  ipcMain.handle("chat:lastFailure", () => companion.lastChatFailure());

  ipcMain.handle("settings:getAll", () => ({
    ...settings.getAll(),
    // Never the key itself — only whether one is stored.
    hasAnthropicApiKey: Boolean(settings.getAnthropicApiKey()),
    // Same rule for the publik key. The renderer gets the card's rendered
    // state, never the credential behind it — CONTRACT section 1 is explicit
    // that a desktop app's key must not enter a renderer.
    hasPublikApiKey: publikSetup.hasKey(),
    publikCard: publikSetup.cardState(),
    publikBalance: currentPublikBalanceView(),
    buildCanProvisionAutomatically: buildCanProvisionAutomatically(),
    codexAvailable: codexAvailableCached,
    // Maintain mode's Tier C BYO fixer key — optional, and separate from the
    // companion-chat Anthropic key above. Same "whether, never what" rule.
    hasOpenAiApiKey: Boolean(settings.getOpenAiApiKey()),
    secretStorageAvailable: secretStorageIsAvailable(),
    signedIn: account.isSignedIn(),
    signedInEmail: account.signedInEmail(),
    supabaseConfigured: configuredSupabaseProject() !== null,
  }));

  ipcMain.handle("settings:set", (_event, key: string, value: unknown) => {
    if (key === "anthropicApiKey") {
      return settings.setAnthropicApiKey(String(value ?? ""));
    }
    if (key === "openaiApiKey") {
      return settings.setOpenAiApiKey(String(value ?? ""));
    }
    if (key === "publikApiKey") {
      const pasted = String(value ?? "").trim();
      // An empty value is Settings' Clear: the key goes, and the gate asks
      // again at the next start.
      const accepted = pasted ? publikSetup.acceptPastedKey(pasted) : publikSetup.forgetTheKey();
      publishPublikBalance();
      return accepted;
    }
    settings.set(key as never, value as never);
    if (key === "providerPreference") {
      // Choosing (or leaving) publik API is what shows or hides the balance.
      void refreshPublikBalanceIfAnswering();
    }
    if (key === "alwaysOnTop" && chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.setAlwaysOnTop(Boolean(value), "screen-saver");
    }
    if (key === "cursorBuddyEnabled") {
      if (value) startCursorBuddy();
      else stopCursorBuddy();
    }
    return true;
  });

  // MARK: publik API setup
  //
  // The gate made this computer's install at start-up. This adopts its key
  // for a person who chose "Use my own key" at the gate and now wants publik
  // API after all. The disclosure is shown by the renderer BEFORE this is
  // called (CONTRACT section 3.2 [S4]).
  ipcMain.handle("publik:provision", async () => {
    const outcome = await publikSetup.provision();
    if (outcome.kind === "provisioned") {
      settings.set("providerPreference", "publikApi");
      // /balance names the balance and the one Add credit link.
      void refreshPublikBalanceIfAnswering();
      return { ok: true as const, card: publikSetup.cardState() };
    }
    return {
      ok: false as const,
      reason: outcome.kind,
      message:
        outcome.kind === "refused"
          ? outcome.message
          : "Iris couldn't reach publik API. Check your connection, or paste a key from your dashboard.",
    };
  });

  // Section 12 (4): the balance is not spendable until the card has been seen.
  ipcMain.handle("publik:cardShown", () => {
    publikSetup.markCardShown();
    return true;
  });

  ipcMain.handle("publik:card", () => publikSetup.cardState());

  // The balance lines. `publik:balance` answers from what is already known;
  // `publik:refreshBalance` reads `GET /balance` first, and is what a window
  // calls when it opens. Both are null while publik API is not answering.
  ipcMain.handle("publik:balance", () => currentPublikBalanceView());
  ipcMain.handle("publik:refreshBalance", () => refreshPublikBalanceIfAnswering());

  // Opens a console running `codex login`. Iris never sees the credential —
  // the CLI owns it, which is the point of this route.
  ipcMain.handle("codex:login", () => {
    openCodexLogin();
    return true;
  });

  // Re-probed after a login, so settings stops saying "not found" without a
  // restart.
  ipcMain.handle("codex:refresh", async () => {
    codexAvailableCached = await companion.refreshCodexAvailability();
    publishPublikBalance();
    return codexAvailableCached;
  });

  ipcMain.handle("firstRun:complete", () => {
    settings.set("hasCompletedFirstRun", true);
    if (firstRunWindow && !firstRunWindow.isDestroyed()) firstRunWindow.close();
    return true;
  });

  ipcMain.handle("account:signIn", (_event, provider: string) =>
    account.beginSignIn(provider === "github" ? "github" : "google")
  );
  ipcMain.handle("account:signOut", () => {
    account.signOut();
    broadcast("iris-account-changed", { signedIn: false });
  });

  ipcMain.handle("guide:open", () => {
    openGuideWindow();
  });

  // The chat window's gear button: Settings in one click, instead of only
  // through the tray icon's right-click menu.
  ipcMain.handle("settings:open", () => {
    showSettingsWindow();
  });

  // The single entry point the transplanted guide panel uses.
  ipcMain.handle("iris:invoke", (_event, command: string, args: Record<string, unknown>) =>
    handleGuideCommand(command, args ?? {})
  );

  ipcMain.handle("shell:openExternal", (_event, url: string) => {
    const classification = classifyExternalLink(url);
    if (!classification.allowed) {
      throw new Error(refusalMessage(classification) ?? "Iris blocked that link.");
    }
    return shell.openExternal(classification.url);
  });

  ipcMain.handle("window:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.handle("window:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  // ── Maintain mode ────────────────────────────────────────────────────────
  // The five calls the ask card drives, plus the resize callback described in
  // `showMaintainCard`'s comment. `maintain:snapshot` (the push half) is sent
  // directly to `maintainWindow`, not broadcast to every window, since the
  // card is the only renderer that ever needs it.
  ipcMain.handle("maintain:getSnapshot", () => maintain.currentSnapshot());
  ipcMain.handle("maintain:answerAsk", (_event, answer: MaintainAskAnswer) => maintain.answerAsk(answer));
  ipcMain.handle("maintain:clearFixStatus", () => maintain.clearFixStatus());
  ipcMain.handle("maintain:mutedApps", () => maintain.mutedApps());
  ipcMain.handle("maintain:unmuteApp", (_event, appSlug: string) => maintain.unmuteApp(appSlug));
  ipcMain.handle("maintain:resize", (_event, height: number) => {
    if (maintainWindow && !maintainWindow.isDestroyed()) {
      maintainWindow.setBounds(maintainCardRect(height));
    }
  });
}

// MARK: - Bootstrap

/**
 * The gate's screens, drawn as Electron message boxes: the adapter from
 * publikhq.com/sdk/publik.ts.md. `signal` closes the box when the poll sees
 * the sign-in or the plan. The box then answers as if cancelled, and the gate
 * ignores that answer.
 */
const publikGateUI: GateUI = {
  show: async (gateScreen, signal) => {
    // Blind test r2: with no cancel button, the box's X answered as its first
    // button, so the X of "Choose how to pay for AI" opened Add credit. On the
    // pay screens "Not now" is the cancel button: the X and Escape close the
    // box ("later"). The sign-in screen keeps its one button.
    const { labels, cancelId, defaultId } = gateBox(gateScreen);
    const result = await dialog.showMessageBox({
      title: gateScreen.title,
      message: gateScreen.title,
      detail: [gateScreen.body, gateScreen.note].filter(Boolean).join("\n\n"),
      buttons: labels,
      noLink: true,
      signal,
      ...(cancelId !== undefined ? { cancelId, defaultId } : {}),
    });
    return gateActionForResponse(gateScreen, result.response);
  },
  openUrl: (url) => shell.openExternal(url),
};

if (gotSingleInstanceLock) {
  void app.whenReady().then(async () => {
    // Sign in with publik, before any window or tray. The gate resolves only
    // when this computer's install is claimed. With PUBLIK_SELF_TEST=1 it
    // prints the self-test line and exits here, so nothing may print to
    // stdout before it.
    // The scheme is registered BEFORE the gate (blind test r2): a fresh
    // install had no iris:// until the gate passed once, so the page's
    // "Already installed it — try again" reached nothing while the pay box
    // was open. A link now reaches this process and raises the gate box.
    registerIrisScheme();
    rememberTheAppOfHeldLinks(process.argv.filter((argument) => argument.startsWith(`${IRIS_URL_SCHEME}://`)));
    const gate = await ensureSignedIn(publikGateUI);
    gatePassed = true;

    // An upgrade from an Iris with the account link: its key is removed.
    deleteRetiredSecrets();

    if (gate.choice === "publik") {
      // Connect your plan: the install key is the publik API key, and the
      // gate showed the plan or the balance, so the first-run card counts as
      // shown. A stored provider preference is kept.
      const stored = publikSetup.connectThePlan(gate.key);
      if (stored && !settings.get("providerPreference")) settings.set("providerPreference", "publikApi");
    }
    // "Use my own key": nothing changes. The person's own Anthropic key or the
    // codex route works as before, and the first-run window asks for a key
    // when there is none. "Not now" and "Install the app without Iris" pass
    // with no choice: the same, and the gate asks again at the next start.

    overlayWindows = createOverlayWindows();
    companion = new CompanionManager(settings, account, overlayWindows, publikSetup);
    // Every change the balance lines could show — a reply's charge, a read of
    // /balance, a new key — reaches the tray and the open windows from here.
    publikSetup.onBalanceChanged(() => publishPublikBalance());
    maintain = new MaintainController(maintainHost());

    setupIPC();

    createTray({
      onChat: () => showChatWindow(),
      onGuide: () => openGuideWindow(),
      onSettings: () => showSettingsWindow(),
      onYourTurn: () => {
        // Land the reader on the install that is waiting for them.
        if (autopilotWindow && !autopilotWindow.isDestroyed()) {
          autopilotWindow.show();
          autopilotWindow.focus();
        }
      },
      onStopInstall: () => {
        // The tray's half of the escape hatch — same funnel as the window's red
        // 'Stop'. `onAborted` folds the window away.
        autopilotController().abort();
      },
      onAddCredit: (addCreditUrl) => openExternalSafely(addCreditUrl),
      onQuit: () => app.quit(),
    });

    // The balance is read from the gateway at launch rather than trusted from
    // settings.json: a top-up on the website, or another app on the same
    // account, may have moved it since Iris last looked.
    void refreshPublikBalanceIfAnswering();

    showChatWindow();

    // The first launch after installing: say where Iris lives from now on.
    if (isSquirrelFirstRun) showInstalledNotice();

    if (settings.get("cursorBuddyEnabled")) startCursorBuddy();

    // Iris knowing when it itself is out of date — see services/self-update-check.ts
    // for why this is a plain GitHub-releases poll rather than update.electronjs.org.
    startSelfUpdateWatch(settings, app.getVersion());

    // Usage counts come from the publik module: `ensureSignedIn` started them
    // above, with the install key, once the person was signed in.

    // Does the reader have a usable `codex`? Probed once, in the background,
    // so a missing CLI costs nothing and a present one is simply one more
    // option in settings.
    void companion.refreshCodexAvailability().then((available) => {
      codexAvailableCached = available;
      // Codex being usable can change which provider answers when none is
      // chosen, and with it whether the balance lines show.
      publishPublikBalance();
    });

    // Ask for credentials once, on the first launch that has none. Deliberately
    // after the tray and windows exist, so a user who closes it still lands in
    // a working app — the guides do not need a model.
    openFirstRunWindowIfNeeded();

    // Links that arrived while the gate was up, then the one that launched
    // the app, which is sitting in this process's own argv.
    for (const url of deepLinksHeldByTheGate.splice(0)) receiveDeepLink(url);
    receiveDeepLinksFromArgv(process.argv);

    // Test convenience: `IRIS_AUTOPILOT_DEMO=<slug>` opens the animated terminal
    // and starts installing that app straight away, so the whole autopilot can be
    // watched running an install end to end with no clicks.
    const demoSlug = process.env.IRIS_AUTOPILOT_DEMO;
    if (demoSlug && demoSlug.length > 0) {
      openAutopilotWindow(demoSlug);
    }

    // The always-on detection layer: the crash-artifact watch (event-driven,
    // free) and — on Windows — the 2s hang-probe tick over the frontmost
    // catalog app. Self-triggers a real ask when one of ours (publikclip,
    // today) crashes or hangs; see `maintain/controller.ts`'s `startDetection`.
    maintain.startDetection();

    // Same idiom, maintain mode's side: `IRIS_MAINTAIN_DEMO_CRASH=<slug>`
    // raises a synthetic ask a few seconds in, so the whole ladder — ask
    // card, pool round trip, fix status — is provable with no real crash.
    maintain.triggerDemoIncidentIfConfigured();

    console.log("Iris for Windows started — running in the system tray");
  });
}

// Tray app: closing every window must not quit.
app.on("window-all-closed", () => {
  // Deliberately empty.
});
