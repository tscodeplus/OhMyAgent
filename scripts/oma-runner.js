#!/usr/bin/env node
/**
 * oma-runner — the Windows half of OhMyAgent's Bot worker plane.
 *
 * Contract (design: MyDocs/BOT_FEATURE_PLAN.md §7.2):
 *   spawn one harness CLI in a directory, pass the prompt on stdin (or argv for
 *   harnesses that only take it positionally), and pass stdout/stderr/exit code
 *   through untouched. It never parses harness output: parsing lives on the
 *   phone side, so upgrading codex/claude/pi/dsh never touches this file.
 *
 * Usage:
 *   node runner.js --harness codex --cwd /path/to/project --prompt-file - < prompt.txt
 *   node runner.js --harness claude --cwd /path/to/project --resume <session-id>
 *   node runner.js --exec-file - --cwd <dir> < script.ps1   # one PowerShell script
 *   node runner.js --exec-file - --exec-shell bash < s.sh     # …or a bash script
 *   node runner.js --check --exec-shell powershell             # can exec run here?
 *   node runner.js --exec-file - --elevated <root> < s.ps1   # …through the admin bridge
 *   node runner.js --probe --job-id <id> --state-dir <dir>   # what became of a job
 *   node runner.js --kill <pid>              # taskkill /T /F, used by worker_cancel
 *   node runner.js --list                    # print the supported harness table
 *   node runner.js --exec "node -e ..." ...  # plumbing self-test, no real agent
 *
 * Exit codes:
 *   child's own code on success; 90 unknown harness, 91 bad cwd, 92 spawn failure,
 *   93 prompt read failure, 94 usage error, 124 self-imposed timeout.
 *
 * Machine-readable stderr lines (prefixed, so the phone side can key on them without
 * parsing prose):
 *   OMA-PID <pid>          the child pid (worker_cancel uses it to taskkill /T)
 *   OMA-RUNNER <json>      one line, at start: {harness, cwd, resume, argv}
 */

'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { readFileSync, existsSync, realpathSync } = fs;

/**
 * Last `bytes` of a file, minus the partial first line.
 *
 * The probe hands the phone a bounded tail of the runner's own log; reading the
 * whole file would pull a 200 MB installer log over the wire to answer "did it
 * finish, and what did it say last".
 */
function readTail(file, bytes) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  }
}
const path = require('node:path');

const EXIT_UNKNOWN_HARNESS = 90;
const EXIT_BAD_CWD = 91;
const EXIT_SPAWN_FAILED = 92;
const EXIT_PROMPT_FAILED = 93;
const EXIT_USAGE = 94;
const EXIT_TIMEOUT = 124;
const EXIT_ELEVATED = 95;

/** Windows CreateProcess caps the whole command line; keep argv prompts well under it. */
const MAX_ARGV_PROMPT_BYTES = 24 * 1024;

/**
 * Permission-bypass flags are fixed here on purpose: the operator runs every
 * harness with Full Access (design §15.2). Flipping this table is the only way
 * to reintroduce approvals, and that should be a conscious edit, not a config typo.
 */
const HARNESSES = {
  codex: {
    bin: 'codex',
    // `-` as the prompt argument makes codex exec read instructions from stdin.
    build: (o) => {
      const argv = ['exec', '--json', '--skip-git-repo-check', '-C', o.cwd];
      if (o.resume) argv.push('resume', o.resume);
      argv.push('--dangerously-bypass-approvals-and-sandbox', '-');
      return argv;
    },
    promptVia: 'stdin',
    resumeSupported: true,
  },
  claude: {
    bin: 'claude',
    build: (o) => {
      const argv = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
      ];
      if (o.resume) argv.push('--resume', o.resume);
      return argv;
    },
    promptVia: 'stdin',
    resumeSupported: true,
  },
  pi: {
    bin: 'pi',
    // `-p` reads the prompt from stdin when no positional message is given
    // (verified: `printf 'reply PIOK' | pi -p`). Stdin matters on Windows:
    // an npm-installed CLI is a `.cmd` shim that can only be spawned through
    // cmd.exe, and cmd.exe cannot carry a newline inside an argument.
    build: (o) => {
      const argv = ['-p', '--mode', 'json'];
      if (o.resume) argv.push('--session-id', o.resume);
      return argv;
    },
    promptVia: 'stdin',
    resumeSupported: true,
  },
  dsh: {
    bin: 'dsh',
    // headless profile: no WebUI, no attachments — unaffected by the Termux anchors.
    build: (o) => {
      const argv = ['--profile', 'headless', '--json'];
      if (o.resume) argv.push('--session-id', o.resume);
      return argv;
    },
    promptVia: 'stdin',
    resumeSupported: true,
  },
};

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

