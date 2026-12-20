import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import type { modelRoutes, RoutingSnapshot } from '../model-routing.js';

export type RepairPlan = { rootCause: string; files: string[]; steps: string[] };
export type AttemptIdentity = { issueId: string; attemptId: string };

type LedgerIssue = RoutingSnapshot['issues'][number];
type TaskBudget = Omit<RoutingSnapshot, 'issues'> & { issues: Array<Pick<LedgerIssue, keyof LedgerIssue>> };

/** Serializable host policy. Planner output can supply only the plan field. */
export type RepairTaskPolicy = AttemptIdentity & {
  version: 1;
  target: { repository: string; baselineCommit: string };
  authorizedSourceFiles: string[];
  verification: { suiteId: string; protectedTestFiles: string[]; requiredExitCode: 0 };
  routing: {
    local: typeof modelRoutes.local;
    plannerProviderId: string;
    escalation: 'disabled';
    budgetBefore: TaskBudget;
  };
};
export type RepairTask = RepairTaskPolicy & { plan: RepairPlan };
export type RepairHandoff = AttemptIdentity & { sessionId: string; modelSteps: number };
export type DispatchState = 'not_dispatched' | 'claimed' | 'receipt_received';

/** Private application data: Omega's full checkpoint may carry prompts, paths and model output. */
export type NightFixCheckpoint = {
  version: 1;
  identity: AttemptIdentity;
  policy: RepairTaskPolicy;
  run: Pick<AgentWorkflowStreamEvent, 'workflowId' | 'workflowRunId' | 'traceId'>;
  omega: AgentWorkflowCheckpoint;
  dispatch: DispatchState;
  budget: RoutingSnapshot;
};
