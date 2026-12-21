import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { before, test, type TestContext } from 'node:test';
import { SonarError } from '../src/integrations/sonar-api.js';
import type { NightFixCheckpoint } from '../src/integrations/omega-workflow.js';
import { createSonarWorkflow, selectSonarIssue } from '../src/integrations/sonar-workflow.js';
import type { ScanRequest } from '../src/integrations/sonar-scanner.js';
import { TirionError, type TirionRunner } from '../src/integrations/tirion.js';
import type { AdvisoryProposal, FailureClassification, VerifiedRepairFailure } from '../src/integrations/omega-advisory.js';
import { RoutingBudget, type RoutingOptions } from '../src/model-routing.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../src/integrations/docker-verifier.js';
import { checkoutSource as sourceFile, checkoutTest as testFile } from '../src/integrations/docker-fixture.js';
import { bad, checkoutTests, fakeDocker, fixtureTap, ok, state, unhandled } from './checkout-docker-fixture.js';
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

const usefulAdvice = { rootCause: 'Cleanup swallows the error.', affectedFiles: [sourceFile],
  repairSteps: ['Let the existing RangeError propagate after cleanup.'], risks: ['Cleanup must still run.'],
  regressionTests: ['Advisory suggestion only.'], acceptanceCriteria: ['Not a replacement for the original gate.'],
};

class AdvisoryChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill() { return true; }
  unref() {}
}

type CollaborationFixture = {
  routing?: RoutingOptions;
  noRetryAttestation?: boolean;
  classification?: FailureClassification;
  authorize?: boolean | ((proposal: AdvisoryProposal) => Promise<boolean>);
  diagnostics?: string;
  providerExit?: number;
  advice?: unknown;
  mutate?: 'during_authorization' | 'before_reconcile' | 'after_reconcile';
};

