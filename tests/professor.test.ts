import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { createProfessorAdapter, type ConsultationRequest } from '../src/integrations/professor.js';
import type { TirionRunner } from '../src/integrations/tirion.js';
import { RoutingBudget, type CloudStop, type RoutingOptions } from '../src/model-routing.js';

const evidence = { summary: 'Cart subtotal excludes the last item.', verification: ['Subtotal test failed independently.'], files: [{ path: 'src/cart.ts', excerpt: 'return items.slice(0, -1);' }] };
const advice = { rootCause: 'An off-by-one slice removes the last item.', affectedFiles: ['src/cart.ts'], repairSteps: ['Include the last item.'], risks: ['An empty cart must still total zero.'], regressionTests: ['Cover one and two items.'], acceptanceCriteria: ['Every item contributes once.'] };
const request = { issueId: 'issue-1', status: { kind: 'verified_failure', complexity: 'complex' }, approval: { issueId: 'issue-1', role: 'professor', evidence } } as const satisfies ConsultationRequest;
const receipt = {
  schema_version: 1, session_id: 'opaque', outcome: { status: 'completed' }, exit_code: 0,
  usage: { turn: { output_tokens: 99, reasoning_output_tokens: 100 } }, model_steps: 1, effective_model: 'gpt-6.2-sol',
  sandbox_degraded: false, approval_bypass: false, structured_output: advice,
  effective_restrictions: { deny_patterns: ['*'], no_subagents: true, max_model_requests: 1, max_output_tokens: 2_048 },
};

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  kill() { this.killed = true; return true; }
  unref() {}
}

type Reply = { payload?: unknown; diagnostics?: string; exit?: number; hold?: true };
function setup(t: TestContext, routing: RoutingOptions = { cloudEnabled: true }, reply: Reply = {}) {
  const isolationRoot = realpathSync(mkdtempSync(join(tmpdir(), 'nightfix-prof-test-')));
  t.after(() => rmSync(isolationRoot, { recursive: true, force: true }));
  const budget = new RoutingBudget(routing);
  const reserveLocal = (issueId: string) => budget.reserve({ issueId, status: { kind: 'initial' } }, 'local');
  reserveLocal(request.issueId);
  const calls: Parameters<TirionRunner>[] = [];
  let input = '';
  let child: FakeChild | undefined;
  let notify = () => {};
  const started = new Promise<void>((resolve) => { notify = resolve; });
  const runner: TirionRunner = (...args) => {
    assert.equal(budget.snapshot().cloudPending, true);
    assert.equal(budget.snapshot().professor + budget.snapshot().architect, 1);
    calls.push(args);
    const process = new FakeChild();
    child = process;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (data: string) => { input += data; });
    process.stdin.on('finish', () => {
      notify();
      if (reply.hold) return;
      process.stderr.end(reply.diagnostics);
      process.stdout.end(typeof reply.payload === 'string' ? reply.payload : JSON.stringify(reply.payload ?? receipt));
      process.emit('close', reply.exit ?? 0, null);
    });
    return process;
  };
  const options = { executablePath: join(isolationRoot, 'tirion.exe'), isolationRoot, budget };
  return { adapter: createProfessorAdapter(options, runner), options, runner, budget, reserveLocal, calls, started, input: () => input, child: () => child };
}

