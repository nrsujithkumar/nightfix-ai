import type { RoutingSnapshot } from '../model-routing.js';
import { rejectSuspectedSecrets } from '../integrations/advisory-data.js';
import type { NightFixCheckpoint, RepairHandoff, RepairPlan, SonarFindingEvidence } from '../integrations/omega-task.js';
import { isScannerProbeDigest, isScannerProbePath, maxScannerProbes, type RecordedScannerProbe,
  type TestExecution, type WorkspaceManifest } from '../integrations/omega-verification.js';
import type { GateStatus, SonarIssue } from '../integrations/sonar-api.js';
import type { DockerReservation } from '../integrations/docker-verifier.js';

export type StageResults = {
  baseline: WorkspaceManifest;
  'docker-preflight': true;
  'baseline-scan': { taskId: string };
  'baseline-analysis': { analysisId: string };
  'baseline-gate': { gate: GateStatus };
  discovery: { issue: SonarIssue; finding: SonarFindingEvidence };
  planner: RepairPlan | null;
  repair: { handoff: RepairHandoff; fingerprint: string };
  verification: { fingerprint: string; execution: TestExecution };
  advisory: { guidanceReceived: boolean };
  reconciliation: true;
  retry: StageResults['repair'];
  'retry-verification': StageResults['verification'];
  'rescan-scan': StageResults['baseline-scan'];
  'rescan-analysis': StageResults['baseline-analysis'];
  'rescan-gate': StageResults['baseline-gate'];
  'issue-fixed': boolean;
  final: { fingerprint: string };
};
export type Stage = keyof StageResults;
export type StageRecord<T> = { intentAt: string; completedAt?: string; receipt?: T; docker?: DockerReservation; childPid?: number;
  scanScratch?: { path: string; removed?: true }; scannerProbes?: RecordedScannerProbe[] };
export type EventKind = 'run_started' | 'interruption_detected' | 'reconciliation' | 'execution_resumed'
  | 'dispatch_intent' | 'receipt_persisted' | 'checkpoint_persisted' | 'skipped_completed' | 'final_verification' | 'terminal';
export type RunStatus = 'running' | 'verified' | 'failed' | 'rejected' | 'cancelled' | 'quarantined';
export type RecoveryEvent = { at: string; kind: EventKind; stage?: Stage; detail?: string; pid?: number };
/** Projection of an actual Omega checkpoint. Deliberately no state, tool payloads or trace bodies. */
export type BoundaryStep = { nodeId: string; kind: string; status: 'succeeded'; superstep: number; startedAt: string; endedAt: string };
export type Checkpoint = NightFixCheckpoint['run'] & Omit<NightFixCheckpoint['omega'], 'state' | 'childForkState'> & {
  validation?: { toolId: string; steps: BoundaryStep[] };
};
export type RunBinding = { workspace: string; project: string; server: string; configDigest: string };
export type RunState = {
  version: 1; id: string; attemptId: string; binding: RunBinding; startedAt: string; endedAt?: string;
  status: RunStatus; reason?: string; issueId?: string; budget: RoutingSnapshot; stage?: Stage;
  stages: { [K in Stage]?: StageRecord<StageResults[K]> }; checkpoints: Checkpoint[]; events: RecoveryEvent[];
};

const stageNames = ['baseline', 'docker-preflight', 'baseline-scan', 'baseline-analysis', 'baseline-gate', 'discovery',
  'planner', 'repair', 'verification', 'advisory', 'reconciliation', 'retry', 'retry-verification', 'rescan-scan',
  'rescan-analysis', 'rescan-gate', 'issue-fixed', 'final'] satisfies Stage[];
const eventKinds: EventKind[] = ['run_started', 'interruption_detected', 'reconciliation', 'execution_resumed',
  'dispatch_intent', 'receipt_persisted', 'checkpoint_persisted', 'skipped_completed', 'final_verification', 'terminal'];
