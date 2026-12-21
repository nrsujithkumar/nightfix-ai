import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { before, test, type TestContext } from 'node:test';
import { SonarError } from '../src/integrations/sonar-api.js';
import type { NightFixCheckpoint } from '../src/integrations/omega-workflow.js';
import { createSonarWorkflow, selectSonarIssue } from '../src/integrations/sonar-workflow.js';
import type { ScanRequest } from '../src/integrations/sonar-scanner.js';
import { TirionError } from '../src/integrations/tirion.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../src/integrations/docker-verifier.js';
import { checkoutSource as sourceFile, checkoutTest as testFile } from '../src/integrations/docker-fixture.js';
import { checkoutTests, fakeDocker, fixtureTap, ok, unhandled } from './checkout-docker-fixture.js';
const configFile = '.project-config';
const projectKey = 'fixture-project';
const readToken = 'example_private_browse_capability';
const analysisToken = 'example_private_scanner_capability';
const issueId = 'actual-test-issue-key';
const original = { key: issueId, rule: 'javascript:S1143', project: projectKey, component: `${projectKey}:${sourceFile}`, line: 2,
  issueStatus: 'OPEN', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], message: 'UNTRUSTED SONAR MESSAGE' };
const page = (...issues: unknown[]) => Response.json({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues });
let gitExecutable: string;
before(() => {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const gitPath = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, name)).find(existsSync);
  assert.ok(gitPath);
  gitExecutable = realpathSync(gitPath);
});

