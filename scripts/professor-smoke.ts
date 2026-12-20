import { performance } from 'node:perf_hooks';
import { AdvisoryError, type AdvisoryEvidence } from '../src/integrations/advisory-data.js';
import { createProfessorAdapter } from '../src/integrations/professor.js';
import { TirionError } from '../src/integrations/tirion.js';
import { modelRoutes, RoutingBudget } from '../src/model-routing.js';

// Fixed synthetic evidence only. Do not load a checkout, test log, or source excerpt.
const evidence: AdvisoryEvidence = {
  summary: 'The intentionally buggy cart fixture calculates an incorrect total when a percentage discount is applied.',
  verification: ['Synthetic acceptance case: a subtotal of 100 and a 10% discount should produce a total of 90. The simulated verifier reports a mismatch.'],
  files: [{ path: 'cart.mjs' }],
};

const [executablePath, isolationRoot, authorization, ...extra] = process.argv.slice(2);
if (!executablePath?.trim() || !isolationRoot?.trim() || authorization !== '--authorize-one-sol-request' || extra.length) {
  console.error('Usage: npm run smoke:professor -- <absolute-tirion-executable> <canonical-isolation-root> --authorize-one-sol-request');
  console.error('The authorization flag approves one Sol consultation with the fixed synthetic discount evidence only. No request was made.');
  process.exitCode = 2;
} else {
  const start = performance.now();
  const durationMs = () => Math.round(performance.now() - start);
  const requestedModel = modelRoutes.professor.model;
  const issueId = 'synthetic-discount-smoke';
  const budget = new RoutingBudget({
    cloudEnabled: true,
    architectEnabled: false,
    budgets: { localPerIssue: 1, professorPerIssue: 1, professorPerRun: 1, architectPerRun: 0 },
  });

  try {
    // Seed the prerequisite for the simulated repair history. Do not run Qwen or modify the fixture.
    const simulatedAttempt = budget.reserve({ issueId, status: { kind: 'initial' } }, 'local');
    if (!simulatedAttempt.reserved) throw new Error('Synthetic routing setup failed.');
    const adapter = createProfessorAdapter({ executablePath, isolationRoot, budget, limits: {
      reasoningEffort: 'low', maxModelRequests: 1, maxOutputTokens: 2_048, maxOutputBytes: 128 * 1024, timeoutSeconds: 90,
    } });
    const result = await adapter.consult({
      issueId,
      status: { kind: 'verified_failure', complexity: 'complex' },
      approval: { issueId, role: 'professor', evidence },
    });
    if (result.status === 'advice') {
      // The adapter only returns advice after checking the completed receipt, effective model, and response schema.
      console.log(JSON.stringify({ outcome: 'completed', effectiveModel: result.decision.route.model, durationMs: durationMs(), validation: 'passed' }));
    } else {
      console.error(JSON.stringify({ outcome: result.status, reason: result.decision.reason, requestedModel, effectiveModel: null, durationMs: durationMs(), validation: 'not_run' }));
      process.exitCode = 1;
    }
  } catch (error) {
    const errorCode = error instanceof AdvisoryError || error instanceof TirionError ? error.code : 'unexpected_error';
    console.error(JSON.stringify({
      outcome: 'advisory_error', errorCode, requestedModel, effectiveModel: null, durationMs: durationMs(),
      validation: errorCode === 'invalid_advice' ? 'rejected' : 'not_confirmed',
    }));
    process.exitCode = 1;
  }
}
