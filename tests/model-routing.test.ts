import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideRoute, modelRoutes, RoutingBudget, type RepairStatus, type SafetyStop } from '../src/model-routing.js';
import { createRoutedRepair } from '../src/integrations/routed-repair.js';
import { TirionError } from '../src/integrations/tirion.js';

const issueId = 'ISSUE-1';
const initial = { issueId, status: { kind: 'initial' } } as const;
const complex = { issueId, status: { kind: 'verified_failure', complexity: 'complex' }, authorizedRole: 'professor' } as const;
const architectural = { issueId, status: { kind: 'verified_failure', complexity: 'architectural' }, authorizedRole: 'architect' } as const;

test('routine and unverified failures stay local; complexity cannot skip a local attempt', () => {
  const budget = new RoutingBudget({ cloudEnabled: true });
  assert.deepEqual(decideRoute(budget.snapshot(), initial), { action: 'repair', route: modelRoutes.local, reason: 'routine' });
  assert.equal(decideRoute(budget.snapshot(), complex).reason, 'verification_required');
  assert.ok(budget.reserve(initial, 'local').reserved);
  for (const status of [{ kind: 'unverified_failure' }, { kind: 'verified_failure', complexity: 'routine' }] satisfies RepairStatus[]) {
    assert.equal(decideRoute(budget.snapshot(), { ...complex, status }).action, 'repair');
  }
  assert.deepEqual(decideRoute(budget.snapshot(), complex), { action: 'consult', route: modelRoutes.professor, reason: 'complex_failure' });
  assert.equal(decideRoute(budget.snapshot(), { ...initial, status: { kind: 'verified_success' } }).reason, 'verified_success');
  assert.equal(decideRoute(budget.snapshot(), { ...initial, issueId: '../local' }).reason, 'invalid_issue');
});

test('cloud and Architect are independent opt-ins; the selected role must be approved', () => {
  for (const options of [{}, { architectEnabled: true }]) {
    const budget = new RoutingBudget(options);
    budget.reserve(initial, 'local');
    assert.equal(decideRoute(budget.snapshot(), complex).reason, 'cloud_disabled');
  }
  const professor = new RoutingBudget({ cloudEnabled: true });
  professor.reserve(initial, 'local');
  assert.equal(decideRoute(professor.snapshot(), architectural).reason, 'approval_required');
  assert.deepEqual(decideRoute(professor.snapshot(), { ...architectural, authorizedRole: 'professor' }), {
    action: 'consult', route: modelRoutes.professor, reason: 'complex_failure',
  });
  const architect = new RoutingBudget({ cloudEnabled: true, architectEnabled: true });
  architect.reserve(initial, 'local');
  assert.deepEqual(decideRoute(architect.snapshot(), architectural), { action: 'consult', route: modelRoutes.architect, reason: 'architectural_failure' });
  assert.equal(decideRoute(architect.snapshot(), { ...architectural, authorizedRole: 'professor' }).reason, 'approval_required');
});

test('every reservation consumes budget; totals are run-wide and snapshots are JSON-safe detached data', () => {
  const budget = new RoutingBudget({ cloudEnabled: true, architectEnabled: true });
  for (let index = 0; index < 5; index++) {
    const id = `prof-${index}`;
    budget.reserve({ ...initial, issueId: id }, 'local');
    const reservation = budget.reserve({ ...complex, issueId: id }, 'professor');
    assert.ok(reservation.reserved);
    assert.equal(decideRoute(budget.snapshot(), { ...complex, issueId: id }).reason, 'cloud_in_flight');
    assert.equal(budget.snapshot().cloudPending, true);
    reservation.finish();
    assert.equal(decideRoute(budget.snapshot(), { ...complex, issueId: id }).reason, 'advisory_budget_exhausted');
  }
  budget.reserve(initial, 'local');
  assert.equal(decideRoute(budget.snapshot(), complex).reason, 'advisory_budget_exhausted');
  const architecture = budget.reserve(architectural, 'architect');
  assert.ok(architecture.reserved);
  architecture.finish();
  budget.reserve({ ...initial, issueId: 'another' }, 'local');
  assert.equal(decideRoute(budget.snapshot(), { ...architectural, issueId: 'another' }).reason, 'advisory_budget_exhausted');
  assert.ok(budget.reserve(initial, 'local').reserved);
  assert.equal(budget.reserve(initial, 'local').decision.reason, 'local_budget_exhausted');
  const snapshot = budget.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  assert.equal(snapshot.architect, 1);
  assert.equal(snapshot.professor, 5);
  assert.equal(snapshot.issues.find((issue) => issue.issueId === issueId)?.local, 2);
});

test('allows lower caps, rejects larger or invalid caps', () => {
  const budget = new RoutingBudget({ budgets: { localPerIssue: 0 } });
  assert.equal(budget.reserve(initial, 'local').decision.reason, 'local_budget_exhausted');
  for (const budgets of [{ localPerIssue: 3 }, { professorPerIssue: 2 }, { professorPerRun: 6 }, { architectPerRun: 2 }, { localPerIssue: -1 }, { localPerIssue: 1.5 }]) {
    assert.throws(() => new RoutingBudget({ budgets }), RangeError);
  }
});

test('safety stops persist on the issue even if a later request claims a verified failure', () => {
  for (const reason of ['permission_violation', 'unsafe_diff', 'sandbox_failure', 'suspected_secret_exposure'] satisfies SafetyStop[]) {
    const budget = new RoutingBudget({ cloudEnabled: true });
    budget.reserve(initial, 'local');
    assert.deepEqual(budget.reserve({ issueId, status: { kind: 'blocked', reason } }, 'professor').decision, { action: 'stop', reason });
    assert.equal(decideRoute(budget.snapshot(), complex).reason, reason);
    assert.equal(budget.snapshot().professor, 0);
  }
});

test('budgeted local dispatch reserves before calling repair and does not refund thrown attempts', async () => {
  const budget = new RoutingBudget({ cloudEnabled: true });
  const request = { workspacePath: 'mock-path', prompt: 'mock prompt' };
  let calls = 0;
  const adapter = createRoutedRepair(budget, { async repair() {
    assert.equal(budget.snapshot().issues[0]?.local, ++calls);
    if (calls === 1) throw new TirionError('process_error');
    throw new TirionError('unsafe_result');
  } });
  await assert.rejects(adapter.repair(initial, request), { code: 'process_error' });
  assert.equal((await adapter.repair(complex, request)).decision.action, 'consult');
  await assert.rejects(adapter.repair(initial, request), { code: 'unsafe_result' });
  assert.equal((await adapter.repair(complex, request)).decision.reason, 'sandbox_failure');
  assert.equal(calls, 2);
});
