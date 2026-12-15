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

export interface Action {
  type: ActionType;
  elementId?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  snapshotId?: string;
  snapshotElement?: UIElement;
}

export interface ActionResult {
  ok: boolean;
  action: ActionType;
  error?: string;
  /**
   * Stable delivery mechanism that executed the action, e.g.
   * `uia:InvokePattern`, `uia:ValuePattern`, `postmessage:click`,
   * `foreground:setfocus`, `physical:keyboard`, `coordinate:click`.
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
  /** True when post-action readback confirmed the intended state change. */
  verified?: boolean;
  /** Structured post-action observations (value/toggle/selection/expand/...). */
  observedChanges?: Record<string, unknown>;
  /** True when the same action may succeed after a refresh, wait, or retry. */
  retryable?: boolean;
  /** Agent-facing recovery hint (stale element, user active, UIPI, ...). */
  suggestion?: string;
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
