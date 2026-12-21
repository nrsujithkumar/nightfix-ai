import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkStage, checkoutSource, checkoutTest, parseCheckoutTap, stageCheckout } from '../src/integrations/docker-fixture.js';
import { dockerEnvironment, DockerProcessError, runDockerProcess, type DockerProcess } from '../src/integrations/docker-process.js';
import { checkoutDockerImage, createCheckoutDockerVerifier } from '../src/integrations/docker-verifier.js';
import { bad, candidateHashes, checkoutTests, fakeDocker, fakeId, fakeImageId, fixed, fixtureTap, ok, seeded, state, unhandled } from './checkout-docker-fixture.js';

const signal = new AbortController().signal;
const node = realpathSync(process.execPath);

async function fixture(t: TestContext, override?: DockerProcess, source = fixed) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightfix-docker-test-')));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, checkoutSource), source);
  writeFileSync(join(repo, checkoutTest), checkoutTests);
  writeFileSync(join(repo, '.env'), 'UNRELATED_SYNTHETIC_MATERIAL');
  mkdirSync(join(repo, '.git'));
  const options = { authorizedRoot: root, workspacePath: repo, executable: node, image: checkoutDockerImage };
  const fake = fakeDocker(override);
  t.after(() => {
    for (const [, , { cwd }] of fake.calls) rmSync(cwd, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, options, ...fake, verifier: await createCheckoutDockerVerifier(options, fake.boundary), hashes: candidateHashes(repo) };
}

const stageFrom = (args: readonly string[]) => /^type=bind,source=(.*),target=/.exec(args[args.indexOf('--mount') + 1])![1];

test('uses fixed restricted arguments, private local context, staged files and never inherits credentials', async (t) => {
  let stage = '';
  const { verifier, repo, hashes, calls } = await fixture(t, async (_command, args) => {
    if (args[5] === 'create') {
      stage = stageFrom(args);
      assert.deepEqual(new Set(readdirSync(stage)), new Set(['src', 'tests']));
      assert.deepEqual(readdirSync(join(stage, 'src')), ['checkout.mjs']);
      assert.deepEqual(readdirSync(join(stage, 'tests')), ['checkout.test.mjs']);
      assert.equal(readFileSync(join(stage, checkoutSource), 'utf8'), fixed);
    }
    throw unhandled;
  });
  const override = { DOCKER_HOST: 'tcp://remote.invalid:2375', DOCKER_CONTEXT: 'remote', DOCKER_CONFIG: 'untrusted',
    DOCKER_AUTH_CONFIG: 'secret-credentials', SONAR_TOKEN: 'secret-sonar', NODE_OPTIONS: 'untrusted-node-options', HOME: 'untrusted-home' };
  const previous = Object.fromEntries(Object.keys(override).map((key) => [key, process.env[key]]));
  Object.assign(process.env, override);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  await verifier.preflight(signal);
  const result = await verifier.run(repo, signal, hashes);
  const evidence = result.docker!;
  assert.equal(evidence.outcome, 'passed');
  assert.equal(evidence.containerId, fakeId);
  assert.equal(evidence.imageId, fakeImageId);
  assert.equal(evidence.containerExitCode, 0);
  assert.ok(evidence.durationMs >= 0);
  assert.equal(evidence.results?.passed, 3);
  assert.deepEqual(evidence.cleanup, { container: 'removed', staging: 'removed' });
  assert.ok(!existsSync(stage));
  const create = calls.find(([, args]) => args[5] === 'create')![1];
  assert.deepEqual(create.slice(6), ['--name', evidence.containerName, '--label', `io.nightfix.verification=${evidence.containerName}`,
    '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=1000:1000',
    '--memory=512m', '--memory-swap=512m', '--cpus=1', '--pids-limit=64', '--restart=no', '--log-driver=none', '--no-healthcheck',
    '--mount', `type=bind,source=${stage},target=/work,readonly,bind-recursive=disabled`, '--workdir=/work',
    '--env=NODE_OPTIONS=--test-reporter=tap', '--entrypoint=/usr/local/bin/node', checkoutDockerImage, '--test', checkoutTest]);
  assert.ok(!stage.startsWith(repo));
  assert.deepEqual(calls[0][1].slice(2), ['context', 'create', 'desktop-linux', '--docker', 'host=npipe:////./pipe/dockerDesktopLinuxEngine']);
  for (const [exe, args, options] of calls) {
    assert.equal(exe, node);
    assert.equal(args[1], join(options.cwd, 'config'));
    assert.deepEqual(options.env, dockerEnvironment());
    assert.ok(!existsSync(options.cwd));
  }
  assert.doesNotMatch(JSON.stringify([calls, result]), /remote\.invalid|secret-credentials|secret-sonar|untrusted-home|untrusted-node-options/);
  assert.deepEqual(calls.at(-1)?.[1].slice(4), ['container', 'rm', '--force', '--volumes', fakeId]);
  const second = await verifier.run(repo, signal, hashes);
  assert.notEqual(second.docker?.containerName, evidence.containerName);
});

test('rejects external workspaces, non-pinned images, wrong requests and stale snapshot hashes', async (t) => {
  const { options, repo, verifier, calls, boundary, hashes } = await fixture(t);
  for (const config of [{ workspacePath: tmpdir() }, { workspacePath: options.authorizedRoot }, { workspacePath: `${repo},target=/bad` },
    { image: 'node:latest' }, { executable: join(repo, checkoutSource) }, { workspacePath: join(repo, '..') }]) {
    await assert.rejects(createCheckoutDockerVerifier({ ...options, ...config }, boundary), { code: 'isolation_required' });
  }
  assert.equal((await verifier.run(options.authorizedRoot, signal, hashes)).docker?.outcome, 'isolation_failed');
  assert.equal((await verifier.run(repo, signal, {})).docker?.outcome, 'isolation_failed');
  writeFileSync(join(repo, checkoutSource), seeded);
  assert.equal((await verifier.run(repo, signal, hashes)).docker?.outcome, 'isolation_failed');
  assert.equal(calls.length, 0);
});

for (const [kind, removeTests, addedName] of [
  ['a missing entry', true, undefined],
  ['an unexpected replacement entry', true, 'other'],
  ['an extra entry', false, 'other'],
  ['an incorrectly cased entry', true, 'Tests'],
] as const) {
  test(`rejects ${kind} in the staging directory`, async (t) => {
    const { root, repo, hashes } = await fixture(t);
    const stage = join(root, 'stage');
    await stageCheckout(repo, stage, signal, hashes);
    if (removeTests) rmSync(join(stage, 'tests'), { recursive: true });
    if (addedName) mkdirSync(join(stage, addedName));
    await assert.rejects(checkStage(stage, signal, hashes), { message: 'unexpected_stage' });
  });
}

function makeLink(create: () => void, t: TestContext) {
  try { create(); return true; }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
    t.skip(`Windows refused to create the link fixture (${code})`);
    return false;
  }
}

