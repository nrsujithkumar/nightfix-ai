import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { decideRoute, modelRoutes, type AdvisoryRole, type RepairStatus, type RoutingBudget, type RoutingDecision, type SafetyStop } from '../model-routing.js';
import { AdvisoryError, rejectSuspectedSecrets, sanitizeEvidence, validateAdvice, type AdvisoryEvidence, type RepairAdvice } from './advisory-data.js';
import { createProfessorAdapter, type ProfessorOptions } from './professor.js';
import type { AttemptIdentity, RepairTask } from './omega-task.js';
import type { TestExecution } from './omega-verification.js';
import type { TirionRunner } from './tirion.js';

export type VerifiedRepairFailure = AttemptIdentity & Readonly<{
  baselineCommit: string;
  verificationSuiteId: string;
  sonar?: RepairTask['sonar'];
  changedFiles: readonly string[];
  tests: TestExecution;
}>;

export type FailureClassification = { readonly kind: 'routine' }
  | { readonly kind: 'blocked'; readonly reason: SafetyStop }
  | { readonly kind: 'complex' | 'architectural'; readonly summary: string };

export type AdvisoryProposal = Readonly<AttemptIdentity & {
  recipient: typeof modelRoutes[AdvisoryRole];
  evidence: AdvisoryEvidence;
}>;

export interface WorkflowAdvisoryOptions {
  readonly adapter: Omit<ProfessorOptions, 'budget' | 'limits'> & {
    readonly limits?: Omit<NonNullable<ProfessorOptions['limits']>, 'maxModelRequests'>;
  };
  /** Operator attestation about the dedicated Tirion profile and every transport layer. Unset means no dispatch. */
  readonly transportRetriesDisabled?: true;
  /** Trusted host policy, not a model, issue field, or interpretation of a Tirion failure. */
  readonly classify: (failure: VerifiedRepairFailure) => FailureClassification;
  /** Return true only after explicit review of this exact frozen payload and recipient. */
  readonly authorize: (proposal: AdvisoryProposal, signal: AbortSignal) => boolean | Promise<boolean>;
}

type SkippedReason = RoutingDecision['reason'] | 'architect_disabled' | 'unconfirmed_transport' | 'classification_failed'
  | 'authorization_failed' | 'candidate_changed';
export type ConsultationRecord = {
  route?: AdvisoryProposal['recipient'];
  evidenceDigest?: string;
  classification?: FailureClassification['kind'];
  authorized?: true;
  outcome: 'not_dispatched' | 'advice_validated' | 'failed';
  reason?: SkippedReason | AdvisoryError['code'];
};

type AdvisoryBinding = Pick<RepairTask, 'issueId' | 'attemptId' | 'verification' | 'sonar'> & {
  baselineCommit: string;
};
export type ValidatedAdvisory = { readonly binding: AdvisoryBinding; readonly advice: RepairAdvice };

export function advisoryBinding({ issueId, attemptId, target, verification, sonar }: RepairTask): AdvisoryBinding {
  return structuredClone({ issueId, attemptId, baselineCommit: target.baselineCommit, verification, ...(sonar && { sonar }) });
}

function proposalFor(task: RepairTask, recipient: AdvisoryProposal['recipient'], summary: string, exitCode: number | null): AdvisoryProposal {
  const { issueId, attemptId, target, verification, sonar } = task;
  const evidence = sanitizeEvidence({ summary,
    files: task.plan.files.map((path) => ({ path })),
    verification: [
      `Issue ${issueId}; baseline ${target.baselineCommit}.`,
      `Independent suite ${verification.suiteId} completed with exit ${exitCode}; acceptance requires exit ${verification.requiredExitCode} and unchanged protected tests.`,
      ...(sonar ? [`Finding ${sonar.rule}:${sonar.line}; baseline analysis ${sonar.baselineAnalysisId}. A fresh analysis must report FIXED and gate OK.`] : []),
    ],
  });
  Object.freeze(evidence.verification);
  evidence.files.forEach(Object.freeze);
  Object.freeze(evidence.files);
  return Object.freeze({ issueId, attemptId, recipient, evidence: Object.freeze(evidence) });
}

