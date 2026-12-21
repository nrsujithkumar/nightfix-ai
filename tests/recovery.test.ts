import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, test, type TestContext } from 'node:test';
import { checkoutSource, checkoutTest } from '../src/integrations/docker-fixture.js';
import { prepareVerification } from '../src/integrations/omega-verification.js';
import { RoutingBudget } from '../src/model-routing.js';
import { publicRun } from '../src/recovery/run.js';
import { digestOf, RecoveryStore } from '../src/recovery/store.js';
import { checkoutTests, fixed, seeded } from './checkout-docker-fixture.js';
import { analysis, baselineProbe, browse, rescanProbe } from './fixtures/durable-worker.js';

let gitExecutable: string;
before(() => {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const executable = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, name)).find(existsSync);
  assert.ok(executable);
  gitExecutable = realpathSync(executable);
});

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightfix-recovery-test-')));
  const workspace = join(root, 'repo');
  const stateDir = join(root, 'state');
  const source = join(workspace, checkoutSource);
  const tests = join(workspace, checkoutTest);
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, 'tests'));
  writeFileSync(source, seeded);
  writeFileSync(tests, checkoutTests);
  writeFileSync(join(root, 'calls.log'), '');
  const git = (...args: string[]) => execFileSync(gitExecutable, args, { cwd: workspace, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  const store = new RecoveryStore(stateDir);
  const reap: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const stop of reap) await stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  function worker(mode: string, id?: string) {
    const child = fork(join('tests', 'fixtures', 'durable-worker.ts'), [root, gitExecutable, revision, mode, ...(id ? [id] : [])], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (data) => { stdout += data; });
    child.stderr?.on('data', (data) => { stderr += data; });
    const exit = once(child, 'close');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 25_000);
    reap.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    });
    void exit.then(() => clearTimeout(timeout));
    return { child, exit, diagnostics: () => `${stdout}\n${stderr}`, async ready() {
      const message = await Promise.race([
        once(child, 'message').then(([message]) => message as { kind: string; runId: string; pid: number }),
        exit.then(() => { throw new Error(`Worker exited before the checkpoint: ${stdout}\n${stderr}`); }),
      ]);
      assert.equal(message.kind, 'ready');
      assert.equal(message.pid, child.pid);
      return message;
    } };
  }
  async function kill(mode: string, beforeKill?: (id: string) => Promise<void>) {
    const running = worker(mode);
    const { runId } = await running.ready();
    const before = store.inspect(runId)[0];
    assert.equal(before.active, true);
    assert.equal(before.state.events.some((e) => e.kind === 'interruption_detected'), false);
    await beforeKill?.(runId);
    assert.equal(running.child.kill('SIGKILL'), true);
    assert.deepEqual(await running.exit, [null, 'SIGKILL']);
    const stopped = store.inspect(runId)[0];
    assert.equal(stopped.active, false);
    assert.equal(stopped.state.status, 'running');
    return stopped.state;
  }
  async function resume(id: string, mode = 'resume') {
    const running = worker(mode, id);
    assert.deepEqual(await running.exit, [0, null], running.diagnostics());
    return store.inspect(id)[0].state;
  }
  const calls = () => readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n');
  return { root, stateDir, workspace, source, tests, git, revision, store, worker, kill, resume, calls };
}