async function fixture(t: TestContext, mode = 'success', collaboration?: CollaborationFixture) {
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
  const budget = new RoutingBudget(collaboration?.routing);
  const proposals: AdvisoryProposal[] = [];
  const classifications: VerifiedRepairFailure[] = [];
  const advisoryCalls: { args: readonly string[]; cwd: string; prompt: string; budget: ReturnType<RoutingBudget['snapshot']> }[] = [];
  const repairStarts: string[] = [];
  const repairPrompts: string[] = [];
  const advisoryRunner: TirionRunner = (_exe, args, cwd) => {
    calls.push('advisor');
    const call = { args, cwd, prompt: '', budget: budget.snapshot() };
    advisoryCalls.push(call);
    const child = new AdvisoryChild();
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (data: string) => { call.prompt += data; });
    child.stdin.on('finish', () => {
      const model = args[args.indexOf('--build-base-model') + 1];
      child.stderr.end(collaboration?.diagnostics);
      child.stdout.end(JSON.stringify({ schema_version: 1, session_id: 'advisory-session', outcome: { status: 'completed' },
        exit_code: 0, usage: {}, effective_model: model, model_steps: 1, sandbox_degraded: false, approval_bypass: false,
        effective_restrictions: { deny_patterns: ['*'], no_subagents: true, max_model_requests: 1, max_output_tokens: 2_048 },
        structured_output: collaboration?.advice ?? usefulAdvice }));
      child.emit('close', collaboration?.providerExit ?? 0, null);
    });
    return child;
  };
  let poll = 0;
  let verifies = 0;
  const fake = fakeDocker(async (_exe, args) => {
    if (args[4] === 'container' && (verifies === 1 || mode === 'docker-retry-fails') && mode.startsWith('docker-retry')) {
      if (args[5] === 'start') return bad(fixtureTap(true));
      if (args[5] === 'inspect') return ok(state(1));
    }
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
    budget,
    advisory: collaboration && {
      adapter: { isolationRoot: root, executablePath: join(root, 'unused-advisor.exe') },
      transportRetriesDisabled: collaboration.noRetryAttestation ? undefined : true,
      classify(failure) {
        calls.push('classify');
        classifications.push(failure);
        return collaboration.classification ?? { kind: 'complex', summary: 'A cleanup regression remained after the first repair.' };
      },
      authorize(proposal) {
        calls.push('authorize');
        proposals.push(proposal);
        if (collaboration.mutate === 'during_authorization') writeFileSync(join(repo, configFile), 'unexpected change\n');
        return typeof collaboration.authorize === 'function' ? collaboration.authorize(proposal) : collaboration.authorize ?? true;
      },
    },
    onCheckpoint(record) {
      checkpoints.push(record);
      const next = record.omega.nextNodeIds;
      if ((collaboration?.mutate === 'before_reconcile' && next.includes('reconcile'))
          || (collaboration?.mutate === 'after_reconcile' && next.includes('retry'))) {
        writeFileSync(join(repo, sourceFile), 'unexpected change\n');
      }
    },
    isolatedVerification: mode === 'no-isolation' ? undefined : { preflight: docker?.preflight, async run(workspace, signal, hashes) {
      calls.push('verify');
      verifies++;
      assert.equal(workspace, repo);
      assert.doesNotMatch(JSON.stringify(process.env), new RegExp(`${readToken}|${analysisToken}`));
      assert.equal(readFileSync(join(workspace, configFile), 'utf8'), 'test-config\n');
      if (docker) return docker.run(workspace, signal, hashes);
      if (mode === 'test-interrupted') return { exitCode: null, signal: 'SIGTERM' };
      if (mode === 'test-timeout-exit') return { exitCode: 124, signal: null };
      return { exitCode: mode === 'test-failed' ? 1 : 0, signal: null };
    } },
  }, {
    apiLimits: { pollMs: 1 }, advisoryRunner,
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
        return Response.json({ projectStatus: { status: mode.endsWith('gate-failed') && n === 2 ? 'ERROR' : 'OK' } });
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
      if (mode === 'repair-sandbox') throw new TirionError('unsafe_result');
      repairStarts.push(readFileSync(join(repo, sourceFile), 'utf8'));
      repairPrompts.push(request.prompt);
      // Exercise both extending and truncating the failed candidate during restoration.
      const failedSource = collaboration?.classification?.kind === 'architectural' ? `// Not accepted.\n${seed}` : 'export {};\n';
      writeFileSync(join(repo, sourceFile), (mode.startsWith('docker-retry') && repairStarts.length === 1 ? failedSource
        : 'export function calculate() { throw new RangeError(); }\n')
        + (mode === 'suppression' ? '// NOSONAR\n' : ''));
      if (mode === 'edit-config') writeFileSync(join(repo, configFile), 'edited\n');
      if (mode === 'edit-tests') writeFileSync(join(repo, testFile), 'edited\n');
      return { status: 'verification_required', result: { schema_version: 1, session_id: 'actual-test-tirion-session',
        outcome: { status: 'completed' }, exit_code: 0, usage: {}, effective_model: 'qwen3.5:9b', model_steps: 1,
        approval_bypass: false, sandbox_degraded: false } };
    } },
  });
  return { workflow, calls, checkpoints, revision, plannerInputs, git, scans, proposals, classifications, advisoryCalls,
    repairStarts, repairPrompts, seed, budget, readCandidate: () => readFileSync(join(repo, sourceFile), 'utf8') };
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

test('an advisory-enabled Omega graph still takes the local-only success path', async (t) => {
  const { workflow, advisoryCalls, proposals, classifications, scans } = await fixture(t, 'docker-passed', { routing: { cloudEnabled: true } });
  const result = await workflow.run();
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.omega?.route.escalation, 'authorized-only');
  assert.deepEqual(result.omega?.steps.map(({ nodeId }) => nodeId), ['input', 'planner', 'validate', 'repair', 'verifier', 'rescan', 'final']);
  assert.deepEqual([advisoryCalls.length, proposals.length, classifications.length, scans.length], [0, 0, 0, 2]);
});

