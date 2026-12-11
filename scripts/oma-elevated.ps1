<#
.SYNOPSIS
  OhMyAgent elevation bridge — runs one queued PowerShell script at a time, as
  the account this task was registered under (Administrator).

.DESCRIPTION
  A non-elevated process cannot become elevated; the only honest ways to let the
  gateway install something system-wide are "a human clicks UAC" or "a task that
  already holds the token". This is the second one.

  The bridge watches <Root>\inbox for one JSON request per job:

      { "id": "job_abc", "cwd": "E:\\Code", "script": "<base64 utf8>",
        "timeoutMs": 3600000, "requestedAt": 1760000000000 }

  claims it (moves it to <Root>\done so a client can tell "not picked up" from
  "running"), runs it with `powershell -EncodedCommand`, writes the output to
  <Root>\outbox\<id>.log and the verdict to <Root>\outbox\<id>.json:

      { "id": "job_abc", "exitCode": 0, "timedOut": false, ... }

  Requests are handled one at a time: this machine's installers are not
  concurrent, and two silent MSIs fighting over a reboot prompt is worse than a
  queue.

.SECURITY
  Whoever can write <Root>\inbox can run code as Administrator. That is the whole
  point of the design, and it is why the installer grants Modify only to the
  operator's own account and Administrators — no Everyone, no Authenticated Users.
  Treat that directory as equivalent to the operator's password.

.NOTES
  Installed and started by oma-elevated-install.ps1 (run it once, elevated).
  Writes <Root>\bridge.json every loop so `Get-Content bridge.json` answers
  "is the bridge alive, and is it actually elevated?".
#>
param(
  [string]$Root = 'E:\Tools\oma-runner\elevated',
  [int]$PollMs = 500
)

$ErrorActionPreference = 'Continue'
$inbox = Join-Path $Root 'inbox'
$outbox = Join-Path $Root 'outbox'
$done = Join-Path $Root 'done'
foreach ($dir in @($inbox, $outbox, $done)) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

function Write-BridgeStatus {
  param([string]$State)
  $status = [ordered]@{
    pid        = $PID
    state      = $State
    elevated   = $isAdmin
    account    = "$env:USERDOMAIN\$env:USERNAME"
    root       = $Root
    startedAt  = $script:startedAt
    updatedAt  = (Get-Date).ToUniversalTime().ToString('o')
  }
  $path = Join-Path $Root 'bridge.json'
  $tmp = "$path.tmp"
  # WriteAllText, not Set-Content -Encoding UTF8: PowerShell 5.1 puts a BOM in front
  # and the phone's JSON.parse refuses it.
  [System.IO.File]::WriteAllText($tmp, ($status | ConvertTo-Json -Compress), $script:utf8NoBom)
  Move-Item -LiteralPath $tmp -Destination $path -Force
}

$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:startedAt = (Get-Date).ToUniversalTime().ToString('o')
Write-BridgeStatus -State 'listening'
if (-not $isAdmin) {
  # Running but not elevated is the one failure that would silently break every
  # elevated job, so it is stated loudly instead of discovered later.
  Add-Content -LiteralPath (Join-Path $Root 'bridge.log') -Value (
    "$(Get-Date -Format o) WARNING not running elevated — elevated installs will fail"
  )
}

while ($true) {
  try {
    $requests = Get-ChildItem -LiteralPath $inbox -Filter '*.json' -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime

    foreach ($file in $requests) {
      $request = $null
      try {
        $request = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json
      } catch {
        # A half-written request (a client that died mid-write) is moved aside
        # instead of retried forever.
        Move-Item -LiteralPath $file.FullName -Destination (Join-Path $done "$($file.BaseName).bad") -Force
        continue
      }

      $id = [string]$request.id
      if (-not $id) {
        Move-Item -LiteralPath $file.FullName -Destination (Join-Path $done "$($file.BaseName).noid") -Force
        continue
      }

      # Claim first: from this moment the client sees "picked up", and a second
      # loop iteration cannot run the same request twice.
      Move-Item -LiteralPath $file.FullName -Destination (Join-Path $done "$id.request.json") -Force

      $logPath = Join-Path $outbox "$id.log"
      $errPath = Join-Path $outbox "$id.err.log"
      $resultPath = Join-Path $outbox "$id.json"
      $startedAt = (Get-Date).ToUniversalTime()

      $exitCode = 1
      $timedOut = $false
      try {
        $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$request.script))
        # Same preamble as the non-elevated path: progress records would
        # otherwise be serialised into the log as CLIXML noise.
        $source = "`$ProgressPreference = 'SilentlyContinue'`r`n" + $script
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($source))

        $workingDirectory = if ($request.cwd -and (Test-Path -LiteralPath $request.cwd)) { [string]$request.cwd } else { $Root }
        $arguments = @(
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', $encoded
        )

        $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments `
          -WorkingDirectory $workingDirectory -NoNewWindow -PassThru `
          -RedirectStandardOutput $logPath -RedirectStandardError $errPath
        $timeoutMs = 0
        if ($request.timeoutMs) { $timeoutMs = [int]$request.timeoutMs }
        if ($timeoutMs -gt 0) {
          if (-not $proc.WaitForExit($timeoutMs)) {
            # /T: an installer spawns msiexec and helpers; killing only the
            # parent leaves the actual install running with nobody watching.
            & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null
            $timedOut = $true
          }
        }
        $proc.WaitForExit()
        if ($timedOut) { $exitCode = 124 } else { $exitCode = [int]$proc.ExitCode }
      } catch {
        Add-Content -LiteralPath $logPath -Value "[bridge] failed to start: $($_.Exception.Message)"
        $exitCode = 1
      } finally {
        # stderr into the same log, prefixed, so the client reads one file.
        if (Test-Path -LiteralPath $errPath) {
          try {
            $errors = Get-Content -Raw -LiteralPath $errPath
            if ($errors) {
              foreach ($line in ($errors -split "`r?`n")) {
                if ($line.Trim()) { Add-Content -LiteralPath $logPath -Value "[stderr] $line" -Encoding UTF8 }
              }
            }
          } catch { }
          Remove-Item -LiteralPath $errPath -Force -ErrorAction SilentlyContinue
        }

        $result = [ordered]@{
          id        = $id
          exitCode  = $exitCode
          timedOut  = $timedOut
          elevated  = $isAdmin
          startedAt = $startedAt.ToUniversalTime().ToString('o')
          endedAt   = (Get-Date).ToUniversalTime().ToString('o')
        }
        $tmp = "$resultPath.tmp"
        [System.IO.File]::WriteAllText($tmp, ($result | ConvertTo-Json -Compress), $script:utf8NoBom)
        Move-Item -LiteralPath $tmp -Destination $resultPath -Force
        Write-BridgeStatus -State 'listening'
      }
    }
  } catch {
    Add-Content -LiteralPath (Join-Path $Root 'bridge.log') -Value "$(Get-Date -Format o) loop error: $($_.Exception.Message)"
  }

  Start-Sleep -Milliseconds $PollMs
}
