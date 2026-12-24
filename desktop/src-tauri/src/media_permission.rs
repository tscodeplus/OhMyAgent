//! Microphone / media-capture origin policy for WebView pages.
//!
//! The shell serves the WebUI from the local sidecar
//! (`http://127.0.0.1:{port}` and `http://localhost:{port}`; its control/updater
//! windows also bind loopback ports) or from the configured remote gateway.
//! Realtime voice needs microphone capture, but only those origins may get it.
//!
//! Tauri 2.11 / wry 0.55 expose no cross-platform host hook for WebView media
//! permissions, so the policy is enforced in layers:
//!   · [`MediaPermissionPolicy`] is the single unit-tested origin allowlist.
//!   · [`initialization_script`] injects a guard into every frame before page
//!     scripts run, wrapping `getUserMedia` / `getDisplayMedia` (and the legacy
//!     `getUserMedia` aliases). The guard refreshes its policy through
//!     `compat_get_media_policy`, so switching local ↔ remote gateways updates
//!     an existing window without baking a stale remote origin.
//!   · Windows attaches a native WebView2 `PermissionRequested` handler via
//!     `WebviewWindow::with_webview`, setting ALLOW only for allowlisted
//!     origins and DENY for every other origin requesting microphone/camera.
//!   · macOS owns its `WKUIDelegate` inside wry (which hard-codes media capture
//!     grant), so origin checks there rely on the injected guard; the bundle
//!     carries `NSMicrophoneUsageDescription` + the audio-input entitlement and
//!     the OS TCC prompt stays user-controlled.
//!   · Linux relies on the injected guard; wry has no WebKitGTK
//!     `permission-request` plumbing.

use serde::{Deserialize, Serialize};
use std::sync::{LazyLock, RwLock};
use tauri::AppHandle;
use url::Url;

use crate::config::{config_path, DesktopConfig, ShellConfig};

/// Origin allowlist for microphone/media capture.
///
/// Serialized camelCase because [`initialization_script`] embeds this struct
/// verbatim in the page guard and `compat_get_media_policy` returns it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPermissionPolicy {
    /// `http://127.0.0.1:*` and `http://localhost:*` — the local sidecar
    /// origins (mirrors capabilities/default.json remote API access).
    pub allow_loopback_http: bool,
    /// Explicit origins for the configured sidecar port (`http://127.0.0.1:{port}`,
    /// `http://localhost:{port}`).
    pub local_origins: Vec<String>,
    /// Exact origin of the configured remote gateway, only while remote mode is on.
    pub remote_origins: Vec<String>,
}

impl Default for MediaPermissionPolicy {
    fn default() -> Self {
        MediaPermissionPolicy {
            allow_loopback_http: true,
            local_origins: Vec::new(),
            remote_origins: Vec::new(),
        }
    }
}

impl MediaPermissionPolicy {
    /// Build the policy from the shell config. Remote origins are only included
    /// while `gateway.mode == "remote"`; a stale `remoteUrl` from a previous
    /// remote session never grants capture in local mode.
    pub fn from_config(cfg: &DesktopConfig, server_port: u16) -> Self {
        let mut local_origins = Vec::new();
        if server_port != 0 {
            if let Some(origin) = normalize_origin(&format!("http://127.0.0.1:{server_port}")) {
                local_origins.push(origin);
            }
            if let Some(origin) = normalize_origin(&format!("http://localhost:{server_port}")) {
                local_origins.push(origin);
            }
        }
        let mut remote_origins = Vec::new();
        if cfg.is_remote() {
            if let Some(origin) = normalize_remote_origin(&cfg.gateway.remote_url) {
                remote_origins.push(origin);
            }
        }
        MediaPermissionPolicy {
            allow_loopback_http: true,
            local_origins,
            remote_origins,
        }
    }

    /// True only for the local sidecar loopback origins or the configured
    /// remote gateway origin. `candidate` may be an origin or a full URL; only
    /// its origin is compared.
    pub fn is_origin_allowed(&self, candidate: &str) -> bool {
        let Some(url) = parse_http_url(candidate) else {
            return false;
        };
        let origin = url.origin().ascii_serialization();
        if origin == "null" {
            return false;
        }
        if self.local_origins.iter().any(|allowed| allowed == &origin) {
            return true;
        }
        if self.remote_origins.iter().any(|allowed| allowed == &origin) {
            return true;
        }
        self.allow_loopback_http && is_loopback_http(&url)
    }
}

