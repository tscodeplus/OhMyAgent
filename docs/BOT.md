# Bot workers (experimental)

OhMyAgent can hand a long job to another machine over SSH. A chat message becomes a `worker_run`
dispatch; the worker runs a **harness** — one of the agent CLIs already installed there (`codex`,
`claude`, `pi`, `dsh`) — in a directory you allow; the job's status and last lines come back to the
chat. Nothing about the worker is remote-control: it is a shell command with a working directory
and a prompt on stdin.

This guide is for operators: how to set the Windows side up, what to put in `config.yaml`, how to
check that the two halves can see each other, and what to do when a job hangs. The design rationale
lives in `MyDocs/BOT_FEATURE_PLAN.md` (not in git).

**The whole layer is inert until you add a `bots:` section.** No repository, no table read, no
connection, no tool: a deployment that never configures it takes the single-agent path byte for
byte. That is a hard requirement, not a default.

## What runs where

| Piece                                 | Machine                                         | What it does                                                                     |
| ------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| OhMyAgent gateway                     | the phone (Termux) or wherever the gateway runs | decides to dispatch, keeps `worker_jobs`, returns the result                     |
| `ssh` client                          | the same machine                                | one `ssh` per dispatch, plus one per health probe                                |
| sshd                                  | the worker (Windows here)                       | accepts the connection on port **8022**                                          |
| `scripts/oma-runner.js` on the worker | the worker                                      | spawns the harness, pipes the prompt in, passes output and the exit code through |
| the harness CLI                       | the worker                                      | does the actual work                                                             |

The runner is deliberately dumb: it never parses harness output, so upgrading `codex` or `dsh`
never means touching it. It lives outside this repository — copy it to a stable path and point
`workers[].runner` at that path.

## Step 1 — Windows: sshd on 8022

OpenSSH Server is already installed on the reference box and the port is already changed, so this
step is usually a check rather than a change:

```powershell
# Elevated PowerShell
Get-Service sshd                      # Status must be Running, StartType Automatic
Select-String -Path C:\ProgramData\ssh\sshd_config -Pattern '^Port|^AuthorizedKeysFile'
```

Expected (on the reference box, port line first, authorized keys line 38):

```
1:Port 8022
38:AuthorizedKeysFile	.ssh/authorized_keys
87:Match Group administrators
88:       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
```

If the port is not 8022, either set it (`Port 8022`, then `Restart-Service sshd`) or write the real
port into `workers[].port`. There is **no 22 default** in the config schema: a worker on 22 is an
explicit `port: 22`, and a missing `port` means 8022.

### Where the public key goes

`AuthorizedKeysFile .ssh/authorized_keys` resolves to `C:\Users\<user>\.ssh\authorized_keys` — **unless
the login account is a member of the local `administrators` group**, which is the usual case for the
account someone is logged in as. Windows sshd then matches the `Match Group administrators` block and
reads a single machine-wide file instead:

```
C:\ProgramData\ssh\administrators_authorized_keys
```

Pick the file that matches the account, and give it the ACL sshd expects (this is the failure that
looks like a wrong key):

```powershell
icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r `
  /grant "Administrators:F" /grant "SYSTEM:F"
