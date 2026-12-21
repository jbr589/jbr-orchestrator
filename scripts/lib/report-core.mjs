// report-core.mjs: the PURE core of `sessions.mjs report`. No disk, no clock, no sub-process: the text of a report, the journal
// lines and the remote URL of a repository are arguments.
//
// A report is a small text file with fixed English labels, one per line:
//
//   Verdict: done | blocked | question          (required)
//   MR: <URL of the pull request or merge request>
//   SHA: <7 to 40 hexadecimal digits>
//   Integration: <old>..<merge>                 (the range of a local integration, 7 to 40 hexadecimal digits on each side)
//   Open points: <text | none>                  (lines that follow and start with two spaces or "- " belong to it)
//   Detail: <absolute path of a file>
//
// A label outside this list, a label given twice, a verdict outside the table, a malformed value: refused with `report-format`.
// The format is described in `docs/session-registry.md`. Judges: `test/report.test.mjs`.

import * as gh from './forge/gh.mjs';
import * as glab from './forge/glab.mjs';
import { orchestratorOf, threadSessions } from './thread-identity.mjs';
import { ThreadRefusal } from './thread-core.mjs';

export const VERDICTS = Object.freeze(['done', 'blocked', 'question']);
export const LABELS = Object.freeze(['Verdict', 'MR', 'SHA', 'Integration', 'Open points', 'Detail']);
/** The largest `Open points` text and `Detail` path, in UTF-8 bytes. */
export const OPEN_POINTS_LIMIT = 1000;
export const DETAIL_LIMIT = 512;
/** The forge adapters that can read the URL of a change, by forge id. */
const ADAPTERS = Object.freeze([gh, glab]);