/// Parse `input` as an http(s) URL. Anything else (opaque schemes, file,
/// javascript, malformed input) is rejected.
fn parse_http_url(input: &str) -> Option<Url> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if url.host_str().map_or(true, str::is_empty) {
        return None;
    }
    Some(url)
}

fn is_loopback_http(url: &Url) -> bool {
    url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
}

/// Canonical `scheme://host[:port]` origin (default ports omitted, host
/// lowercased) for any http(s) URL.
pub fn normalize_origin(input: &str) -> Option<String> {
    let url = parse_http_url(input)?;
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        None
    } else {
        Some(origin)
    }
}

/// Canonical remote gateway origin. Rejects non-http(s) schemes and wildcard
/// hosts so a configured gateway can never turn into an arbitrary-origin grant.
pub fn normalize_remote_origin(input: &str) -> Option<String> {
    let url = parse_http_url(input)?;
    let host = url.host_str()?;
    if host.contains('*') {
        return None;
    }
    normalize_origin(url.as_str())
}

/// Current policy for `app`: config mirror + configured sidecar port.
pub fn policy_for_app(app: &AppHandle) -> MediaPermissionPolicy {
    let cfg = DesktopConfig::load(&config_path(app));
    let server_port = ShellConfig::load(app).server_port;
    MediaPermissionPolicy::from_config(&cfg, server_port)
}

static CURRENT_POLICY: LazyLock<RwLock<MediaPermissionPolicy>> =
    LazyLock::new(|| RwLock::new(MediaPermissionPolicy::default()));

pub fn current_policy() -> MediaPermissionPolicy {
    CURRENT_POLICY
        .read()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

pub fn set_current_policy(policy: MediaPermissionPolicy) {
    if let Ok(mut guard) = CURRENT_POLICY.write() {
        *guard = policy;
    }
}

/// Recompute and publish the policy; returns the fresh copy. Called from shell
/// setup, the config poll loop, window creation and `compat_get_media_policy`.
pub fn refresh_policy(app: &AppHandle) -> MediaPermissionPolicy {
    let policy = policy_for_app(app);
    set_current_policy(policy.clone());
    policy
}

/// Guard template; `__OMA_MEDIA_POLICY_JSON__` is replaced with the serialized
/// policy. Runs before page scripts on every document/frame.
const GUARD_TEMPLATE: &str = r#"(function () {
  if (window.__OMA_MEDIA_PERMISSION_GUARD__) return;
  window.__OMA_MEDIA_PERMISSION_GUARD__ = true;

  var POLICY_COMMAND = 'compat_get_media_policy';
  var policy = __OMA_MEDIA_POLICY_JSON__;
  var refreshInFlight = null;
  var invoke = null;
  try {
    var internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      invoke = internals.invoke.bind(internals);
    }
  } catch (e) {}

  function originOf(url) {
    try {
      var parsed = new URL(url);
      return parsed.origin && parsed.origin !== 'null' ? parsed.origin : null;
    } catch (e) {
      return null;
    }
  }

  function originAllowed(origin) {
    if (!origin || !policy) return false;
    if (Array.isArray(policy.localOrigins) && policy.localOrigins.indexOf(origin) >= 0) return true;
    if (Array.isArray(policy.remoteOrigins) && policy.remoteOrigins.indexOf(origin) >= 0) return true;
    if (policy.allowLoopbackHttp) {
      try {
        var parsed = new URL(origin);
        if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
          return true;
        }
      } catch (e) {}
    }
    return false;
  }

  function denialError(origin) {
    var message = 'Media capture is not allowed for origin ' + (origin || 'unknown');
    if (typeof DOMException === 'function') {
      return new DOMException(message, 'NotAllowedError');
    }
    var error = new Error(message);
    error.name = 'NotAllowedError';
    return error;
  }

  function refreshPolicy() {
    if (refreshInFlight) return refreshInFlight;
    if (!invoke) return Promise.resolve(policy);
    refreshInFlight = Promise.resolve()
      .then(function () { return invoke(POLICY_COMMAND); })
      .then(function (next) {
        if (next && typeof next === 'object') policy = next;
        refreshInFlight = null;
        return policy;
      }, function () {
        refreshInFlight = null;
        return policy;
      });
    return refreshInFlight;
  }

  function findMethodOwner(object, name) {
    var current = object;
    while (current) {
      if (Object.prototype.hasOwnProperty.call(current, name)) return current;
      current = Object.getPrototypeOf(current);
    }
    return null;
  }

  function guardAsyncMethod(host, name) {
    if (!host) return;
    var descriptor = Object.getOwnPropertyDescriptor(host, name);
    var original = descriptor && 'value' in descriptor ? descriptor.value : host[name];
    if (typeof original !== 'function') return;
    var wrapped = function () {
      var receiver = this;
      var args = arguments;
      var origin = originOf(window.location.href);
      if (originAllowed(origin)) return original.apply(receiver, args);
      return refreshPolicy().then(function () {
        var current = originOf(window.location.href);
        if (!originAllowed(current)) throw denialError(current);
        return original.apply(receiver, args);
      });
    };
    try {
      Object.defineProperty(host, name, {
        value: wrapped,
        writable: false,
        configurable: false,
        enumerable: descriptor ? !!descriptor.enumerable : false,
      });
    } catch (e) {
      try { host[name] = wrapped; } catch (e2) {}
    }
  }

  function guardLegacyCallbackMethod(host, name) {
    if (!host) return;
    var descriptor = Object.getOwnPropertyDescriptor(host, name);
    var original = descriptor && 'value' in descriptor ? descriptor.value : host[name];
    if (typeof original !== 'function') return;
    var wrapped = function () {
      var receiver = this;
      var args = arguments;
      var origin = originOf(window.location.href);
      if (originAllowed(origin)) return original.apply(receiver, args);
      var invokeOrDeny = function () {
        var current = originOf(window.location.href);
        if (originAllowed(current)) return original.apply(receiver, args);
        var error = denialError(current);
        if (typeof args[2] === 'function') setTimeout(function () { args[2](error); }, 0);
        return undefined;
      };
      refreshPolicy().then(invokeOrDeny, invokeOrDeny);
      return undefined;
    };
    try {
      Object.defineProperty(host, name, {
        value: wrapped,
        writable: false,
        configurable: false,
        enumerable: descriptor ? !!descriptor.enumerable : false,
      });
    } catch (e) {
      try { host[name] = wrapped; } catch (e2) {}
    }
  }

  if (typeof navigator !== 'undefined' && navigator.mediaDevices) {
    ['getUserMedia', 'getDisplayMedia'].forEach(function (name) {
      var owner = findMethodOwner(navigator.mediaDevices, name);
      guardAsyncMethod(owner, name);
    });
  }
  if (typeof navigator !== 'undefined') {
    ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia'].forEach(function (name) {
      var owner = findMethodOwner(navigator, name);
      guardLegacyCallbackMethod(owner, name);
    });
  }

  refreshPolicy();
})();"#;

