import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { RoutingBudget } from '../model-routing.js';
import { contains } from '../integrations/sonar-scanner.js';
import { validateSonarTarget, validateToken } from '../integrations/sonar-api.js';
import { createSonarWorkflow, type SonarWorkflowBoundaries, type SonarWorkflowOptions } from '../integrations/sonar-workflow.js';
import { prepareVerification, VerificationError } from '../integrations/omega-verification.js';
import { DurableRun, publicRun } from './run.js';
import { digestOf, RecoveryError, type RecoveryStore } from './store.js';
import type { Stage } from './records.js';

type Options = Omit<SonarWorkflowOptions, 'recovery' | 'isolatedVerification'> & {
  /** Must be supplied by the trusted host, not the model or target. Must identify the verifier configuration. */
  verifierIdentity: string;
  disposable: true;
  verifier: (run: DurableRun) => NonNullable<SonarWorkflowOptions['isolatedVerification']>
    | Promise<NonNullable<SonarWorkflowOptions['isolatedVerification']>>;
};

const verificationStages = ['verification', 'retry-verification'] as const;
const workspaceFailures = new Set(['head_changed', 'index_changed', 'tests_changed', 'unsafe_path', 'unauthorized_changes',
  'verification_changed_workspace', 'workspace_changed_before_repair', 'snapshot_failed', 'staged_changes', 'unsafe_result']);

async function reconcileDocker(run: DurableRun, verifier: NonNullable<SonarWorkflowOptions['isolatedVerification']>) {
  let interrupted = false;
  for (const key of verificationStages) {
    const entry = run.entry(key);
    if (!entry || (entry.completedAt && entry.receipt?.execution.docker?.outcome !== 'cleanup_failed')) continue;
    interrupted = true;
    let cleanup: 'removed' | 'unconfirmed' = 'unconfirmed';
    if (entry.docker && verifier.recover) {
      try { cleanup = await verifier.recover(entry.docker, AbortSignal.timeout(35_000)); } catch { /* retain metadata */ }
    }
    run.event('reconciliation', key, cleanup === 'removed' ? 'docker_cleanup_confirmed' : 'docker_cleanup_unconfirmed');
  }
  return interrupted;
}

