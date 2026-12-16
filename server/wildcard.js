'use strict';

/**
 * Wildcard matching without regular expressions: the cost is at most
 * pattern length x input length, so a pattern like `*a*a*a*a*b` cannot hang the server.
 * Works on strings and on arrays (path segments, or parsed pattern tokens).
 */
function wildcardMatch(pat, str, isStar, eq) {
  let p = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < str.length) {
    if (p < pat.length && isStar(pat[p])) { star = p++; mark = s; }
    else if (p < pat.length && eq(pat[p], str[s])) { p++; s++; }
    else if (star >= 0) { p = star + 1; s = ++mark; }
    else return false;
  }
  while (p < pat.length && isStar(pat[p])) p++;
  return p === pat.length;
}

/** `*` and `?` against one name. */
const matchName = (pat, str) => wildcardMatch(pat, str, c => c === '*', (a, b) => a === '?' || a === b);

module.exports = { wildcardMatch, matchName };
