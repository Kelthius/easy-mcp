#!/usr/bin/env node
'use strict';

/**
 * Hands one task to another AI subscription on this machine and returns a short answer.
 *
 * It only starts the official command-line apps (Antigravity `agy`, Codex, Claude Code)
 * with the login you already have. It never reads, stores, or forwards their credentials.
 * Guide: docs/DELEGATION.md
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const WORK_DIR = '.delegate';
const MAX_PRINTED_CHARS = 6000;
const MAX_ARG_CHARS = 20000;
const MIN_REMAINING = 0.05;
const WINDOW_MS = { weekly: 7 * 24 * 3600e3, '5h': 5 * 3600e3 };
// With one of these set, the CLIs may bill an API account instead of using the subscription.
const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];

const WORKERS = {
  gemini: { bin: 'agy', label: 'Antigravity: Gemini models', group: /^gemini/ },
  'agy-claude': { bin: 'agy', label: 'Antigravity: Claude and GPT models', group: /^3p/ },
  codex: { bin: 'codex', label: 'Codex: ChatGPT plan' },
  claude: { bin: 'claude', label: 'Claude Code: Claude plan' }
};

class UsageError extends Error {}

const HELP = `Usage:
  node delegate.js quota                     Show which subscriptions are ready and what is left
  node delegate.js run [options] "task"      Give a task to another subscription
  node delegate.js web "task"                Prepare a task for a web chat connected through Easy MCP
  node delegate.js collect <id>              Print the answer of an earlier task
  node delegate.js install <claude|antigravity|codex>
                                             Add the "delegate" skill to that app

Options for run:
  --to <${Object.keys(WORKERS).join('|')}|auto>   Who does it (default: auto)
  --not <worker>     Leave a worker out of auto (repeatable)
  --write            Allow file edits (default: read-only)
  --file <path>      Read the task from a file ("-" reads standard input)
  --dir <folder>     Project folder (default: current folder)
  --model <id>       Exact model id, with --to
  --timeout <min>    Stop after this many minutes (default: 15)`;

// --- Starting programs -----------------------------------------------------

function findBin(name) {
  for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of IS_WIN ? ['.exe', '.cmd'] : ['']) {
      const file = path.join(dir, name + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (!IS_WIN) fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {}
    }
  }
  return '';
}

function childEnv() {
  const env = { ...process.env, EASY_MCP_DELEGATED: '1' };
  for (const key of Object.keys(env)) {
    if (API_KEY_VARS.includes(key) || /^CLAUDE_?CODE/.test(key)) delete env[key];
  }
  return env;
}

/** Windows `.cmd` launchers need cmd.exe. Only fixed, checked arguments ever reach one. */
function commandLine(bin, args) {
  if (!/\.cmd$/i.test(bin)) return { file: bin, args, opts: {} };
  for (const a of args) {
    if (!/^[\w.\-/\\:=,]*$/.test(a)) throw new Error(`Unsafe argument for ${path.basename(bin)}: ${a}`);
  }
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `""${bin}" ${args.join(' ')}"`],
    opts: { windowsVerbatimArguments: true }
  };
}