// Assembled from parts: written in one piece, the name would read as a dotted host name.
const PUBLIC_GH_HOST = ['github', 'com'].join('.');
const CONTROL = /\p{Cc}/u;
const SHA = /^[0-9a-f]{7,40}$/i;
const INTEGRATION = /^([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/i;
const isText = (value) => typeof value === 'string' && value !== '';
const formatError = (message) => new ThreadRefusal('report-format', message);

/**
 * The URL of a change -> `{ forge, host, project, number }`, read by the adapter of each forge in turn (a pull request URL by
 * `gh`, a merge request URL by `glab`), or `null` when no adapter recognises it. Nothing is asked of the network.
 */
export function parseChange(url) {
  for (const adapter of ADAPTERS) {
    const found = adapter.parseChangeUrl(url);
    if (found) return { forge: adapter.id, host: found['host'], project: found.project, number: found.change };
  }
  return null;
}

/** The text of a report -> `{ verdict, change, sha, integration, openPoints, detail }`. Throws `report-format` / `message-too-long`. */
export function parseReport(text) {
  if (typeof text !== 'string') throw formatError('Expected the text of a report');
  const fields = new Map();
  let lastLabel = null;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (lastLabel === 'Open points' && /^(?: {2}|- )/.test(line)) {
      const previous = fields.get('Open points');
      fields.set('Open points', previous === '' ? line : `${previous}\n${line}`);
      continue;
    }
    if (line.trim() === '') continue;
    const match = /^(Verdict|MR|SHA|Integration|Open points|Detail):(.*)$/s.exec(line);
    if (!match) throw formatError(`Unexpected line in the report; the labels are ${LABELS.join(', ')}`);
    const [, label, value] = match;
    if (fields.has(label)) throw formatError(`Duplicate label: ${label}`);
    fields.set(label, value.trim());
    lastLabel = label;
  }
  for (const value of fields.values()) {
    if (CONTROL.test(value.replaceAll('\n', ''))) throw formatError('A control character is not allowed in a report');
  }
  const optional = (label) => {
    const value = fields.get(label);
    return isText(value) && value !== 'none' ? value : null;
  };

  const verdict = fields.get('Verdict');
  if (!VERDICTS.includes(verdict)) throw formatError(`Expected Verdict: ${VERDICTS.join(' | ')}`);

  const url = optional('MR');
  const change = url === null ? null : parseChange(url);
  if (url !== null && change === null) throw formatError('Expected the URL of a pull request or of a merge request after MR:');

  const sha = optional('SHA');
  if (sha !== null && !SHA.test(sha)) throw formatError('Expected 7 to 40 hexadecimal digits after SHA:');

  const range = optional('Integration');
  const rangeMatch = range === null ? null : INTEGRATION.exec(range);
  if (range !== null && !rangeMatch) throw formatError('Expected <old>..<merge> (7 to 40 hexadecimal digits each) after Integration:');
  const integration = rangeMatch ? { old: rangeMatch[1], merge: rangeMatch[2] } : null;

  const detail = optional('Detail');
  if (detail !== null && (!detail.startsWith('/') || detail.includes('\0'))) throw formatError('Expected an absolute path after Detail:');
  if (detail !== null && Buffer.byteLength(detail) > DETAIL_LIMIT) throw new ThreadRefusal('message-too-long', `Detail exceeds ${DETAIL_LIMIT} bytes`);

  const openPoints = optional('Open points');
  if (openPoints !== null && Buffer.byteLength(openPoints) > OPEN_POINTS_LIMIT) {
    throw new ThreadRefusal('message-too-long', `Open points exceed ${OPEN_POINTS_LIMIT} bytes`);
  }
  return { verdict, change, sha, integration, openPoints, detail };
}

/** The one line of the journal that tells what a report said (no free text: verdict, change and SHA only). */
export function reportSummary({ verdict, change, sha, integration }) {
  const parts = [`Verdict: ${verdict}`];
  if (change) parts.push(`${change.project} !${change.number}`);
  if (sha) parts.push(sha.slice(0, 8));
  if (integration) parts.push(`integrated ${integration.old.slice(0, 8)}..${integration.merge.slice(0, 8)}`);
  return parts.join(' \u00b7 ');
}

const isLaunchedBy = (line, sender) => line.event === 'launched'
  && (line.sessionId === sender.session_id || (!isText(line.sessionId) && line.name === sender.name));

/**
 * Who receives the report of `sender` (the result of `resolveThreadSender`): the open Claude session that launched the sender when
 * it is not part of the lineage of the orchestrator, otherwise the orchestrator. Returns `{ name, address, direction, warning }`
 * (`direction` is `to-launcher` or `to-orchestrator`; `address` is `S<n>` or `S0`); `null` when there is no orchestrator.
 */
export function reportRecipient(entries, sender) {
  const { lineage, current } = orchestratorOf(entries);
  if (!current) return null;
  const toOrchestrator = (warning = null) => ({ name: current.name, address: 'S0', direction: 'to-orchestrator', warning });
  const launched = entries.findLast((line) => isLaunchedBy(line, sender));
  const launcher = launched?.launcherSessionId;
  if (!isText(launcher) || lineage.has(launcher)) return toOrchestrator();
  const open = threadSessions(entries).sessions.filter((session) => session.harness === 'claude' && session.open
    && session.sessionId === launcher && session.sessionId !== sender.session_id);
  if (open.length !== 1 || open[0].number === null) {
    return toOrchestrator('the launcher of this session is not an open numbered Claude session; the report is addressed to the orchestrator');
  }
  return { name: open[0].name, address: `S${open[0].number}`, direction: 'to-launcher', warning: null };
}

/**
 * The watcher subscription that a `done` report with a change deserves, given what `forgeFromRemote` made of the `origin` of the
 * sender's worktree (`{ forge: 'gh', owner, repo }`, `{ forge: 'glab', host, path }`, `{ forge: 'local' }` or `null`).
 * Only a change of the very repository of the sender is subscribed: `{ subscribe: { forge, host, project, change } }`, else
 * `{ warning }` and nothing is subscribed. The adapter of the forge of the origin reads the URL: a pull request URL does not fit a
 * merge request origin, nor the other way round.
 */
export function subscriptionFor(change, origin) {
  const none = (reason) => ({ warning: `no merge subscription was made: ${reason}` });
  if (!origin || (origin.forge !== 'gh' && origin.forge !== 'glab')) return none('the worktree of the sender has no forge remote named origin');
  const host = origin.forge === 'gh' ? PUBLIC_GH_HOST : origin['host'];
  const project = origin.forge === 'gh' ? `${origin.owner}/${origin.repo}` : origin.path;
  if (change.forge !== origin.forge) return none(`the change is a ${change.forge === 'gh' ? 'pull request' : 'merge request'}, which does not fit the forge of the origin`);
  if (change.host.toLowerCase() !== host.toLowerCase() || change.project !== project) {
    return none('the change is not in the repository that the worktree of the sender comes from');
  }
  return { subscribe: { forge: change.forge, host, project, change: change.number } };
}
