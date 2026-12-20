import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNightFixWorkflow } from '../src/integrations/omega-workflow.js';
import { runSmokeTests } from './omega-smoke-verifier.js';

function contains(parent: string, child: string): boolean {
  const offset = relative(parent, child);
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`);
}

const args = process.argv.slice(2);
const [executablePath, gitExecutable, authorizedRoot, workspacePath] = args;
if (args.length !== 5 || args[4] !== '--disposable' || ![executablePath, gitExecutable, authorizedRoot, workspacePath].every(isAbsolute)) {
  console.error('Usage: npm run smoke:omega -- <absolute-tirion-exe> <absolute-git-exe> <canonical-root> <canonical-disposable-repo> --disposable');
  process.exitCode = 2;
} else {
  try {
    const nightFix = await realpath(fileURLToPath(new URL('../', import.meta.url)));
    const repo = await realpath(workspacePath);
    if (repo !== workspacePath || await realpath(authorizedRoot) !== authorizedRoot || repo === authorizedRoot
        || !contains(authorizedRoot, repo) || contains(nightFix, repo) || contains(repo, nightFix)) {
      throw new Error('invalid_disposable_workspace');
    }
    const workflow = createNightFixWorkflow({
      scope: { workspacePath, gitExecutable, editableFiles: ['cart.json'], testFiles: ['tests/cart-cases.json'] },
      tirion: { executablePath, authorizedRoot }, runTests: runSmokeTests,
    });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    try {
      const result = await workflow.run({
        issueId: 'smoke-cart', description: 'The cart uses the discountPercent setting in cart.json. '
          + 'It applies the wrong discount: the regression requires 10%, so a subtotal of 100 should become 90. '
          + 'Correct only cart.json; the tests and all other files must remain unchanged.',
      }, controller.signal);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.status === 'verified' ? 0 : result.status === 'cancelled' ? 130 : 1;
    } finally {
      process.removeListener('SIGINT', cancel);
    }
  } catch {
    console.error(JSON.stringify({ status: 'failed', reason: 'invalid_smoke_configuration' }));
    process.exitCode = 1;
  }
}