function usage(message) {
  const text =
    'oma-runner — run one harness in one directory and pass the stream through\n\n' +
    '  node runner.js --harness <codex|claude|pi|dsh> --cwd <dir> [--json]\n' +
    '                [--resume <session-id>] [--prompt-file <path|->] [--timeout-ms <n>]\n' +
    '                [--workspace-root <dir>]...  # repeat the gateway allowlist\n' +
    '  node runner.js --exec <json-argv> [--cwd <dir>]        # plumbing self-test\n' +
    '  node runner.js --exec-file <path|-> [--cwd <dir>] [--elevated <root>]\n' +
    '                [--exec-shell powershell|bash] [--job-id <id>] [--state-dir <dir>] [--timeout-ms <n>]\n' +
    '                [--workspace-root <dir>]...\n' +
    '  node runner.js --check [--exec-shell powershell|bash] [--elevated <root>]\n' +
    '                                    # pre-flight: is the exec interpreter (and bridge) usable?\n' +
    '  node runner.js --probe --job-id <id> [--state-dir <dir>] [--elevated <root>]\n' +
    '  node runner.js --prune-state <dir>                     # retention, normally automatic\n' +
    '  node runner.js --kill <pid>\n' +
    '  node runner.js --list\n';
  if (message) process.stderr.write(`oma-runner: ${message}\n`);
  process.stderr.write(text);
  process.exit(EXIT_USAGE);
}

