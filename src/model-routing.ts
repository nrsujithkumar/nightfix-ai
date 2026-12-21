export const modelRoutes = Object.freeze({
  local: Object.freeze({ role: 'local', provider: 'ollama', model: 'qwen3.5:9b' } as const),
  professor: Object.freeze({ role: 'professor', provider: 'chatgpt', model: 'gpt-6.2-sol' } as const),
  architect: Object.freeze({ role: 'architect', provider: 'chatgpt', model: 'gpt-6.3-astra' } as const),
});

export type AdvisoryRole = 'professor' | 'architect';
type Role = keyof typeof modelRoutes;
export type SafetyStop = 'permission_violation' | 'unsafe_diff' | 'sandbox_failure' | 'suspected_secret_exposure';
export type CloudStop = 'rate_limit' | 'quota' | 'unsafe_runtime' | 'unclassified_failure';

/** Supplied by a trusted independent verifier, never taken from a model's self-report. */
export type RepairStatus =
  | { readonly kind: 'initial' | 'unverified_failure' | 'verified_success' }
  | { readonly kind: 'verified_failure'; readonly complexity: 'routine' | 'complex' | 'architectural' }
  | { readonly kind: 'blocked'; readonly reason: SafetyStop };

export interface RoutingInput {
  readonly issueId: string;
  readonly status: RepairStatus;
  /** Role authorized for the exact advisory payload by the trusted caller. */
  readonly authorizedRole?: AdvisoryRole;
}

const budgetCaps = {
  localPerIssue: 2, professorPerIssue: 1, professorPerRun: 5, architectPerRun: 1,
} as const;
type Budgets = Readonly<Record<keyof typeof budgetCaps, number>>;
export interface RoutingOptions {
  readonly cloudEnabled?: boolean;
  readonly architectEnabled?: boolean;
  readonly budgets?: Partial<Budgets>;
}

interface IssueBudget {
  issueId: string;
  local: number;
  professor: number;
  stopped?: SafetyStop;
}

/** JSON-safe checkpoint shape; no prompt, approval, or model output is persisted here. */
export interface RoutingSnapshot {
  readonly version: 1;
  readonly budgets: Budgets;
  readonly cloudEnabled: boolean;
  readonly architectEnabled: boolean;
  readonly issues: readonly Readonly<IssueBudget>[];
  readonly professor: number;
  readonly architect: number;
  readonly cloudPending: boolean;
  readonly cloudStop?: CloudStop;
}

type Fallback = 'routine' | 'verification_required' | 'cloud_disabled' | 'approval_required'
  | 'cloud_in_flight' | 'cloud_stopped' | 'advisory_budget_exhausted';
export type RoutingDecision =
  | { readonly action: 'repair'; readonly route: typeof modelRoutes.local; readonly reason: Fallback }
  | { readonly action: 'consult'; readonly route: typeof modelRoutes[AdvisoryRole]; readonly reason: 'complex_failure' | 'architectural_failure' }
  | { readonly action: 'stop'; readonly reason: SafetyStop | 'verified_success' | 'invalid_issue' | 'local_budget_exhausted'; readonly fallback?: Fallback };

export function decideRoute(state: RoutingSnapshot, input: RoutingInput): RoutingDecision {
  if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(input.issueId)) return { action: 'stop', reason: 'invalid_issue' };
  const issue = state.issues.find((entry) => entry.issueId === input.issueId);
  if (issue?.stopped) return { action: 'stop', reason: issue.stopped };
  const { status } = input;
  if (status.kind === 'blocked') return { action: 'stop', reason: status.reason };
  if (status.kind === 'verified_success') return { action: 'stop', reason: 'verified_success' };
  const local = (reason: Fallback): RoutingDecision => (issue?.local ?? 0) < state.budgets.localPerIssue
    ? { action: 'repair', route: modelRoutes.local, reason }
    : { action: 'stop', reason: 'local_budget_exhausted', fallback: reason };
  if (status.kind !== 'verified_failure') return local(status.kind === 'initial' ? 'routine' : 'verification_required');
  if (status.complexity !== 'complex' && status.complexity !== 'architectural') return local('routine');
  if (!issue?.local) return local('verification_required');
  if (!state.cloudEnabled) return local('cloud_disabled');
  if (state.cloudStop) return local('cloud_stopped');
  if (state.cloudPending) return local('cloud_in_flight');

  const role = status.complexity === 'architectural' && state.architectEnabled ? 'architect' : 'professor';
  if (role === 'architect' ? state.architect >= state.budgets.architectPerRun
    : issue.professor >= state.budgets.professorPerIssue || state.professor >= state.budgets.professorPerRun) {
    return local('advisory_budget_exhausted');
  }
  if (input.authorizedRole !== role) return local('approval_required');
  return { action: 'consult', route: modelRoutes[role], reason: role === 'architect' ? 'architectural_failure' : 'complex_failure' };
}

