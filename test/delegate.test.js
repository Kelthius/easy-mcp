'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { rankWorkers, parseArgs } = require('../delegate');

const SCRIPT = path.join(__dirname, '..', 'delegate.js');
const DAY = 24 * 3600e3;

/** A project plus a fake `codex` whose behaviour is the given JavaScript. */
function setup(t, codexJs = '') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const dir = path.join(root, 'my project');
  const home = path.join(root, 'home');
  for (const d of [bin, dir, home]) fs.mkdirSync(d);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const js = path.join(bin, 'codex-fake.js');
  fs.writeFileSync(js, `const fs = require('fs'); const args = process.argv.slice(2);
const brief = fs.readFileSync(0, 'utf8');
const answer = (s) => fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], s);
${codexJs}`);
  fs.writeFileSync(path.join(bin, 'codex.cmd'), `@"${process.execPath}" "${js}" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'sk-should-not-leak' };
  delete env.EASY_MCP_DELEGATED;
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  const gitDir = path.dirname(execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]);
  env[pathKey] = [bin, gitDir, ...(process.platform === 'win32' ? [path.join(process.env.SystemRoot, 'System32')] : ['/bin'])].join(path.delimiter);
  const run = (args, opts = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env: { ...env, ...opts.env }, input: opts.input, encoding: 'utf8' });
  return { dir, home, run };
}

test('auto prefers quota that would expire, and skips empty pools', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const pool = (id, left, days) => ({ id, window: 'weekly', remaining_fraction: left, reset_time: new Date(now + days * DAY).toISOString() });
  const rank = (buckets, extra) => rankWorkers({ installed: ['agy', 'codex', 'claude'], buckets, now, ...extra });
  assert.deepEqual(rank([pool('gemini-weekly', 0.5, 1), pool('3p-weekly', 0.5, 6)]), ['gemini', 'codex', 'agy-claude', 'claude']);
  assert.deepEqual(rank([pool('gemini-weekly', 0.01, 1), pool('3p-weekly', 0.5, 6)], { exclude: ['claude'] }), ['codex', 'agy-claude']);
  assert.deepEqual(rank(null), ['codex', 'gemini', 'agy-claude', 'claude']);
});

test('arguments are validated', () => {
  assert.throws(() => parseArgs(['--to', 'constructor']), /Unknown worker/);
  assert.throws(() => parseArgs(['--to', 'codex', '--model', 'x & calc']), /Invalid model/);
  assert.throws(() => parseArgs(['--timeout', 'abc']), /timeout/);
  assert.throws(() => parseArgs(['--yolo']), /Unknown option/);
});

test('a read-only task returns the answer, keeps special characters, and hides API keys', (t) => {
  const { dir, run } = setup(t, 'answer(JSON.stringify({ sandbox: args[args.indexOf("--sandbox") + 1], key: process.env.OPENAI_API_KEY || "none", brief }));');
  const task = 'Say "hi" & echo %PATH% | $HOME `x`\nsecond line ü';
  const res = run(['run', '--to', 'codex', '--file', '-'], { input: task });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /"sandbox":"read-only","key":"none"/);
  assert.ok(res.stdout.includes(JSON.stringify(task).slice(1, -1)));
  assert.doesNotMatch(res.stdout, /WARNING/);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '', '.delegate is ignored by Git');
});

test('changed files are reported, also when the task was read-only', (t) => {
  const { run } = setup(t, 'fs.appendFileSync("a.txt", "two\\n"); answer("ok");');
  assert.match(run(['run', '--to', 'codex', 'x']).stdout, /WARNING: files changed during a read-only task[\s\S]*a\.txt/);
  assert.match(run(['run', '--to', 'codex', '--write', 'x']).stdout, /Files now changed in Git[\s\S]*a\.txt/);
});

test('failures, timeouts, parallel writers, and nested delegation are refused clearly', (t) => {
  const { dir, run } = setup(t, 'if (brief.includes("HANG")) setTimeout(() => {}, 60000); else { console.error("limit reached"); process.exitCode = 3; }');
  const failed = run(['run', '--to', 'codex', 'x']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /exit code 3 \(limit reached\)/);
  const t0 = Date.now();
  assert.match(run(['run', '--to', 'codex', '--timeout', '0.03', 'HANG']).stderr, /timed out/);
  assert.ok(Date.now() - t0 < 20000);
  assert.match(run(['run', 'x'], { env: { EASY_MCP_DELEGATED: '1' } }).stderr, /already a delegated task/);
  const lock = path.join(dir, '.delegate', 'write.lock');
  fs.writeFileSync(lock, String(process.pid));
  assert.match(run(['run', '--to', 'codex', '--write', 'x']).stderr, /still running/);
  fs.writeFileSync(lock, '999999999');
  assert.match(run(['run', '--to', 'codex', '--write', 'x']).stderr, /exit code 3/, 'a stale lock is replaced');
  assert.ok(!fs.existsSync(lock));
});

test('web tasks are prepared and collected', (t) => {
  const { dir, run } = setup(t);
  const out = run(['web', 'Review a.txt']).stdout;
  const id = /Task (\S+) is ready/.exec(out)[1];
  assert.equal(fs.readFileSync(path.join(dir, '.delegate', id, 'task.md'), 'utf8'), 'Review a.txt');
  assert.match(run(['collect', id]).stderr, /No answer yet/);
  fs.writeFileSync(path.join(dir, '.delegate', id, 'result.md'), 'All good');
  assert.equal(run(['collect', id]).stdout.trim(), 'All good');
  assert.equal(run(['collect', '../../x']).status, 2);
});

test('install fills in the skill and never replaces a foreign one', (t) => {
  const { home, run } = setup(t);
  const places = { claude: '.claude/skills', antigravity: '.gemini/config/skills', codex: '.agents/skills' };
  for (const [app, place] of Object.entries(places)) {
    const file = path.join(home, place, 'delegate', 'SKILL.md');
    assert.equal(run(['install', app]).status, 0);
    assert.equal(run(['install', app]).status, 0, 'can be updated');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.startsWith('---\nname: delegate\n'));
    assert.doesNotMatch(text, /\{\{/);
    assert.ok(text.includes(SCRIPT.replace(/\\/g, '/')));
    fs.writeFileSync(file, 'mine');
    assert.match(run(['install', app]).stderr, /not ours/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
  }
});
