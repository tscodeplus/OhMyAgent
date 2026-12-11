<#
.SYNOPSIS
  Install the OhMyAgent elevation bridge on this Windows worker (run ONCE, from an
  elevated PowerShell).

.DESCRIPTION
  Registers a scheduled task that starts `oma-elevated.ps1` at logon with the
  highest privileges, and grants the operator's own account write access to the
  request directory. After this, the gateway can run system-level installs
  (`worker_exec` with `elevated: true`) without a UAC prompt — because the task,
  not the gateway, holds the token.

  Run it by hand: this is the one step a non-elevated process can never do for
  itself, and it is the operator's explicit consent to that privilege.

.PARAMETER Root
  Working root for the bridge (inbox/outbox/done + bridge.json).

.PARAMETER TaskName
  Scheduled task name. Delete the task to revoke elevation:
  `Unregister-ScheduledTask -TaskName OhMyAgentElevated -Confirm:$false`

.PARAMETER User
  Account that may submit requests and that the task runs as. Defaults to the
  current user.

.EXAMPLE
  # In an elevated PowerShell, from the folder holding this script:
  .\oma-elevated-install.ps1 -Root E:\Tools\oma-runner\elevated
#>
param(
  [string]$Root = 'E:\Tools\oma-runner\elevated',
  [string]$TaskName = 'OhMyAgentElevated',
  [string]$User = "$env:USERDOMAIN\$env:USERNAME",
  [string]$BridgeScript = (Join-Path $PSScriptRoot 'oma-elevated.ps1')
)

$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated PowerShell (right-click → Run as administrator). It cannot elevate itself, which is the point.'
}

if (-not (Test-Path -LiteralPath $BridgeScript)) {
  throw "bridge script not found: $BridgeScript (pass -BridgeScript <path>)"
}

Write-Host "Installing the elevation bridge"
Write-Host "  root   : $Root"
Write-Host "  script : $BridgeScript"
Write-Host "  account: $User"
Write-Host "  task   : $TaskName"

# 1. Directories. inbox/outbox/done are writable by the operator account; the
#    rest of the tree is not opened up. Administrators keep full control.
foreach ($dir in @($Root, (Join-Path $Root 'inbox'), (Join-Path $Root 'outbox'), (Join-Path $Root 'done'))) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

$aclTargets = @((Join-Path $Root 'inbox'), (Join-Path $Root 'done'))
foreach ($dir in $aclTargets) {
  # Remove inherited broad grants, then allow exactly the operator + Administrators.
  & icacls.exe $dir /inheritance:r | Out-Null
  & icacls.exe $dir /grant:r "Administrators:(OI)(CI)F" | Out-Null
  & icacls.exe $dir /grant:r "${User}:(OI)(CI)M" | Out-Null
}
# outbox is written by the bridge (running as $User at highest), read by the client.
& icacls.exe (Join-Path $Root 'outbox') /grant:r "${User}:(OI)(CI)M" | Out-Null

# 2. The task. Interactive + Highest is what gives it an administrator token at
#    logon without storing a password; it starts with the session.
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$BridgeScript`" -Root `"$Root`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $taskPrincipal -Settings $settings -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2

# 3. Prove it: the bridge writes bridge.json on every loop, including whether it
#    is actually elevated. "Task is running but not elevated" is the failure mode
#    that would otherwise show up much later as a mysterious install error.
$statusPath = Join-Path $Root 'bridge.json'
if (Test-Path -LiteralPath $statusPath) {
  $status = Get-Content -Raw -LiteralPath $statusPath | ConvertFrom-Json
  Write-Host ''
  Write-Host 'Bridge is running:'
  $status | Format-List
  if (-not $status.elevated) {
    Write-Warning 'The bridge is NOT elevated. Check the task''s "Run with highest privileges".'
  } else {
    Write-Host 'OK — elevated jobs from the gateway will now work.'
  }
} else {
  Write-Warning "No $statusPath yet. Check: Get-ScheduledTask -TaskName $TaskName | Get-ScheduledTaskInfo"
}

Write-Host ''
Write-Host "To revoke: Unregister-ScheduledTask -TaskName $TaskName -Confirm:`$false"