async function reconcileScanStaging(run: DurableRun) {
  let unconfirmed = false;
  for (const key of ['baseline-scan', 'rescan-scan'] as const) {
    const scratch = run.entry(key)?.scanScratch;
    if (!scratch || scratch.removed) continue;
    let absent = false;
    if (dirname(scratch.path) === await realpath(tmpdir()) && /^nightfix-sonar-[a-f0-9-]{36}$/.test(basename(scratch.path))) {
      try { await lstat(scratch.path); }
      catch (error) { absent = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    }
    if (absent) run.scannerStaging(key).removed();
    else unconfirmed = true;
    run.event('reconciliation', key, absent ? 'scanner_staging_absent' : 'scanner_staging_unconfirmed');
  }
  return unconfirmed;
}

function observeChild(run: DurableRun, key: 'repair' | 'retry' | 'advisory') {
  const entry = run.entry(key);
  if (!entry || entry.completedAt) return;
  const { childPid } = entry;
  let detail = 'process_identity_unavailable';
  if (childPid !== undefined) {
    detail = 'process_present_or_pid_reused';
    try { process.kill(childPid, 0); }
    catch (error) {
      detail = (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'direct_process_gone_descendants_unconfirmed' : 'process_state_unconfirmed';
    }
  }
  run.event('reconciliation', key, detail);
}

async function observeWorkspace(run: DurableRun, options: Options, signal: AbortSignal) {
  const baseline = run.entry('baseline')?.receipt;
  if (!baseline) return true; // no workflow writer can run before this receipt
  try {
    const verification = await prepareVerification(options.scope, signal, false, baseline, run.scannerProbes);
    const current = await verification.observe(signal);
    const repair = run.entry('retry') ?? run.entry('repair');
    const expected = repair?.receipt?.fingerprint ?? verification.baselineFingerprint;
    const matched = current.fingerprint === expected;
    run.event('reconciliation', run.stage, matched ? 'workspace_matches_receipt' : current.disposition === 'baseline'
      ? 'baseline_differs_from_receipt' : current.disposition);
    return matched;
  } catch (error) {
    if (signal.aborted) throw error;
    run.event('reconciliation', run.stage, error instanceof VerificationError ? error.code : 'workspace_unconfirmed');
    return false;
  }
}

function ambiguity(key: Stage) {
  switch (key) {
    case 'repair': case 'retry': return 'repair_process_or_result_unconfirmed';
    case 'baseline-scan': case 'rescan-scan': return 'sonar_submission_unconfirmed';
    case 'advisory': return 'advisory_dispatch_unconfirmed';
    case 'reconciliation': return 'candidate_restore_unconfirmed';
    case 'planner': return 'planner_dispatch_unconfirmed';
    default: return 'external_operation_unconfirmed';
  }
}

export async function executeDurableSonarRun(store: RecoveryStore, options: Options, boundaries: SonarWorkflowBoundaries = {},
  resumeId?: string, signal = new AbortController().signal) {
  signal.throwIfAborted();
  const target = validateSonarTarget(options);
  validateToken(options.readToken);
  validateToken(options.analysisToken);
  const { scope, tirion, advisory, scannerPackagePath, verificationSuiteId, verifierIdentity } = options;
  const authorizedRoot = await realpath(tirion.authorizedRoot);
  if (options.disposable !== true || options.readToken === options.analysisToken || !verifierIdentity || authorizedRoot !== tirion.authorizedRoot
      || !contains(authorizedRoot, scope.workspacePath) || authorizedRoot === scope.workspacePath
      || await realpath(scope.workspacePath) !== scope.workspacePath) throw new RecoveryError('unauthorized_target');
  const binding = { workspace: scope.workspacePath, project: target.projectKey, server: target.serverUrl,
    configDigest: digestOf(JSON.stringify({ scope, scannerPackagePath, verificationSuiteId, verifierIdentity, authorizedRoot,
      tirion: { executablePath: tirion.executablePath, limits: tirion.limits, ollamaContextTokens: tirion.ollamaContextTokens },
      advisory: advisory && { adapter: advisory.adapter, transportRetriesDisabled: advisory.transportRetriesDisabled },
      planner: boundaries.planner?.id })) };
  const valuesToExclude = Array.of(options.readToken, options.analysisToken);
  if (valuesToExclude.some((value) => JSON.stringify(binding).includes(value))) throw new RecoveryError('credential_in_recovery_record');
  const state = resumeId ? store.claim(resumeId, binding) : store.create(binding, (options.budget ?? new RoutingBudget()).snapshot());
  const run = new DurableRun(store, state, valuesToExclude);
  const finish = (status: Exclude<typeof state.status, 'running'>, reason?: string) => {
    run.finish(status, reason);
    return publicRun(store.inspect(run.id)[0]);
  };
  const quarantine = (reason: string) => finish('quarantined', reason);
  let verifier: NonNullable<SonarWorkflowOptions['isolatedVerification']> | undefined;
  try {
    if (resumeId) {
      const workspaceOK = await observeWorkspace(run, options, signal);
      for (const key of ['repair', 'retry', 'advisory'] as const) observeChild(run, key);
      const pending = run.unfinishedEffects()[0];
      if (verificationStages.some((key) => !!run.entry(key))) {
        verifier = await options.verifier(run);
        if (await reconcileDocker(run, verifier)) return quarantine('verification_or_cleanup_unconfirmed');
      }
      const scannerUnconfirmed = await reconcileScanStaging(run);
      if (pending) return quarantine(ambiguity(pending));
      if (scannerUnconfirmed) return quarantine('sonar_staging_unconfirmed');
      if (run.budget.snapshot().cloudPending || run.entry('advisory')?.receipt?.guidanceReceived) {
        // Approvals, guidance and rollback bytes are purposefully not recovery state.
        return quarantine('advisory_context_not_recoverable');
      }
      if (!workspaceOK) return quarantine('workspace_reconciliation_failed');
      for (const key of ['baseline-scan', 'rescan-scan'] as const) {
        if (run.entry(key)?.receipt) run.event('reconciliation', key, 'use_recorded_ce_task');
      }
      run.event('execution_resumed', run.stage);
    }
    verifier ??= await options.verifier(run);
    const workflow = await createSonarWorkflow({ ...options, recovery: run, isolatedVerification: verifier }, boundaries);
    const result = await workflow.run(signal);
    const omegaReason = result.omega && 'reason' in result.omega ? result.omega.reason : undefined;
    const workspaceFailure = result.status === 'verified' ? undefined
      : [omegaReason, result.reason].find((reason) => reason !== undefined && workspaceFailures.has(reason));
    if (workspaceFailure) run.event('reconciliation', run.stage, workspaceFailure);
    if (await reconcileDocker(run, verifier)) return quarantine('verification_or_cleanup_unconfirmed');
    const pending = run.unfinishedEffects()[0];
    if (pending) return quarantine(ambiguity(pending));
    if (await reconcileScanStaging(run)) return quarantine('sonar_staging_unconfirmed');
    if (result.status !== 'verified') {
      if (workspaceFailure) return quarantine('workspace_reconciliation_failed');
      return finish(result.status, result.reason);
    }
    const baseline = run.entry('baseline')?.receipt;
    const expected = (run.entry('retry')?.receipt ?? run.entry('repair')?.receipt)?.fingerprint;
    if (!baseline || !expected) return quarantine('missing_repair_evidence');
    if (!await observeWorkspace(run, options, signal)) return quarantine('workspace_reconciliation_failed');
    await run.once('final', () => ({ fingerprint: expected }));
    run.event('final_verification', 'final', 'tests_and_sonar_passed');
    return finish('verified');
  } catch (error) {
    const pending = run.unfinishedEffects()[0];
    if (pending || resumeId || run.entry('repair') || run.entry('retry')) {
      return quarantine(pending ? ambiguity(pending) : 'recovery_boundary_failed');
    }
    return finish(signal.aborted ? 'cancelled' : 'failed', error instanceof RecoveryError ? error.code : 'workflow_setup_failed');
  }
}