function parseArgv(argv) {
  const out = {
    json: false,
    harness: null,
    cwd: process.cwd(),
    resume: null,
    promptFile: '-',
    exec: null,
    execFile: null,
    /** Interpreter for --exec-file: null = PowerShell, the historical default. */
    execShell: null,
    check: false,
    elevatedRoot: null,
    jobId: null,
    stateDir: null,
    // Repeated `--workspace-root`: the same allowlist the gateway checked
    // textually, so the realpath check below can compare against it.
    workspaceRoots: [],
    probe: false,
    pruneState: null,
    kill: null,
    timeoutMs: 0,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) usage(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--harness':
        out.harness = next();
        break;
      case '--cwd':
        out.cwd = next();
        break;
      case '--resume':
        out.resume = next();
        break;
      case '--prompt-file':
        out.promptFile = next();
        break;
      case '--exec':
        out.exec = next();
        break;
      case '--exec-file':
        out.execFile = next();
        break;
      case '--exec-shell': {
        const value = next();
        if (value !== 'powershell' && value !== 'bash') {
          usage(`--exec-shell must be powershell or bash (got ${value})`);
        }
        out.execShell = value;
        break;
      }
      case '--check':
        out.check = true;
        break;
      case '--elevated':
        out.elevatedRoot = next();
        break;
      case '--job-id':
        out.jobId = next();
        break;
      case '--state-dir':
        out.stateDir = next();
        break;
      case '--workspace-root':
        out.workspaceRoots.push(next());
        break;
      case '--probe':
        out.probe = true;
        break;
      case '--prune-state':
        out.pruneState = next();
        break;
      case '--kill':
        out.kill = next();
        break;
      case '--timeout-ms':
        out.timeoutMs = Number(next()) || 0;
        break;
      case '--json':
        out.json = true;
        break;
      case '--list':
        out.list = true;
        break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        usage(`unknown argument ${arg}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// prompt + cwd
// ---------------------------------------------------------------------------

/**
 * Read the prompt.
 *
 * `readFileSync(0)` is not portable here: on Windows a piped stdin often reads
 * back empty (the pipe is not a regular file), which silently dispatched an
 * empty prompt. Collect the stream instead, and treat a TTY as "no prompt" so
 * an interactive run cannot hang waiting for a human on the phone side.
 */
function readPrompt(spec) {
  return new Promise((resolve) => {
    if (spec !== '-') {
      try {
        resolve(readFileSync(path.resolve(spec), 'utf8'));
      } catch (err) {
        process.stderr.write(
          `oma-runner: cannot read prompt file (${spec}): ${err && err.message}\n`,
        );
        process.exit(EXIT_PROMPT_FAILED);
      }
      return;
    }
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', (err) => {
      process.stderr.write(`oma-runner: cannot read stdin prompt: ${err && err.message}\n`);
      process.exit(EXIT_PROMPT_FAILED);
    });
    process.stdin.resume();
  });
}

/** Bad cwd must fail here, before anything is spawned (design §5.4 rejection path). */
function withinRoot(real, root) {
  const relative = path.relative(root, real);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Resolve the job's cwd, and - when the gateway sent its allowlist - repeat the
 * boundary check against the *real* path.
 *
 * The gateway's own check is textual (the remote path does not exist on the
 * phone), so a junction or symlink under a workspace root can point anywhere.
 * This side resolves it for real, which is the only place that can catch that.
 * No `--workspace-root` means an older gateway: keep the historical behaviour.
 */
function resolveCwd(dir, roots = []) {
  let real;
  try {
    real = realpathSync(path.resolve(dir));
    if (!existsSync(real)) throw new Error('does not exist');
  } catch (err) {
    process.stderr.write(`oma-runner: bad cwd ${dir}: ${err && err.message}\n`);
    process.exit(EXIT_BAD_CWD);
  }
  if (roots.length > 0) {
    const caseInsensitive = process.platform === 'win32';
    const candidate = caseInsensitive ? real.toLowerCase() : real;
    const allowed = roots.some((root) => {
      let realRoot;
      try {
        realRoot = realpathSync(path.resolve(root));
      } catch {
        // A root that does not exist on this worker cannot authorise anything.
        return false;
      }
      return withinRoot(candidate, caseInsensitive ? realRoot.toLowerCase() : realRoot);
    });
    if (!allowed) {
      process.stderr.write(
        `oma-runner: cwd ${real} is outside every --workspace-root (${roots.join(', ')})\n`,
      );
      process.exit(EXIT_BAD_CWD);
    }
  }
  return real;
}

// ---------------------------------------------------------------------------
// kill
// ---------------------------------------------------------------------------

function killTree(pid) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return 1;

  if (process.platform === 'win32') {
    // /T kills the harness's own children too (a codex run spawns shells and tests).
    const killer = spawn('taskkill', ['/pid', String(target), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('exit', (code) => process.exit(code === 0 ? 0 : 1));
    killer.on('error', () => process.exit(1));
    return 0;
  }

  // POSIX has no taskkill: the child is spawned detached (its own process
  // group), so signalling the negative pid reaches the whole tree — the same
  // guarantee /T gives on Windows. The bare pid is the fallback for a group
  // that is already gone.
  try {
    process.kill(-target, 'SIGKILL');
  } catch {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      return 1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Windows executable resolution
// ---------------------------------------------------------------------------
//
// `spawn('codex')` fails with ENOENT on Windows even when `codex` is on PATH: an
// npm-installed CLI is a `.cmd` shim, and CreateProcess only ever appends `.exe`.
// The shim must therefore be run through cmd.exe. `where.exe` decides which one
// exists — an `.exe` (a real binary, or the harness's own installer) is always
// preferred because it needs no shell and no quoting.

/** cmd.exe quoting for one argument: plain double quotes, since Node's shell adds the outer pair. */
function quoteForCmd(arg) {
  return '"' + String(arg) + '"';
}

/**
 * Arguments a cmd.exe shim cannot carry. `%` expands on the command line and
 * cannot be escaped there, and cmd has no way to put a newline inside an
 * argument — so a value like that is refused instead of silently mangled. (The
 * prompt always travels on stdin for that reason: `pi` used to take it as argv.)
 */
function cmdUnsafe(arg) {
  return /["%\r\n]/.test(String(arg));
}

/**
 * Decide how to start `bin` on this platform.
 *
 * Returns `{ command, argv }` ready for spawn(): unchanged on POSIX and for a
 * real `.exe`, and a cmd.exe wrapper (`/d /s /c "<quoted line>"`) for a
 * `.cmd`/`.bat` shim. `resolved` is reported on stderr so a phone-side failure
 * says which shim was picked.
 */
function resolveExecutable(bin, argv) {
  if (process.platform !== 'win32') return { command: bin, argv, resolved: null };

  let found = [];
  try {
    const out = spawnSync('where.exe', [bin], { encoding: 'utf8', windowsHide: true });
    found = String(out.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    found = [];
  }

  const exe = found.find((p) => /\.exe$/i.test(p));
  if (exe) return { command: exe, argv, resolved: exe };

  const shim = found.find((p) => /\.(cmd|bat)$/i.test(p));
  if (!shim) {
    // Nothing shim-like: let cmd attempt a bare-name lookup so the error still
    // names the harness (ENOENT from spawn would name the path instead).
    return { command: bin, argv, resolved: null };
  }

  const unsupported = argv.find(cmdUnsafe);
  if (unsupported !== undefined) {
    throw new Error(
      `argument cannot be passed through a .cmd shim on Windows (contains " % or a newline): ${JSON.stringify(
        String(unsupported).slice(0, 80),
      )}`,
    );
  }

  // One command line, handed to cmd.exe by Node's own `shell: true`: Node adds
  // the outer quotes that /s expects, which is what manual `/c "..."` argv
  // quoting gets wrong (cmd then reads the escaped inner quotes literally).
  return {
    command: [shim, ...argv].map(quoteForCmd).join(' '),
    argv: [],
    resolved: shim,
    shell: true,
  };
}

// ---------------------------------------------------------------------------
// state files (what a restart reads back)
// ---------------------------------------------------------------------------

/**
 * How many finished jobs to keep on the worker: two files each (state + log), so
 * 200 jobs is a few MB and enough to answer every question an interrupted chat
 * can still ask. Older than the window goes even inside the count — two jobs a
 * day for a year is not worth carrying on a machine we may ask about disk space.
 */
const STATE_KEEP_JOBS = 200;
const STATE_KEEP_DAYS = 7;

/**
 * Delete old state/log pairs.
 *
 * Nobody prunes the state dir by hand, and an ops bot runs a handful of jobs a
 * day forever: without this the directory grows until it is the disk problem the
 * bot is supposed to be reporting. Retention is grouped by job id so a pair never
 * half-survives — a leftover `.log` with no `.json` would make the probe report a
 * job it cannot read.
 */
function pruneStateDir(dir, opts = {}) {
  const keepJobs = opts.keepJobs ?? STATE_KEEP_JOBS;
  const keepDays = opts.keepDays ?? STATE_KEEP_DAYS;
  const now = opts.now ?? Date.now();
  const maxAgeMs = keepDays * 24 * 60 * 60 * 1000;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { deleted: 0, kept: 0, jobs: 0 };
  }
  const groups = new Map();
  for (const name of entries) {
    const full = path.join(dir, name);
    if (name.endsWith('.tmp')) {
      // A crash mid-rename leaves these; they belong to no job.
      try {
        if (now - fs.statSync(full).mtimeMs > maxAgeMs) fs.unlinkSync(full);
      } catch {
        /* raced with another prune */
      }
      continue;
    }
    const match = /^(.+)\.(json|log)$/.exec(name);
    if (!match) continue;
    const group = groups.get(match[1]) ?? { files: [], mtime: 0 };
    try {
      group.mtime = Math.max(group.mtime, fs.statSync(full).mtimeMs);
    } catch {
      continue;
    }
    group.files.push(full);
    groups.set(match[1], group);
  }
  const ordered = [...groups.values()].sort((a, b) => b.mtime - a.mtime);
  let deleted = 0;
  let kept = 0;
  ordered.forEach((group, index) => {
    const stale = index >= keepJobs || now - group.mtime > maxAgeMs;
    for (const file of group.files) {
      if (!stale) {
        kept += 1;
        continue;
      }
      try {
        fs.unlinkSync(file);
        deleted += 1;
      } catch {
        /* already gone */
      }
    }
  });
  return { deleted, kept, jobs: Math.min(ordered.length, keepJobs) };
}

function pruneCommand(dir) {
  const resolved = path.resolve(dir);
  const result = pruneStateDir(resolved);
  process.stdout.write(`pruned ${result.deleted} file(s), kept ${result.kept} in ${resolved}\n`);
}

/**
 * Keep a copy of this job on the worker's own disk.
 *
 * The phone's spill file stops at the last line it *received* — a restart loses
 * the rest, and with it the answer. `<state_dir>\<jobId>.log` keeps writing
 * regardless, and `<jobId>.json` records the terminal state atomically, so a
 * probe after a restart can say "success, exit 0, and here is the end of it"
 * instead of "unknown".
 *
 * No state dir configured is a supported mode (older workers, quick tests): the
 * recorder becomes a no-op and recovery simply has nothing to read.
 */
function createStateRecorder(opts) {
  const enabled = Boolean(opts.stateDir && opts.jobId);
  if (!enabled) {
    return { write: () => {}, start: () => {}, end: () => {}, close: () => {} };
  }
  const dir = path.resolve(opts.stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, `${opts.jobId}.log`);
  const statePath = path.join(dir, `${opts.jobId}.json`);
  const fd = fs.openSync(logPath, 'a');
  const startedAt = Date.now();
  let closed = false;
  let lastPid = null;

  const writeState = (state) => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8');
    fs.renameSync(tmp, statePath);
  };
  writeState({ startedAt, endedAt: null, exitCode: null, pid: null, jobId: opts.jobId });

  return {
    write: (chunk) => {
      if (closed) return;
      try {
        fs.writeSync(fd, chunk);
      } catch {
        /* disk full is not a reason to kill the job */
      }
    },
    start: (pid) => {
      lastPid = pid;
      writeState({ startedAt, endedAt: null, exitCode: null, pid, jobId: opts.jobId });
    },
    end: (exitCode) => {
      if (closed) return;
      closed = true;
      writeState({ startedAt, endedAt: Date.now(), exitCode, pid: lastPid, jobId: opts.jobId });
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      // Every finished job is the right moment to prune: it is the only point
      // where the directory is known to be quiescent, and a job that never ends
      // (killed with the phone) leaves the next job to do it.
      try {
        pruneStateDir(dir);
      } catch {
        /* retention must never fail a job */
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    },
  };
}

/**
 * Parse a JSON file the bridge wrote.
 *
 * Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a **BOM**, and
 * `JSON.parse` refuses one. That is not cosmetic: the client polled a result it
 * could not read and held the ssh channel open until the plane's wall clock —
 * the exact "job finished, chat never told" symptom this whole path exists to
 * remove. Unknown bytes at the front are stripped, not trusted.
 */
function parseJsonFile(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

/** Alive check that also answers for a process we may not signal (EPERM = alive). */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * `--probe`: one JSON line describing a job's state files.
 *
 * Always exits 0 — the probe answers "nothing here" as `{"found":false}`, which
 * the phone treats as "no better information than the row already has" rather
 * than as a transport error it should retry.
 */
/**
 * Ask the elevation bridge about a job instead of the state files.
 *
 * An elevated job is not a child of the ssh session — the bridge task owns it — so
 * it keeps running when the phone disappears, and its verdict lands in
 * `<root>\outbox\<jobId>.json`. This is the only case where "survives a restart"
 * is literally true on Windows: sshd kills the session's whole process tree
 * (verified: a `Start-Process` child dies with the connection), so an unprivileged
 * job cannot outlive the phone and is reported as lost instead of guessed at.
 */
function probeBridge(root, id) {
  const base = path.resolve(root);
  const outbox = path.join(base, 'outbox');
  const inbox = path.join(base, 'inbox');
  const done = path.join(base, 'done');
  const resultPath = path.join(outbox, `${id}.json`);
  const logPath = path.join(outbox, `${id}.log`);

  if (!existsSync(base)) return { found: false, error: 'no elevation bridge' };

  if (existsSync(resultPath)) {
    let result = null;
    try {
      result = parseJsonFile(resultPath);
    } catch {
      result = null;
    }
    const endedAt =
      result && typeof result.endedAt === 'string' ? Date.parse(result.endedAt) : null;
    return {
      found: true,
      alive: false,
      pid: null,
      startedAt:
        result && typeof result.startedAt === 'string' ? Date.parse(result.startedAt) : null,
      endedAt: Number.isFinite(endedAt) ? endedAt : null,
      exitCode: result && typeof result.exitCode === 'number' ? result.exitCode : null,
      tail: readTail(logPath, PROBE_TAIL_BYTES),
      via: 'bridge',
    };
  }

  // Claimed (moved to done/) means the bridge is running it; still in inbox/ means
  // it is queued behind another elevated job.
  const claimed = existsSync(path.join(done, `${id}.request.json`));
  const queued = existsSync(path.join(inbox, `${id}.json`));
  if (claimed || queued) {
    return {
      found: true,
      alive: true,
      pid: null,
      startedAt: null,
      endedAt: null,
      exitCode: null,
      tail: readTail(logPath, PROBE_TAIL_BYTES),
      via: 'bridge',
    };
  }
  return { found: false, via: 'bridge' };
}

function probe(opts) {
  const answer = (value) => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  if (!opts.jobId || (!opts.stateDir && !opts.elevatedRoot)) {
    answer({ found: false, error: 'probe needs --job-id and --state-dir' });
    return;
  }
  // State file first: an unprivileged job records its own verdict there. Only an
  // elevated job has nothing there — the bridge owns that process.
  if (opts.elevatedRoot) {
    const bridged = probeBridge(opts.elevatedRoot, opts.jobId);
    if (bridged.found) {
      answer(bridged);
      return;
    }
  }
  const dir = path.resolve(opts.stateDir);
  const statePath = path.join(dir, `${opts.jobId}.json`);
  if (!existsSync(statePath)) {
    answer({ found: false });
    return;
  }
  let state;
  try {
    state = parseJsonFile(statePath);
  } catch (err) {
    answer({ found: false, error: `unreadable state: ${err && err.message}` });
    return;
  }
  const endedAt = typeof state.endedAt === 'number' ? state.endedAt : null;
  const pid = typeof state.pid === 'number' ? state.pid : null;
  answer({
    found: true,
    alive: endedAt === null && processAlive(pid),
    pid,
    startedAt: typeof state.startedAt === 'number' ? state.startedAt : null,
    endedAt,
    exitCode: typeof state.exitCode === 'number' ? state.exitCode : null,
    logBytes: (() => {
      try {
        return fs.statSync(path.join(dir, `${opts.jobId}.log`)).size;
      } catch {
        return 0;
      }
    })(),
    tail: readTail(path.join(dir, `${opts.jobId}.log`), PROBE_TAIL_BYTES),
  });
}

/** Bounded tail handed back by `--probe` (the phone summarises it further). */
const PROBE_TAIL_BYTES = 6000;

// ---------------------------------------------------------------------------
// elevated execution (the administrator bridge)
// ---------------------------------------------------------------------------

const ELEVATED_PICKUP_MS = 60_000;
const ELEVATED_POLL_MS = 400;

function readLogChunk(file, offset) {
  try {
    const size = fs.statSync(file).size;
    if (size <= offset) return { text: '', offset };
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(size - offset);
    fs.readSync(fd, buffer, 0, buffer.length, offset);
    fs.closeSync(fd);
    return { text: buffer.toString('utf8'), offset: size };
  } catch {
    return { text: '', offset };
  }
}

/**
 * Hand one script to the administrator bridge and follow its log.
 *
 * The runner deliberately does **not** try to elevate itself: a non-elevated
 * process cannot, and the usual answer (a UAC prompt) is a dialog on a screen
 * nobody is looking at. The bridge is the operator's one-time consent — a task
 * that already runs with an administrator token — and this function is its
 * client: drop a request, stream the log, wait for the verdict.
 */
async function runElevated(opts, script, recorder) {
  const root = path.resolve(opts.elevatedRoot);
  const inbox = path.join(root, 'inbox');
  const outbox = path.join(root, 'outbox');
  const id = opts.jobId || `job_${Date.now().toString(36)}`;
  const requestPath = path.join(inbox, `${id}.json`);
  const resultPath = path.join(outbox, `${id}.json`);
  const logPath = path.join(outbox, `${id}.log`);

  if (!existsSync(inbox)) {
    process.stderr.write(
      `oma-runner: elevation bridge not installed at ${root} — run oma-elevated-install.ps1 ` +
        'as administrator on the worker once\n',
    );
    process.exit(EXIT_ELEVATED);
  }

  const request = {
    id,
    cwd: opts.cwd,
    // UTF-8 base64 of the script: the bridge decodes and runs it with
    // -EncodedCommand, so no quoting layer ever sees the text (§7.1).
    script: Buffer.from(script, 'utf8').toString('base64'),
    timeoutMs: opts.timeoutMs,
    requestedAt: Date.now(),
  };
  const tmp = `${requestPath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(request)}\n`, 'utf8');
  fs.renameSync(tmp, requestPath);
  process.stderr.write(`OMA-ELEVATED-REQUEST ${JSON.stringify({ id, root })}\n`);

  let offset = 0;
  const startedAt = Date.now();
  for (;;) {
    const chunk = readLogChunk(logPath, offset);
    if (chunk.text) {
      offset = chunk.offset;
      recorder.write(chunk.text);
      process.stdout.write(chunk.text);
    }
    if (existsSync(resultPath)) {
      let result;
      try {
        result = parseJsonFile(resultPath);
      } catch {
        result = null;
      }
      if (result && typeof result === 'object') {
        // One more drain: the bridge may have written the verdict and the last
        // log line in either order.
        const rest = readLogChunk(logPath, offset);
        if (rest.text) {
          recorder.write(rest.text);
          process.stdout.write(rest.text);
        }
        const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 1;
        process.stderr.write(
          `OMA-ELEVATED-DONE ${JSON.stringify({
            id,
            exitCode,
            timedOut: result.timedOut === true,
            elevated: true,
          })}\n`,
        );
        recorder.end(exitCode);
        process.stdout.write('', () => process.exit(exitCode));
        return;
      }
    }
    if (opts.timeoutMs > 0 && Date.now() - startedAt > opts.timeoutMs) {
      process.stderr.write(`oma-runner: elevated job timed out after ${opts.timeoutMs}ms\n`);
      recorder.end(EXIT_TIMEOUT);
      process.exit(EXIT_TIMEOUT);
    }
    if (Date.now() - startedAt > ELEVATED_PICKUP_MS && existsSync(requestPath)) {
      // Still sitting in the inbox means no bridge is running. Say so by name —
      // "installer failed" would send the operator to the wrong place.
      process.stderr.write(
        `oma-runner: the elevation bridge has not picked up ${id} after ${ELEVATED_PICKUP_MS}ms — ` +
          'is the OhMyAgentElevated task running (oma-elevated-install.ps1)?\n',
      );
      try {
        fs.unlinkSync(requestPath);
      } catch {
        /* raced with the bridge */
      }
      recorder.end(EXIT_ELEVATED);
      process.exit(EXIT_ELEVATED);
    }
    await new Promise((resolve) => setTimeout(resolve, ELEVATED_POLL_MS));
  }
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

/**
 * Run one `exec` script: PowerShell by default, bash when the worker says so.
 *
 * The interpreter is `workers[].exec_shell`, passed as `--exec-shell` by the
 * plane, not inferred from the platform: a Linux host usually has bash and
 * rarely pwsh, a Windows host has PowerShell and maybe Git Bash, and the
 * elevation bridge is PowerShell-only either way.
 *
 * PowerShell: `-EncodedCommand` takes base64 of UTF-16LE, which is the only form
 * where nothing — quotes, `$`, a newline, a Chinese path — can be re-read as
 * shell syntax on the way in. Bash: `bash -s` reads the script from stdin, the
 * same property for the same reason (it never reaches the command line).
 * Output is passed through untouched, exactly like a harness's: the phone parses
 * it either way, and the plane's spill/tail logic never learns that this job had
 * no agent in it.
 */
async function runScript(opts, script, cwd, recorder) {
  const execShell = opts.execShell === 'bash' ? 'bash' : 'powershell';
  const bin =
    execShell === 'bash' ? 'bash' : process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  // `powershell -EncodedCommand` with a redirected stderr serialises its progress
  // records as a CLIXML document, which lands in the job log as `#< CLIXML` plus
  // an <Objs> blob in mojibake. It is noise about *our* invocation, not about the
  // command, so it is switched off in the script preamble instead of filtered out
  // of the output (a filter would risk eating a real error).
  // `[Console]::OutputEncoding`: stdout here is a pipe, so Windows PowerShell
  // falls back to the console's ANSI code page (936 on a Chinese system) and
  // every non-ASCII character leaves as invalid UTF-8 - the `����` a job tail
  // showed for a `Get-ChildItem` date. The gateway reads the stream as UTF-8,
  // so the script writes UTF-8.
  const preamble =
    execShell === 'powershell'
      ? "$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n"
      : '';
  const source = `${preamble}${script}`;
  const argv =
    execShell === 'bash'
      ? // --noprofile/--norc: the analogue of -NoProfile, so a user's rc file
        // cannot add output the job never produced.
        ['--noprofile', '--norc', '-s']
      : [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          Buffer.from(source, 'utf16le').toString('base64'),
        ];
  process.stderr.write(
    `OMA-RUNNER ${JSON.stringify({ harness: 'exec', execShell, cwd, scriptChars: source.length, elevated: false })}\n`,
  );

  let child;
  try {
    child = spawn(bin, argv, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
      // bash reads the script from stdin; PowerShell gets it as an argument.
      stdio: [execShell === 'bash' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...process.env, OMA_RUNNER: '1' },
    });
  } catch (err) {
    process.stderr.write(`oma-runner: spawn failed (${bin}): ${err && err.message}\n`);
    process.exit(EXIT_SPAWN_FAILED);
  }
  child.on('error', (err) => {
    process.stderr.write(`oma-runner: child error: ${err && err.message}\n`);
    recorder.end(EXIT_SPAWN_FAILED);
    process.exit(EXIT_SPAWN_FAILED);
  });
  if (execShell === 'bash') {
    // A spawn that failed (ENOENT) closes stdin under us; that error is already
    // reported by the 'error' handler above, so it must not also crash here.
    child.stdin.on('error', () => {});
    child.stdin.end(source);
  }
  if (typeof child.pid === 'number') {
    process.stderr.write(`OMA-PID ${child.pid}\n`);
    recorder.start(child.pid);
  }
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    recorder.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    recorder.write(`[stderr] ${chunk}`);
  });

  let timer = null;
  if (opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      process.stderr.write(`oma-runner: timeout after ${opts.timeoutMs}ms, killing ${child.pid}\n`);
      killTree(child.pid);
      recorder.end(EXIT_TIMEOUT);
      process.exitCode = EXIT_TIMEOUT;
      setTimeout(() => process.exit(EXIT_TIMEOUT), 500);
    }, opts.timeoutMs);
  }

  const forward = () => {
    killTree(child.pid);
    recorder.end(EXIT_TIMEOUT);
    process.exit(1);
  };
  process.on('SIGTERM', forward);
  process.on('SIGINT', forward);

  child.on('close', (code, signal) => {
    if (timer) clearTimeout(timer);
    const finalCode = signal ? 1 : (code ?? 1);
    recorder.end(finalCode);
    process.stdout.write('', () => process.exit(finalCode));
  });
}