const statuses: RunStatus[] = ['running', 'verified', 'failed', 'rejected', 'cancelled', 'quarantined'];
const idPattern = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const digest = /^[a-f0-9]{64}$/;
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const timestamp = (x: unknown) => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x) && Number.isFinite(Date.parse(x));
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const matches = (x: unknown, pattern: RegExp) => typeof x === 'string' && pattern.test(x);
const integer = (x: unknown, max = Number.MAX_SAFE_INTEGER) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= max;
const oneOf = (x: unknown, values: readonly string[]) => typeof x === 'string' && values.includes(x);
const text = (x: unknown, max: number) => typeof x === 'string' && x.trim().length > 0 && Buffer.byteLength(x) <= max;
const sourcePath = (x: unknown) => matches(x, /^(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+$/i) && !(x as string).split('/').some((p) => p === '.' || p === '..');
function strings(x: unknown, max: number, test: (entry: unknown) => boolean) {
  return Array.isArray(x) && x.length <= max && x.every(test);
}

function scannerProbes(x: unknown) {
  const paths = new Set<string>();
  return strings(x, maxScannerProbes, (probe) => {
    if (!record(probe) || typeof probe.path !== 'string' || !isScannerProbePath(probe.path)
        || !integer(probe.mode) || paths.has(probe.path)) return false;
    const { digest } = probe;
    if (Object.keys(probe).length !== (digest === undefined ? 2 : 3)
        || (digest !== undefined && !isScannerProbeDigest(digest))) return false;
    paths.add(probe.path);
    return true;
  });
}

function plan(x: unknown) {
  if (x === null) return true;
  if (!record(x) || Object.keys(x).length !== 3 || !text(x.rootCause, 1_000) || !strings(x.files, 64, sourcePath)
      || !strings(x.steps, 8, (step) => text(step, 500)) || !(x.files as unknown[]).length || !(x.steps as unknown[]).length) return false;
  try { rejectSuspectedSecrets(JSON.stringify(x)); } catch { return false; }
  return true;
}

function budget(x: unknown) {
  if (!record(x) || x.version !== 1 || !record(x.budgets) || typeof x.cloudEnabled !== 'boolean'
      || typeof x.architectEnabled !== 'boolean' || typeof x.cloudPending !== 'boolean') return false;
  const { localPerIssue, professorPerIssue, professorPerRun, architectPerRun } = x.budgets;
  if (!integer(localPerIssue, 2) || !integer(professorPerIssue, 1) || !integer(professorPerRun, 5) || !integer(architectPerRun, 1)
      || !integer(x.professor, professorPerRun as number) || !integer(x.architect, architectPerRun as number)
      || (x.cloudStop !== undefined && !oneOf(x.cloudStop, ['rate_limit', 'quota', 'unsafe_runtime', 'unclassified_failure']))) return false;
  return strings(x.issues, 4096, (entry) => record(entry) && matches(entry.issueId, idPattern)
    && integer(entry.local, localPerIssue as number) && integer(entry.professor, professorPerIssue as number)
    && (entry.stopped === undefined || oneOf(entry.stopped, ['permission_violation', 'unsafe_diff', 'sandbox_failure', 'suspected_secret_exposure'])));
}

function workspace(x: unknown) {
  return record(x) && matches(x.head, revision) && (x.headRef === undefined || text(x.headRef, 1024))
    && strings(x.entries, 4096, (pair) => Array.isArray(pair) && pair.length === 2 && text(pair[0], 2048) && record(pair[1])
      && integer(pair[1].mode) && (pair[1].kind === 'file' ? matches(pair[1].digest, digest) : pair[1].kind === 'directory' && pair[1].digest === undefined));
}

function execution(x: unknown) {
  if (!record(x) || !(x.exitCode === null || integer(x.exitCode)) || !(x.signal === null || matches(x.signal, /^SIG[A-Z0-9]+$/))) return false;
  if (x.docker === undefined) return true;
  const { docker: d } = x;
  return record(d) && matches(d.containerName, /^nightfix-verify-[a-f0-9-]{36}$/) && (d.containerId === undefined || matches(d.containerId, digest))
    && d.context === 'desktop-linux' && matches(d.image, /^node@sha256:[a-f0-9]{64}$/) && integer(d.durationMs)
    && (d.imageId === undefined || matches(d.imageId, /^sha256:[a-f0-9]{64}$/))
    && oneOf(d.outcome, ['passed', 'tests_failed', 'invalid_results', 'isolation_failed', 'docker_unavailable', 'timeout', 'cancelled', 'output_limit', 'process_error', 'cleanup_failed'])
    && record(d.cleanup) && oneOf(d.cleanup.container, ['not_created', 'removed', 'unconfirmed'])
    && oneOf(d.cleanup.staging, ['removed', 'retained', 'not_created', 'failed'])
    && (d.containerExitCode === undefined || integer(d.containerExitCode)) && (d.recoveryFile === undefined || text(d.recoveryFile, 4096))
    && (d.results === undefined || (record(d.results) && integer(d.results.passed, 3) && integer(d.results.failed, 3) && d.results.skipped === 0
      && strings(d.results.cases, 3, (entry) => record(entry) && text(entry.name, 100) && typeof entry.passed === 'boolean')));
}

function discovery(x: unknown) {
  if (!record(x) || !record(x.issue) || !record(x.finding)) return false;
  const { issue, finding } = x;
  const severity = ['INFO', 'LOW', 'MEDIUM', 'HIGH', 'BLOCKER'];
  return matches(issue.id, idPattern) && finding.issueId === issue.id && finding.rule === issue.rule
    && oneOf(issue.rule, ['javascript:S1143', 'typescript:S1143']) && oneOf(issue.status, ['OPEN', 'CONFIRMED'])
    && text(issue.component, 500) && integer(issue.line) && issue.line === finding.line && issue.line !== 0 && issue.external === false
    && strings(issue.impacts, 20, (impact) => record(impact) && oneOf(impact.softwareQuality, ['RELIABILITY', 'SECURITY', 'MAINTAINABILITY']) && oneOf(impact.severity, severity))
    && sourcePath(finding.file) && matches(finding.baselineRevision, revision) && matches(finding.baselineAnalysisId, idPattern)
    && record(finding.impact) && finding.impact.softwareQuality === 'RELIABILITY' && oneOf(finding.impact.severity, severity)
    && record(finding.requirements) && finding.requirements.analyzerResolution === 'FIXED' && finding.requirements.analysisQualityGate === 'OK';
}

function validReceipt(key: string, value: unknown, run: Record<string, unknown>) {
  switch (key) {
    case 'baseline': return workspace(value);
    case 'docker-preflight': case 'reconciliation': return value === true;
    case 'baseline-scan': case 'rescan-scan': return record(value) && matches(value.taskId, idPattern);
    case 'baseline-analysis': case 'rescan-analysis': return record(value) && matches(value.analysisId, idPattern);
    case 'baseline-gate': case 'rescan-gate': return record(value) && oneOf(value.gate, ['OK', 'WARN', 'ERROR', 'NONE']);
    case 'discovery': return discovery(value);
    case 'planner': return plan(value);
    case 'repair': case 'retry': return record(value) && matches(value.fingerprint, digest) && record(value.handoff)
      && value.handoff.attemptId === run.attemptId && matches(value.handoff.issueId, idPattern)
      && matches(value.handoff.sessionId, idPattern) && integer(value.handoff.modelSteps);
    case 'verification': case 'retry-verification': return record(value) && matches(value.fingerprint, digest) && execution(value.execution);
    case 'advisory': return record(value) && typeof value.guidanceReceived === 'boolean';
    case 'issue-fixed': return typeof value === 'boolean';
    case 'final': return record(value) && matches(value.fingerprint, digest);
    default: return false;
  }
}

export function validState(x: unknown): x is RunState {
  if (!record(x) || x.version !== 1 || !matches(x.id, idPattern) || !matches(x.attemptId, idPattern)
      || !timestamp(x.startedAt) || !oneOf(x.status, statuses) || (x.stage !== undefined && !oneOf(x.stage, stageNames))
      || (x.status === 'running' ? x.endedAt !== undefined : !timestamp(x.endedAt))
      || (x.reason !== undefined && !matches(x.reason, idPattern)) || (x.issueId !== undefined && !matches(x.issueId, idPattern))
      || !record(x.binding) || !text(x.binding.workspace, 4096) || !matches(x.binding.project, idPattern)
      || !text(x.binding.server, 256) || !matches(x.binding.configDigest, digest) || !budget(x.budget) || !record(x.stages)) return false;
  for (const [key, value] of Object.entries(x.stages)) {
    if (!oneOf(key, stageNames) || !record(value) || !timestamp(value.intentAt)
        || (value.completedAt === undefined ? value.receipt !== undefined : !timestamp(value.completedAt) || !validReceipt(key, value.receipt, x))
        || (value.docker !== undefined && (!record(value.docker) || !matches(value.docker.containerName, /^nightfix-verify-[0-9a-f-]{36}$/)
          || !text(value.docker.scratch, 4096))) || (value.childPid !== undefined && (!integer(value.childPid) || value.childPid === 0))
        || (value.scanScratch !== undefined && (!record(value.scanScratch) || !text(value.scanScratch.path, 4096)
          || (value.scanScratch.removed !== undefined && value.scanScratch.removed !== true)))
        || (value.scannerProbes !== undefined && ((key !== 'baseline-scan' && key !== 'rescan-scan')
          || value.completedAt === undefined || !scannerProbes(value.scannerProbes)))) return false;
  }
  return strings(x.checkpoints, 4096, (cp) => record(cp) && [cp.id, cp.workflowId, cp.workflowRunId, cp.traceId].every((v) => matches(v, idPattern))
    && oneOf(cp.phase, ['after_superstep', 'waiting', 'failed', 'finished']) && timestamp(cp.createdAt)
    && (cp.superstep === -1 || integer(cp.superstep)) && (cp.graphFingerprint === undefined || matches(cp.graphFingerprint, digest))
    && [cp.nextNodeIds, cp.completedNodeIds, cp.scheduledNodeIds, cp.matchedEdgeIds]
      .every((ids) => strings(ids, 32, (v) => typeof v === 'string' && v.length <= 256))
    && (cp.validation === undefined || (record(cp.validation) && matches(cp.validation.toolId, idPattern)
      && strings(cp.validation.steps, 3, (step) => record(step) && oneOf(step.nodeId, ['input', 'planner', 'validate'])
        && oneOf(step.kind, ['input', 'agent', 'tool']) && step.status === 'succeeded' && integer(step.superstep)
        && timestamp(step.startedAt) && timestamp(step.endedAt)))))
    && strings(x.events, 8192, (e) => record(e) && timestamp(e.at) && oneOf(e.kind, eventKinds)
      && (e.stage === undefined || oneOf(e.stage, stageNames)) && (e.detail === undefined || matches(e.detail, idPattern))
      && (e.pid === undefined || integer(e.pid)));
}
