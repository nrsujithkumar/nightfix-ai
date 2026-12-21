import { RoutingBudget } from '../model-routing.js';
import type { DockerReservation } from '../integrations/docker-verifier.js';
import type { NightFixCheckpoint } from '../integrations/omega-task.js';
import type { ScannerProbe } from '../integrations/omega-verification.js';
import { RecoveryError, type RecoveryStore } from './store.js';
import type { BoundaryStep, RecoveryEvent, RunState, RunStatus, Stage, StageResults } from './records.js';
import { isRecord } from '../integrations/advisory-data.js';

const now = () => new Date().toISOString();
const scanStages = ['baseline-scan', 'rescan-scan'] as const;
type ScanStage = typeof scanStages[number];
const reads: Stage[] = ['baseline', 'baseline-analysis', 'baseline-gate', 'discovery', 'rescan-analysis', 'rescan-gate', 'issue-fixed', 'final'];

function validationBoundary(omega: NightFixCheckpoint['omega']) {
  if (omega.phase !== 'after_superstep' || !omega.graphFingerprint || omega.nextNodeIds.length !== 1 || omega.nextNodeIds[0] !== 'repair') return;
  const { nodes, steps } = omega.state;
  if (!isRecord(nodes) || !isRecord(nodes.validate) || nodes.validate.name !== 'validate_plan' || nodes.validate.ok !== true
      || typeof nodes.validate.id !== 'string' || !Array.isArray(steps) || steps.length !== 3) return;
  const timing: BoundaryStep[] = [];
  for (const step of steps) {
    if (!isRecord(step) || typeof step.nodeId !== 'string' || typeof step.kind !== 'string' || step.status !== 'succeeded'
        || typeof step.superstep !== 'number' || typeof step.startedAt !== 'string' || typeof step.endedAt !== 'string') return;
    const { nodeId, kind, status, superstep, startedAt, endedAt } = step;
    timing.push({ nodeId, kind, status, superstep, startedAt, endedAt });
  }
  if (timing.map((step) => `${step.nodeId}:${step.kind}`).join() !== 'input:input,planner:agent,validate:tool') return;
  return { toolId: nodes.validate.id, steps: timing };
}

export class DurableRun {
  private state: RunState;
  private fault?: unknown;
  readonly budget: RoutingBudget;

  constructor(private readonly store: RecoveryStore, state: RunState, private readonly credentials: readonly string[] = []) {
    this.state = state;
    this.budget = RoutingBudget.restore(state.budget, (budget) => this.update((draft) => { draft.budget = budget; }));
  }

  get id() { return this.state.id; }
  get attemptId() { return this.state.attemptId; }
  get resumed() { return this.state.events.some((e) => e.kind === 'interruption_detected'); }
  get stage() { return this.state.stage; }

  private update(edit: (draft: RunState) => void) {
    if (this.fault) throw this.fault;
    const draft = structuredClone(this.state);
    edit(draft);
    try {
      const data = JSON.stringify(draft);
      if (this.credentials.some((credential) => data.includes(credential))) throw new RecoveryError('credential_in_recovery_record');
      this.store.save(draft);
    }
    catch (error) { this.fault = error; throw error; }
    this.state = draft;
  }

  event(kind: RecoveryEvent['kind'], stage?: Stage, detail?: string) {
    this.update((draft) => { draft.events.push({ at: now(), kind, stage, detail }); });
  }

  entry<K extends Stage>(key: K): RunState['stages'][K] { return structuredClone(this.state.stages[key]); }

  reuse<K extends Stage>(key: K): StageResults[K] | undefined {
    const entry = this.state.stages[key];
    if (!entry?.completedAt) return undefined;
    this.event('skipped_completed', key);
    return structuredClone(entry.receipt);
  }

  begin(key: Stage) {
    const previous = this.state.stages[key];
    if (previous?.completedAt || (previous && !reads.includes(key))) throw new RecoveryError('ambiguous_dispatch');
    this.update((draft) => {
      draft.stage = key;
      const at = now();
      draft.stages[key] ??= { intentAt: at };
      draft.events.push({ kind: 'dispatch_intent', at, stage: key });
    });
  }

  complete<K extends Stage>(key: K, receipt: StageResults[K]) {
    this.update((draft) => {
      const stage = draft.stages[key];
      if (!stage || stage.completedAt) throw new RecoveryError('invalid_stage_transition');
      const at = now();
      stage.completedAt = at;
      stage.receipt = structuredClone(receipt);
      if (key === 'discovery') draft.issueId = (receipt as StageResults['discovery']).finding.issueId;
      draft.events.push({ at, stage: key, kind: 'receipt_persisted' });
    });
  }

  async once<K extends Stage>(key: K, call: () => StageResults[K] | Promise<StageResults[K]>) {
    const cached = this.reuse(key);
    if (cached !== undefined) return cached;
    this.begin(key);
    const receipt = await call();
    this.complete(key, receipt);
    return receipt;
  }

