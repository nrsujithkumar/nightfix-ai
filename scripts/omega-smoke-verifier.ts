import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runTirionProcess, type TirionRunner } from '../src/integrations/tirion.js';
import type { TestRunner } from '../src/integrations/omega-verification.js';

const suite = fileURLToPath(new URL('./omega-smoke-cases.mjs', import.meta.url));

// Do not inherit NODE_TEST_CONTEXT (which skips a nested runner), preloads, or coverage writes.
const spawnTests: TirionRunner = (executable, args, cwd) => spawn(executable, args, {
  cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^node_/i.test(key))),
});

export const runSmokeTests: TestRunner = async (workspace, signal) => {
  const result = await runTirionProcess(spawnTests, process.execPath, ['--test', suite], workspace,
    { timeoutSeconds: 15, maxOutputBytes: 64 * 1024, maxModelRequests: 1 }, '', signal);
  return { exitCode: result.code, signal: result.signal };
};
