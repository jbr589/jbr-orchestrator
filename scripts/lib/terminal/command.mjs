import { spawnSync } from 'node:child_process';

export function runTerminal(argv, { attach, title, env = process.env, spawn = spawnSync }) {
  const [file, ...args] = argv;
  const expanded = args.flatMap((arg) => arg === '{attach}' ? attach : [arg === '{title}' ? title : arg]);
  const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^MAGCC_.*_TEST/.test(key)));
  return spawn(file, expanded, { env: cleanEnv, timeout: 30_000, shell: false, stdio: 'ignore' });
}