for (const boundary of ['plan', 'repair-receipt', 'verified-receipt', 'ce-baseline', 'ce-rescan']) {
  test(`real process kill and restart at ${boundary} preserve completed work`, async (t) => {
    const f = fixture(t);
    const interrupted = await f.kill(boundary, boundary === 'plan' ? async (id) => {
      const other = f.worker('resume', id);
      assert.deepEqual(await other.exit, [1, null]);
      assert.match(other.diagnostics(), /run_busy/);
      assert.ok(f.store.inspect(id)[0].state.checkpoints.some((cp) => cp.completedNodeIds.includes('validate') && cp.nextNodeIds.includes('repair')));
    } : undefined);
    const final = await f.resume(interrupted.id);
    assert.equal(final.status, 'verified', JSON.stringify(publicRun(f.store.inspect(final.id)[0])));
    assert.equal(final.attemptId, interrupted.attemptId);
    assert.equal(final.issueId, 'java-script-issue');
    assert.deepEqual(final.budget.issues, [{ issueId: 'java-script-issue', local: 1, professor: 0 }]);
    assert.equal(final.budget.cloudEnabled, false);
    for (const label of ['planner', 'repair', 'docker-start', 'docker-remove', 'discovery', 'scan-baseline', 'scan-rescan']) {
      assert.equal(f.calls().filter((call) => call === label).length, 1, label);
    }
    assert.equal(readFileSync(f.source, 'utf8'), fixed);
    assert.equal(readFileSync(f.tests, 'utf8'), checkoutTests);
    assert.equal(f.git('rev-parse', 'HEAD'), f.revision);
    assert.equal(final.events.filter((event) => event.kind === 'interruption_detected').length, 1);
    assert.ok(final.events.some((e) => e.kind === 'execution_resumed'));
    if (boundary === 'plan') assert.ok(final.events.some((e) => e.detail === 'omega_native_resume_succeeded'));
    assert.ok(final.events.some((e) => e.kind === 'skipped_completed'));
    assert.ok(final.events.some((e) => e.kind === 'final_verification'));
    assert.ok(final.checkpoints.some((cp) => cp.phase === 'finished' && cp.completedNodeIds.includes('final')));
    assert.equal(final.stages['rescan-analysis']?.receipt?.analysisId, 'analysis-rescan');
    const raw = readFileSync(join(f.stateDir, 'runs.sqlite'), 'utf8');
    for (const privateValue of [browse, analysis, 'untrusted-private-message', 'private-reasoning-trace']) assert.ok(!raw.includes(privateValue));
    assert.doesNotMatch(JSON.stringify(publicRun(f.store.inspect(final.id)[0])), /return in finally|checkout\.mjs|unused-tirion/);
  });
}

test('ASCII b baseline and ASCII a rescan probes retain their exact digest through recovery', async (t) => {
  const f = fixture(t);
  const stopped = await f.kill('plan-probe');
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.git('rev-parse', 'HEAD'), f.revision);
  const baselinePath = join(f.workspace, baselineProbe);
  assert.equal(readFileSync(baselinePath, 'utf8'), 'b');
  assert.ok(stopped.stages.discovery?.receipt);
  assert.equal(stopped.stages.repair, undefined);
  assert.deepEqual(stopped.stages['baseline-scan']?.scannerProbes,
    [{ path: baselineProbe, mode: lstatSync(baselinePath).mode, digest: digestOf('b') }]);

  const final = await f.resume(stopped.id, 'resume-probe');
  const report = publicRun(f.store.inspect(stopped.id)[0]);
  assert.equal(final.status, 'verified', JSON.stringify(report));
  const rescanPath = join(f.workspace, rescanProbe);
  assert.equal(readFileSync(rescanPath, 'utf8'), 'a');
  assert.deepEqual(final.stages['rescan-scan']?.scannerProbes,
    [{ path: rescanProbe, mode: lstatSync(rescanPath).mode, digest: digestOf('a') }]);
  assert.equal(f.calls().filter((label) => label === 'scan-baseline').length, 1);
  assert.equal(f.calls().filter((label) => label === 'repair').length, 1);
  assert.equal(f.git('status', '--porcelain'), `M ${checkoutSource}`); // fixture git trims the leading unstaged-status column
  assert.equal(f.git('diff', '--cached', '--name-only'), '');
  assert.equal(f.git('rev-parse', 'HEAD'), f.revision);
  assert.equal(readFileSync(f.tests, 'utf8'), checkoutTests);
  assert.doesNotMatch(JSON.stringify(report), /\.probe-/);
});

for (const [mode, stage, cause] of [
  ['discovery-probe', 'discovery', 'unauthorized_changes'],
  ['scan-invalid-probe', 'baseline-scan', 'unauthorized_changes'],
  ['scan-multibyte-probe', 'baseline-scan', 'unauthorized_changes'],
  ['scan-unrelated-git-file', 'baseline-scan', 'unauthorized_changes'],
  ['scan-staged-change', 'baseline-scan', 'index_changed'],
]) {
  test(`fresh run rejects ${mode} and exposes only the classified workspace error`, async (t) => {
    const f = fixture(t);
    const worker = f.worker(mode);
    assert.deepEqual(await worker.exit, [0, null], worker.diagnostics());
    const report = publicRun(f.store.inspect()[0]);
    assert.equal(report.status, 'quarantined');
    assert.equal(report.reason, 'workspace_reconciliation_failed');
    assert.equal(report.stage, stage);
    assert.ok(report.events.some((event) => event.kind === 'reconciliation' && event.stage === stage && event.detail === cause));
    if (stage === 'baseline-scan') {
      const scan = f.store.inspect()[0].state.stages['baseline-scan'];
      assert.equal(scan?.receipt?.taskId, 'task-baseline');
      assert.equal(scan?.scannerProbes, undefined);
      assert.equal(f.calls().includes('discovery'), false);
    }
    assert.equal(f.calls().includes('planner'), false);
    assert.equal(f.calls().includes('repair'), false);
    assert.equal(f.git('diff', '--cached', '--name-only'), mode === 'scan-staged-change' ? checkoutSource : '');
    assert.doesNotMatch(JSON.stringify(report), /\.probe-|fixture_.+credential/);
  });
}

