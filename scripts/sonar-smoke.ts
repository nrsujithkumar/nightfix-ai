import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { SonarError } from '../src/integrations/sonar-api.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../src/integrations/docker-verifier.js';
import { checkoutSource, checkoutTest } from '../src/integrations/docker-fixture.js';
import { createSonarWorkflow } from '../src/integrations/sonar-workflow.js';
import { TirionError } from '../src/integrations/tirion.js';
import { sonarSmokeRepairOptions } from './sonar-smoke-config.js';

function readToken(prompt: string, signal: AbortSignal): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new SonarError('invalid_configuration');
  signal.throwIfAborted();
  process.stderr.write(prompt);
  // Read in the smoke orchestrator after npm starts; the input never echoes or enters the parent environment.
  const hidden = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: hidden, terminal: true, historySize: 0 });
  return new Promise((resolve, reject) => {
    const cancel = () => { input.close(); };
    input.once('close', () => {
      signal.removeEventListener('abort', cancel);
      process.stderr.write('\n');
      reject(new SonarError('cancelled'));
    });
    input.once('SIGINT', cancel);
    input.once('line', (line) => { resolve(line); input.close(); });
    signal.addEventListener('abort', cancel, { once: true });
  });
}

const [exe, git, scanner, docker, image, authorized, ...extra] = process.argv.slice(2);
if (process.platform !== 'win32' || extra.length || authorized !== '--isolated-disposable' || image !== checkoutDockerImage
    || ![exe, git, scanner, docker].every((value) => value && isAbsolute(value))) {
  console.error('Usage: npm.cmd run smoke:sonar -- <tirion.exe> <git.exe> <@sonar/scan-directory> <trusted-docker.exe> <pinned-node-image> --isolated-disposable');
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const repairOptions = sonarSmokeRepairOptions(process.env.NIGHTFIX_REPAIR_TIMEOUT_SECONDS);
    const authorizedRoot = resolve('E:\\Hackthon');
    const workspacePath = resolve(authorizedRoot, 'nightfix_sonar_demo');
    if (await realpath(workspacePath) !== workspacePath) throw new SonarError('invalid_configuration');
    const isolatedVerification = await createCheckoutDockerVerifier({ executable: docker, image, authorizedRoot, workspacePath });
    const readTokenValue = await readToken('SonarQube Browse user token (hidden): ', controller.signal);
    const analysisToken = await readToken('SonarQube project analysis token (hidden): ', controller.signal);
    const workflow = await createSonarWorkflow({
      serverUrl: 'http://localhost:9000', projectKey: 'nightfix-target',
      readToken: readTokenValue, analysisToken, scannerPackagePath: await realpath(scanner),
      scope: { workspacePath, gitExecutable: await realpath(git), editableFiles: [checkoutSource], testFiles: [checkoutTest] },
      tirion: { executablePath: await realpath(exe), authorizedRoot, ...repairOptions },
      isolatedVerification, verificationSuiteId: 'checkout-regression',
    });
    const result = await workflow.run(controller.signal);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'verified' ? 0 : result.status === 'cancelled' ? 130 : 1;
  } catch (error) {
    const reason = controller.signal.aborted ? 'cancelled'
      : error instanceof SonarError || error instanceof TirionError ? error.code : 'invalid_smoke_configuration';
    console.error(JSON.stringify({ status: reason === 'cancelled' ? 'cancelled' : 'failed', reason }));
    process.exitCode = reason === 'cancelled' ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', cancel);
  }
}