for (const role of ['professor', 'architect'] as const) {
  test(`Omega consults ${role} once and only rescans after a reconciled, independently verified Qwen retry`, async (t) => {
    const f = await fixture(t, 'docker-retry', {
      routing: { cloudEnabled: true, architectEnabled: role === 'architect' },
      classification: { kind: role === 'architect' ? 'architectural' : 'complex', summary: '  Preserve behavior across cleanup.\r\nReview regression.  ' },
    });
    const result = await f.workflow.run();
    assert.equal(result.status, 'verified', JSON.stringify({ reason: 'reason' in result && result.reason,
      omega: result.omega && 'reason' in result.omega && result.omega.reason, consultation: result.omega?.consultation,
      steps: result.omega?.steps.map(({ nodeId, status }) => [nodeId, status]), calls: f.calls }));
    assert.ok(result.omega);
    const omega = result.omega;
    assert.deepEqual(f.calls.slice(4), ['planner', 'repair', 'verify', 'classify', 'authorize', 'advisor', 'repair', 'verify', 'scan-2', 'ce-2', 'check-resolution']);
    assert.deepEqual(f.repairStarts, [f.seed, f.seed]);
    assert.match(f.repairPrompts[1], /Let the existing RangeError propagate/);
    assert.doesNotMatch(f.repairPrompts[1], /advisory-session|replacement for the original gate|Advisory suggestion only/);
    assert.deepEqual(omega.steps.map(({ nodeId }) => nodeId), ['input', 'planner', 'validate', 'repair', 'verifier', 'advisory', 'reconcile', 'retry', 'retry_verifier', 'rescan', 'final']);
    for (const nodeId of ['advisory', 'reconcile', 'retry', 'retry_verifier', 'rescan']) {
      assert.ok(omega.events.some((event) => event.nodeId === nodeId && event.kind === 'workflow.step.finished' && event.workflowRunId === omega.workflow?.id));
      assert.ok(omega.steps.some((step) => step.nodeId === nodeId && step.durationMs >= 0));
    }
    assert.equal(f.proposals.length, 1);
    const proposal = f.proposals[0];
    assert.equal(proposal.recipient.model, role === 'professor' ? 'gpt-6.2-sol' : 'gpt-6.3-astra');
    assert.equal(proposal.issueId, issueId);
    assert.equal(proposal.attemptId, result.attemptId);
    assert.equal(proposal.evidence.summary, 'Preserve behavior across cleanup.\nReview regression.');
    assert.deepEqual(proposal.evidence.files, [{ path: sourceFile }]);
    assert.match(proposal.evidence.verification.join(' '), new RegExp(f.revision));
    assert.match(proposal.evidence.verification.join(' '), /FIXED and gate OK/);
    assert.ok(Object.isFrozen(proposal.evidence.files[0]));
    assert.equal(f.advisoryCalls.length, 1);
    const [{ args, cwd, prompt, budget }] = f.advisoryCalls;
    assert.deepEqual(JSON.parse(prompt.split('\n\n')[1]), proposal.evidence);
    assert.doesNotMatch(prompt, new RegExp(`${readToken}|${analysisToken}|UNTRUSTED SONAR MESSAGE|export function`));
    assert.ok(args.includes('--deny-tool') && args.includes('*') && args.includes('--no-subagents') && args.includes('fail-on-ask'));
    assert.equal(args[args.indexOf('--max-model-requests') + 1], '1');
    assert.equal(existsSync(cwd), false);
    assert.deepEqual([budget.cloudPending, budget[role], budget.issues[0].local], [true, 1, 1]);
    assert.deepEqual([omega.budget.cloudPending, omega.budget[role], omega.budget.issues[0].local], [false, 1, 2]);
    assert.equal(omega.consultation?.outcome, 'advice_validated');
    assert.equal(omega.consultation?.authorized, true);
    assert.equal(omega.reconciliation, 'verified_baseline');
    assert.deepEqual(omega.repairs.map(({ verification }) => [verification?.outcome, verification?.tests?.docker?.outcome]),
      [['tests_failed', 'tests_failed'], ['passed', 'passed']]);
    assert.deepEqual(f.checkpoints.at(-1)?.budget, omega.budget);
    assert.deepEqual(JSON.parse(JSON.stringify(f.checkpoints.at(-1)?.repairs)), JSON.parse(JSON.stringify(omega.repairs)));
    assert.doesNotMatch(JSON.stringify([result, f.checkpoints]), /Preserve behavior across cleanup|advisory-session|Let the existing RangeError propagate/);
  });
}

