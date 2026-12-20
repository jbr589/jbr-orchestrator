// The pane entry point. The tmux argv carries only the launch file and the program: the arguments (which
// may hold the whole prompt) and the environment values are read from that file, which is deleted before the
// program starts. The environment is filtered again at this boundary, retaining only the terminal identity
// supplied by tmux.
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { constants } from 'node:os';

import { childEnv } from './tmux.mjs';

const fail = (message) => {
  process.stderr.write(`tmux pane: ${message}\n`);
  process.exit(127);
};

const [launchFile, file] = process.argv.slice(2);
let launch;
try {
  const stat = lstatSync(launchFile);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('unsafe launch file');
  launch = JSON.parse(readFileSync(launchFile, 'utf8'));
} catch {
  launch = null;
} finally {
  if (launchFile) rmSync(launchFile, { force: true });
}
if (!file || launch === null || typeof launch !== 'object' || !Array.isArray(launch.args)
  || launch.args.some((arg) => typeof arg !== 'string')) fail('missing or invalid launch file');

const { identityEnv, args, env: base = {}, ...config } = launch;
const env = { ...childEnv(base, config), ...identityEnv };
for (const key of ['TMUX', 'TMUX_PANE', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION']) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
const child = spawn(file, args, { stdio: 'inherit', env });
child.on('error', () => { process.exitCode = 127; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (128 + (constants.signals[signal] ?? 0)); });