async function authorizeProposal(authorize: WorkflowAdvisoryOptions['authorize'], proposal: AdvisoryProposal, signal: AbortSignal) {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    return await Promise.race([cancelled, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return authorize(proposal, signal);
    })]) === true;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function consultForFailure({ options, runner, budget, task, failure, description, signal, assertCandidate, record }: {
  options: WorkflowAdvisoryOptions; runner?: TirionRunner; budget: RoutingBudget; task: RepairTask;
  failure: VerifiedRepairFailure; description: string; signal: AbortSignal;
  assertCandidate: () => Promise<void>; record: ConsultationRecord;
}): Promise<ValidatedAdvisory | undefined> {
  const { issueId } = task;
  const skip = (reason: NonNullable<ConsultationRecord['reason']>) => { record.reason = reason; return undefined; };
  const localStatus = { kind: 'verified_failure', complexity: 'routine' } as const;
  const localDecision = decideRoute(budget.snapshot(), { issueId, status: localStatus });
  if (localDecision.action === 'stop') return skip(localDecision.reason);
  const { cloudEnabled, architectEnabled } = budget.snapshot();
  if (!cloudEnabled) return skip('cloud_disabled');
  if (options.transportRetriesDisabled !== true) return skip('unconfirmed_transport');

  let classification: FailureClassification;
  try { classification = options.classify(structuredClone(failure)); }
  catch { return skip('classification_failed'); }
  if (classification?.kind === 'blocked') {
    record.classification = 'blocked';
    budget.recordSafetyStop(issueId, classification.reason);
    return skip(classification.reason);
  }
  if (classification?.kind === 'routine') {
    record.classification = 'routine';
    return skip('routine');
  }
  if (classification?.kind !== 'complex' && classification?.kind !== 'architectural') return skip('classification_failed');
  record.classification = classification.kind;
  if (classification.kind === 'architectural' && !architectEnabled) return skip('architect_disabled');
  const role: AdvisoryRole = classification.kind === 'complex' ? 'professor' : 'architect';
  const status: RepairStatus = { kind: 'verified_failure', complexity: classification.kind };
  const input = { issueId, status, authorizedRole: role };
  const selected = decideRoute(budget.snapshot(), input);
  if (selected.action !== 'consult') return skip(selected.reason);
  record.route = selected.route;

  let proposal: AdvisoryProposal;
  try {
    rejectSuspectedSecrets(description);
    proposal = proposalFor(task, selected.route, classification.summary, failure.tests.exitCode);
  } catch (error) {
    return advisoryFailure(error);
  }
  record.evidenceDigest = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
  signal.throwIfAborted();
  let authorized: boolean;
  try { authorized = await authorizeProposal(options.authorize, proposal, signal); }
  catch { return skip(signal.aborted ? 'cancelled' : 'authorization_failed'); }
  if (authorized !== true) return skip('approval_required');
  record.authorized = true;
  signal.throwIfAborted();
  try { await assertCandidate(); }
  catch (error) {
    record.reason = signal.aborted ? 'cancelled' : 'candidate_changed';
    throw error;
  }
  const stillAvailable = decideRoute(budget.snapshot(), { issueId, status: localStatus });
  if (stillAvailable.action === 'stop') return skip(stillAvailable.reason);
  try {
    const { limits, ...adapter } = options.adapter;
    const result = await createProfessorAdapter({ ...adapter, budget, limits: { ...limits, maxModelRequests: 1 } }, runner)
      .consult({ issueId, status, approval: { issueId, role, evidence: proposal.evidence }, signal });
    if (result.status !== 'advice') return skip(result.decision.reason);
    if (result.decision.route !== selected.route) throw new AdvisoryError('invalid_advice');
    const advice = validateAdvice(result.advice, new Set(task.plan.files.filter((file) => task.authorizedSourceFiles.includes(file))));
    record.outcome = 'advice_validated';
    return { binding: advisoryBinding(task), advice };
  } catch (error) {
    return advisoryFailure(error);
  }

  function advisoryFailure(error: unknown) {
    record.outcome = 'failed';
    record.reason = error instanceof AdvisoryError ? error.code : 'request_failed';
    if (record.reason === 'suspected_secret_exposure') budget.recordSafetyStop(issueId, record.reason);
    return undefined;
  }
}