for (const mode of ['repair', 'docker', 'scan-unknown']) {
  test(`ambiguous ${mode} never redispatches`, async (t) => {
    const f = fixture(t);
    const interrupted = await f.kill(mode);
    const savedDocker = interrupted.stages.verification?.docker;
    if (mode === 'docker') {
      assert.ok(savedDocker && existsSync(savedDocker.scratch));
      t.after(() => rmSync(savedDocker.scratch, { recursive: true, force: true }));
    }
    const final = await f.resume(interrupted.id);
    assert.equal(final.status, 'quarantined');
    assert.equal(publicRun(f.store.inspect(final.id)[0]).operatorInterventionRequired, true);
    assert.deepEqual(final.budget, interrupted.budget);
    if (mode === 'repair') {
      assert.equal(f.calls().filter((x) => x === 'repair').length, 1);
      assert.equal(readFileSync(f.source, 'utf8'), 'partial edit\n');
      assert.ok(final.events.some((e) => e.detail === 'source_changed'));
    } else if (mode === 'docker') {
      assert.equal(f.calls().filter((x) => x === 'docker-start').length, 1);
      assert.equal(f.calls().filter((x) => x === 'docker-remove').length, 1);
      assert.ok(final.events.some((e) => e.detail === 'docker_cleanup_confirmed'));
      assert.ok(!existsSync(savedDocker!.scratch));
    } else {
      assert.equal(f.calls().filter((x) => x === 'scan-baseline').length, 1);
      assert.equal(final.reason, 'sonar_submission_unconfirmed');
    }
  });
}

for (const [mutation, cause] of [
  ['HEAD', 'head_changed'], ['index', 'index_changed'], ['index lock', 'index_changed'],
  ['protected test', 'tests_changed'], ['unapproved probe', 'unauthorized_changes'], ['probe directory', 'unauthorized_changes'],
]) {
  test(`reconciliation fails closed on altered ${mutation}`, async (t) => {
    const f = fixture(t);
    const stopped = await f.kill('repair-receipt');
    if (mutation === 'HEAD') f.git('checkout', '--detach', f.revision); // same commit, different HEAD bytes
    if (mutation === 'index') f.git('add', checkoutSource);
    if (mutation === 'index lock') writeFileSync(join(f.workspace, '.git/index.lock'), '');
    if (mutation === 'protected test') writeFileSync(f.tests, '// unrelated user edit\n');
    if (mutation === 'unapproved probe') writeFileSync(join(f.workspace, baselineProbe), 'a');
    if (mutation === 'probe directory') mkdirSync(join(f.workspace, baselineProbe));
    const final = await f.resume(stopped.id);
    assert.equal(final.status, 'quarantined');
    assert.equal(final.reason, 'workspace_reconciliation_failed');
    assert.ok(final.events.some((event) => event.kind === 'reconciliation' && event.detail === cause));
    assert.ok(!f.calls().includes('docker-start'));
    assert.equal(readFileSync(f.source, 'utf8'), fixed);
    if (mutation === 'protected test') assert.equal(readFileSync(f.tests, 'utf8'), '// unrelated user edit\n');
  });
}

test('changing a recorded probe from b to a is not an authorized workspace edit', async (t) => {
  const f = fixture(t);
  const stopped = await f.kill('plan-probe');
  writeFileSync(join(f.workspace, baselineProbe), 'a');
  const final = await f.resume(stopped.id);
  assert.equal(final.status, 'quarantined');
  assert.equal(final.reason, 'workspace_reconciliation_failed');
  assert.ok(final.events.some((event) => event.kind === 'reconciliation' && event.detail === 'unauthorized_changes'));
  assert.equal(f.calls().includes('repair'), false);
});