```

One line per key, no comments after the key blob.

### The far-side shell

sshd's `DefaultShell` decides what interprets the command line the gateway sends. The health probe
uses `a && echo … || echo …` chains, which work in:

- **PowerShell 7+** (`pwsh.exe`) — the reference box, `7.6.11`.
- **cmd.exe** — the OpenSSH default when `DefaultShell` is unset.

**PowerShell 5.1 does not support `&&`/`||`.** If that is your `DefaultShell`, the worker health
probe answers `unreachable` with the parser error in the reason line. Either upgrade to PowerShell 7 and point
`DefaultShell` at it, or leave `DefaultShell` at cmd.exe:

```powershell
# C:\ProgramData\ssh\sshd_config
DefaultShell C:\Program Files\PowerShell\7\pwsh.exe
# then
Restart-Service sshd
```

Also make sure `node` is on the **PATH the sshd session sees** — that is a machine-wide install, not
a per-user `nvm` shim. The probe's `node -v` check exists precisely to catch this.

## Step 2 — the phone: a key and a runner path

```bash
pkg install openssh
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_worker -N ''      # no passphrase: BatchMode cannot type one
cat ~/.ssh/id_ed25519_worker.pub                             # append this line on the worker
```

The runner is versioned in this repository as `scripts/oma-runner.js` — copy it to the worker once
(e.g. `E:/Tools/oma-runner/runner.js`) and keep it there; that path goes into `workers[].runner`.
Nothing about it is machine-specific: no paths, no credentials, no host names. It needs Node 18+
and the harness CLIs on the worker's `PATH`.

**Windows specifics it already handles**, both of which used to fail silently:

- an npm-installed CLI is a `.cmd` shim (`codex.cmd`, `claude.cmd`) and Node's `spawn` cannot run
  one (CreateProcess only appends `.exe`) — it resolves through `where.exe`, prefers a real `.exe`,
  and otherwise hands the command line to `cmd.exe`;
- because of that shim path, a multi-line prompt cannot travel as an argument, so **every** harness
  is fed on stdin (`pi` included: it used to take the prompt as argv).

Its contract, if you ever need to replace it:

| Property    | Behaviour                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| Prompt      | read from stdin (`--prompt-file -`) or a file. Never part of the command line.                                   |
| Output      | the harness's stdout/stderr, unmodified. The phone parses, not the runner.                                       |
| Exit code   | the harness's own. Runner errors use 90+ (90 unknown harness, 91 bad cwd, 92 spawn failure).                     |
| Diagnostics | `OMA-PID <pid>` and one `OMA-RUNNER {json}` line on **stderr**.                                                  |
| Cancel      | `node runner.js --kill <pid>` → the whole tree: `taskkill /T /F` on Windows, the child's process group on POSIX. |
| Input       | stdin is closed after the prompt, so an agent cannot wait for a human.                                           |

## Step 3 — `config.yaml`

Both keys are optional and both are parsed strictly: a typo fails startup instead of silently
leaving the layer half-configured.

```yaml
workers:
  - id: win-main
    host: '192.168.1.203'
    port: 8022 # default 8022; spell `22` out if you moved it back
    user: 'ThinkPad' # the Windows account, not the phone's
    key_path: '~/.ssh/id_ed25519_worker' # on the gateway machine
    host_key_checking: accept-new # accept-new (TOFU) | strict
    os: windows
    runner: 'E:/Tools/oma-runner/runner.js' # absolute path on the worker
    shell: node # what runs the runner; default node
    exec_shell: powershell # exec scripts: powershell (default) | bash
    harnesses: [codex, claude, pi, dsh, exec] # only what is actually installed there
    workspace_roots: ['E:/Code'] # cwd allowlist; a dispatch outside it is refused
    state_dir: 'E:/Tools/oma-runner/state' # the worker's own copy of a job (restart recovery)
    elevated_root: 'E:/Tools/oma-runner/elevated' # admin bridge; only if you installed it

bots:
  enabled: true
  items:
    - id: dev
      name: 小D
      agent: coder # must exist in agents:
      persona_append: 'Long work goes to worker_run, not the local shell.'
      channels:
        - { channel: feishu, chat: 'oc_xxxxxxxxxxxxxxxx' }
      memory_scope: 'bot:dev'
      workers: [win-main] # this bot may only dispatch here
      policy:
        max_concurrency: 2
        max_jobs_per_hour: 10
        max_wall_clock_ms: 1800000
        first_output_timeout_ms: 120000
        abort_on_auth_failure: true
        wake_on_completion: true # the job reports back; do not poll for it
        max_output_bytes: 8388608
