// message-core.mjs: the PURE rules of the verbs that carry a message to a session (`reply`, `write`, `deliver` of `sessions.mjs`).
// The journal lines and the thread lines are arguments; nothing is read from the disk or started here.
// Judges: `test/reply-write-deliver.test.mjs`.

import { addressNames, orchestratorOf, threadSessions } from './thread-identity.mjs';

/** The open sessions of the tool that carry `name` (a closed session is not a target). */
export function openTargets(entries, name) {
  return threadSessions(entries).sessions.filter((session) => session.name === name && session.open);
}

/**
 * The recipients of a thread `MESSAGE` that a delivery has to reach: the numbered OpenCode sessions. `S0` and the Claude sessions
 * read the thread themselves (`thread.mjs wait`), so they are left out. A recipient that is not an open OpenCode session with a
 * recorded session id comes back with `session: null` (the delivery says `target-not-found`).
 */
export function deliveryRecipients(message, entries) {
  const { sessions } = threadSessions(entries);
  const recipients = [];
  for (const address of message.to ?? []) {
    const number = Number(address.slice(1));
    if (number === 0) continue;
    const registered = sessions.filter((session) => session.number === number).at(-1);
    if (registered?.harness === 'claude') continue;
    const reachable = registered?.harness === 'opencode' && registered.open && registered.sessionId !== null;
    recipients.push({ address, session: reachable ? registered : null });
  }
  return recipients;
}

/** The text that a delivery hands to a session: who wrote, which line of the thread, then the message. */
export function deliveryText(message, entries) {
  const names = addressNames(entries);
  const from = message.from === 'S0' ? orchestratorOf(entries).current?.name : names[message.from];
  return `MESSAGE from ${message.from} (${from ?? '?'}) \u2014 thread ${message.id}:\n${message.body}`;
}
