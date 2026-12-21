// scrub-core.mjs: redaction of secrets and personal data. PURE: no disk, no environment, no sub-process.
//
// Apply these functions to in-memory text before it is persisted. Four kinds of content are covered, and `scrub` applies
// them in this order (the most specific patterns first):
//   1. secrets   `scrubTokens`      tokens and API keys with a known prefix, bearer tokens, `KEY=` style assignments, PEM private keys  -> [secret]
//   2. paths     `scrubHomePaths`   the home folder prefix of a user                                                                      -> ~
//   3. mail      `scrubEmails`      e-mail addresses                                                                                      -> [email]
//   4. hosts     `scrubPrivateHosts` private IPv4 addresses and the domain suffixes the caller gives                                      -> [host]
//
// Best effort by construction: a value that is not a string goes through unchanged (never an exception).

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------------------------
// Home folders

const HOME_PATH_RE = /\/(?:home|Users)\/[A-Za-z0-9_.-]+/g;

/** Replaces the home folder prefix of a user (the `home` and `Users` roots of Linux and macOS) with `~`. The exact `homeDir`, when given, is replaced first. */
export function scrubHomePaths(text, { homeDir } = {}) {
  if (typeof text !== 'string') return text;
  let out = text;
  if (typeof homeDir === 'string' && homeDir.length > 0) out = out.replaceAll(new RegExp(escapeRegExp(homeDir), 'g'), '~');
  return out.replace(HOME_PATH_RE, '~');
}

// ---------------------------------------------------------------------------------------------
// E-mail addresses

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** E-mail addresses -> `[email]`. */
export function scrubEmails(text) {
  if (typeof text !== 'string') return text;
  return text.replace(EMAIL_RE, '[email]');
}

// ---------------------------------------------------------------------------------------------
// Tokens and secrets

// Known prefixes: each one specific enough never to match an ordinary word.
const KNOWN_TOKEN_RES = [
  /\bghp_[A-Za-z0-9]{20,}\b/g, // GitHub personal access token
  /\bgho_[A-Za-z0-9]{20,}\b/g, // GitHub OAuth token
  /\bghu_[A-Za-z0-9]{20,}\b/g, // GitHub user-to-server token
  /\bghs_[A-Za-z0-9]{20,}\b/g, // GitHub server-to-server token
  /\bghr_[A-Za-z0-9]{20,}\b/g, // GitHub refresh token
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, // GitHub fine-grained personal access token
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab personal access token
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack token
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bsk-or-v1-[A-Za-z0-9]{20,}\b/g, // OpenRouter key
  /\bsk-(?:proj|ant|admin|svcacct)-[A-Za-z0-9_-]{20,}/g, // keys whose body holds dashes and underscores
  /\bsk-[A-Za-z0-9]{20,}\b/g, // secret key of the `sk-` family
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, // JWT: three base64url segments
];

// The `accountId` of an OAuth account: the field name stays readable, the value is masked. Three forms only (code such as
// `const accountId: string = ...` stays untouched): a JSON string value (escaped JSON included), a quoted value after `:` or `=`, and a
// bare value shaped like a token (8 characters or more with a digit, and either a dash or 16 characters or more).
const ACCOUNT_ID_JSON_RE = /(\\?"accountId\\?"\s*:\s*\\?")[^"\\]*(\\?")/g;
const ACCOUNT_ID_QUOTED_RE = /(\baccountId\s*[:=]\s*)(["'])[^"'\n]+\2/g;
const ACCOUNT_ID_BARE_RE = /(\baccountId\s*[:=]\s*)(?=[A-Za-z_-]*\d)([A-Za-z0-9_-]{8,})/g;
const bareAccountId = (match, head, value) => (value.includes('-') || value.length >= 16 ? `${head}[secret]` : match);

// Values of the JSON fields of an auth token (`"refresh"`, `"access"`, `"key"`), escaped JSON included: only a value shaped like a
// token is masked (a digit, a space, or 10 characters or more); `"access":"public"` stays.
const AUTH_JSON_FIELD_RE = /(\\?"(?:refresh|access|key)\\?"\s*:\s*\\?")([^"\\]+)(\\?")/g;
const tokenShaped = (value) => /\d/.test(value) || /\s/.test(value) || value.length >= 10;

// `Bearer <token>`: the authorization header of a pasted log or curl command.
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]{16,}\b/g;

// A generic `KEY=...`, `TOKEN: ...`, `SECRET=...`, `PASSWORD=...` assignment, quoted or not: what the known prefixes miss.
const GENERIC_SECRET_ASSIGN_RE = /\b((?:[A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*))\s*[:=]\s*(['"]?)([^\s'";]{8,})\2/gi;

// A PEM private key block.
const PEM_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

/** Tokens, keys and secrets -> `[secret]`. */
export function scrubTokens(text) {
  if (typeof text !== 'string') return text;
  let out = text.replace(PEM_BLOCK_RE, '[secret]');
  for (const re of KNOWN_TOKEN_RES) out = out.replace(re, '[secret]');
  out = out.replace(BEARER_RE, 'Bearer [secret]');
  out = out.replace(ACCOUNT_ID_JSON_RE, '$1[secret]$2');
  out = out.replace(ACCOUNT_ID_QUOTED_RE, '$1$2[secret]$2');
  out = out.replace(ACCOUNT_ID_BARE_RE, bareAccountId);
  out = out.replace(AUTH_JSON_FIELD_RE, (match, head, value, tail) => (tokenShaped(value) ? `${head}[secret]${tail}` : match));
  out = out.replace(GENERIC_SECRET_ASSIGN_RE, (_match, name) => `${name}=[secret]`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Private hosts

// Private IPv4 ranges (RFC 1918) and loopback.
const PRIVATE_IPV4_RE = /\b(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g;

/** Private IPv4 addresses and the domains that end with one of `extraSuffixes` -> `[host]`. */
export function scrubPrivateHosts(text, { extraSuffixes = [] } = {}) {
  if (typeof text !== 'string') return text;
  let out = text.replace(PRIVATE_IPV4_RE, '[host]');
  for (const suffix of extraSuffixes) out = out.replace(new RegExp(`\\b[A-Za-z0-9.-]*${escapeRegExp(suffix)}\\b`, 'g'), '[host]');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Pipeline

/** Secrets first, then home paths, e-mail addresses and private hosts. `opts`: `homeDir`, `extraHostSuffixes`. */
export function scrub(text, opts = {}) {
  if (typeof text !== 'string') return text;
  let out = scrubTokens(text);
  out = scrubHomePaths(out, { homeDir: opts.homeDir });
  out = scrubEmails(out);
  return scrubPrivateHosts(out, { extraSuffixes: opts.extraHostSuffixes });
}