async function fixture(t: TestContext, mode = 'success') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightfix-sonar-workflow-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args: string[]) => execFileSync(gitExecutable, args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'));
  const seed = 'export function calculate() {\n  try { throw new RangeError(); } finally { return 0; }\n}\n';
  writeFileSync(join(repo, sourceFile), seed);
  writeFileSync(join(repo, testFile), checkoutTests);
  writeFileSync(join(repo, configFile), 'test-config\n');
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  const calls: string[] = [];
  const checkpoints: NightFixCheckpoint[] = [];
  const scans: ScanRequest[] = [];
  const plannerInputs: string[] = [];
  let poll = 0;
  const fake = fakeDocker(async (_exe, args) => {
    if (args[5] === 'start' && mode === 'docker-incomplete') return ok(fixtureTap().replace('# tests 3', '# tests 2'));
    if (args[4] === 'info' && mode === 'docker-offline') return ok('windows');
    if (args[5] === 'rm' && mode === 'docker-cleanup-failed') return ok('');
    throw unhandled;
  });
  t.after(() => { for (const [, , { cwd }] of fake.calls) rmSync(cwd, { recursive: true, force: true }); });
  const docker = mode.startsWith('docker-') ? await createCheckoutDockerVerifier({ workspacePath: repo,
    authorizedRoot: root, executable: realpathSync(process.execPath), image: checkoutDockerImage,
  }, fake.boundary) : undefined;
  const workflow = await createSonarWorkflow({ projectKey, serverUrl: 'http://localhost:9000', readToken, analysisToken,
    scannerPackagePath: join(root, 'unused-scanner'), scope: { workspacePath: repo, gitExecutable, editableFiles: [sourceFile], testFiles: [testFile] },
    tirion: { authorizedRoot: root, executablePath: join(root, 'unused-tirion.exe') },
    onCheckpoint(record) { checkpoints.push(record); },
    isolatedVerification: mode === 'no-isolation' ? undefined : { preflight: docker?.preflight, async run(workspace, signal, hashes) {
      calls.push('verify');
      assert.equal(workspace, repo);
      assert.doesNotMatch(JSON.stringify(process.env), new RegExp(`${readToken}|${analysisToken}`));
      assert.equal(readFileSync(join(workspace, configFile), 'utf8'), 'test-config\n');
      if (docker) return docker.run(workspace, signal, hashes);
      return { exitCode: mode === 'test-failed' ? 1 : 0, signal: null };
    } },
  }, {
    apiLimits: { pollMs: 1 },
    async scan(request) {
      calls.push(`scan-${scans.length + 1}`);
      scans.push(request);
      assert.equal(request.revision, revision);
      assert.doesNotMatch(JSON.stringify(request), new RegExp(`${readToken}|${analysisToken}`));
      if (mode === 'scanner-failed') throw new SonarError('scanner_failed');
      if (mode === 'rescan-mutated' && scans.length === 2) writeFileSync(join(repo, sourceFile), 'different after checks\n');
      return { taskId: `server-task-${scans.length}` };
    },
    async transport(input, init) {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.notEqual(headers.get('Authorization'), `Bearer ${analysisToken}`);
      if (url.pathname === '/api/system/status') {
        calls.push('health');
        assert.equal(headers.has('Authorization'), false);
        return Response.json({ status: 'UP', version: '26.12.0.136340' });
      }
      assert.equal(headers.get('Authorization'), `Bearer ${readToken}`);
      const n = scans.length;
      if (url.pathname === '/api/ce/component') {
        assert.equal(url.searchParams.get('component'), projectKey);
        calls.push(`ce-${n}`);
        const task = { id: `server-task-${n}`, componentKey: projectKey, type: 'REPORT' };
        if (poll++ === 0 && mode === 'success') return Response.json({ queue: [{ ...task, status: 'PENDING' }] });
        const status = mode === 'ce-failed' ? 'FAILED' : mode === 'ce-canceled' ? 'CANCELED' : 'SUCCESS';
        return Response.json({ queue: [], current: { ...task, status, analysisId: `server-analysis-${n}` } });
      }
      if (url.pathname === '/api/project_analyses/search') {
        assert.equal(url.searchParams.get('project'), projectKey);
        return Response.json({ analyses: [{ key: `server-analysis-${n}`, revision,
          buildString: mode === 'stale' && n === 2 ? 'unrelated-analysis' : scans[n - 1].buildString }] });
      }
      if (url.pathname === '/api/qualitygates/project_status') {
        assert.equal(url.searchParams.get('analysisId'), `server-analysis-${n}`);
        return Response.json({ projectStatus: { status: mode === 'gate-failed' && n === 2 ? 'ERROR' : 'OK' } });
      }
      assert.equal(url.pathname, '/api/issues/search');
      assert.equal(url.searchParams.get('components'), projectKey);
      if (n === 1) {
        calls.push('discover');
        if (mode === 'unsafe-path') return page({ ...original, component: `${projectKey}:src/../tests/cart.test.mjs` });
        if (mode === 'unsupported') return page({ ...original, rule: 'javascript:S123' });
        if (mode === 'ambiguous') return page(original, { ...original, key: 'other-issue', line: 3 });
        return page(original);
      }
      assert.equal(n, 2);
      if (url.searchParams.has('issues')) {
        calls.push('check-resolution');
        assert.equal(url.searchParams.get('issues'), issueId);
        return page(mode === 'unresolved' ? original : { ...original, issueStatus: 'FIXED', resolution: 'FIXED', line: undefined });
      }
      assert.equal(url.searchParams.get('rules'), original.rule);
      return page();
    },
    planner: { id: 'controlled-ollama', supports: ['text'], async generate(request) {
      calls.push('planner');
      plannerInputs.push(JSON.stringify(request.messages));
      return { content: JSON.stringify({ rootCause: 'return in finally', files: [sourceFile], steps: ['Remove the unsafe return.'] }) };
    } },
    repair: { async repair(request) {
      calls.push('repair');
      assert.equal(request.workspacePath, repo);
      assert.match(request.prompt, /javascript:S1143/);
      assert.doesNotMatch(request.prompt, new RegExp(`${readToken}|${analysisToken}|UNTRUSTED SONAR MESSAGE`));
      if (mode === 'repair-timeout') throw new TirionError('timeout');
      writeFileSync(join(repo, sourceFile), 'export function calculate() { throw new RangeError(); }\n'
        + (mode === 'suppression' ? '// NOSONAR\n' : ''));
      if (mode === 'edit-config') writeFileSync(join(repo, configFile), 'edited\n');
      if (mode === 'edit-tests') writeFileSync(join(repo, testFile), 'edited\n');
      return { status: 'verification_required', result: { schema_version: 1, session_id: 'actual-test-tirion-session',
        outcome: { status: 'completed' }, exit_code: 0, usage: {}, effective_model: 'qwen3.5:9b', model_steps: 1,
        approval_bypass: false, sandbox_degraded: false } };
    } },
  });
  return { workflow, calls, checkpoints, revision, plannerInputs, git, scans };
}