test('dispatches only scoped evidence over stdin and forwards validated advice, not raw model text', async (t) => {
  const { adapter, options, calls, input } = setup(t, undefined, { payload: { ...receipt, final_text: 'unvalidated text' } });
  const result = await adapter.consult(request);
  assert.equal(result.status, 'advice');
  assert.deepEqual(result.advice, advice);
  assert.match(result.qwenContext, /^Untrusted advisory data/);
  assert.doesNotMatch(result.qwenContext, /unvalidated text|opaque/);
  const [[executable, args, cwd]] = calls as [Parameters<TirionRunner>];
  assert.equal(executable, options.executablePath);
  assert.equal(dirname(cwd), options.isolationRoot);
  assert.equal(existsSync(cwd), false);
  assert.deepEqual(args.slice(0, 27), ['--cd', cwd, '--build-provider-profile', 'chatgpt', '--build-base-model', 'gpt-6.2-sol',
    '--mode', 'build', '--access', 'manual', '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
    '--deny-tool', '*', '--no-subagents', '--no-memory-auto-save', '--ephemeral', '--max-model-requests', '1',
    '--max-output-tokens', '2048', '--reasoning-effort', 'low', '--timeout', '90']);
  assert.ok(!args.includes('--allow-tool') && !args.includes('--allow-network') && !args.join(' ').includes(evidence.summary));
  assert.deepEqual(args.slice(-4), ['--output-schema-retries', '0', '--prompt', '-']);
  assert.match(input(), /^Return JSON repair guidance only/);
  assert.deepEqual(JSON.parse(input().split('\n\n')[1]!), evidence);
});

test('never launches without cloud opt-in and matching issue and role approval', async (t) => {
  const defaults = setup(t, {});
  assert.equal((await defaults.adapter.consult(request)).decision.reason, 'cloud_disabled');
  const enabled = setup(t);
  const noApproval = { issueId: request.issueId, status: request.status };
  for (const input of [noApproval, { ...request, approval: { ...request.approval, issueId: 'other' } },
    { ...request, approval: { ...request.approval, role: 'architect' as const } }]) {
    assert.equal((await enabled.adapter.consult(input)).decision.reason, 'approval_required');
  }
  assert.deepEqual(defaults.calls, []);
  assert.deepEqual(enabled.calls, []);
  assert.equal(enabled.budget.snapshot().professor, 0);
});

test('Architect uses the same restriction boundary with the explicit Astra route', async (t) => {
  const { adapter, calls, budget } = setup(t, { cloudEnabled: true, architectEnabled: true }, { payload: { ...receipt, effective_model: 'gpt-6.3-astra' } });
  const result = await adapter.consult({ ...request, status: { kind: 'verified_failure', complexity: 'architectural' }, approval: { ...request.approval, role: 'architect' } });
  assert.equal(result.status, 'advice');
  assert.ok(calls[0]?.[1].includes('gpt-6.3-astra') && calls[0][1].includes('*'));
  assert.equal(budget.snapshot().architect, 1);
  assert.equal(budget.snapshot().professor, 0);
});

test('rejects malformed advice, extra fields, traversal, unauthorized files and oversized strings', async (t) => {
  for (const payload of [undefined, 'not an object', [], { ...advice, risks: [] }, { ...advice, patch: 'text' },
    { ...advice, rootCause: 5 }, { ...advice, regressionTests: [null] }, { ...advice, affectedFiles: ['../cart.ts'] },
    { ...advice, affectedFiles: ['src/other.ts'] }, { ...advice, affectedFiles: ['src/cart.ts', 'src/cart.ts'] },
    { ...advice, acceptanceCriteria: ['é'.repeat(351)] }]) {
    const { adapter, budget, calls } = setup(t, undefined, { payload: { ...receipt, structured_output: payload } });
    await assert.rejects(adapter.consult(request), { code: 'invalid_advice' });
    assert.equal((await adapter.consult(request)).decision.reason, 'advisory_budget_exhausted');
    assert.equal(budget.snapshot().professor, 1);
    assert.equal(calls.length, 1);
  }
});

