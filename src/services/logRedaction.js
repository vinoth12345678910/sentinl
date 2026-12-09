// OWNER: Vinoth | PLAN: docs/PLAN.md — USP 2 (Pre-flight Guard)
// Masks secrets in log lines. Pure functions, never throw, idempotent.
// Used by the deployment log stream and (later) runtime logs and autopsies.

const MASK = '[REDACTED]';

// Known token formats. Each is replaced entirely.
const TOKEN_PATTERNS = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, // GitHub fine-grained PAT
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, // Anthropic API key
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
];

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
// scheme://user:password@host
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
// password=..., "api_key": "...", SECRET_TOKEN: ...
const KEY_VALUE = /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential)[A-Za-z0-9_.-]*)(\s*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi;

const MIN_SECRET_LENGTH = 6; // do not mask very short values (would mangle normal text)

function cleanSecrets(secretValues) {
  if (!Array.isArray(secretValues)) return [];
  const seen = new Set();
  for (const v of secretValues) {
    if (typeof v === 'string' && v.length >= MIN_SECRET_LENGTH) seen.add(v);
  }
  // longest first so a secret that contains another is masked whole
  return [...seen].sort((a, b) => b.length - a.length);
}

/** Mask known secret values (e.g. the app's env var values) and secret-looking patterns in one line. */
function redactLine(line, secretValues = []) {
  if (typeof line !== 'string' || line.length === 0) return line;
  try {
    let out = line;
    for (const secret of cleanSecrets(secretValues)) {
      out = out.split(secret).join(MASK);
    }
    out = out.replace(PRIVATE_KEY_BLOCK, '[REDACTED PRIVATE KEY]');
    out = out.replace(URL_CREDENTIALS, `$1${MASK}@`);
    out = out.replace(BEARER, `$1${MASK}`);
    for (const re of TOKEN_PATTERNS) out = out.replace(re, MASK);
    out = out.replace(KEY_VALUE, `$1$2${MASK}`);
    return out;
  } catch {
    // Redaction must never break log delivery, but must not leak either:
    return MASK;
  }
}

/** Redact an array of lines. Always returns an array. */
function redactLines(lines, secretValues = []) {
  if (!Array.isArray(lines)) return [];
  return lines.map((l) => redactLine(l, secretValues));
}

module.exports = { redactLine, redactLines, MASK };
