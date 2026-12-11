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
const { readFileSync, existsSync, realpathSync } = require('node:fs');
const path = require('node:path');

const EXIT_UNKNOWN_HARNESS = 90;
const EXIT_BAD_CWD = 91;
const EXIT_SPAWN_FAILED = 92;
const EXIT_PROMPT_FAILED = 93;
const EXIT_USAGE = 94;
const EXIT_TIMEOUT = 124;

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
    '  node runner.js --exec <command> [--cwd <dir>] [--prompt-file <path|->]\n' +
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
function resolveCwd(dir) {
  try {
    const real = realpathSync(path.resolve(dir));
    if (!existsSync(real)) throw new Error('does not exist');
    return real;
  } catch (err) {
    process.stderr.write(`oma-runner: bad cwd ${dir}: ${err && err.message}\n`);
    process.exit(EXIT_BAD_CWD);
  }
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
// run
// ---------------------------------------------------------------------------

async function run(opts) {
  const prompt = await readPrompt(opts.promptFile);
  const cwd = resolveCwd(opts.cwd);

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
  if (typeof child.pid === 'number') process.stderr.write(`OMA-PID ${child.pid}\n`);

  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);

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
  if (!opts.exec && !opts.harness) usage('--harness or --exec is required');
  return run(opts);
}

main().catch((err) => {
  process.stderr.write(`oma-runner: fatal: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