function runProcess(bin, args, { cwd, input = '', timeoutMs }) {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = commandLine(bin, args); } catch (e) { resolve({ code: -1, timedOut: false, stdout: '', stderr: e.message }); return; }
    const child = spawn(cmd.file, cmd.args, {
      cwd, env: childEnv(), windowsHide: true, detached: !IS_WIN, stdio: ['pipe', 'pipe', 'pipe'], ...cmd.opts
    });
    const out = [];
    const err = [];
    let timedOut = false;
    const stop = () => {
      if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const onSignal = () => { stop(); process.exit(130); };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    const done = (code, failure) => {
      clearTimeout(timer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      resolve({ code, timedOut, stdout: Buffer.concat(out).toString('utf8'), stderr: failure || Buffer.concat(err).toString('utf8') });
    };
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', e => done(-1, e.message));
    child.on('close', code => done(code));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// --- Quota -----------------------------------------------------------------

/** Remaining quota per Antigravity pool, or null when it cannot be read. */
async function readAgyQuota() {
  const bin = findBin('agy');
  if (!bin) return null;
  const res = await runProcess(bin, ['usage', '--json'], { cwd: process.cwd(), timeoutMs: 45000 });
  const groups = parseJson(res.stdout)?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  return groups.flatMap(g => g.buckets || []);
}

/**
 * `left` is the tightest limit. `pace` compares what is left with the time until the
 * weekly reset: above 1 means quota would expire unused, so that pool should go first.
 */
function poolState(buckets, group, now = Date.now()) {
  const mine = (buckets || []).filter(b => group.test(b.id) && typeof b.remaining_fraction === 'number');
  if (!mine.length) return null;
  const weekly = mine.find(b => b.window === 'weekly');
  const untilReset = weekly && Date.parse(weekly.reset_time) - now;
  const timeLeft = untilReset > 0 ? Math.min(1, untilReset / WINDOW_MS.weekly) : 1;
  return {
    left: Math.min(...mine.map(b => b.remaining_fraction)),
    pace: weekly ? weekly.remaining_fraction / timeLeft : 1,
    buckets: mine
  };
}

/** Order for `auto`: pools with quota to spare, then Codex, then the rest, Claude last. */
function rankWorkers({ installed, buckets, exclude = [], now }) {
  const scored = [];
  for (const [name, w] of Object.entries(WORKERS)) {
    if (!installed.includes(w.bin) || exclude.includes(name)) continue;
    const state = w.group ? poolState(buckets, w.group, now) : null;
    if (state && state.left < MIN_REMAINING) continue;
    scored.push({ name, score: name === 'codex' ? 1 : name === 'claude' ? -1 : state ? state.pace : 0 });
  }
  return scored.sort((a, b) => b.score - a.score).map(s => s.name);
}

async function showQuota() {
  const buckets = await readAgyQuota();
  for (const [name, w] of Object.entries(WORKERS)) {
    console.log(`${name.padEnd(11)} ${w.label}`);
    if (!findBin(w.bin)) { console.log(`            not installed ("${w.bin}" not found)`); continue; }
    if (!w.group) { console.log('            installed; this app has no command that reports what is left'); continue; }
    const state = poolState(buckets, w.group);
    if (!state) { console.log('            installed; quota could not be read. Run "agy" once and sign in'); continue; }
    for (const b of state.buckets) {
      const reset = b.reset_time ? `, resets ${new Date(b.reset_time).toLocaleString()}` : '';
      console.log(`            ${Math.round(b.remaining_fraction * 100)}% of the ${b.window} limit left${reset}`);
    }
  }
  const order = rankWorkers({ installed: installedBins(), buckets, exclude: hostWorker() });
  console.log(`\nauto would try: ${order.join(', then ') || 'nothing (no worker available)'}`);
}

const installedBins = () => [...new Set(Object.values(WORKERS).map(w => w.bin))].filter(findBin);
// Called from Claude Code, sending work to Claude Code would save nothing.
const hostWorker = () => (process.env.CLAUDECODE ? ['claude'] : []);

// --- Tasks -----------------------------------------------------------------

function createTask(dir, text) {
  const base = path.join(dir, WORK_DIR);
  fs.mkdirSync(base, { recursive: true });
  const ignore = path.join(base, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  const id = new Date().toISOString().slice(0, 19).replace(/\D/g, '') + '-' + crypto.randomBytes(2).toString('hex');
  fs.mkdirSync(path.join(base, id));
  const rel = `${WORK_DIR}/${id}`;
  fs.writeFileSync(path.join(dir, rel, 'task.md'), text);
  return { id, rel, dir, resultFile: path.join(dir, rel, 'result.md') };
}

function buildBrief(task, write) {
  return [
    'You are doing one delegated task for another AI agent, which will check your work. Nobody can answer questions, so state any assumption you make.',
    write
      ? 'You may edit files inside this project. Change only what the task needs. Do not commit, push, install packages, or delete unrelated files.'
      : 'This is read-only. Do not change, create, or delete any file. Give the answer itself in your reply, not a plan or a link to a file.',
    'Do not open .env files, private keys, or other credentials.',
    'Keep the reply short: the result first, then file paths with line numbers as evidence, then anything you could not verify.',
    '', 'TASK', task
  ].join('\n');
}

async function pickModel(bin, name) {
  const { stdout } = await runProcess(bin, ['models'], { cwd: process.cwd(), timeoutMs: 45000 });
  const ids = stdout.split(/\r?\n/).map(l => l.split(/\s/)[0]).filter(id => /^[\w.-]+$/.test(id));
  const wanted = name === 'gemini' ? [/^gemini-\d.*-medium$/, /^gemini-\d/] : [/^claude-sonnet.*-medium$/, /^(claude|gpt)-/];
  for (const re of wanted) {
    const hit = ids.find(id => re.test(id));
    if (hit) return hit;
  }
  throw new Error(`"agy models" lists no model for ${name}`);
}

/** Runs one worker. Resolves to { ok, text, error, model }. */
async function runWorker(name, task, { write, model, timeoutMs }) {
  const bin = findBin(WORKERS[name].bin);
  if (!bin) return { ok: false, text: '', error: `"${WORKERS[name].bin}" is not installed` };
  const opts = { cwd: task.dir, timeoutMs };
  let res;
  let text = '';
  let failed = '';
  if (WORKERS[name].bin === 'agy') {
    try { model = model || await pickModel(bin, name); } catch (e) { return { ok: false, text: '', error: e.message }; }
    // Long briefs do not fit on a Windows command line, so point at a file instead.
    // Without a person to ask, Antigravity refuses shell commands and can end with no answer.
    let prompt = `The project folder is ${task.dir}. Open files by their full path with your file viewing${write ? ' and editing' : ''} tools. Never use run_command: it is blocked in this run.\n${task.brief}`;
    if (prompt.length > MAX_ARG_CHARS) {
      fs.writeFileSync(path.join(task.dir, task.rel, 'brief.md'), prompt);
      prompt = `Read ${task.rel}/brief.md completely and follow it.`;
    }
    res = await runProcess(bin, ['--mode', write ? 'accept-edits' : 'plan', '--output-format', 'json', '--model', model, '-p', prompt], opts);
    const json = parseJson(res.stdout);
    text = json?.response || '';
    if (!json || json.status !== 'SUCCESS') failed = json?.error?.message || json?.error || json?.status || 'no readable answer';
  } else if (name === 'codex') {
    res = await runProcess(bin, [
      'exec', '--sandbox', write ? 'workspace-write' : 'read-only', '--skip-git-repo-check', '--color', 'never',
      ...(model ? ['--model', model] : []), '--output-last-message', `${task.rel}/codex.md`, '-'
    ], { ...opts, input: task.brief });
    try { text = fs.readFileSync(path.join(task.dir, task.rel, 'codex.md'), 'utf8'); } catch {}
  } else {
    res = await runProcess(bin, [
      '-p', '--output-format', 'json', ...(model ? ['--model', model] : []),
      ...(write ? ['--permission-mode', 'acceptEdits'] : ['--disallowedTools', 'Edit,Write,NotebookEdit,Bash,PowerShell'])
    ], { ...opts, input: task.brief });
    const json = parseJson(res.stdout);
    text = json?.result || '';
    if (!json || json.is_error) failed = text || 'no readable answer';
  }
  if (res.timedOut) failed = 'timed out';
  else if (!failed && res.code !== 0) failed = `exit code ${res.code}`;
  else if (!failed && !text.trim()) failed = 'empty answer';
  const detail = res.stderr.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400);
  return { ok: !failed, text, model, error: failed ? `${failed}${detail ? ` (${detail})` : ''}` : '' };
}

/** Content fingerprint of the working tree, so any change a worker makes is noticed. */
function treeState(dir) {
  const git = args => spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const status = git(['status', '--porcelain=v1', '-uall']);
  if (status.status !== 0) return null;
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).stdout.split('\0').filter(Boolean).map(f => {
    try { const st = fs.statSync(path.join(dir, f)); return `${f}|${st.size}|${st.mtimeMs}`; } catch { return f; }
  });
  return { files: status.stdout.trim(), print: [status.stdout, git(['diff', 'HEAD']).stdout, ...untracked].join('\n') };
}

/** One writer per project: two agents editing the same files overwrite each other. */
function lockForWriting(dir) {
  const file = path.join(dir, WORK_DIR, 'write.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      process.once('exit', () => { try { fs.unlinkSync(file); } catch {} });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      try { process.kill(pid, 0); } catch (err) {
        if (err.code !== 'EPERM') { fs.unlinkSync(file); continue; }
      }
      throw new Error(`Another --write task (process ${pid}) is still running in this project`);
    }
  }
}

