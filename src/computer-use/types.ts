// src/computer-use/types.ts

/** Context passed through all Provider methods */
export interface Ctx {
  sessionPath?: string;
  agentId?: string;
  model?: {
    provider: string;
    id: string;
    input: ('text' | 'image' | 'audio')[];
  };
  accessMode?: string; // 'operate' | 'read-only'
  providerId?: string;
  /** Pinned device for this agent/session; resolved by the host when set. */
  deviceId?: string;
}

export interface ProviderStatus {
  providerId: string;
  available: boolean;
  permissions: { name: string; granted: boolean }[];
  message?: string;
}

export interface AppInfo {
  appId: string;
  name: string;
  pid?: number;
  running?: boolean;
  windows: WindowInfo[];
}

export interface WindowInfo {
  windowId: string;
  title: string;
  bounds?: { x: number; y: number; width: number; height: number };
  isOnScreen?: boolean;
  onCurrentSpace?: boolean;
}

export interface ComputerUseCapabilities {
  platform: 'linux' | 'win32' | 'darwin' | 'sandbox';
  observationModes: ('vision-native' | 'accessibility-only')[];
  screenshot: boolean;
  accessibilityTree: boolean;
  elementActions: boolean | 'semantic' | 'focused' | 'pidScoped';
  elementDoubleClick: boolean;
  backgroundControl: 'none' | 'partial' | 'full';
  pointClick: 'unsupported' | 'requiresForeground' | 'allowed';
  drag: 'unsupported' | 'requiresForeground' | 'allowed';
  textInput: 'unsupported' | 'semantic' | 'foreground' | 'pidScoped';
  keyboardInput: 'unsupported' | 'foreground' | 'pidScoped';
  requiresForegroundForInput: boolean;
  nativeCursor: boolean;
  /** true = fully isolated (mock/sandbox), skips app approval check */
  isolated: boolean;
  /** Whether the provider supports focus_app (bring existing window to foreground). */
  supportsFocusApp: boolean;
  /** Whether the provider supports close_app (terminate app by name). */
  supportsCloseApp: boolean;
}

export interface AppState {
  mode: 'vision-native' | 'accessibility-only';
  screenshot?: {
    type: 'image';
    mimeType: string;
    data: string; // base64
  };
  display: {
    /** Origin of the display rectangle in screen coordinates. Omitted when
     *  the desktop starts at (0,0); a monitor left of / above the primary one
     *  makes it negative. */
    x?: number;
    y?: number;
    width: number;
    height: number;
    scaleFactor?: number;
    originalWidth?: number;
    originalHeight?: number;
  };
  elements: UIElement[];
  focusedElementId?: string;
  windowTitle?: string;
  /** Agent-visible note about the screen state (e.g. screen locked). */
  notice?: string;
  /** The provider hit its tree cap; the element list is incomplete. */
  truncated?: boolean;
}

/**
 * Stable identity evidence for an element beyond the DFS-derived
 * `win-{hwnd}:{gen}:{index}` id. All fields are optional; providers populate
 * what their accessibility tree exposes (agent-desktop style locator).
 */
export interface ElementLocator {
  /** UIA AutomationId / accessibility identifier, when the target exposes one. */
  automationId?: string;
  /** Native window/control handle (UIA NativeWindowHandle), when nonzero. */
  nativeId?: number;
  /** Control role, same vocabulary as UIElement.role. */
  role?: string;
  /** Accessible name (UIA Name), same as UIElement.label. */
  name?: string;
  /** Current value (e.g. edit/text content), when cheaply available. */
  value?: string;
  /** Child-index path from the window/root element, when known. */
  indexPath?: number[];
}

export interface UIElement {
  elementId: string;
  /**
   * Retained reference for this element within the current snapshot
   * (`@<snapshotId>:eN`). Additive: `elementId` stays the compatibility key and
   * a ref survives a tree refresh by rebinding through `locator`.
   */
  ref?: string;
  role: string; // button, textbox, menu, window, link, combobox, ...
  label?: string;
  value?: string;
  description?: string;
  bounds: { x: number; y: number; width: number; height: number };
  enabled: boolean;
  focused?: boolean;
  actions?: string[]; // AXPress, AXOpen, AXShowDefaultUI, ...
  /** Stable multi-evidence locator (AutomationId/native id/role/name/...). */
  locator?: ElementLocator;
  /** True for password/secret fields — value must never be included. */
  sensitive?: boolean;
  /** Toggle state when the provider exposes it (witness field). */
  checked?: boolean | 'mixed';
  /** Expand/collapse state when the provider exposes it (witness field). */
  expanded?: boolean;
  /** The control is scrolled out of view (UIA CurrentIsOffscreen). */
  offscreen?: boolean;
  /** Selection state when the provider exposes it (witness field). */
  selected?: boolean;
}

export type ActionType =
  | 'click_element'
  | 'double_click'
  | 'click_point'
  | 'type_text'
  | 'press_key'
  | 'scroll'
  | 'drag'
  | 'perform_secondary_action'
  | 'stop';

/**
 * Declared side effect of an action. Providers declare these before dispatch
 * and report the observed set on {@link ActionResult.effects}; the focus
 * fallback policy is driven by them instead of an action-type guess.
 */
export type ActionEffect =
  /** Read-only. */
  | 'observe'
  /** Background semantic write through the accessibility tree. */
  | 'semantic_write'
  /** Sets focus, raises a window, or activates an app. */
  | 'focus_steal'
  /** Moves the real pointer. */
  | 'cursor_move'
  | 'clipboard_write'
  /** Synthesizes keyboard/mouse input. */
  | 'physical_input';

