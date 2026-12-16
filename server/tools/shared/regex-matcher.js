'use strict';

// Runs caller-supplied regular expressions on a worker thread. JavaScript regex
// matching cannot be interrupted from its own thread, so one pattern with runaway
// backtracking would otherwise stop the whole server. A worker can be terminated.

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const MAX_CONCURRENT = 4;
const MAX_REGEX_LINE_CHARS = 10000;

if (!isMainThread && workerData && workerData.easyMcpRegex) {
  const re = new RegExp(workerData.source, workerData.flags);
  parentPort.on('message', (lines) => {
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length <= MAX_REGEX_LINE_CHARS && re.test(lines[i])) hits.push(i);
    }
    parentPort.postMessage(hits);
  });
}

let active = 0;
const waiting = [];

async function acquire() {
  if (active >= MAX_CONCURRENT) await new Promise(resolve => waiting.push(resolve));
  else active++;
}

function release() {
  const next = waiting.shift();
  if (next) next(); // hand the slot over
  else active--;
}

/**
 * Calls `fn(match)`, where `match(lines)` resolves to the indexes of matching lines,
 * or to null once `timeoutMs` (measured over the whole call) has run out.
 */
async function withRegexMatcher(regex, timeoutMs, fn) {
  await acquire();
  let worker = null;
  const deadline = Date.now() + timeoutMs;
  let expired = false;
  const match = (lines) => new Promise((resolve, reject) => {
    if (expired || Date.now() >= deadline) { expired = true; return resolve(null); }
    if (!worker) {
      worker = new Worker(__filename, { workerData: { easyMcpRegex: true, source: regex.source, flags: regex.flags } });
    }
    const w = worker;
    const settle = (done, value) => {
      clearTimeout(timer);
      w.removeAllListeners('message');
      w.removeAllListeners('error');
      done(value);
    };
    const timer = setTimeout(() => {
      expired = true;
      w.removeAllListeners('error');
      w.on('error', () => {});
      w.terminate();
      w.removeAllListeners('message');
      resolve(null);
    }, deadline - Date.now());
    w.once('message', hits => settle(resolve, hits));
    w.once('error', err => settle(reject, err));
    w.postMessage(lines);
  });
  try {
    return await fn(match);
  } finally {
    if (worker) worker.terminate();
    release();
  }
}

module.exports = { withRegexMatcher };
