# Windows Computer Use Helper (Termux gateway → Windows desktop)

OhMyAgent on Termux can control a Windows desktop through a small helper that
runs **inside the logged-in user's interactive session (Session 1)**. This
avoids Windows Session 0 isolation, which blocks UIA and screen capture for
processes started by `sshd` or a Windows service.

```
Termux gateway (OhMyAgent)
  └─ HTTP + bearer token
      └─ Windows helper (ONLOGON scheduled task, Session 1)
          └─ resident PowerShell UIA server
              └─ desktop / apps / screenshots
```

The helper exposes only the fixed UIA command vocabulary (`list-apps`,
`get-app-state`, `click-element`, `type-text`, …). It is **not** a remote shell.

## Why not SSH?

Windows OpenSSH `sshd` is a service. Every SSH child process runs in
**Session 0**, so `Get-Process | Where MainWindowTitle` returns nothing and
UIA's root has zero children. That is an OS boundary, not a bug in the SSH
provider:

```text
sshd (Session 0) → powershell (Session 0) → UIA → sees no Session 1 windows
```

Running the helper at logon with `/IT` puts it in the user's session:

```text
scheduled task (ONLOGON, /IT) → helper (Session 1) → UIA → sees the desktop
```

The gateway can stay on Termux; only the Windows-side executor needs to be in
Session 1.

## Prerequisites

- Windows 10/11, Node.js >= 22 on the Windows machine.
- The OhMyAgent repository (or at least `dist/`, `node_modules/`) on Windows.
- The user who owns the interactive desktop must be the one running the task.
- For remote access from Termux, use Tailscale/WireGuard or a trusted LAN.

## 1. Build the helper

In the repository root on Windows:

```powershell
pnpm install
pnpm build
```

The entry is `dist/src/computer-use/windows-helper/cli.js`.

## 2. Install the logon task

Open **elevated PowerShell in the interactive desktop** (not over SSH), then:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-cua-helper.ps1 `
  -BindHost 0.0.0.0
```

What it does:

- creates/reuses `%APPDATA%\OhMyAgent\cua-helper.token` (ACL restricted to you);
- writes `%LOCALAPPDATA%\OhMyAgent\cua-helper.vbs` (hidden launcher);
- creates scheduled task **OhMyAgentCuaHelper**: `ONLOGON`, `/IT`, `/RL LIMITED`,
  hidden, 10 s delay;
- opens TCP 8765 on Private/Domain firewall profiles when `-BindHost` is not
  loopback;
- starts the task and probes `/health`.

Use `-BindHost 127.0.0.1` if you reach Windows through a local port forward
(e.g. an SSH tunnel) instead of Tailscale.

The installer prints the token. Put it in the Termux `.env`:

```dotenv
CUA_HELPER_TOKEN=<printed token>
```

From the WebUI you can do the same without editing files: **Settings → Computer
Use → Windows Helper** — enter the token and click **Save to .env**. The token is
written to `.env`, `config.yaml` gets `token: ${CUA_HELPER_TOKEN}`, and the
response never echoes the value back. A restart is still required, because the
provider captures the URL and token when it is constructed.

## 3. Configure the Termux gateway

`config.yaml` — register the Windows helper as a **device**:

```yaml
computer_use:
  enabled: true
  default_device: windows-desktop
  devices:
    windows-desktop:
      platform: windows
      provider: windows-helper
      label: 主力 Windows 台式机
      aliases: [windows, 台式机, 电脑]
      windows_helper:
        url: http://100.125.47.56:8765 # Windows Tailscale IP
        token: ${CUA_HELPER_TOKEN}
```

Restart the gateway. The agent can now pass `device: "windows-desktop"` (or
`platform: "windows"`) to `computer_use`, and `list_devices` shows the machine
with its availability.

The legacy shape still works as a single-device setup (it is folded into a
device with id `windows`):

```yaml
computer_use:
  enabled: true
  provider: windows-helper
  windows_helper:
    url: http://100.125.47.56:8765
    token: ${CUA_HELPER_TOKEN}
```

When the gateway also controls a phone/Linux host, prefer `devices:` and
`default_device:` — see `docs/COMPUTER_USE.md`. `per_platform_provider` keys off
the **gateway** platform (`android` on Termux), not the target, so it is kept
only for backward compatibility.

## 4. Verify

From Termux (or Windows):

```bash
TOKEN=$(grep CUA_HELPER_TOKEN .env | cut -d= -f2-)
curl -s -H "Authorization: Bearer $TOKEN" http://100.125.47.56:8765/health
```

Expected:

```json
{"ok":true,"service":"ohmyagent-cua-helper","sessionId":1,"interactive":true,...}
```

`sessionId` must be non-zero (typically `1`) and `interactive` must be `true`.
A logon task launched through VBS may report `sessionName: null`; `sessionId`
is authoritative. If it is `0`, the helper was started in Session 0: log the
user in, then run the task again (`schtasks /Run /TN OhMyAgentCuaHelper`).

In the agent, `computer_use` “list apps” should now return the user's windows
instead of an empty list.

## Security

- The token is mandatory; the helper refuses to start without it.
- Binding `0.0.0.0` exposes the port to every interface. Prefer Tailscale and
  the Private firewall profile; never port-forward it to the internet.
- The helper runs as your normal user (`/RL LIMITED`). It can control
  non-elevated apps; Windows UIPI blocks input into elevated windows.
- Anyone with the token can drive the desktop. Treat it like a password.
- The helper does not accept shell commands; only the allowlisted UIA verbs.

## Operations

```powershell
schtasks /Query /TN OhMyAgentCuaHelper /V /FO LIST
schtasks /Run   /TN OhMyAgentCuaHelper
schtasks /End   /TN OhMyAgentCuaHelper
Get-Content "$env:APPDATA\OhMyAgent\cua-helper.log" -Tail 50
```

Uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-cua-helper.ps1 -Uninstall
```

## Troubleshooting

| Symptom                                  | Cause / fix                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `/health` connection refused             | Task not running; check `schtasks /Query`, log file, firewall.                                                     |
| `AUTH_FAILED`                            | Termux token differs from `cua-helper.token`. Re-copy or reinstall with `-Token`.                                  |
| `sessionName: Services`, empty app list  | Task started in Session 0; run from the logged-in desktop or log off/on.                                           |
| App list works but screenshots are black | Session is locked or on a disconnected RDP desktop. Unlock / use the console session (`tscon <id> /dest:console`). |
| `UIPI_BLOCKED`                           | Target window is elevated; run the helper elevated or control it non-elevated.                                     |
| Helper dies after logout                 | Expected: `/IT` tasks run only while the user is logged on.                                                        |
