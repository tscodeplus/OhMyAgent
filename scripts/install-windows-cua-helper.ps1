<#
.SYNOPSIS
    Install the OhMyAgent Windows Computer Use helper as a logon task.

.DESCRIPTION
    The helper must run in the logged-in user's interactive session (Session 1).
    A Windows service would run in Session 0, where UIA and screen capture cannot
    see the desktop. This script creates an ONLOGON + /IT scheduled task (the
    same approach as `ohmyagent service install`) and stores a bearer token that
    the Termux gateway must send.

    Run this from an elevated PowerShell in the interactive desktop session,
    after `pnpm build` in the repository root.

.PARAMETER BindHost
    Interface the HTTP helper listens on. Keep 127.0.0.1 when a local tunnel is
    used; use 0.0.0.0 for Tailscale/LAN access from the Termux gateway.

.PARAMETER NoFirewall
    Do not create the inbound firewall rule for a non-loopback BindHost.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-windows-cua-helper.ps1 -BindHost 0.0.0.0

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-windows-cua-helper.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$ProjectRoot,
    [string]$BindHost = '127.0.0.1',
    [int]$Port = 8765,
    [string]$Token,
    [string]$TaskName = 'OhMyAgentCuaHelper',
    [switch]$Uninstall,
    [switch]$NoStart,
    [switch]$NoFirewall
)

$ErrorActionPreference = 'Stop'

if (-not $ProjectRoot) {
    $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
    $ProjectRoot = Split-Path -Parent $scriptDir
}

function Assert-Admin {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator
    )
    if (-not $isAdmin) {
        throw 'Administrator privileges are required to create the scheduled task. Run this script from an elevated PowerShell.'
    }
}

$dataDir = Join-Path $env:APPDATA 'OhMyAgent'
$tokenFile = Join-Path $dataDir 'cua-helper.token'
$logFile = Join-Path $dataDir 'cua-helper.log'
$launcher = Join-Path $env:LOCALAPPDATA 'OhMyAgent\cua-helper.vbs'
$firewallRule = "OhMyAgent CUA Helper ($Port)"

function Stop-HelperProcess {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'windows-helper[\\/]cli\.js' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Uninstall) {
    Assert-Admin
    & schtasks.exe /End /TN $TaskName 2>$null | Out-Null
    & schtasks.exe /Delete /TN $TaskName /F 2>$null | Out-Null
    Stop-HelperProcess
    if (Test-Path $launcher) { Remove-Item $launcher -Force }
    Remove-NetFirewallRule -DisplayName $firewallRule -ErrorAction SilentlyContinue
    Write-Host "Removed scheduled task '$TaskName'." -ForegroundColor Green
    Write-Host "Token and log kept at $dataDir" -ForegroundColor DarkGray
    exit 0
}

Assert-Admin
New-Item -ItemType Directory -Force $dataDir | Out-Null

$helperCli = Join-Path $ProjectRoot 'dist\src\computer-use\windows-helper\cli.js'
if (-not (Test-Path $helperCli)) {
    throw "Helper build not found: $helperCli`nRun 'pnpm build' in $ProjectRoot first."
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$nodeVersion = (& $node -v).Trim()
if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 22) {
    throw "Node >= 22 is required, found $nodeVersion"
}

if (-not $Token) {
    if (Test-Path $tokenFile) {
        $Token = (Get-Content -Raw $tokenFile).Trim()
        Write-Host "Reusing existing helper token from $tokenFile" -ForegroundColor DarkGray
    }
}
if (-not $Token) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $Token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
Set-Content -NoNewline -Encoding ascii -Path $tokenFile -Value $Token
& icacls.exe $tokenFile /inheritance:r /grant:r "$($env:USERNAME):F" 2>$null | Out-Null

# A VBS launcher keeps the helper window hidden; the task's /IT logon type
# is what puts the process (and its PowerShell UIA child) in Session 1.
$runLine = '"' + $node + '" "' + $helperCli + '" --host "' + $BindHost + '" --port ' + $Port +
    ' --token-file "' + $tokenFile + '" --log-file "' + $logFile + '"'
$escapedRunLine = $runLine.Replace('"', '""')
$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "$escapedRunLine", 0, False
"@
New-Item -ItemType Directory -Force (Split-Path -Parent $launcher) | Out-Null
Set-Content -Encoding ascii -Path $launcher -Value $vbsContent

$taskArgs = @(
    '/Create', '/SC', 'ONLOGON', '/TN', $TaskName,
    '/TR', "wscript.exe `"$launcher`"",
    '/F', '/RL', 'LIMITED', '/IT', '/DELAY', '0000:10'
)
$created = $false
for ($attempt = 1; $attempt -le 3 -and -not $created; $attempt++) {
    & schtasks.exe @taskArgs | Out-Null
    if ($LASTEXITCODE -eq 0) { $created = $true } else { Start-Sleep -Seconds 1 }
}
if (-not $created) { throw 'schtasks /Create failed after 3 attempts' }

if ($BindHost -notin @('127.0.0.1', 'localhost') -and -not $NoFirewall) {
    Remove-NetFirewallRule -DisplayName $firewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $firewallRule -Direction Inbound -Protocol TCP `
        -LocalPort $Port -Action Allow -Profile Private,Domain | Out-Null
    Write-Host "Firewall rule '$firewallRule' allows TCP $Port on Private/Domain networks." -ForegroundColor DarkGray
}

if (-not $NoStart) {
    # A reinstall must not leave the old helper bound to the port.
    Stop-HelperProcess
    Start-Sleep -Milliseconds 500
    & schtasks.exe /Run /TN $TaskName | Out-Null
    Start-Sleep -Seconds 3

    $probeHost = if ($BindHost -eq '0.0.0.0') { '127.0.0.1' } else { $BindHost }
    try {
        $health = Invoke-RestMethod -Uri "http://${probeHost}:$Port/health" -TimeoutSec 8 `
            -Headers @{ Authorization = "Bearer $Token" }
        Write-Host "Helper health: $($health | ConvertTo-Json -Compress)" -ForegroundColor Green
        if ($health.sessionId -eq 0 -or $health.interactive -eq $false) {
            Write-Warning "Helper is running in Session 0, not the interactive desktop. Log off and on again, then run the task from the interactive session."
        }
    } catch {
        Write-Warning "Helper did not answer yet: $($_.Exception.Message)"
        Write-Host "Check $logFile after a few seconds." -ForegroundColor DarkGray
    }
}

Write-Host ''
Write-Host 'Windows CUA helper installed.' -ForegroundColor Green
Write-Host "  Task:       $TaskName (ONLOGON, /IT, Session 1)"
Write-Host "  Listen:     http://${BindHost}:$Port"
Write-Host "  Token file: $tokenFile"
Write-Host "  Log:        $logFile"
Write-Host ''
Write-Host 'Put this token in the Termux gateway .env (or config):' -ForegroundColor Cyan
Write-Host "  CUA_HELPER_TOKEN=$Token"
Write-Host ''
Write-Host 'Termux config.yaml:' -ForegroundColor Cyan
Write-Host @"
computer_use:
  enabled: true
  provider: windows-helper
  windows_helper:
    url: http://<windows-tailscale-ip>:$Port
    token: `${CUA_HELPER_TOKEN}
"@
Write-Host 'Restart the Termux gateway after changing .env/config.yaml.' -ForegroundColor DarkGray