export interface Action {
  type: ActionType;
  elementId?: string;
  /** Retained reference (`@<snapshotId>:eN`) resolved by the host's RefStore. */
  ref?: string;
  x?: number;
  y?: number;
  /** Drag start point (screen coordinates). Absent = from the pointer position. */
  fromX?: number;
  fromY?: number;
  text?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  snapshotId?: string;
  snapshotElement?: UIElement;
  /** Declared effects (computed by the host/provider before dispatch). */
  effects?: ActionEffect[];
  /** Allow acting on an element whose bounds are outside the visible display. */
  allowOffscreen?: boolean;
  /**
   * Keep the target window in the foreground after this action so the next
   * action in the same chain (e.g. type_text then press_key Enter) reaches it.
   * Only meaningful for actions that declare focus_steal/physical_input
   * (click_point, double_click, press_key, drag); semantic actions ignore it.
   * The host hands the foreground back on the next restoring action or on
   * stop/release.
   */
  keepForeground?: boolean;
  /**
   * Approval-gated override of the user-activity guard: when true, a
   * foreground/physical route does not refuse while the user is active. It
   * never bypasses the declared focus_steal requirement or the foreground
   * hand-back, and the result still reports focusStolen/foregroundRestored.
   * Requires approval (PolicyCenter).
   */
  force?: boolean;
  /**
   * User-activity guard values resolved by the host from the selected device's
   * config. Providers prefer them over their constructor defaults, so one
   * resident helper per transport can serve devices with different settings.
   * `userActiveMs: 0` disables the guard.
   */
  userActiveWaitMs?: number;
  userActiveMs?: number;
}

export interface ActionResult {
  ok: boolean;
  action: ActionType;
  error?: string;
  /**
   * Stable delivery mechanism that executed the action, e.g.
   * `uia:InvokePattern`, `uia:ValuePattern`, `sendmessage:settext`,
   * `postmessage:click`, `physical:keyboard`, `coordinate:click`.
   */
  mechanism?: string;
  /**
   * Declared/observed focus effect: true for routes that explicitly activate a
   * window (SetForegroundWindow/AttachThreadInput), move real element focus
   * (SetFocus), inject physical input, or are coordinate/drag/press-key
   * fallback paths. Background semantic UIA patterns leave this false.
   */
  focusStolen?: boolean;
  /** True when an agent-initiated foreground activation was handed back. */
  foregroundRestored?: boolean;
  /**
   * True when the target was deliberately left in the foreground
   * (keep_foreground): the foreground is handed back by the next restoring
   * action or on stop/release.
   */
  foregroundRetained?: boolean;
  /** True when post-action readback confirmed the intended state change. */
  verified?: boolean;
  /** Structured post-action observations (value/toggle/selection/expand/...). */
  observedChanges?: Record<string, unknown>;
  /** True when the same action may succeed after a refresh, wait, or retry. */
  retryable?: boolean;
  /** Agent-facing recovery hint (stale element, user active, UIPI, ...). */
  suggestion?: string;
  /** Declared/observed side effects of this action (A1). */
  effects?: ActionEffect[];
  /** Wall-clock duration of the provider dispatch in milliseconds (A7). */
  durationMs?: number;
  /** Process starts / round trips the provider needed for this action (A7). */
  platformCalls?: number;
  /** Why `verified` is false when the witness could not prove the change. */
  verificationReason?: string;
  /** Suggested delay before retrying (e.g. after USER_ACTIVE), in ms. */
  retryAfterMs?: number;
}

/** Pagination state for the element list returned by a screen read (A6). */
export interface ElementPageInfo {
  /** Elements after filtering. */
  total: number;
  /** Elements in this page. */
  shown: number;
  /** Zero-based offset of the first element in this page. */
  offset: number;
  /** One-based page number. */
  page: number;
  pageSize: number;
  /** Opaque cursor for the next page; absent on the last page. */
  nextCursor?: string;
  /** A role/name/automationId filter was applied. */
  filtered: boolean;
  /** The provider truncated the tree before filtering. */
  truncated?: boolean;
}

export interface Lease {
  leaseId: string;
  sessionPath: string;
  agentId: string;
  providerId: string;
  /** Machine this lease controls. Missing on legacy host-built leases. */
  deviceId?: string;
  appId: string;
  windowId?: string;
  createdAt: string;
  expiresAt?: string;
  status: 'active' | 'released' | 'stopping';
  allowedActions: ActionType[];
  providerState: Record<string, unknown>;
  lastSnapshotId?: string;
}

/** Options accepted by {@link ComputerUseProvider.getAppState}. */
export interface AppStateOptions {
  /** Capture the whole desktop instead of the leased window. */
  fullscreen?: boolean;
  /** Capture an image; false skips screencapture/scrot/base64 work (default true). */
  screenshot?: boolean;
  /** Bypass any provider-side snapshot cache and read the live tree (witness). */
  fresh?: boolean;
  /** Provider tree-walk cap (Windows UIA honors it). */
  maxElements?: number;
  /** Provider tree depth cap (Windows UIA honors it). */
  depth?: number;
  /** Case-insensitive substring filter over role/name/automationId. */
  filter?: string;
  /** One-based page of the (filtered) element list. */
  page?: number;
  /** Opaque cursor from a previous page; wins over `page`. */
  cursor?: string;
}

export interface Target {
  appId?: string;
  appName?: string;
  pid?: number;
  processId?: number;
  windowId?: string;
  providerId?: string;
  /** Explicit target device; `platform` selects the only device on that OS. */
  deviceId?: string;
  platform?: string;
  /** If true, only focus an already-running app without launching it. */
  activateOnly?: boolean;
}