test('real Omega passes the validated issue to local repair, checks tests and runs a genuine rescan node', async (t) => {
  const { workflow, calls, checkpoints, revision, plannerInputs, git, scans } = await fixture(t);
  const result = await workflow.run();
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.deepEqual(calls, ['health', 'scan-1', 'ce-1', 'ce-1', 'discover', 'planner', 'repair', 'verify', 'scan-2', 'ce-2', 'check-resolution']);
  assert.equal(result.revision, revision);
  assert.equal(git('rev-parse', 'HEAD'), revision);
  assert.equal(result.issue?.issueId, issueId);
  assert.equal(result.issue?.line, 2);
  assert.equal(result.baseline?.analysisId, 'server-analysis-1');
  assert.equal(result.rescan?.analysisId, 'server-analysis-2');
  assert.equal(result.rescan?.taskId, 'server-task-2');
  assert.equal(result.rescan?.gate, 'OK');
  assert.equal(result.issueFixed, true);
  assert.deepEqual(result.changedFiles, [sourceFile]);
  assert.notEqual(scans[0].buildString, scans[1].buildString);
  assert.deepEqual(result.omega?.tests, { exitCode: 0, signal: null });
  assert.equal(result.omega?.workflow?.status, 'succeeded');
  assert.equal(result.omega?.route.local.model, 'qwen3.5:9b');
  assert.equal(result.omega?.route.escalation, 'disabled');
  assert.ok(result.omega?.events.some(({ nodeId, kind }) => nodeId === 'rescan' && kind === 'workflow.step.finished'));
  assert.equal(result.omega?.steps.at(-2)?.nodeId, 'rescan');
  assert.deepEqual(checkpoints.at(-1)?.policy.sonar, result.issue);
  assert.deepEqual(checkpoints.at(-1)?.policy.authorizedSourceFiles, [sourceFile]);
  assert.match(plannerInputs[0], /actual-test-issue-key/);
  assert.doesNotMatch(JSON.stringify([plannerInputs, result, checkpoints]), new RegExp(`${readToken}|${analysisToken}|UNTRUSTED SONAR MESSAGE`));
});

test('Sonar and real Omega carry Docker evidence and only rescan after a complete regression run', async (t) => {
  for (const mode of ['docker-passed', 'docker-incomplete', 'docker-cleanup-failed', 'docker-offline']) {
    const { workflow, calls } = await fixture(t, mode);
    const result = await workflow.run();
    if (mode === 'docker-offline') {
      assert.equal(result.status, 'failed');
      assert.ok('reason' in result && result.reason === 'docker_unavailable');
      assert.deepEqual(calls, []);
    } else {
      assert.equal(result.status, mode === 'docker-passed' ? 'verified' : 'rejected', JSON.stringify(result));
      const docker = result.omega?.tests?.docker;
      assert.equal(docker?.outcome, mode === 'docker-passed' ? 'passed' : mode === 'docker-incomplete' ? 'invalid_results' : 'cleanup_failed');
      assert.equal(docker?.cleanup.container, mode === 'docker-cleanup-failed' ? 'unconfirmed' : 'removed');
      if (mode === 'docker-cleanup-failed') {
        assert.equal(docker?.results?.passed, 3);
        assert.ok(docker?.recoveryFile && existsSync(docker.recoveryFile));
      }
      assert.equal(calls.includes('scan-2'), mode === 'docker-passed');
    }
  }
});