/**
 * `--check`: the pre-flight the health probe runs instead of `exec --version`.
 *
 * It answers the question the probe actually cares about — can this worker run
 * an exec job? — with the same facts the job would depend on: the interpreter
 * is runnable (a real `exit 0`, so a broken install is caught, not just a
 * missing name) and, when one was named, the elevation bridge is installed.
 * Reasons go to stderr; the exit code is the whole answer (0 = usable), which
 * keeps this out of the probe's marker grammar.
 */
function runCheck(opts) {
  const execShell = opts.execShell === 'bash' ? 'bash' : 'powershell';
  const bin =
    execShell === 'bash' ? 'bash' : process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const argv =
    execShell === 'bash'
      ? ['--noprofile', '--norc', '-c', 'exit 0']
      : ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'];
  // Short on purpose: a wedged interpreter must fail the check, not eat the
  // probe's whole 15s budget.
  const result = spawnSync(bin, argv, { stdio: 'ignore', timeout: 10_000, windowsHide: true });
  const problems = [];
  if (result.error) {
    problems.push(`${bin} could not be started (${result.error.code || result.error.message})`);
  } else if (result.status !== 0) {
    problems.push(`${bin} exited ${result.status}`);
  }
  if (opts.elevatedRoot) {
    const inbox = path.join(path.resolve(opts.elevatedRoot), 'inbox');
    if (!existsSync(inbox)) problems.push(`elevation bridge not installed at ${inbox}`);
  }
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`oma-runner: check: ${problem}\n`);
    process.exit(1);
  }
  process.stderr.write(`oma-runner: check ok (${execShell} via ${bin})\n`);
  process.exit(0);
}

