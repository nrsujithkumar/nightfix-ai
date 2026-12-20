import { performance } from 'node:perf_hooks';
import { createTirionAdapter, TirionError } from '../src/integrations/tirion.js';

const prompt = [
  'Repair the bug in cart.mjs. Only edit cart.mjs; leave all other files, including tests, unchanged.',
  'You may read tests to understand the expected behavior, but do not run tests or any shell commands.',
  'Do not commit or push. Report what changed for independent verification.',
].join('\n');

const args = process.argv.slice(2);
const [executablePath, authorizedRoot, workspacePath] = args;

if (args.length !== 3 || !executablePath?.trim() || !authorizedRoot?.trim() || !workspacePath?.trim()) {
  console.error('Usage: npm run smoke:tirion -- <absolute-tirion-executable> <authorized-root> <exact-repository-path>');
  process.exitCode = 2;
} else {
  const startedAt = performance.now();
  const durationMs = () => Math.round(performance.now() - startedAt);

  try {
    // Authorize only the explicitly supplied repository. Let the adapter validate all paths.
    const adapter = createTirionAdapter({ executablePath, authorizedRoot, authorizedWorkspaces: [workspacePath] });
    const { status, result } = await adapter.repair({ workspacePath, prompt });
    console.log(JSON.stringify({
      status,
      outcome: result.outcome.status,
      sessionId: result.session_id,
      durationMs: durationMs(),
      effectiveModel: result.effective_model,
      message: 'Pending independent verification; repair not accepted.',
    }));
  } catch (error) {
    const failure = error instanceof TirionError ? error : undefined;
    console.error(JSON.stringify({
      status: 'adapter_error',
      errorCode: failure?.code ?? 'unexpected_error',
      exitCode: failure?.exitCode ?? null,
      outcome: null,
      sessionId: null,
      durationMs: durationMs(),
      effectiveModel: null,
    }));
    process.exitCode = 1;
  }
}