test('Sonar retains the local timeout classification and does not verify or rescan', async (t) => {
  const { workflow, calls, git } = await fixture(t, 'repair-timeout');
  const result = await workflow.run();
  assert.ok(result.status === 'failed');
  assert.equal(result.stage, 'omega');
  assert.equal(result.reason, 'omega_failed');
  assert.ok(result.omega?.status === 'failed');
  assert.equal(result.omega.reason, 'timeout');
  assert.deepEqual(calls, ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair']);
  assert.equal(git('status', '--porcelain'), '');
});

const failures = [
  ['no-isolation', 'isolation_required', []],
  ['scanner-failed', 'scanner_failed', ['health', 'scan-1']],
  ['ce-failed', 'ce_failed', ['health', 'scan-1', 'ce-1']],
  ['ce-canceled', 'ce_canceled', ['health', 'scan-1', 'ce-1']],
  ['unsafe-path', 'unsafe_finding', ['health', 'scan-1', 'ce-1', 'discover']],
  ['ambiguous', 'ambiguous_issue', ['health', 'scan-1', 'ce-1', 'discover']],
  ['unsupported', 'no_eligible_issue', ['health', 'scan-1', 'ce-1', 'discover']],
  ['test-failed', 'verification_failed', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair', 'verify']],
  ['suppression', 'suppression_detected', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair']],
  ['edit-config', 'omega_failed', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair']],
  ['edit-tests', 'omega_failed', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair']],
  ['stale', 'analysis_not_current', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair', 'verify', 'scan-2', 'ce-2']],
  ['unresolved', 'issue_unresolved', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair', 'verify', 'scan-2', 'ce-2', 'check-resolution']],
  ['gate-failed', 'quality_gate_failed', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair', 'verify', 'scan-2', 'ce-2', 'check-resolution']],
  ['rescan-mutated', 'omega_failed', ['health', 'scan-1', 'ce-1', 'discover', 'planner', 'repair', 'verify', 'scan-2', 'ce-2', 'check-resolution']],
] as const;
for (const [mode, reason, expected] of failures) {
  test(`Sonar workflow fails closed: ${mode}`, async (t) => {
    const { workflow, calls } = await fixture(t, mode);
    const result = await workflow.run();
    assert.ok(result.status !== 'verified', JSON.stringify(result));
    assert.equal(result.reason, reason, JSON.stringify(result));
    assert.deepEqual(calls, expected);
    if (mode === 'gate-failed') {
      assert.equal(result.rescan?.gate, 'ERROR');
      assert.equal(result.issueFixed, true);
    }
    if (mode === 'unresolved') {
      assert.equal(result.rescan?.gate, 'OK');
      assert.equal(result.issueFixed, false);
    }
  });
}

test('selects by MQR reliability impact and rejects malicious or non-source file names', () => {
  const issue = { id: 'issue', component: `${projectKey}:src/cart.mjs`, rule: 'javascript:S1143', line: 2,
    status: 'OPEN', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'LOW' }], external: false } as const;
  const next = { ...issue, id: 'high', component: `${projectKey}:src/new.ts`, rule: 'typescript:S1143',
    impacts: [{ softwareQuality: 'RELIABILITY', severity: 'BLOCKER' }] } as const;
  const pick = selectSonarIssue([issue, next], projectKey, ['src/cart.mjs', 'src/new.ts'], 'revision', 'analysis');
  assert.equal(pick.finding.issueId, 'high');
  for (const path of ['src/a/../b.ts', 'src/aux.mjs', 'src/my-config.ts', 'src/tests/cart.mjs', 'src/cart.test.mjs',
    'C:\\a.mjs', 'src/cart.mjs:stream', 'src/cart.mjs\n', 'src/not-allowlisted.mjs']) {
    const allowlist = path === 'src/not-allowlisted.mjs' ? [sourceFile] : [path];
    assert.throws(() => selectSonarIssue([{ ...issue, component: `${projectKey}:${path}` }], projectKey, allowlist, 'rev', 'id'),
      (error: unknown) => error instanceof SonarError && error.code === 'unsafe_finding');
  }
});