async function run(opts) {
  const recorder = createStateRecorder(opts);

  if (opts.execFile) {
    const script = await readPrompt(opts.execFile);
    const cwd = resolveCwd(opts.cwd, opts.workspaceRoots);
    // Elevated jobs do not spawn anything here: the runner becomes a client of
    // the administrator bridge and streams what that bridge ran (§7.6).
    if (opts.elevatedRoot) return runElevated({ ...opts, cwd }, script, recorder);
    return runScript(opts, script, cwd, recorder);
  }

  const prompt = await readPrompt(opts.promptFile);
  const cwd = resolveCwd(opts.cwd, opts.workspaceRoots);

  let bin;
  let argv;

  if (opts.exec) {
    // Self-test path: an explicit argv JSON array, no shell involved — which is
    // exactly how the real harnesses are spawned. `cmd /c` was tried first and
    // silently ate quoted arguments, proving nothing about the real path.
    let parsed;
    try {
      parsed = JSON.parse(opts.exec);
    } catch (err) {
      usage(
        `--exec needs a JSON argv array, e.g. '["node","-e","console.log(1)"]' (${err && err.message})`,
      );
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((v) => typeof v !== 'string')
    ) {
      usage('--exec needs a non-empty JSON array of strings');
    }
    bin = parsed[0];
    argv = parsed.slice(1);
  } else {
    const spec = HARNESSES[opts.harness];
    if (!spec) {
      process.stderr.write(
        `oma-runner: unknown harness ${opts.harness} (known: ${Object.keys(HARNESSES).join(', ')})\n`,
      );
      process.exit(EXIT_UNKNOWN_HARNESS);
    }
    bin = spec.bin;
    argv = spec.build({ cwd, resume: opts.resume });
    if (spec.promptVia === 'argv') {
      if (Buffer.byteLength(prompt, 'utf8') > MAX_ARGV_PROMPT_BYTES) {
        process.stderr.write(
          'oma-runner: prompt too long for argv; this harness has no other input path\n',
        );
        process.exit(EXIT_PROMPT_FAILED);
      }
      argv.push(prompt);
    }
  }

  process.stderr.write(
    `OMA-RUNNER ${JSON.stringify({ harness: opts.exec ? 'exec' : opts.harness, cwd, resume: opts.resume, argv })}\n`,
  );

  let launch;
  try {
    launch = resolveExecutable(bin, argv);
  } catch (err) {
    process.stderr.write(`oma-runner: ${err && err.message}\n`);
    process.exit(EXIT_SPAWN_FAILED);
  }
  if (launch.resolved) {
    process.stderr.write(
      `OMA-RUNNER-EXEC ${JSON.stringify({ bin: launch.resolved, shell: Boolean(launch.shell) })}\n`,
    );
  }

  let child;
  try {
    child = spawn(launch.command, launch.argv, {
      // A .cmd shim is a command line, not an executable: `shell: true` is what
      // makes cmd.exe parse it (see resolveExecutable).
      cwd,
      // windowsHide keeps a console window from flashing on every dispatch.
      windowsHide: true,
      // POSIX: own process group, so --kill and the timeout can reach the
      // harness's own children (Windows gets the same from taskkill /T).
      detached: process.platform !== 'win32',
      shell: launch.shell === true,
      // --json is a stdout contract; a harness that asks a question must not
      // hold the pipe open waiting for a human who is on a phone.
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, OMA_RUNNER: '1' },
    });
  } catch (err) {
    process.stderr.write(
      `oma-runner: spawn failed (${launch.resolved || bin}): ${err && err.message}\n`,
    );
    process.exit(EXIT_SPAWN_FAILED);
  }

  // Only announce a pid that exists: spawn ENOENT leaves child.pid undefined,
  // and the phone side parses `OMA-PID <pid>` — printing "undefined" would make
  // a failed dispatch look cancellable.
  if (typeof child.pid === 'number') {
    process.stderr.write(`OMA-PID ${child.pid}\n`);
    recorder.start(child.pid);
  }

  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  // The worker's own copy of the output for a restart to read back (§7.5).
  child.stdout.on('data', (chunk) => recorder.write(chunk));
  child.stderr.on('data', (chunk) => recorder.write(`[stderr] ${chunk}`));

  // Feed the prompt, then close stdin: an agent that waits for more input must
  // see EOF, not a hang. The prompt was already read in full above (stdin or
  // file), so this is the only write path — piping process.stdin here would
  // forward an already-drained stream and lose the text.
  child.stdin.on('error', () => {});
  child.stdin.end(prompt, 'utf8');

  let timer = null;
  if (opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      process.stderr.write(`oma-runner: timeout after ${opts.timeoutMs}ms, killing ${child.pid}\n`);
      // killTree, not child.kill: a timed-out harness has its own children
      // (shells, tests), and leaving them behind keeps the worker busy long
      // after the deadline the plane already reported.
      if (killTree(child.pid) !== 0) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
      process.exitCode = EXIT_TIMEOUT;
      setTimeout(() => process.exit(EXIT_TIMEOUT), 500);
    }, opts.timeoutMs);
  }

  let finished = false;
  child.on('error', (err) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    process.stderr.write(`oma-runner: child error: ${err && err.message}\n`);
    process.exit(EXIT_SPAWN_FAILED);
  });

  /**
   * How long to keep reading after the harness process is gone.
   *
   * On Windows a grandchild that inherited the pipes (a shell the harness spawned,
   * a helper it left behind) keeps `close` from firing, so a CLI that finished its
   * work holds the ssh channel open with nothing to say. One codex run printed its
   * whole answer and then sat there for five minutes; the phone saw "running,
   * silent" and cancelled a job that was already done. The harness's exit is the
   * harness's verdict — drain briefly, then leave.
   */
  const LINGER_MS = 1500;
  let lingerTimer = null;

  child.on('exit', (code, signal) => {
    if (finished) return;
    lingerTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      const finalCode = signal ? 1 : (code ?? 1);
      // Says "you are reading somebody else's pipe" in the job log, which is the
      // only place this would otherwise look like a hang.
      process.stderr.write(
        `OMA-RUNNER-LINGER the harness exited ${LINGER_MS}ms ago but its stdout stayed open (a child process still holds it); leaving\n`,
      );
      recorder.end(finalCode);
      process.stdout.write('', () => process.exit(finalCode));
    }, LINGER_MS);
    lingerTimer.unref?.();
  });

  child.on('close', (code, signal) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    if (lingerTimer) clearTimeout(lingerTimer);
    const finalCode = signal ? 1 : (code ?? 1);
    recorder.end(finalCode);
    // process.exit() would truncate a still-buffered stdout pipe; the empty
    // write's callback runs after the pending chunks flushed.
    process.stdout.write('', () => process.exit(finalCode));
  });

  // Cancellation arrives as a signal on this process; forward it so the harness
  // gets a chance to flush before taskkill/F is used against the pid.
  const forward = (signal) => {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      process.exit(1);
    }, 5000).unref?.();
  };
  process.on('SIGTERM', forward);
  process.on('SIGINT', forward);
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));

  if (opts.list) {
    for (const [name, spec] of Object.entries(HARNESSES)) {
      process.stdout.write(
        `${name}\t${spec.bin}\tprompt:${spec.promptVia}\tresume:${spec.resumeSupported}\n`,
      );
    }
    return;
  }
  if (opts.kill) return killTree(opts.kill);
  if (opts.pruneState) return pruneCommand(opts.pruneState);
  if (opts.probe) return probe(opts);
  // A check is a question about the host, not a job: it needs no harness.
  if (opts.check) return runCheck(opts);
  if (!opts.exec && !opts.execFile && !opts.harness) {
    usage('--harness, --exec or --exec-file is required');
  }
  return run(opts);
}

main().catch((err) => {
  process.stderr.write(`oma-runner: fatal: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