```

Both new ceilings exist because one 15-minute turn was spent on them:

- `first_output_timeout_ms` (default 120000) kills a job that has written **nothing**, which is a
  harness stuck on a login prompt, an expired token or stdin. `max_wall_clock_ms` bounds a job that
  is working; this bounds one that never started. `0` disables it.
- `max_wall_clock_ms` is the ceiling for a _long_ job and the only way to raise it: the
  `worker_run` tool's `timeout_ms` can lower it per dispatch, never exceed it, so a sweep that
  legitimately needs an hour needs an hour here. Async dispatch (no `wait`) is the supported
  shape for one — `wait: true` is capped at 60 s, and polling `worker_status` is what a long job is
  for.
- A plain dispatch waits **30 s** for the job before returning: a 20–60 s harness job is the common
  case, and the call already owns the tool round, so the result comes back in the same call. Longer
  jobs return `Still running` immediately and finish through `wake_on_completion`.
- `wake_on_completion` (default true) is what replaces polling. When a job settles, the bot's
  conversation is woken with its verdict and output tail, runs one turn, and replies — the chat also
  gets the result card, but the _answer_ comes from the model that asked. This exists because of a
  measurement: one five-minute scan was followed by **60 `worker_status` calls**, i.e. 60 full model
  rounds against a 50-round tool budget, so the first turn hit the budget warning at 35 rounds and
  half-answered. A wake is one turn instead of sixty, and it is why the prompt no longer tells the
  bot to poll. Turn it off and the job still ends the same way; you just end up asking for the result
  yourself.
- `abort_on_auth_failure` (default true) ends a job the moment its log admits it cannot
  authenticate — claude's `api_retry … "error_status":401` and codex's `Failed to refresh token
… 403` are retried with backoff, so waiting only burns the budget. The job lands as `error` with
  `[plane] harness cannot authenticate` in its log, and the bot's prompt tells it to switch harness
  once instead of retrying the same one.

Notes that save an afternoon:

- `channels[].chat` is the exact chat id. `chat: "*"` is accepted **only** for `webui` — the
  operator's own browser; a Feishu/QQ wildcard would route every chat in the workspace to one bot.
- `workers[].workspace_roots` is enforced twice: the gateway checks it textually after
  resolving `..` (a `cwd` outside it is a recorded refusal, `rejected`, never a silent run), and
  the runner re-checks the **real path** on the worker with the same list, so a junction or
  symlink under a root cannot escape it. Update the worker's `oma-runner.js` together with the
  gateway: an older runner exits on the unknown `--workspace-root` flag.
- `bots[].agent` is cross-checked at boot. A bot pointing at a missing agent fails startup naming
  both ids.
- **Editing `bots:` or `workers:` is hot-reloaded** (`[bots] runtime reloaded` in the log). Jobs
  already running keep the policy they were admitted with; only the next dispatch sees the new
  values. A process that is not running yet (the phone rebooted) is covered by recovery, below.

### Bindings: where a chat's bot comes from

A chat is routed to a bot by one `bot_bindings` row, and the row records who wrote it
(`source`, migration v42):

| `source` | Written by                                                                           | Shows in the WebUI as |
| -------- | ------------------------------------------------------------------------------------ | --------------------- |
| `config` | the config sync, from that bot's `channels:` list                                    | `config.yaml`         |
| `user`   | a person, by claiming the chat in the WebUI inbox (`POST /api/bots/:botId/bindings`) | 手动认领 (`claimed`)  |

That column is what makes an unbind stick: on every boot and reload the sync upserts the
`channels:` entries as `config`, then deletes only the bot's `config` rows that `channels:` no
longer lists. A chat a human claimed is `user`, so the config sync never removes it.

**To unbind by editing `config.yaml`**, drop the entry from that bot's `channels:` list (or set
`channels: []`), then let the hot reload (or a restart) run:

```yaml
bots:
  items:
    - id: ops
      channels:
        - { channel: webui, chat: 'webui:D3It4MSg5cMni-6bix7Ij' } # delete this line