/// Full initialization script for the current policy. Safe to inject via
/// `initialization_script_for_all_frames` so iframes get the same guard.
pub fn initialization_script(policy: &MediaPermissionPolicy) -> String {
    let policy_json = serde_json::to_string(policy).unwrap_or_else(|_| {
        r#"{"allowLoopbackHttp":true,"localOrigins":[],"remoteOrigins":[]}"#.to_string()
    });
    GUARD_TEMPLATE.replace("__OMA_MEDIA_POLICY_JSON__", &policy_json)
}

/// Install the platform-specific native handler for a WebView window. On
/// Windows this registers WebView2's `PermissionRequested` hook; other
/// platforms rely on the injected guard (see module docs).
pub fn install_webview_permission_hook(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let result = window.with_webview(|webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE,
                COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DENY,
            };
            use webview2_com::PermissionRequestedEventHandler;
            use windows_core::PWSTR;

            let core = match unsafe { webview.controller().CoreWebView2() } {
                Ok(core) => core,
                Err(e) => {
                    log::warn!("media_permission: WebView2 CoreWebView2 unavailable: {e}");
                    return;
                }
            };
            let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                if unsafe { args.PermissionKind(&mut kind) }.is_err() {
                    return Ok(());
                }
                if kind != COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                    && kind != COREWEBVIEW2_PERMISSION_KIND_CAMERA
                {
                    return Ok(());
                }
                let mut raw_uri = PWSTR::null();
                let allowed = if unsafe { args.Uri(&mut raw_uri) }.is_ok() {
                    let uri = webview2_com::take_pwstr(raw_uri);
                    current_policy().is_origin_allowed(&uri)
                } else {
                    false
                };
                let state: COREWEBVIEW2_PERMISSION_STATE = if allowed {
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW
                } else {
                    COREWEBVIEW2_PERMISSION_STATE_DENY
                };
                if let Err(e) = unsafe { args.SetState(state) } {
                    log::warn!("media_permission: WebView2 SetState failed: {e}");
                }
                Ok(())
            }));
            let mut token = 0i64;
            if let Err(e) = unsafe { core.add_PermissionRequested(&handler, &mut token) } {
                log::warn!("media_permission: add_PermissionRequested failed: {e}");
            }
        });
        if let Err(e) = result {
            log::warn!("media_permission: with_webview failed: {e}");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

/// Log the OS-level microphone privacy state where the platform exposes it.
/// Windows desktop-app microphone access is an OS toggle (Settings > Privacy &
/// security > Microphone > Let desktop apps access your microphone) that the
/// shell cannot grant itself; the ConsentStore value lets an operator diagnose
/// a capture failure that passed the WebView2 permission hook. Other platforms
/// surface the prompt through their packaging/TCC setup.
pub fn log_platform_media_privacy() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{
            RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ,
        };

        fn consent_value(subkey: &str) -> Option<String> {
            let key: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
            let value: Vec<u16> = "Value".encode_utf16().chain(std::iter::once(0)).collect();
            let mut buf = [0u16; 128];
            let mut size = (buf.len() * 2) as u32;
            let status = unsafe {
                RegGetValueW(
                    HKEY_CURRENT_USER,
                    key.as_ptr(),
                    value.as_ptr(),
                    RRF_RT_REG_SZ,
                    std::ptr::null_mut(),
                    buf.as_mut_ptr() as *mut _,
                    &mut size,
                )
            };
            if status != 0 {
                return None;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Some(String::from_utf16_lossy(&buf[..len]))
        }

        let base = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
        let desktop_apps = consent_value(&format!(r"{base}\NonPackaged"));
        let device = consent_value(base);
        if desktop_apps
            .as_deref()
            .map(|v| v.eq_ignore_ascii_case("Allow"))
            .unwrap_or(false)
        {
            log::info!(
                "media_permission: Windows microphone privacy allows desktop apps (desktopApps={desktop_apps:?}, device={device:?})"
            );
        } else {
            log::warn!(
                "media_permission: Windows microphone privacy not confirmed Allow for desktop apps (desktopApps={desktop_apps:?}, device={device:?}); capture fails until enabled in Settings > Privacy & security > Microphone"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GatewayConfig;

    fn policy(server_port: u16, remote_url: Option<&str>) -> MediaPermissionPolicy {
        let mut cfg = DesktopConfig::default();
        if let Some(url) = remote_url {
            cfg.gateway = GatewayConfig {
                mode: "remote".into(),
                remote_url: url.into(),
                remote_token: "test-token".into(),
            };
        }
        MediaPermissionPolicy::from_config(&cfg, server_port)
    }

    #[test]
    fn local_configured_port_origins_are_allowed() {
        let p = policy(9191, None);
        assert_eq!(
            p.local_origins,
            vec!["http://127.0.0.1:9191", "http://localhost:9191"]
        );
        assert!(p.is_origin_allowed("http://127.0.0.1:9191"));
        assert!(p.is_origin_allowed("http://localhost:9191"));
        assert!(p.is_origin_allowed("http://127.0.0.1:9191/webui/?electron=1"));
        assert!(p.is_origin_allowed("http://LOCALHOST:9191"));
        assert!(p.is_origin_allowed("http://localhost:9191/"));
    }

    #[test]
    fn configured_server_port_is_included() {
        let p = policy(8123, None);
        assert!(p.local_origins.contains(&"http://127.0.0.1:8123".to_string()));
        assert!(p.local_origins.contains(&"http://localhost:8123".to_string()));
        assert!(p.is_origin_allowed("http://127.0.0.1:8123/webui/"));
        assert!(p.is_origin_allowed("http://localhost:8123"));
        // Loopback sidecar origins are wildcard-port (control/updater windows
        // bind ephemeral ports too), so another loopback http port is allowed.
        assert!(p.is_origin_allowed("http://127.0.0.1:9191"));
    }

    #[test]
    fn loopback_http_wildcard_does_not_cover_https_or_non_loopback() {
        let p = policy(9191, None);
        assert!(p.is_origin_allowed("http://127.0.0.1:6000"));
        assert!(p.is_origin_allowed("http://localhost:12345"));
        assert!(!p.is_origin_allowed("https://127.0.0.1:9191"));
        assert!(!p.is_origin_allowed("https://localhost:9191"));
        assert!(!p.is_origin_allowed("http://192.168.1.20:9191"));
        assert!(!p.is_origin_allowed("http://127.0.0.2:9191"));
        assert!(!p.is_origin_allowed("http://[::1]:9191"));
        assert!(!p.is_origin_allowed("http://0.0.0.0:9191"));
    }

    #[test]
    fn foreign_and_lookalike_origins_are_denied() {
        let p = policy(9191, Some("https://gateway.example.com"));
        for origin in [
            "https://evil.example",
            "http://evil.example:9191",
            "http://127.0.0.1.evil.example:9191",
            "http://localhost.evil.example:9191",
            "https://gateway.example.com.evil.example",
            "https://sub.gateway.example.com",
            "https://gateway.example.com:8443",
            "http://gateway.example.com",
            "https://gateway.example.com@evil.example",
            "file:///etc/passwd",
            "data:text/html,<html></html>",
            "javascript:alert(1)",
            "about:blank",
            "not a url",
            "",
        ] {
            assert!(!p.is_origin_allowed(origin), "{origin} must be denied");
        }
    }

    #[test]
    fn remote_gateway_origin_is_allowed_exactly() {
        let p = policy(9191, Some("https://gateway.example.com/agent/"));
        assert_eq!(p.remote_origins, vec!["https://gateway.example.com"]);
        assert!(p.is_origin_allowed("https://gateway.example.com"));
        assert!(p.is_origin_allowed("https://gateway.example.com/webui/?electron=1"));
        assert!(p.is_origin_allowed("https://GATEWAY.EXAMPLE.COM:443"));
    }

    #[test]
    fn remote_gateway_with_port_matches_only_that_port() {
        let p = policy(9191, Some("https://gateway.example.com:8443/webui"));
        assert_eq!(p.remote_origins, vec!["https://gateway.example.com:8443"]);
        assert!(p.is_origin_allowed("https://gateway.example.com:8443"));
        assert!(p.is_origin_allowed("https://gateway.example.com:8443/webui/?electron=1"));
        assert!(!p.is_origin_allowed("https://gateway.example.com"));
        assert!(!p.is_origin_allowed("https://gateway.example.com:9443"));
        assert!(!p.is_origin_allowed("http://gateway.example.com:8443"));
    }

    #[test]
    fn remote_origin_requires_remote_mode() {
        let mut cfg = DesktopConfig::default();
        cfg.gateway.remote_url = "https://gateway.example.com".into();
        assert!(!cfg.is_remote());
        let p = MediaPermissionPolicy::from_config(&cfg, 9191);
        assert!(p.remote_origins.is_empty());
        assert!(!p.is_origin_allowed("https://gateway.example.com"));
    }

    #[test]
    fn invalid_or_wildcard_remote_urls_grant_nothing() {
        for url in [
            "",
            "*",
            "https://*",
            "http://*:9191",
            "http://127.0.0.1:*",
            "javascript:alert(1)",
            "file:///tmp/gateway",
            "ftp://gateway.example.com",
            "https://",
            "https://gateway.example.com:not-a-port",
        ] {
            let p = policy(9191, Some(url));
            assert!(
                p.remote_origins.is_empty(),
                "remote url {url:?} must not produce an allowed origin"
            );
        }
    }

    #[test]
    fn policy_serialization_matches_guard_contract() {
        let p = policy(8123, Some("https://gateway.example.com:8443/agent"));
        let json = serde_json::to_value(&p).expect("policy serializes");
        assert_eq!(json["allowLoopbackHttp"], true);
        assert_eq!(
            json["localOrigins"],
            serde_json::json!(["http://127.0.0.1:8123", "http://localhost:8123"])
        );
        assert_eq!(
            json["remoteOrigins"],
            serde_json::json!(["https://gateway.example.com:8443"])
        );
    }

    #[test]
    fn guard_script_embeds_policy_and_refresh_command() {
        let p = policy(8123, Some("https://gateway.example.com"));
        let script = initialization_script(&p);
        assert!(!script.contains("__OMA_MEDIA_POLICY_JSON__"));
        assert!(script.contains(r#""remoteOrigins":["https://gateway.example.com"]"#));
        assert!(script.contains(r#""localOrigins":["http://127.0.0.1:8123","http://localhost:8123"]"#));
        assert!(script.contains("compat_get_media_policy"));
        assert!(script.contains("getUserMedia"));
        assert!(script.contains("NotAllowedError"));
    }
}