  reserveDocker(reservation: DockerReservation) {
    const key = this.state.stage;
    if (key !== 'verification' && key !== 'retry-verification' && key !== 'docker-preflight') throw new RecoveryError('invalid_stage_transition');
    this.update((draft) => {
      const stage = draft.stages[key];
      if (!stage || stage.completedAt || stage.docker) throw new RecoveryError('invalid_stage_transition');
      stage.docker = { containerName: reservation.containerName, scratch: reservation.scratch };
    });
  }

  scannerProbes = () => scanStages.flatMap((key) => structuredClone(this.state.stages[key]?.scannerProbes ?? []));

  recordScannerProbes(key: ScanStage, probes: ScannerProbe[]) {
    if (!probes.length) return;
    this.update((draft) => {
      const entry = draft.stages[key];
      if (!entry?.completedAt || entry.scannerProbes) throw new RecoveryError('invalid_stage_transition');
      entry.scannerProbes = structuredClone(probes);
    });
  }

  scannerStaging(key: ScanStage) {
    return {
      reserve: (path: string) => this.update((draft) => {
        const entry = draft.stages[key];
        if (!entry || entry.scanScratch || entry.completedAt) throw new RecoveryError('invalid_stage_transition');
        entry.scanScratch = { path };
      }),
      removed: () => this.update((draft) => {
        const staging = draft.stages[key]?.scanScratch;
        if (!staging) throw new RecoveryError('invalid_stage_transition');
        staging.removed = true;
      }),
    };
  }

  childStarted(pid: number) {
    const key = this.state.stage;
    if (key !== 'repair' && key !== 'retry' && key !== 'advisory') throw new RecoveryError('invalid_stage_transition');
    this.update((draft) => {
      const stage = draft.stages[key];
      if (!stage || stage.completedAt || stage.childPid) throw new RecoveryError('invalid_stage_transition');
      stage.childPid = pid;
    });
  }

  nativeBoundary() {
    if (this.state.stages.repair) return;
    const boundary = [...this.state.checkpoints].reverse().find((cp) => cp.validation && cp.phase === 'after_superstep'
      && cp.nextNodeIds.length === 1 && cp.nextNodeIds[0] === 'repair' && cp.graphFingerprint);
    return boundary && structuredClone(boundary);
  }

  checkpoint({ omega, run }: NightFixCheckpoint) {
    const { id, phase, superstep, createdAt, completedNodeIds, scheduledNodeIds, matchedEdgeIds, nextNodeIds, graphFingerprint } = omega;
    this.update((draft) => {
      draft.checkpoints.push({ ...run, id, phase, superstep, createdAt, completedNodeIds: [...completedNodeIds],
        scheduledNodeIds: [...scheduledNodeIds], matchedEdgeIds: [...matchedEdgeIds], nextNodeIds: [...nextNodeIds], graphFingerprint, validation: validationBoundary(omega) });
      draft.events.push({ at: now(), kind: 'checkpoint_persisted', stage: draft.stage, detail: id });
    });
  }

  unfinishedEffects() {
    return (Object.keys(this.state.stages) as Stage[]).filter((key) => !reads.includes(key) && !this.state.stages[key]?.completedAt);
  }

  finish(status: Exclude<RunStatus, 'running'>, reason?: string) {
    this.update((draft) => {
      const at = now();
      draft.status = status;
      draft.endedAt = at;
      draft.reason = reason;
      draft.events.push({ at, kind: 'terminal', stage: draft.stage, detail: reason ?? status });
    });
  }
}

function verificationSummary(stages: RunState['stages']) {
  const verification = stages['retry-verification'] ?? stages.verification;
  const execution = verification?.receipt?.execution;
  return verification && { containerName: verification.docker?.containerName ?? execution?.docker?.containerName,
    exitCode: execution?.exitCode, signal: execution?.signal, outcome: execution?.docker?.outcome, cleanup: execution?.docker?.cleanup };
}

/** Operator/public view: no paths, plans, workspace manifests, credentials or tool payloads. */
export function publicRun({ state, ownerPid, active }: ReturnType<RecoveryStore['inspect']>[number]) {
  const { id, attemptId, issueId, status, reason, stage, startedAt, endedAt, events, checkpoints, budget, stages } = state;
  return { id, attemptId, issueId, status, reason, stage, startedAt, endedAt, ownerPid, active,
    operatorInterventionRequired: status === 'quarantined',
    interruptionAwaitingRecovery: status === 'running' && !active,
    baselineRevision: stages.baseline?.receipt?.head,
    completed: Object.entries(stages).flatMap(([key, value]) => value.completedAt ? [key] : []),
    repair: { childPid: stages.repair?.childPid, retryChildPid: stages.retry?.childPid },
    sonar: { baselineTaskId: stages['baseline-scan']?.receipt?.taskId, baselineAnalysisId: stages['baseline-analysis']?.receipt?.analysisId,
      rescanTaskId: stages['rescan-scan']?.receipt?.taskId, rescanAnalysisId: stages['rescan-analysis']?.receipt?.analysisId,
      stagingUnconfirmed: [stages['baseline-scan'], stages['rescan-scan']].some((entry) => entry?.scanScratch && !entry.scanScratch.removed) },
    docker: verificationSummary(stages),
    budget, checkpoints: checkpoints.map(({ validation: _validation, ...checkpoint }) => checkpoint), events };
}