for (const kind of ['extra file', 'test modification', 'directory junction or symlink', 'hardlink']) {
  test(`rejects unsafe fixture input: ${kind}`, async (t) => {
    const { root, repo, verifier, hashes, calls } = await fixture(t);
    const source = join(repo, checkoutSource);
    if (kind === 'extra file') writeFileSync(join(repo, 'src', 'other.mjs'), 'unexpected');
    if (kind === 'test modification') writeFileSync(join(repo, checkoutTest), `${checkoutTests}// altered\n`);
    if (kind === 'directory junction or symlink') {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'checkout.mjs'), fixed);
      rmSync(join(repo, 'src'), { recursive: true });
      if (!makeLink(() => symlinkSync(outside, join(repo, 'src'), process.platform === 'win32' ? 'junction' : 'dir'), t)) return;
    }
    if (kind === 'hardlink' && !makeLink(() => linkSync(source, join(root, 'other.mjs')), t)) return;
    await assert.rejects(verifier.preflight(signal), { code: 'isolation_required' });
    assert.equal((await verifier.run(repo, signal, hashes)).docker?.outcome, 'isolation_failed');
    assert.equal(calls.length, 0);
  });
}

for (const [source, failed] of [[fixed, 0], [seeded, 2]] as const) {
  test(`parses actual Node TAP from the controlled ${failed ? 'seeded' : 'fixed'} regression fixture without Docker`, async (t) => {
    let work: string;
    const { repo, verifier, hashes } = await fixture(t, async (_exe, args, options) => {
      if (args[5] === 'create') work = stageFrom(args);
      if (args[5] === 'start') return runDockerProcess(node, ['--test', checkoutTest], {
        ...options, cwd: work, env: { ...dockerEnvironment(), NODE_OPTIONS: '--test-reporter=tap' },
      });
      if (args[4] === 'container' && args[5] === 'inspect') return ok(state(failed ? 1 : 0));
      throw unhandled;
    }, source);
    const evidence = (await verifier.run(repo, signal, hashes)).docker!;
    assert.equal(evidence.outcome, failed ? 'tests_failed' : 'passed', JSON.stringify(evidence));
    assert.equal(evidence.results?.passed, 3 - failed);
    assert.equal(evidence.results?.failed, failed);
    assert.equal(evidence.results?.skipped, 0);
  });
}

for (const [name, tap, status] of [
  ['skip', fixtureTap().replace('valid order total', 'valid order total # SKIP hidden'), 0],
  ['todo', fixtureTap().replace('invalid quantity', 'invalid quantity # TODO hidden'), 0],
  ['empty', '', 0], ['missing case', fixtureTap().replace(/^ok 2.*\n/m, ''), 0],
  ['incomplete totals', fixtureTap().replace('# skipped 0\n', ''), 0],
  ['extra case', fixtureTap().replace('1..3', 'ok 4 - Extra\n1..3'), 0],
  ['wrong exit', fixtureTap(), 1], ['unexpected failure', fixtureTap(true), 0],
] as const) {
  test(`rejects ${name} execution evidence`, () => assert.equal(parseCheckoutTap(tap, status), undefined));
}

