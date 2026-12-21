import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutSource, checkoutTest } from '../../src/integrations/docker-fixture.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../../src/integrations/docker-verifier.js';
import { executeDurableSonarRun } from '../../src/recovery/sonar-run.js';
import { RecoveryStore } from '../../src/recovery/store.js';
import { fakeDocker, fakeId, fixed, ok, unhandled } from '../checkout-docker-fixture.js';

export const browse = 'squ_fixture_browse_credential';
export const analysis = 'sqa_fixture_analysis_credential';
export const baselineProbe = '.git/.probe-8a47b15a-1ef2-4325-a6a8-1540c5ff0724';
export const rescanProbe = '.git/.probe-49c23d01-c72e-4225-b21b-aec0359297f0';
const projectKey = 'phase-six';
const issueId = 'java-script-issue';
const rule = 'javascript:S1143';
const issue = { key: issueId, rule, project: projectKey, component: `${projectKey}:${checkoutSource}`, line: 3, issueStatus: 'OPEN',
  impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], message: 'untrusted-private-message' };
const page = (...issues: unknown[]) => Response.json({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues });

async function main() {
  const [root, gitExecutable, revision, mode, resumeId] = process.argv.slice(2);
  const workspacePath = join(root, 'repo');
  const calls = join(root, 'calls.log');
  const source = join(workspacePath, checkoutSource);
  const record = (line: string) => appendFileSync(calls, `${line}\n`);
  const count = (label: string) => readFileSync(calls, 'utf8').split('\n').filter((line) => line === label).length;
  const store = new RecoveryStore(join(root, 'state'));
  let runId: string | undefined;
  const pause = () => new Promise<never>(() => {
    process.send?.({ kind: 'ready', runId, pid: process.pid });
    setInterval(() => undefined, 1_000);
  });
  try {
    const report = await executeDurableSonarRun(store, {
      projectKey, serverUrl: 'http://localhost:9000', readToken: browse, analysisToken: analysis,
      disposable: true, verifierIdentity: 'fixture-docker', scannerPackagePath: join(root, 'unused-scanner'),
      scope: { workspacePath, gitExecutable, expectedBaseline: revision, editableFiles: [checkoutSource], testFiles: [checkoutTest] },
      tirion: { authorizedRoot: root, executablePath: join(root, 'unused-tirion.exe') },
      async onCheckpoint({ omega }) {
        if ((mode === 'plan' || mode === 'plan-probe') && omega.phase === 'after_superstep' && omega.nextNodeIds.includes('repair')) await pause();
        if (mode === 'repair-receipt' && omega.phase === 'after_superstep' && omega.nextNodeIds.includes('verifier')) await pause();
        if (mode === 'verified-receipt' && omega.phase === 'after_superstep' && omega.nextNodeIds.includes('rescan')) await pause();
      },
      async verifier(run) {
        runId = run.id;
        const docker = fakeDocker(async (_exe, args, { cwd }) => {
          if (args[5] === 'start') {
            record('docker-start');
            if (mode === 'docker') await pause();
          }
          if (args[5] === 'inspect' && args.at(-1)?.startsWith('nightfix-verify-')) {
            const reservation = run.entry('verification')?.docker;
            assert.ok(reservation && reservation.scratch !== cwd);
            record('docker-reconcile');
            return ok(JSON.stringify([fakeId, `/${reservation.containerName}`, reservation.containerName, [
              { Type: 'bind', Source: join(reservation.scratch, 'material'), Destination: '/work', RW: false },
            ]]));
          }
          if (args[5] === 'rm') record('docker-remove');
          throw unhandled;
        });
        return createCheckoutDockerVerifier({ authorizedRoot: root, workspacePath, executable: process.execPath, image: checkoutDockerImage },
          docker.boundary, { reserve: (value) => run.reserveDocker(value) });
      },
    }, {
      apiLimits: { pollMs: 1 },
      async scan(request, _signal, receipt) {
        const stage = request.buildString.endsWith('-baseline') ? 'baseline' : 'rescan';
        record(`scan-${stage}`);
        if (stage === 'baseline') {
          if (mode === 'scan-unknown') await pause();
          if (mode === 'plan-probe') writeFileSync(join(workspacePath, baselineProbe), 'b');
          if (mode === 'scan-staged-change') writeFileSync(join(workspacePath, baselineProbe), 'a');
          if (mode === 'scan-invalid-probe') writeFileSync(join(workspacePath, baselineProbe), 'c');
          if (mode === 'scan-multibyte-probe') writeFileSync(join(workspacePath, baselineProbe), 'ab');
          if (mode === 'scan-unrelated-git-file') writeFileSync(join(workspacePath, '.git', 'unrelated'), 'b');
          if (mode === 'scan-staged-change') {
            writeFileSync(source, fixed);
            execFileSync(gitExecutable, ['add', '--', checkoutSource], { cwd: workspacePath, windowsHide: true });
          }
        } else if (mode === 'resume-probe') writeFileSync(join(workspacePath, rescanProbe), 'a');
        const result = { taskId: `task-${stage}` };
        receipt?.(result);
        return result;
      },
      async transport(input, init) {
        const url = new URL(String(input));
        if (url.pathname === '/api/system/status') return Response.json({ status: 'UP', version: '26.12.0.136340' });
        assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${browse}`);
        assert.ok(runId);
        const { state } = store.inspect(runId)[0];
        const stage = count('scan-rescan') ? 'rescan' : 'baseline';
        const key = `analysis-${stage}`;
        if (url.pathname === '/api/ce/component') {
          record(`ce-${stage}`);
          if ((mode === 'ce-baseline' && stage === 'baseline') || (mode === 'ce-rescan' && stage === 'rescan')) await pause();
          return Response.json({ queue: [], current: { id: `task-${stage}`, componentKey: projectKey,
            type: 'REPORT', status: 'SUCCESS', analysisId: key } });
        }
        if (url.pathname === '/api/project_analyses/search') return Response.json({ analyses: [{ key, revision, buildString: `nightfix-${state.attemptId}-${stage}` }] });
        if (url.pathname === '/api/qualitygates/project_status') { assert.equal(url.searchParams.get('analysisId'), key); return Response.json({ projectStatus: { status: 'OK' } }); }
        assert.equal(url.pathname, '/api/issues/search');
        if (stage === 'baseline') {
          record('discovery');
          if (mode === 'discovery-probe') writeFileSync(join(workspacePath, baselineProbe), 'a');
          return page(issue);
        }
        return url.searchParams.has('issues') ? page({ ...issue, issueStatus: 'FIXED', resolution: 'FIXED', line: undefined }) : page();
      },
      planner: { id: 'controlled-ollama', supports: ['text'], async generate() {
        record('planner');
        return { content: JSON.stringify({ rootCause: 'return in finally', files: [checkoutSource], steps: ['Remove the unsafe return.'] }),
          reasoning: [{ text: 'private-reasoning-trace' }] };
      } },
      repair: { async repair({ prompt }) {
        assert.doesNotMatch(prompt, /untrusted-private-message|fixture_.+credential/);
        if (resumeId) {
          // A saved plan that only says to remove the pattern must still receive host test guidance.
          assert.match(prompt, /Remove the unsafe return/);
          assert.ok(prompt.includes(`read the protected regression tests using file-reading tools: ${JSON.stringify([checkoutTest])}`));
          assert.match(prompt, /preserve its type and let it propagate/);
        }
        record('repair');
        writeFileSync(source, mode === 'repair' ? 'partial edit\n' : fixed);
        if (mode === 'repair') await pause();
        return { status: 'verification_required', result: { schema_version: 1, session_id: 'tirion-controlled-receipt',
          outcome: { status: 'completed' }, exit_code: 0, usage: {}, effective_model: 'qwen3.5:9b', model_steps: 1,
          sandbox_degraded: false, approval_bypass: false } };
      } },
    }, resumeId);
    console.log(JSON.stringify(report));
  } finally { store.close(); }
}

if (process.send) await main();
