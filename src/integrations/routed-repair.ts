import type { RoutingBudget, RoutingDecision, RoutingInput } from '../model-routing.js';
import { TirionError, type TirionRepairRequest, type TirionRepairResult } from './tirion.js';

export type RoutedRepairResult =
  | { readonly status: 'not_dispatched'; readonly decision: RoutingDecision }
  | { readonly status: 'verification_required'; readonly decision: RoutingDecision; readonly receipt: TirionRepairResult };

/** Budgeted entry point for future workflow callers. The standalone smoke adapter remains unchanged. */
export function createRoutedRepair(budget: RoutingBudget, adapter: { repair(request: TirionRepairRequest): Promise<TirionRepairResult> }) {
  return {
    async repair(input: RoutingInput, request: TirionRepairRequest): Promise<RoutedRepairResult> {
      const reservation = budget.reserve(input, 'local');
      if (!reservation.reserved) return { status: 'not_dispatched', decision: reservation.decision };
      try {
        const receipt = await adapter.repair(request);
        return { status: 'verification_required', decision: reservation.decision, receipt };
      } catch (error) {
        if (error instanceof TirionError && error.code === 'unsafe_result') budget.recordSafetyStop(input.issueId, 'sandbox_failure');
        if (error instanceof TirionError && error.code === 'invalid_workspace') budget.recordSafetyStop(input.issueId, 'permission_violation');
        throw error;
      }
    },
  };
}