test('unavailable engine, non-Linux engine and missing pinned image do not create containers', async (t) => {
  for (const [operation, response] of [['info', bad('untrusted diagnostic')], ['info', ok('windows')], ['image', bad()]] as const) {
    const { repo, hashes, verifier, calls } = await fixture(t, async (_exe, args) => {
      if (args[4] === operation) return response;
      throw unhandled;
    });
    await assert.rejects(verifier.preflight(signal), { code: 'docker_unavailable' });
    assert.equal((await verifier.run(repo, signal, hashes)).docker?.outcome, 'docker_unavailable');
    assert.ok(!calls.some(([, args]) => args[4] === 'container'));
  }
});

test('drops invalid test execution or tampered staged content and still removes the container', async (t) => {
  for (const mode of ['output', 'state', 'tamper']) {
    let work: string;
    const { repo, hashes, verifier, calls } = await fixture(t, async (_exe, args) => {
      if (args[5] === 'create') work = stageFrom(args);
      if (args[5] === 'start' && mode === 'output') return ok(fixtureTap().replace('# skipped 0', '# skipped 1'));
      if (args[4] === 'container' && args[5] === 'inspect') {
        if (mode === 'state') return ok(state(0, { OOMKilled: true }));
        if (mode === 'tamper') writeFileSync(join(work, checkoutSource), 'tampered');
      }
      throw unhandled;
    });
    const result = await verifier.run(repo, signal, hashes);
    assert.equal(result.exitCode, 0);
    assert.equal(result.docker?.outcome, mode === 'tamper' ? 'isolation_failed' : 'invalid_results');
    assert.equal(result.docker?.cleanup.container, 'removed');
    assert.equal(calls.at(-1)?.[1].at(-1), fakeId);
  }
});

test('timeouts, cancellation, and truncated output use independent cleanup for the current ID', async (t) => {
  for (const reason of ['timeout', 'cancelled', 'output_limit'] as const) {
    const controller = new AbortController();
    const { repo, verifier, hashes } = await fixture(t, async (_exe, args, options) => {
      if (args[5] === 'start') {
        assert.equal(options.timeoutMs, 45_000);
        if (reason === 'cancelled') controller.abort();
        throw new DockerProcessError(reason);
      }
      if (args[5] === 'rm') assert.equal(options.signal.aborted, false);
      throw unhandled;
    });
    const evidence = (await verifier.run(repo, controller.signal, hashes)).docker!;
    assert.equal(evidence.outcome, reason);
    assert.deepEqual(evidence.cleanup, { container: 'removed', staging: 'removed' });
  }
});

test('ambiguous create cleans by unique name and retains recovery metadata if removal cannot be confirmed', async (t) => {
  for (const failCleanup of [false, true]) {
    const { repo, verifier, hashes, calls } = await fixture(t, async (_exe, args) => {
      if (args[5] === 'create') throw new DockerProcessError('timeout');
      if (args[5] === 'rm' && failCleanup) return ok('wrong-container');
      throw unhandled;
    });
    const evidence = (await verifier.run(repo, signal, hashes)).docker!;
    assert.deepEqual(calls.at(-1)?.[1].slice(4), ['container', 'rm', '--force', '--volumes', evidence.containerName]);
    assert.equal(evidence.outcome, failCleanup ? 'cleanup_failed' : 'timeout');
    if (failCleanup) {
      const record = JSON.parse(readFileSync(evidence.recoveryFile!, 'utf8'));
      assert.equal(record.containerName, evidence.containerName);
      assert.equal(record.context, 'desktop-linux');
      assert.equal(record.label, 'io.nightfix.verification');
      assert.equal(record.image, checkoutDockerImage);
      assert.deepEqual(evidence.cleanup, { container: 'unconfirmed', staging: 'retained' });
    } else assert.equal(evidence.recoveryFile, undefined);
  }
});

test('the real process boundary caps both streams and handles timeout, spawn failure and abort', async () => {
  const run = (exe: string, source: string, timeoutMs: number, childSignal = signal) =>
    runDockerProcess(exe, ['-e', source], { cwd: tmpdir(), env: dockerEnvironment(), timeoutMs, signal: childSignal });
  for (const stream of ['stdout', 'stderr']) {
    await assert.rejects(run(node, `process.${stream}.write('x'.repeat(100000));`, 5_000), { code: 'output_limit' });
  }
  await assert.rejects(run(node, 'setInterval(() => {}, 1000);', 100), { code: 'timeout' });
  await assert.rejects(run(join(tmpdir(), 'missing-nightfix-executable'), '', 5_000), { code: 'process_error' });
  const controller = new AbortController();
  const operation = run(node, 'setInterval(() => {}, 1000);', 5_000, controller.signal);
  controller.abort();
  await assert.rejects(operation, { code: 'cancelled' });
});
