import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkoutSource, checkoutTest } from '../src/integrations/docker-fixture.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../src/integrations/docker-verifier.js';
import { SonarError } from '../src/integrations/sonar-api.js';
import { publicRun } from '../src/recovery/run.js';
import { executeDurableSonarRun } from '../src/recovery/sonar-run.js';
import { RecoveryError, RecoveryStore } from '../src/recovery/store.js';
import { sonarSmokeRepairOptions } from './sonar-smoke-config.js';

function token(label: string, signal: AbortSignal) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new RecoveryError('interactive_tokens_required');
  signal.throwIfAborted();
  process.stderr.write(label);
  const hidden = new Writable({ write(_data, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: hidden, terminal: true, historySize: 0 });
  return new Promise<string>((resolve, reject) => {
    const cancel = () => input.close();
    input.once('line', (line) => { resolve(line); input.close(); });
    input.once('SIGINT', cancel);
    input.once('close', () => {
      signal.removeEventListener('abort', cancel);
      process.stderr.write('\n');
      reject(new RecoveryError('token_input_closed'));
    });
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function usage(): never {
  console.error('Usage: smoke:recovery <start|resume|status|list> <absolute-authorized-root> [run-id for resume/status]');
  console.error('Add to start/resume: <absolute-target> <fresh-Sonar-project> <tirion.exe> <git.exe> <@sonar/scan-dir> <docker.exe> --isolated-disposable [--pause-after-plan (start only)]');
  throw new RecoveryError('invalid_arguments');
}

async function main([command, root, ...args]: string[], controller: AbortController) {
  if (!root || !isAbsolute(root) || !['start', 'resume', 'status', 'list'].includes(command)) usage();
  const authorizedRoot = await realpath(root);
  const directory = join(authorizedRoot, '.nightfix-recovery');
  if (command === 'list' || command === 'status') {
    if (args.length !== Number(command === 'status')) usage();
    const store = new RecoveryStore(directory);
    try {
      const rows = store.inspect(args[0]).map(publicRun);
      console.log(JSON.stringify(command === 'status' ? rows[0] : rows, null, 2));
    } finally { store.close(); }
    return;
  }
  const resumeId = command === 'resume' ? args.shift() : undefined;
  const [repo, projectKey, exe, git, scanner, docker, authorization, pause, ...extra] = args;
  if (process.platform !== 'win32' || (command === 'resume' && !resumeId) || extra.length || authorization !== '--isolated-disposable'
      || (pause !== undefined && (pause !== '--pause-after-plan' || command !== 'start')) || !projectKey
      || ![repo, exe, git, scanner, docker].every((value) => value && isAbsolute(value))) usage();
  const [workspacePath, executablePath, gitExecutable, scannerPackagePath, dockerExecutable] = await Promise.all([repo, exe, git, scanner, docker].map((path) => realpath(path)));
  // Never accept the previous Phase 5 target or a workspace that encloses private state.
  if (workspacePath.toLowerCase() === join(authorizedRoot, 'nightfix_sonar_demo').toLowerCase()
      || workspacePath.toLowerCase().split('\\').includes('nightfix_sonar_demo')
      || workspacePath.toLowerCase().split('\\').includes('.nightfix-recovery')) throw new RecoveryError('unauthorized_target');
  const repair = sonarSmokeRepairOptions(process.env.NIGHTFIX_REPAIR_TIMEOUT_SECONDS);
  const { signal } = controller;
  const readToken = await token('SonarQube Browse user token (hidden): ', signal);
  const analysisToken = await token('SonarQube project analysis token (hidden): ', signal);
  const store = new RecoveryStore(directory);
  try {
    let durableId: string | undefined;
    const result = await executeDurableSonarRun(store, {
      disposable: true, serverUrl: 'http://localhost:9000', projectKey, readToken, analysisToken, scannerPackagePath,
      scope: { workspacePath, gitExecutable, editableFiles: [checkoutSource], testFiles: [checkoutTest] },
      tirion: { executablePath, authorizedRoot, ...repair }, verificationSuiteId: 'checkout-regression',
      verifierIdentity: `${dockerExecutable}:${checkoutDockerImage}`,
      verifier(run) {
        if (!durableId) console.log(JSON.stringify({ runId: run.id, attemptId: run.attemptId, pid: process.pid, action: command }));
        durableId = run.id;
        return createCheckoutDockerVerifier({ workspacePath, authorizedRoot, executable: dockerExecutable, image: checkoutDockerImage },
          undefined, { reserve: (reservation) => run.reserveDocker(reservation) });
      },
      onCheckpoint: pause && (async ({ omega }) => {
        if (omega.phase !== 'after_superstep' || !omega.nextNodeIds.includes('repair')) return;
        console.log(JSON.stringify({ runId: durableId, pid: process.pid, action: 'waiting_for_operator',
          boundary: 'validated_plan_before_repair', checkpointId: omega.id, superstep: omega.superstep }));
        await sleep(600_000, undefined, { signal });
        // If no operator arrives, do not proceed from the demonstration barrier.
        controller.abort();
      }),
    }, {}, resumeId, signal);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'verified' ? 0 : result.status === 'quarantined' ? 3 : result.status === 'cancelled' ? 130 : 1;
  } finally { store.close(); }
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
try { await main(process.argv.slice(2), controller); }
catch (error) {
  const reason = error instanceof RecoveryError || error instanceof SonarError ? error.code : 'recovery_command_failed';
  console.error(JSON.stringify({ status: 'failed', reason }));
  process.exitCode = reason === 'invalid_arguments' ? 2 : 1;
} finally { process.removeListener('SIGINT', cancel); }