test('digest-less recovery records still pin their probe to ASCII a', async (t) => {
  const f = fixture(t);
  const scope = { workspacePath: f.workspace, gitExecutable, editableFiles: [checkoutSource], testFiles: [checkoutTest] };
  const signal = new AbortController().signal;
  const baseline = (await prepareVerification(scope, signal)).manifest();
  const binding = { workspace: f.workspace, project: 'fixture', server: 'http://localhost:9000', configDigest: digestOf('fixture') };
  const state = f.store.create(binding, new RoutingBudget().snapshot());
  const probePath = join(f.workspace, baselineProbe);
  writeFileSync(probePath, 'a');
  const probe = { path: baselineProbe, mode: lstatSync(probePath).mode };
  state.stages['baseline-scan'] = { intentAt: state.startedAt, completedAt: state.startedAt,
    receipt: { taskId: 'task-baseline' }, scannerProbes: [probe] };
  f.store.save(state);
  const saved = f.store.inspect(state.id)[0].state.stages['baseline-scan'];
  const verification = await prepareVerification(scope, signal, false, baseline, () => saved?.scannerProbes ?? []);
  assert.equal((await verification.observe(signal)).disposition, 'baseline');

  writeFileSync(probePath, 'b');
  await assert.rejects(verification.observe(signal), { code: 'unauthorized_changes' });
});

test('durable database detects checksum corruption and rejects an unsupported record version', (t) => {
  const f = fixture(t);
  const binding = { workspace: f.workspace, project: 'fixture', server: 'http://localhost:9000', configDigest: digestOf('fixture') };
  const state = f.store.create(binding, new RoutingBudget().snapshot());
  const db = new DatabaseSync(join(f.stateDir, 'runs.sqlite'));
  try {
    db.prepare('UPDATE runs SET payload=? WHERE id=?').run('{', state.id);
    assert.throws(() => f.store.inspect(state.id), { message: 'corrupt_state' });
    const invalid = JSON.stringify({ ...state, version: 200 });
    db.prepare('UPDATE runs SET payload=?, checksum=? WHERE id=?').run(invalid, digestOf(invalid), state.id);
    assert.throws(() => f.store.inspect(state.id), { message: 'invalid_state_schema' });
    db.exec('PRAGMA user_version=900');
    assert.throws(() => new RecoveryStore(f.stateDir), { message: 'unsupported_store_version' });
  } finally { db.close(); }
});

test('a target or project has one durable owner; binding and quarantined claims cannot be bypassed', (t) => {
  const f = fixture(t);
  const binding = { workspace: f.workspace, project: 'fixture', server: 'http://localhost:9000', configDigest: digestOf('fixture') };
  const budget = new RoutingBudget().snapshot();
  const state = f.store.create(binding, budget);
  const other = new RecoveryStore(f.stateDir);
  try {
    assert.throws(() => other.claim(state.id, { ...binding, configDigest: digestOf('different') }), { message: 'binding_mismatch' });
    assert.throws(() => other.claim(state.id, binding), { message: 'run_busy' });
    assert.throws(() => other.create({ ...binding, project: 'other-project' }, budget), { message: 'target_or_project_busy' });
    assert.throws(() => other.create({ ...binding, workspace: f.root }, budget), { message: 'target_or_project_busy' });
    f.store.save({ ...state, status: 'quarantined', endedAt: new Date().toISOString() });
    assert.throws(() => other.claim(state.id, binding), { message: 'run_is_terminal' });
    assert.throws(() => other.create(binding, budget), { message: 'target_or_project_busy' });
  } finally { other.close(); }
});

test('restored cloud reservations stay spent and pending, even across independent store connections', (t) => {
  const f = fixture(t);
  const binding = { workspace: f.workspace, project: 'fixture', server: 'http://localhost:9000', configDigest: digestOf('fixture') };
  const budget = new RoutingBudget({ cloudEnabled: true, architectEnabled: true });
  const issueId = 'fixture';
  const local = { issueId, status: { kind: 'initial' } } as const;
  const advisory = { issueId, status: { kind: 'verified_failure', complexity: 'architectural' }, authorizedRole: 'architect' } as const;
  assert.equal(budget.reserve(local, 'local').reserved, true);
  assert.equal(budget.reserve(advisory, 'architect').reserved, true);
  const state = f.store.create(binding, budget.snapshot());
  const reader = new RecoveryStore(f.stateDir);
  try {
    const saved = reader.inspect(state.id)[0].state.budget;
    const restored = RoutingBudget.restore(saved);
    assert.deepEqual(restored.snapshot(), saved);
    assert.ok(saved.cloudPending);
    assert.equal(saved.architect, 1);
    assert.equal(restored.reserve(advisory, 'architect').reserved, false);
    assert.equal(restored.reserve(local, 'local').reserved, true);
    assert.equal(restored.reserve(local, 'local').reserved, false);
  } finally { reader.close(); }
});