```

Two caveats: if the row says `user` (it was re-bound from the WebUI), editing the file will not
remove it - unbind it in the WebUI; and `chat: "*"` is only valid for `webui`. Deleting the whole
bot from `config.yaml` also removes its bindings through the schema's cascade.

Group chats are deliberately unsupported for now: a group message gets one polite refusal per
group per hour and nothing else is answered there.

## Step 4 — pre-flight, from the gateway machine

Before blaming the bot, run exactly what it runs. This is the whole probe, one round trip:

```bash
ssh -p 8022 -i ~/.ssh/id_ed25519_worker ThinkPad@192.168.1.203 "node -v && echo OMA-HEALTH-ok-node || echo OMA-HEALTH-missing-node && codex --version && echo OMA-HEALTH-ok-codex || echo OMA-HEALTH-missing-codex"
```

Expected (`codex` present): a version line, then the version again ahead of its marker —

```
v24.21.0
OMA-HEALTH-ok-node
codex-cli 0.160.0
OMA-HEALTH-ok-codex
```

A missing harness prints its own "not recognized" error to **stderr** and only
`OMA-HEALTH-missing-codex` to stdout. That is by design: `echo` markers are the one thing all three
far-side shells agree on.

Add `-o BatchMode=yes` to see failure the way the gateway will: `BatchMode` turns "no key" into an
immediate error instead of a password prompt nobody can answer.

Then a real dispatch, without OhMyAgent in the middle:

```bash
echo 'print the git status of this repo' | ssh -p 8022 -i ~/.ssh/id_ed25519_worker \
  ThinkPad@192.168.1.203 \
  'node E:/Tools/oma-runner/runner.js --harness codex --cwd E:/Code/shop --json --prompt-file -'
```

JSONL lines and exit code 0 mean the two halves are wired. Anything else is a Windows-side problem.

## Step 5 — the worker health probe

From the WebUI: **Settings → Bot → Workers → Test SSH** on a worker row. From a bot conversation
the model runs the same probe with the `worker_health` tool:

```
worker_health                 # every worker this bot may dispatch to
worker_health(worker="win-main")  # one worker
```

It runs the probe above once per worker and answers one line each:

```
Worker health:
· win-main — ok · node v24.21.0 · codex ✓ codex-cli 0.160.0 · dsh ✗
```

and, when a host is down:

```
· win-main — unreachable · node ✗ · codex ✗ · dsh ✗ · last seen 3m 12s ago · reason: ssh: connect to host 192.168.1.203 port 8022: Connection refused
```

- `ok` — `node` answered. This is "the worker can be driven", so a **missing harness does not
  downgrade it**: the harness is reported on its own and will fail only that harness's jobs.
- `unreachable` — no marker came back inside 15 s: sshd off, wrong port, rejected key, no `node` on
  the session's PATH, or a `DefaultShell` the probe cannot speak. The reason line carries ssh's own
  message, and `last seen …` says how long it has been that way.
- The verdict is written to `workers.status` / `workers.last_seen_at`, so it survives a restart and
  `unreachable` keeps the **last successful** sighting. The bot's prompt carries that status (and
  the last failed job's harness/reason) whenever it is not `ok`, so the model checks health before
  dispatching instead of rediscovering a dead worker by trial and error.

The same check is available to the model as the `worker_health` tool (read-only, no approval
prompt), which is what lets the agent answer "is the worker up?" without dispatching a job.

## When a job hangs

`worker_jobs` is the only truth. Everything the chat card shows is a projection of it.

```bash
export DB=~/.ohmyagent/data/app.db        # config.database.path
# pkg install sqlite   — if sqlite3 is not installed yet

sqlite3 "$DB" "SELECT id, status, worker_id, harness, cwd,
                      datetime(started_at/1000,'unixepoch','localtime') AS started
               FROM worker_jobs
               WHERE status IN ('queued','running');"
```

Read the answer like this:

| Row                                 | Meaning                                            | Next move                                                                               |
| ----------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `running`                           | the ssh channel is open and the harness is working | wait, or `worker_status` for the last lines                                             |
| `running` but the gateway restarted | should have become `orphaned` at boot              | if it did not, the process is gone — `worker_cancel` clears the row                     |
| `queued`                            | another job holds the same `(worker, cwd)`         | that is the serialisation guard, not a bug; the queue is bounded by `max_wall_clock_ms` |
| `orphaned`                          | the gateway stopped while the job was live         | the harness may still be running on Windows — see below                                 |
| `timeout` / `cancelled`             | the wall clock or a user ended it                  | nothing to do                                                                           |
| `rejected`                          | a guard refused it before any connection           | the reason is in the first line of `output_head`                                        |

Useful follow-ups:

```bash
# this chat's last five jobs
sqlite3 "$DB" "SELECT id, status, harness, started_at FROM worker_jobs
               WHERE channel='feishu' AND chat_id='oc_xxx' ORDER BY started_at DESC LIMIT 5;"