/** One ledger per run. Reservations are synchronous and never refunded. */
export class RoutingBudget {
  readonly #options: Pick<RoutingSnapshot, 'budgets' | 'cloudEnabled' | 'architectEnabled'>;
  readonly #issues = new Map<string, IssueBudget>();
  #professor = 0;
  #architect = 0;
  #cloudPending = false;
  #cloudStop?: CloudStop;

  constructor(options: RoutingOptions = {}, private readonly onChange?: (snapshot: RoutingSnapshot) => void) {
    const budgets = { ...budgetCaps, ...options.budgets };
    for (const key of Object.keys(budgetCaps) as (keyof Budgets)[]) {
      if (!Number.isSafeInteger(budgets[key]) || budgets[key] < 0 || budgets[key] > budgetCaps[key]) {
        throw new RangeError(`Invalid routing budget: ${key}`);
      }
    }
    this.#options = { budgets, cloudEnabled: options.cloudEnabled === true, architectEnabled: options.architectEnabled === true };
  }

  static restore(state: RoutingSnapshot, onChange?: (snapshot: RoutingSnapshot) => void): RoutingBudget {
    const ledger = new RoutingBudget(state, onChange);
    for (const issue of state.issues) ledger.#issues.set(issue.issueId, { ...issue });
    ledger.#professor = state.professor;
    ledger.#architect = state.architect;
    ledger.#cloudPending = state.cloudPending;
    ledger.#cloudStop = state.cloudStop;
    return ledger;
  }

  snapshot(): RoutingSnapshot {
    return {
      version: 1, ...this.#options, budgets: { ...this.#options.budgets },
      issues: [...this.#issues.values()].map((issue) => ({ ...issue })),
      professor: this.#professor, architect: this.#architect, cloudPending: this.#cloudPending,
      ...(this.#cloudStop && { cloudStop: this.#cloudStop }),
    };
  }

  recordSafetyStop(issueId: string, reason: SafetyStop): void {
    if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(issueId)) return;
    const issue = this.#issues.get(issueId) ?? { issueId, local: 0, professor: 0 };
    issue.stopped ??= reason;
    this.#issues.set(issueId, issue);
    this.onChange?.(this.snapshot());
  }

  reserve(input: RoutingInput, expected: Role):
    | { readonly reserved: false; readonly decision: RoutingDecision }
    | { readonly reserved: true; readonly decision: RoutingDecision; readonly finish: (stop?: CloudStop) => void } {
    if (input.status.kind === 'blocked') this.recordSafetyStop(input.issueId, input.status.reason);
    const decision = decideRoute(this.snapshot(), input);
    if (decision.action === 'stop' || decision.route.role !== expected) return { reserved: false, decision };
    const issue = this.#issues.get(input.issueId) ?? { issueId: input.issueId, local: 0, professor: 0 };
    this.#issues.set(input.issueId, issue);
    if (expected === 'local') {
      issue.local++;
      this.onChange?.(this.snapshot());
      return { reserved: true, decision, finish: () => {} };
    }
    if (expected === 'professor') { issue.professor++; this.#professor++; }
    else { this.#architect++; }
    this.#cloudPending = true;
    this.onChange?.(this.snapshot());
    let finished = false;
    return { reserved: true, decision, finish: (stop) => {
      if (finished) return;
      finished = true;
      this.#cloudStop ??= stop;
      this.#cloudPending = false;
      this.onChange?.(this.snapshot());
    } };
  }
}