test('sanitizes reviewed text and rejects suspicious, oversized, or malformed evidence before dispatch', async (t) => {
  for (const [code, badEvidence] of [
    ['suspected_secret_exposure', { ...evidence, summary: 'api_key = sample-secret-value' }],
    ['suspected_secret_exposure', { ...evidence, files: [{ path: 'config/credentials.json' }] }],
    ['suspected_secret_exposure', { ...evidence, files: [{ path: '.env.production' }] }],
    ['invalid_evidence', { ...evidence, summary: 'é'.repeat(751) }],
    ['invalid_evidence', { ...evidence, summary: 'hidden\u202Etext' }],
    ['invalid_evidence', { ...evidence, files: [{ path: 'C:/absolute.ts' }] }],
    ['invalid_evidence', { ...evidence, files: [{ path: 'src/../cart.ts' }] }],
    ['invalid_evidence', { ...evidence, files: [{ path: 'src\\cart.ts' }] }],
    ['invalid_evidence', { ...evidence, files: [{ path: 'src/cart.ts' }, { path: 'src/cart.ts' }] }],
    ['invalid_evidence', { ...evidence, verification: [] }],
    ['invalid_evidence', { ...evidence, files: Array.from({ length: 8 }, (_, i) => ({ path: `file${i}.ts`, excerpt: 'x'.repeat(1500) })) }],
  ] as const) {
    const { adapter, calls, budget } = setup(t);
    await assert.rejects(adapter.consult({ ...request, approval: { ...request.approval, evidence: badEvidence } }), { code });
    assert.equal(calls.length, 0);
    assert.equal(budget.snapshot().professor, 0);
    if (code === 'suspected_secret_exposure') assert.equal((await adapter.consult(request)).decision.reason, code);
  }
  const { adapter, input } = setup(t);
  const extra = { ...evidence, summary: '  First line\r\nSecond line  ', privateNote: 'do not transmit' };
  await adapter.consult({ ...request, approval: { ...request.approval, evidence: extra } });
  assert.deepEqual(JSON.parse(input().split('\n\n')[1]!), { ...evidence, summary: 'First line\nSecond line' });
});

test('blocks sensitive advisory output and unsafe receipts without returning raw diagnostics', async (t) => {
  for (const [code, overrides] of [
    ['suspected_secret_exposure', { structured_output: { ...advice, rootCause: 'Secret: sample-credential' } }],
    ['unsafe_runtime', { sandbox_degraded: true }], ['unsafe_runtime', { approval_bypass: true }],
    ['unsafe_runtime', { effective_restrictions: {} }], ['unsafe_runtime', { effective_model: 'unexpected' }],
    ['unsafe_runtime', { model_steps: 2 }], ['unsafe_runtime', { usage: { turn: { output_tokens: 2049 } } }],
  ] as const) {
    const { adapter, budget } = setup(t, undefined, { payload: { ...receipt, ...overrides } });
    await assert.rejects(adapter.consult(request), { message: `Advisory rejected: ${code}.` });
    assert.ok(budget.snapshot().issues[0]?.stopped);
  }
});

test('rate limits, quota errors, and opaque process failures stop cloud escalation for the run', async (t) => {
  for (const [expected, latched, reply] of [
    ['rate_limit', 'rate_limit', { payload: 'not JSON', diagnostics: 'HTTP 429', exit: 1 }],
    ['rate_limit', 'rate_limit', { payload: { ...receipt, error: { code: 'rate_limit_exceeded' } }, exit: 1 }],
    ['quota', 'quota', { payload: { ...receipt, outcome: { status: 'failed', reason: 'quota_exhausted' } }, exit: 1 }],
    ['request_failed', 'unclassified_failure', { payload: { ...receipt, exit_code: 75 }, exit: 75 }],
    ['invalid_receipt', 'unclassified_failure', { payload: 'bad receipt', exit: 1 }],
  ] as const) {
    const { adapter, calls, budget, reserveLocal } = setup(t, undefined, reply);
    await assert.rejects(adapter.consult(request), { code: expected });
    assert.equal(budget.snapshot().cloudStop, latched);
    const issueId = 'issue-2';
    reserveLocal(issueId);
    const other = { ...request, issueId, approval: { ...request.approval, issueId } };
    assert.equal((await adapter.consult(other)).decision.reason, 'cloud_stopped');
    assert.equal(calls.length, 1);
  }
});