const cloudRefusals: ReadonlyArray<[string, CollaborationFixture, string]> = [
  ['disabled', { routing: {} }, 'cloud_disabled'],
  ['unknown transport retries', { routing: { cloudEnabled: true }, noRetryAttestation: true }, 'unconfirmed_transport'],
  ['Astra not opted in', { routing: { cloudEnabled: true }, classification: { kind: 'architectural', summary: 'Separate review required.' } }, 'architect_disabled'],
  ['exact authorization declined', { routing: { cloudEnabled: true }, authorize: false }, 'approval_required'],
  ['local retry exhausted', { routing: { cloudEnabled: true, budgets: { localPerIssue: 1 } } }, 'local_budget_exhausted'],
  ['Sol run budget exhausted', { routing: { cloudEnabled: true, budgets: { professorPerRun: 0 } } }, 'advisory_budget_exhausted'],
  ['Astra run budget exhausted', { routing: { cloudEnabled: true, architectEnabled: true, budgets: { architectPerRun: 0 } },
    classification: { kind: 'architectural', summary: 'Separate review required.' } }, 'advisory_budget_exhausted'],
  ['credential suspicion', { routing: { cloudEnabled: true }, classification: { kind: 'complex', summary: 'api_key = fake-test-marker' } }, 'suspected_secret_exposure'],
  ['trusted security classification', { routing: { cloudEnabled: true }, classification: { kind: 'blocked', reason: 'permission_violation' } }, 'permission_violation'],
];
for (const [label, config, reason] of cloudRefusals) {
  test(`Omega advisory declines ${label} without a request or retry`, async (t) => {
    const f = await fixture(t, 'docker-retry', config);
    const result = await f.workflow.run();
    assert.notEqual(result.status, 'verified');
    assert.equal(result.omega?.consultation?.reason, reason, JSON.stringify(result));
    assert.equal(f.proposals.length, Number(reason === 'approval_required'));
    assert.equal(f.advisoryCalls.length, 0);
    assert.equal(result.omega?.repairs.length, 1);
    assert.equal(f.scans.length, 1);
    assert.deepEqual([result.omega?.budget.professor, result.omega?.budget.architect], [0, 0]);
  });
}

for (const [label, config, reason, cloudStop] of [
  ['invalid shape', { advice: { ...usefulAdvice, baselineCommit: 'different' } }, 'invalid_advice', 'unclassified_failure'],
  ['unauthorized file', { advice: { ...usefulAdvice, affectedFiles: [testFile] } }, 'invalid_advice', 'unclassified_failure'],
  ['quota', { diagnostics: 'quota exhausted' }, 'quota', 'quota'],
  ['provider failure', { diagnostics: 'provider failed', providerExit: 75 }, 'request_failed', 'unclassified_failure'],
] as const) {
  test(`Omega withholds advice for ${label}`, async (t) => {
    const f = await fixture(t, 'docker-retry', { ...config, routing: { cloudEnabled: true } });
    const result = await f.workflow.run();
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.equal(result.omega?.consultation?.reason, reason);
    assert.equal(result.omega?.budget.cloudStop, cloudStop);
    assert.equal(result.omega?.budget.professor, 1);
    assert.equal(f.advisoryCalls.length, 1);
    assert.equal(result.omega?.repairs.length, 1);
    assert.equal(f.scans.length, 1);
  });
}

