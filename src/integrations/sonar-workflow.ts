import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { RoutingBudget } from '../model-routing.js';
import { createNightFixWorkflow, type NightFixRunResult, type NightFixWorkflowOptions, type WorkflowBoundaries } from './omega-workflow.js';
import type { SonarFindingEvidence } from './omega-task.js';
import { prepareVerification, validRelativePath, VerificationError, type TestRunner } from './omega-verification.js';
import {
  createSonarClient, impactSeverity, SonarError, sonarId, validateSonarTarget, validateToken,
  type CeStatus, type GateStatus, type SonarFailure, type SonarIssue, type SonarTarget,
} from './sonar-api.js';
import { contains, createSonarScanner, type ScanRunner } from './sonar-scanner.js';
import type { DurableRun } from '../recovery/run.js';
import type { DockerReservation } from './docker-verifier.js';

const supportedRules = new Set(['javascript:S1143', 'typescript:S1143']);
const active = new Set<string>();
const hasSuppression = /nosonar/i;

function allowedSource(file: string): boolean {
  return !/[\x00-\x20\x7f]/.test(file) && validRelativePath(file) && /^src\/(?:[^/]+\/)*[^/]+\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)
    && !/(?:^|\/)(?:__tests__|tests?|specs?|config|node_modules)(?:\/|$)|(?:^|[./-])(?:test|spec|config)\./i.test(file);
}

interface Candidate { finding: SonarFindingEvidence; issue: SonarIssue }

