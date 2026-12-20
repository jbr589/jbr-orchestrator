// Generated from setup/hooks/impl/workspace-guard.mjs — do not edit by hand.
import { fileURLToPath } from 'node:url';
import { runGuard } from './lib/workspace-guard-core.mjs';

export { evaluate, parseGuardConfig, resolveConfigPath } from './lib/workspace-guard-core.mjs';
export const main = () => runGuard({ requireConfig: false });

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