function printResult(task, text) {
  const clipped = text.length > MAX_PRINTED_CHARS;
  console.log(clipped ? text.slice(0, MAX_PRINTED_CHARS) : text.trimEnd());
  if (clipped) console.log(`\n[${text.length - MAX_PRINTED_CHARS} more characters in ${task.rel}/result.md]`);
}

async function runTask(opts) {
  const { text, dir, write } = opts;
  const task = createTask(dir, text);
  task.brief = buildBrief(text, write);
  if (write) lockForWriting(dir);
  const before = treeState(dir);
  if (write && !before) console.error('Warning: this folder is not a Git repository, so changes cannot be listed or undone with Git.');
  const candidates = opts.to !== 'auto' ? [opts.to] : rankWorkers({
    installed: installedBins(), buckets: await readAgyQuota(), exclude: [...opts.not, ...hostWorker()]
  });
  if (!candidates.length) throw new Error('No worker is available. Run "node delegate.js quota" to see why');

  for (const name of candidates) {
    const started = Date.now();
    console.error(`Task ${task.id}: asking ${name} (${write ? 'may edit files' : 'read-only'})…`);
    const res = await runWorker(name, task, opts);
    const after = treeState(dir);
    const changed = !!before && before.print !== after?.print;
    if (res.ok) {
      fs.writeFileSync(task.resultFile, res.text);
      printResult(task, res.text);
      console.log(`\n--- ${name}${res.model ? ` (${res.model})` : ''}, ${Math.round((Date.now() - started) / 1000)} s, task ${task.id}`);
      if (changed) console.log(`${write ? 'Files now changed in Git (review with "git diff")' : 'WARNING: files changed during a read-only task'}:\n${after.files}`);
      else if (write && before) console.log('No files were changed.');
      return 0;
    }
    console.error(`${name} failed: ${res.error}`);
    // A half-finished edit must be looked at, not continued by a second agent.
    if (changed) {
      console.error(`Files changed before it failed, so no other worker was tried:\n${after.files}`);
      return 1;
    }
  }
  return 1;
}