export function selectSonarIssue(issues: readonly SonarIssue[], project: string, sourceFiles: readonly string[],
  baselineRevision: string, baselineAnalysisId: string): Candidate {
  const candidates: Candidate[] = [];
  for (const issue of issues) {
    if (!supportedRules.has(issue.rule) || issue.external || !['OPEN', 'CONFIRMED'].includes(issue.status)
        || issue.resolution !== undefined) continue;
    if (!issue.component.startsWith(`${project}:`)) throw new SonarError('unsafe_finding');
    const file = issue.component.slice(project.length + 1);
    const impact = issue.impacts.find(({ softwareQuality }) => softwareQuality === 'RELIABILITY');
    if (!allowedSource(file) || !sourceFiles.includes(file)) throw new SonarError('unsafe_finding');
    if (!issue.line || !impact) throw new SonarError('ambiguous_issue');
    const finding: SonarFindingEvidence = { issueId: issue.id, rule: issue.rule, file, line: issue.line,
      impact: { softwareQuality: 'RELIABILITY', severity: impact.severity }, baselineRevision, baselineAnalysisId,
      requirements: { analyzerResolution: 'FIXED', analysisQualityGate: 'OK' } };
    candidates.push({ issue, finding });
  }
  if (!candidates.length) throw new SonarError('no_eligible_issue');
  const locations = new Set(candidates.map(({ finding }) => `${finding.rule}:${finding.file}`));
  if (locations.size !== candidates.length) throw new SonarError('ambiguous_issue');
  candidates.sort(({ finding: a }, { finding: b }) => impactSeverity.indexOf(b.impact.severity) - impactSeverity.indexOf(a.impact.severity)
    || (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  return candidates[0];
}

interface AnalysisEvidence {
  readonly buildString: string;
  readonly startedAt: string;
  durationMs?: number;
  taskId?: string;
  ceStatus?: CeStatus;
  analysisId?: string;
  gate?: GateStatus;
}
interface RunEvidence {
  readonly projectKey: string;
  readonly attemptId: string;
  readonly startedAt: string;
  durationMs: number;
  stage: 'preflight' | 'baseline' | 'discovery' | 'omega' | 'rescan' | 'complete';
  revision?: string;
  serverVersion?: string;
  issue?: SonarFindingEvidence;
  baseline?: AnalysisEvidence;
  rescan?: AnalysisEvidence;
  issueFixed?: boolean;
  changedFiles?: string[];
  omega?: NightFixRunResult;
}
export type SonarRunResult = RunEvidence & (
  | { status: 'verified' }
  | { status: 'failed' | 'rejected' | 'cancelled'; reason: SonarFailure | VerificationError['code'] }
);

export interface SonarWorkflowOptions extends Omit<NightFixWorkflowOptions, 'runTests' | 'sonar'>, SonarTarget {
  readonly scannerPackagePath: string;
  readonly readToken: string;
  readonly analysisToken: string;
  /** Trusted host-provisioned sandbox. No default executes source files. */
  readonly isolatedVerification?: { readonly run: TestRunner; readonly preflight?: (signal: AbortSignal) => Promise<void>;
    readonly recover?: (reservation: DockerReservation, signal: AbortSignal) => Promise<'removed' | 'unconfirmed'> };
}
export interface SonarWorkflowBoundaries extends WorkflowBoundaries {
  readonly transport?: typeof fetch;
  readonly scan?: ScanRunner;
  readonly apiLimits?: Parameters<typeof createSonarClient>[2];
}

export async function createSonarWorkflow(options: SonarWorkflowOptions, boundaries: SonarWorkflowBoundaries = {}) {
  const target = validateSonarTarget(options);
  const { projectKey } = target;
  const { workspacePath } = options.scope;
  const scope = { ...options.scope, editableFiles: [...options.scope.editableFiles], testFiles: [...options.scope.testFiles] };
  const { run: runTests, preflight: preflightTests } = options.isolatedVerification ?? {};
  const { analysisToken, readToken, scannerPackagePath, tirion, recovery, onCheckpoint } = options;
  const budget = recovery?.budget ?? options.budget ?? new RoutingBudget();
  if (readToken === analysisToken || !scope.editableFiles.every(allowedSource)) throw new SonarError('invalid_configuration');
  validateToken(readToken);
  validateToken(analysisToken);
  const client = createSonarClient({ ...target, readToken }, boundaries.transport, boundaries.apiLimits);
  const scan = runTests && (boundaries.scan ?? await createSonarScanner({ ...target, workspacePath, packagePath: scannerPackagePath, analysisToken }));
  const verificationSuiteId = options.verificationSuiteId ?? 'isolated-regression';
  const workspaceLock = process.platform === 'win32' ? workspacePath.toLowerCase() : workspacePath;
  const projectLock = `${target.serverUrl}/${projectKey}`;

  return { async run(signal = new AbortController().signal): Promise<SonarRunResult> {
    const start = performance.now();
    const attemptId = recovery?.attemptId ?? randomUUID();
    const evidence: RunEvidence = { projectKey, attemptId, startedAt: new Date().toISOString(), durationMs: 0, stage: 'preflight' };
    const runSignal = AbortSignal.any([signal, AbortSignal.timeout(18 * 60_000)]);
    const finish = (error?: unknown): SonarRunResult => {
      evidence.durationMs = Math.round(performance.now() - start);
      if (!error && !runSignal.aborted) return { ...evidence, status: 'verified' };
      if (runSignal.aborted) return { ...evidence, status: 'cancelled', reason: 'cancelled' };
      const reason = error instanceof SonarError || error instanceof VerificationError ? error.code : 'unexpected_failure';
      const rejected = ['no_eligible_issue', 'ambiguous_issue', 'unsafe_finding', 'suppression_detected', 'issue_unresolved',
        'quality_gate_failed', 'isolation_required', 'verification_failed'];
      return { ...evidence, status: rejected.includes(reason) || evidence.omega?.status === 'rejected' ? 'rejected'
        : reason === 'cancelled' ? 'cancelled' : 'failed', reason };
    };
    if (!scan || !runTests) return finish(new SonarError('isolation_required'));
    if (active.has(workspaceLock) || active.has(projectLock)) return finish(new SonarError('workspace_busy'));
    active.add(workspaceLock);
    active.add(projectLock);
    let rescanError: unknown;
    try {
      runSignal.throwIfAborted();
      validateToken(analysisToken);
      validateToken(readToken);
      const authorizedRoot = await realpath(tirion.authorizedRoot);
      if (authorizedRoot !== tirion.authorizedRoot || !contains(authorizedRoot, workspacePath) || authorizedRoot === workspacePath) {
        throw new SonarError('invalid_configuration');
      }
      const saved = recovery && await recovery.once('baseline', async () => (await prepareVerification(scope, runSignal)).manifest());
      const baseline = await prepareVerification(scope, runSignal, false, saved, recovery?.scannerProbes);
      const revision = evidence.revision = baseline.baselineCommit;
      if (recovery && preflightTests) await recovery.once('docker-preflight', async () => { await preflightTests(runSignal); return true as const; });
      else await preflightTests?.(runSignal);
      const health = await client.health(runSignal);
      evidence.serverVersion = health.version;
      const analyze = async (stage: 'baseline' | 'rescan', callSignal: AbortSignal) => {
        const start = performance.now();
        const buildString = `nightfix-${attemptId}-${stage}`;
        const record: AnalysisEvidence = { buildString, startedAt: new Date().toISOString() };
        evidence[stage] = record;
        try {
          const scanKey = `${stage}-scan` as const;
          const validateReceipt = ({ taskId }: { taskId: string }) => {
            if (!sonarId.test(taskId) || taskId === (stage === 'rescan' ? evidence.baseline?.taskId : undefined)) {
              throw new SonarError('scanner_receipt_invalid');
            }
            return { taskId };
          };
          const savedTask = recovery?.reuse(scanKey);
          let receipt = savedTask;
          if (!receipt) {
            const expected = stage === 'baseline' ? baseline.baselineFingerprint
              : (recovery?.entry('retry-verification') ?? recovery?.entry('verification'))?.receipt?.fingerprint;
            if (recovery) {
              if (!expected) throw new VerificationError('verification_changed_workspace');
              await baseline.checkScannerWorkspace(callSignal, expected, false);
              recovery.begin(scanKey);
            }
            const persist = recovery && ((result: { taskId: string }) => recovery.complete(scanKey, validateReceipt(result)));
            receipt = validateReceipt(await scan({ revision, buildString }, callSignal, persist, recovery?.scannerStaging(scanKey)));
            if (recovery && expected) {
              if (!recovery.entry(scanKey)?.completedAt) recovery.complete(scanKey, receipt);
              // Persist only probes first seen after this scanner call; never infer ownership on resume.
              recovery.recordScannerProbes(scanKey, await baseline.checkScannerWorkspace(callSignal, expected, true));
            }
          }
          const { taskId } = receipt;
          record.taskId = taskId;
          const poll = async () => ({ analysisId: await client.waitForTask(projectKey, taskId, (status) => { record.ceStatus = status; }, callSignal) });
          const { analysisId } = recovery ? await recovery.once(`${stage}-analysis`, poll) : await poll();
          record.analysisId = analysisId;
          if (stage === 'rescan' && analysisId === evidence.baseline?.analysisId) throw new SonarError('analysis_not_current');
          const assertCurrent = () => client.assertCurrent(projectKey, analysisId, revision, buildString, callSignal);
          // Once a rescan has been submitted the baseline need not be the latest analysis.
          if (stage !== 'baseline' || !recovery?.entry('rescan-scan')) await assertCurrent();
          const gate = async () => ({ gate: await client.gate(projectKey, taskId, callSignal, recovery && analysisId) });
          record.gate = (recovery ? await recovery.once(`${stage}-gate`, gate) : await gate()).gate;
          return { analysisId, gate: record.gate, assertCurrent };
        } finally {
          record.durationMs = Math.round(performance.now() - start);
        }
      };
      evidence.stage = 'baseline';
      const baselineAnalysis = await analyze('baseline', runSignal);
      evidence.stage = 'discovery';
      const discover = async () => {
        const issues = await client.discover(projectKey, runSignal);
        await baselineAnalysis.assertCurrent();
        await baseline.assertBaseline(runSignal);
        return selectSonarIssue(issues, projectKey, scope.editableFiles, revision, baselineAnalysis.analysisId);
      };
      const { issue, finding } = recovery ? await recovery.once('discovery', discover) : await discover();
      evidence.issue = finding;
      const sourcePath = join(workspacePath, finding.file);
      // This file was pinned as an existing regular, non-linked file by prepareVerification.
      const source = await readFile(sourcePath, 'utf8');
      if (!recovery?.entry('repair') && source.split(/\r\n|\r|\n/).length < finding.line) throw new SonarError('ambiguous_issue');
      if (hasSuppression.test(source)) throw new SonarError('suppression_detected');
      if (!recovery?.entry('repair')) await baseline.assertBaseline(runSignal);
      const workflow = createNightFixWorkflow({
        scope: { ...scope, editableFiles: [finding.file], expectedBaseline: revision }, tirion, budget, onCheckpoint,
        verificationSuiteId, advisory: options.advisory, recovery,
        async runTests(workspace, testSignal, hashes) {
          if (hasSuppression.test(await readFile(sourcePath, 'utf8'))) {
            budget.recordSafetyStop(finding.issueId, 'unsafe_diff');
            rescanError = new SonarError('suppression_detected');
            throw rescanError;
          }
          return runTests(workspace, testSignal, hashes);
        },
        sonar: { finding, onCandidate(files) { evidence.changedFiles = files; }, async rescan(rescanSignal) {
          evidence.stage = 'rescan';
          try {
            const analysis = await analyze('rescan', rescanSignal);
            const fixed = () => client.isFixed(projectKey, issue, rescanSignal);
            evidence.issueFixed = recovery ? await recovery.once('issue-fixed', fixed) : await fixed();
            await analysis.assertCurrent();
            if (analysis.gate !== 'OK') throw new SonarError('quality_gate_failed');
            if (!evidence.issueFixed) throw new SonarError('issue_unresolved');
          } catch (error) {
            rescanError = error;
            throw error;
          }
        } },
      }, boundaries);
      evidence.stage = 'omega';
      evidence.omega = await workflow.run({ issueId: finding.issueId, attemptId,
        description: `${finding.rule}: ${finding.file}:${finding.line} has unsafe control flow in a finally block. `
          + 'Preserve cleanup and make sure the intended result or exception reaches the caller. '
          + 'Do not suppress the finding, change analysis scope, or edit any other file.' }, runSignal);
      if (evidence.omega.status !== 'verified') {
        if (rescanError) return finish(rescanError);
        if (evidence.omega.status === 'cancelled') return finish(new SonarError('cancelled'));
        return finish(new SonarError(evidence.omega.reason === 'tests_failed' || evidence.omega.reason === 'test_execution_failed'
          ? 'verification_failed' : 'omega_failed'));
      }
      evidence.stage = 'complete';
      return finish();
    } catch (error) {
      return finish(error);
    } finally {
      active.delete(workspaceLock);
      active.delete(projectLock);
    }
  } };
}