test('cleanup failure withholds advice, preserves the original error and finishes the reservation once', async (t) => {
  for (const [name, reply, code, stop] of [
    ['valid advice', {}, 'unsafe_runtime', 'unsafe_runtime'],
    ['invalid advice', { payload: { ...receipt, structured_output: null } }, 'invalid_advice', 'unsafe_runtime'],
    ['provider quota', { diagnostics: 'quota exhausted', exit: 1 }, 'quota', 'quota'],
  ] as const) {
    await t.test(name, async (t) => {
      const { adapter, budget, calls, reserveLocal } = setup(t, undefined, reply);
      const complete: (CloudStop | undefined)[] = [];
      const reserve = budget.reserve.bind(budget);
      t.mock.method(budget, 'reserve', (...args: Parameters<RoutingBudget['reserve']>) => {
        const reservation = reserve(...args);
        if (reservation.reserved && args[1] !== 'local') {
          const finish = reservation.finish;
          t.mock.method(reservation, 'finish', (stop?: CloudStop) => {
            complete.push(stop);
            finish(stop);
          });
        }
        return reservation;
      });
      const pendingDuringCleanup: boolean[] = [];
      const remove = t.mock.method(fs, 'rm', async () => {
        pendingDuringCleanup.push(budget.snapshot().cloudPending);
        throw Object.assign(new Error('private filesystem diagnostics'), { code: 'EACCES' });
      });
      syncBuiltinESMExports();
      t.after(() => {
        remove.mock.restore();
        syncBuiltinESMExports();
      });

      await assert.rejects(adapter.consult(request), { code, message: `Advisory rejected: ${code}.` });
      const cwd = calls[0]?.[2];
      assert.ok(cwd && existsSync(cwd));
      assert.deepEqual(remove.mock.calls.map(({ arguments: args }) => args), [[cwd, { recursive: true, force: true }]]);
      assert.deepEqual(pendingDuringCleanup, [true]);
      assert.deepEqual(complete, [stop]);
      assert.equal(budget.snapshot().cloudPending, false);
      assert.equal(budget.snapshot().cloudStop, stop);
      assert.equal(budget.snapshot().professor, 1);

      const issueId = 'issue-2';
      reserveLocal(issueId);
      const other = { ...request, issueId, approval: { ...request.approval, issueId } };
      assert.equal((await adapter.consult(other)).decision.reason, 'cloud_stopped');
      assert.equal(calls.length, 1);
    });
  }
});

test('an in-flight reservation prevents another cloud dispatch and cancellation still counts', async (t) => {
  const { adapter, started, child, budget, calls } = setup(t, undefined, { hold: true });
  const controller = new AbortController();
  const pending = assert.rejects(adapter.consult({ ...request, signal: controller.signal }), { code: 'cancelled' });
  await started;
  assert.equal((await adapter.consult(request)).decision.reason, 'cloud_in_flight');
  controller.abort('not for logs');
  await pending;
  assert.equal(child()?.killed, true);
  assert.equal(calls.length, 1);
  assert.equal(budget.snapshot().professor, 1);
  assert.equal(budget.snapshot().cloudPending, false);
});

test('does not expose advice when independent verification flags the issue during consultation', async (t) => {
  const { adapter, started, child, budget } = setup(t, undefined, { hold: true });
  await assert.rejects(adapter.consult({ ...request, signal: AbortSignal.abort() }), { code: 'cancelled' });
  assert.equal(budget.snapshot().professor, 0);
  const pending = assert.rejects(adapter.consult(request), { code: 'issue_blocked' });
  await started;
  budget.recordSafetyStop(request.issueId, 'unsafe_diff');
  const process = child()!;
  process.stdout.end(JSON.stringify(receipt));
  process.stderr.end();
  process.emit('close', 0, null);
  await pending;
  assert.equal(budget.snapshot().professor, 1);
  assert.equal((await adapter.consult(request)).decision.reason, 'unsafe_diff');
});

test('refuses to launch inside a repository and rejects invalid execution limits', async (t) => {
  const { adapter, options, calls, runner } = setup(t);
  mkdirSync(join(options.isolationRoot, '.git'));
  await assert.rejects(adapter.consult(request), { code: 'unsafe_runtime' });
  assert.deepEqual(calls, []);
  for (const limits of [{ maxModelRequests: 3 }, { maxOutputTokens: 4097 }, { timeoutSeconds: 181 }, { maxOutputBytes: 0 }]) {
    assert.throws(() => createProfessorAdapter({ ...options, limits }, runner), { code: 'invalid_configuration' });
  }
});