// --- Other commands --------------------------------------------------------

function prepareWeb(dir, text) {
  const task = createTask(dir, text);
  console.log(`Task ${task.id} is ready. Paste this into the web chat that is connected to Easy MCP:

Use the Easy MCP connector. Read ${task.rel}/task.md and do what it says in this project. Read only the files you need. Write your full answer to ${task.rel}/result.md with write_file, then reply "done".

When it says done: node delegate.js collect ${task.id}`);
}

function collect(dir, id) {
  if (!/^\d{14}-[0-9a-f]{4}$/.test(id || '')) throw new UsageError('collect needs a task id such as 20260131120000-1a2b');
  const rel = `${WORK_DIR}/${id}`;
  let text;
  try { text = fs.readFileSync(path.join(dir, rel, 'result.md'), 'utf8'); }
  catch { throw new Error(`No answer yet for task ${id} in ${dir}`); }
  printResult({ rel }, text);
}

const SKILL_MARKER = '<!-- installed by easy-mcp delegate.js -->';
function install(app) {
  const targets = {
    claude: { dir: ['.claude', 'skills'], not: 'claude' },
    antigravity: { dir: ['.gemini', 'config', 'skills'], not: 'gemini' },
    codex: { dir: ['.agents', 'skills'], not: 'codex' }
  };
  const target = Object.hasOwn(targets, app || '') ? targets[app] : null;
  if (!target) throw new UsageError('install needs one of: claude, antigravity, codex');
  const file = path.join(os.homedir(), ...target.dir, 'delegate', 'SKILL.md');
  if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(SKILL_MARKER)) {
    throw new Error(`${file} already exists and is not ours. Nothing was changed`);
  }
  const skill = fs.readFileSync(path.join(__dirname, 'skills', 'delegate', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')
    .replaceAll('{{DELEGATE}}', `node "${__filename.replace(/\\/g, '/')}"`)
    .replaceAll('{{NOT}}', target.not);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${skill.trimEnd()}\n\n${SKILL_MARKER}\n`);
  console.log(`Installed ${file}\nStart a new session, then say: "delegate this: …"`);
}

function parseArgs(argv) {
  const opts = { to: 'auto', not: [], write: false, dir: process.cwd(), model: '', timeoutMs: 15 * 60000, file: '' };
  const words = [];
  const isWorker = (v) => Object.hasOwn(WORKERS, v);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (argv[i + 1] === undefined) throw new UsageError(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--write') opts.write = true;
    else if (arg === '--to') opts.to = value();
    else if (arg === '--not') opts.not.push(value());
    else if (arg === '--file') opts.file = value();
    else if (arg === '--dir') opts.dir = path.resolve(value());
    else if (arg === '--model') opts.model = value();
    else if (arg === '--timeout') opts.timeoutMs = Number(value()) * 60000;
    else if (arg.startsWith('--')) throw new UsageError(`Unknown option ${arg}`);
    else words.push(arg);
  }
  if (opts.to !== 'auto' && !isWorker(opts.to)) throw new UsageError(`Unknown worker "${opts.to}"`);
  for (const n of opts.not) if (!isWorker(n)) throw new UsageError(`Unknown worker "${n}"`);
  if (opts.model && !/^[\w][\w.\-/:]*$/.test(opts.model)) throw new UsageError('Invalid model id');
  if (opts.model && opts.to === 'auto') throw new UsageError('--model needs --to');
  if (!(opts.timeoutMs > 0 && opts.timeoutMs <= 120 * 60000)) throw new UsageError('--timeout must be between 0 and 120 minutes');
  if (!fs.existsSync(opts.dir) || !fs.statSync(opts.dir).isDirectory()) throw new UsageError(`Not a folder: ${opts.dir}`);
  return { opts, words };
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help') { console.log(HELP); return 0; }
  const { opts, words } = parseArgs(rest);
  if (command === 'quota') { await showQuota(); return 0; }
  if (command === 'collect') { collect(opts.dir, words[0]); return 0; }
  if (command === 'install') { install(words[0]); return 0; }
  if (command !== 'run' && command !== 'web') throw new UsageError(`Unknown command "${command}"`);
  // A worker that has the same skill must not pass the task on again.
  if (process.env.EASY_MCP_DELEGATED) throw new Error('This is already a delegated task. Do it directly');
  opts.text = opts.file ? fs.readFileSync(opts.file === '-' ? 0 : opts.file, 'utf8') : words.join(' ');
  if (!opts.text.trim()) throw new UsageError('The task is empty');
  if (command === 'web') { prepareWeb(opts.dir, opts.text); return 0; }
  return runTask(opts);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof UsageError ? `${err.message}\n\n${HELP}` : `Error: ${err.message}`);
    process.exitCode = err instanceof UsageError ? 2 : 1;
  });
}

module.exports = { poolState, rankWorkers, parseArgs };