for (const mode of ['edit-config', 'edit-tests', 'suppression', 'repair-timeout', 'repair-sandbox', 'test-interrupted', 'test-timeout-exit', 'docker-cleanup-failed']) {
  test(`Omega cannot escalate after ${mode}`, async (t) => {
    const f = await fixture(t, mode, { routing: { cloudEnabled: true, architectEnabled: true } });
    const result = await f.workflow.run();
    assert.notEqual(result.status, 'verified');
    assert.deepEqual([f.classifications.length, f.proposals.length, f.advisoryCalls.length, f.scans.length], [0, 0, 0, 1]);
    assert.equal(result.omega?.budget.professor, 0);
    assert.equal(result.omega?.budget.architect, 0);
  });
}

for (const [mutate, reason, consultations] of [
  ['during_authorization', 'verification_changed_workspace', 0],
  ['before_reconcile', 'reconciliation_failed', 1],
  ['after_reconcile', 'workspace_changed_before_repair', 1],
] as const) {
  test(`Omega will not retry across candidate drift ${mutate}`, async (t) => {
    const f = await fixture(t, 'docker-retry', { routing: { cloudEnabled: true }, mutate });
    const result = await f.workflow.run();
    assert.ok(result.omega && result.omega.status !== 'verified');
    assert.equal(result.omega.reason, reason, JSON.stringify(result));
    assert.equal(f.advisoryCalls.length, consultations);
    assert.equal(f.repairStarts.length, 1);
    assert.equal(f.scans.length, 1);
    assert.equal(result.omega.budget.issues[0].stopped, 'unsafe_diff');
    assert.equal(result.omega.budget.issues[0].local, 1);
    if (mutate !== 'during_authorization') assert.equal(f.readCandidate(), 'unexpected change\n');
  });
}

test('an Astra proposal declined by the operator does not switch to Sol', async (t) => {
  const f = await fixture(t, 'docker-retry', { routing: { cloudEnabled: true, architectEnabled: true },
    classification: { kind: 'architectural', summary: 'Architecture review needed.' }, authorize: false });
  const result = await f.workflow.run();
  assert.equal(f.proposals[0]?.recipient.model, 'gpt-6.3-astra');
  assert.equal(result.omega?.consultation?.reason, 'approval_required');
  assert.equal(f.advisoryCalls.length, 0);
});

test('cancelling exact approval withholds the cloud slot even if the callback later approves', async (t) => {
  let entered!: () => void;
  let approve!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const decision = new Promise<boolean>((resolve) => { approve = () => resolve(true); });
  const controller = new AbortController();
  const f = await fixture(t, 'docker-retry', { routing: { cloudEnabled: true }, authorize: () => {
    entered();
    return decision;
  } });
  const run = f.workflow.run(controller.signal);
  await Promise.race([waiting, run]);
  controller.abort();
  const result = await run;
  approve();
  assert.equal(f.proposals.length, 1);
  assert.equal(result.status, 'cancelled');
  assert.equal(f.advisoryCalls.length, 0);
  assert.equal(f.budget.snapshot().professor, 0);
});

test('a retry that passes independent verification still cannot bypass the Sonar quality gate', async (t) => {
  const f = await fixture(t, 'docker-retry-gate-failed', { routing: { cloudEnabled: true } });
  const result = await f.workflow.run();
  assert.ok(result.status === 'rejected');
  assert.equal(result.reason, 'quality_gate_failed');
  assert.equal(result.omega?.repairs[1]?.verification?.outcome, 'passed');
  assert.equal(result.rescan?.gate, 'ERROR');
  assert.equal(f.scans.length, 2);
});

test('a failed retry cannot escalate again or rescan', async (t) => {
  const f = await fixture(t, 'docker-retry-fails', { routing: { cloudEnabled: true } });
  const result = await f.workflow.run();
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.omega?.repairs.map(({ verification }) => verification?.outcome), ['tests_failed', 'tests_failed']);
  assert.equal(f.advisoryCalls.length, 1);
  assert.equal(f.scans.length, 1);
});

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