# the agent's own session id, for --resume
sqlite3 "$DB" "SELECT id, session_ref FROM worker_jobs WHERE id='job_xxxx';"

# worker verdicts
sqlite3 "$DB" "SELECT id, status, last_seen_at FROM workers;"
```

Output that outgrew the 8 KB head + 8 KB tail window is in
`~/.ohmyagent/data/worker-output/<jobId>.log`; `worker_output` pages it and the row's `output_full`
column holds the path.

## System-level installs: `worker_exec` and the elevation bridge

`worker_run` drives an agent CLI, and an agent CLI cannot acquire a token it does not already have.
So "install this for the whole machine" needs one documented command run **as the administrator** —
that is `worker_exec`, and it is the only tool that can carry `elevated: true`.

```
worker_exec(script="winget install --id Microsoft.VisualStudio.2022.BuildTools --silent", elevated=true)
worker_exec(script="Get-Service | Where-Object Status -eq 'Running' | Select-Object Name")
```

The script's interpreter is the worker's `exec_shell`: `powershell` by default, or `bash` on a
Linux/macOS box where you would rather not install `pwsh` (`powershell -EncodedCommand` on Windows,
`bash -s` on POSIX; the script itself always travels on stdin either way). The WebUI fills it from
the worker's `os` when you create one and still lets you override it. `bash` also means no
elevation: the bridge runs PowerShell, so an elevated `exec` job on a bash worker is refused
instead of being handed to the wrong interpreter. Both `--exec-shell` and the probe's `--check`
are runner features: an older copy on the worker answers with its usage text, so copy the current
`scripts/oma-runner.js` over after upgrading the gateway.

Three things gate it, and all three are yours to set:

| Gate                               | Where                                | Default |
| ---------------------------------- | ------------------------------------ | ------- |
| The job is an `exec`, not an agent | `worker_exec` only                   | —       |
| This bot may elevate               | `bots.items[].policy.allow_elevated` | `false` |
| This worker has a bridge           | `workers[].elevated_root`            | absent  |

**Install the bridge once, by hand, elevated** — this is the step a non-elevated process can never do
for itself, and it _is_ your consent to the privilege:

```powershell
# Copy both scripts to the worker first (e.g. E:\Tools\oma-runner\), then in an
# elevated PowerShell:
powershell -NoProfile -ExecutionPolicy Bypass -File E:\Tools\oma-runner\oma-elevated-install.ps1
Get-Content E:\Tools\oma-runner\elevated\bridge.json   # elevated: true means it works
```

What that buys and what it costs, plainly:

- the installer registers a scheduled task (`OhMyAgentElevated`, at logon, **highest privileges**)
  that runs `oma-elevated.ps1`; the task, not the gateway, holds the administrator token, so nothing
  appears on screen and nothing has to be clicked during a job;
- requests are one JSON file in `<elevated_root>\inbox`, executed **one at a time**, with output
  streamed to `<elevated_root>\outbox\<jobId>.log` and the verdict in `<jobId>.json`;
- **whoever can write that inbox runs code as Administrator.** The installer removes inherited
  permissions and grants Modify only to your account and Administrators. Treat the folder as equal to
  your password;
- revoke with `Unregister-ScheduledTask -TaskName OhMyAgentElevated -Confirm:$false`.

If the bridge is missing, an elevated job is refused at admission (`elevation_not_configured`) and a
job that somehow reaches the runner anyway exits 95 with "the elevation bridge has not picked up"
in the log — never a UAC prompt nobody answers.

## After a reboot: what happens to jobs that were running

A dispatch is one phone-side process watching one worker-side process. When the phone restarts, the
worker usually does not: `oma-runner` keeps its child running and keeps writing. Since every job now
carries `--job-id` and `--state-dir`, the worker also keeps `<jobId>.log` and `<jobId>.json` (start
time, pid, then the exit code), and boot asks before it gives up:

| What the worker says               | What recovery does                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| finished (exit code recorded)      | settles the row with the real status, exit code and tail, then wakes the chat — you get the answer late, not a shrug |
| still running (pid alive)          | keeps the row `running`, re-attaches, probes every 20 s, settles and wakes when it ends (watched up to 2 h)          |
| no state file at all               | leaves the boot sweep's `orphaned` and the wake says the outcome is unknown                                          |
| state file, no exit code, pid gone | `orphaned` with `runner_vanished` — the runner itself was killed, so nobody knows                                    |
| was still `queued`                 | nothing ever ran: `never_started`, and the wake says re-dispatching is safe                                          |

Nothing is re-dispatched automatically. Re-running an installer that may already have finished is a
worse outcome than reporting it late, and the operator can always ask again.

The log lines to look for: `[bots] interrupted jobs probed`, `re-attached to a job still running on
the worker`, `interrupted job settled from the worker state file`.

## Stopping a job

From a bot conversation the model has `worker_status` and `worker_cancel`:

```
worker_status(job_id="job_xxxxxxxx")   # status + last lines
worker_cancel(job_id="job_xxxxxxxx")   # SIGTERM to the ssh channel, SIGKILL after 5 s
```

On the WebUI board the task card's stop control does the same (a long press, or a right click on
desktop). A kill closes the channel, which is not the same as killing the harness. If the process
is still there on Windows (the `orphaned` case), stop it there:

```powershell
node E:/Tools/oma-runner/runner.js --kill <pid>     # taskkill /pid <pid> /T /F
taskkill /PID <pid> /T /F                           # the same thing, by hand
Get-Process codex, claude, node                     # find the pid when it was lost
```

`/T` matters: a harness that started tests or shells has children, and killing only the parent
leaves them holding the directory.

## Failure modes at a glance

| Symptom                                                         | Likely cause                                                | Fix                                                                                  |
| --------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| health probe says `unreachable`, reason `Connection refused`    | sshd stopped, or `port` wrong                               | `Get-Service sshd`, check `Port` in `sshd_config`                                    |
| `unreachable`, reason `Permission denied (publickey)`           | wrong `authorized_keys` file, or no `BatchMode`-usable key  | admin account → `C:\ProgramData\ssh\administrators_authorized_keys` + ACL            |
| `unreachable`, reason mentions `&&` / parser error              | `DefaultShell` is PowerShell 5.1                            | use PowerShell 7 or cmd.exe                                                          |
| `ok` on the worker, `node ✗` in the health probe                | `node` missing from the session's PATH                      | machine-wide Node install                                                            |
| harness row `✗`                                                 | CLI not installed, or not on PATH                           | install it, or drop it from `workers[].harnesses`                                    |
| job `rejected` with `cwd_outside_workspace_roots`               | `cwd` outside `workspace_roots`                             | widen the allowlist, not the job                                                     |
| job `rejected` with `concurrency_limit` / `hourly_limit`        | `bot.policy` circuit breaker                                | wait, or raise the limit deliberately                                                |
| chat answers as the plain agent                                 | this chat is not bound to the bot                           | claim it in the WebUI inbox, or add it under that bot's `channels:` in `config.yaml` |
| `unreachable`, reason `Failed to connect to new control master` | the **gateway** runs on Windows; its `ssh` cannot multiplex | run the gateway on the phone/Linux — see below                                       |

Log lines worth grepping: `[bots] worker health probe`, `[bots] worker job starting`,
`[bots] worker job finished`, `[bots] worker dispatch rejected`.

### If the gateway itself runs on Windows

The transport asks `ssh` for connection multiplexing (`ControlMaster=auto` plus a private socket
directory), which is what makes the second dispatch to the same worker cost ~30 ms instead of a
handshake. Win32-OpenSSH does not implement the channel that carries it: with this repository's
transport arguments, every command fails with

```
mm_send_fd: sendmsg(2): Broken pipe
mux_client_request_session: send_fds failed
Failed to connect to new control master
```

while the same command with `-o ControlMaster=no` works. That is an environment limit, not a
configuration mistake — the reference topology runs the gateway on the phone, where OpenSSH
multiplexes normally. Until `workers:` grows a switch for it, a Windows-hosted gateway reports every
worker `unreachable` with that reason line (and the health probe says exactly why).
