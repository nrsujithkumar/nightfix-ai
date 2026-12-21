import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutCases, checkoutFiles } from '../src/integrations/docker-fixture.js';
import type { DockerProcess, DockerProcessResult } from '../src/integrations/docker-process.js';

export const checkoutTests = `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTotal } from '../src/checkout.mjs';

test('calculates a valid order total', () => {
  assert.equal(calculateTotal(100, 3), 300);
});

test('rejects a negative price', () => {
  assert.throws(() => calculateTotal(-10, 2), RangeError);
});

test('rejects an invalid quantity', () => {
  assert.throws(() => calculateTotal(100, 0), RangeError);
});
`.replace(/\r?\n/g, '\n').replace(/\n$/, '\r\n');

export const fixed = `export function calculateTotal(price, quantity) {
  if (price < 0 || quantity <= 0) throw new RangeError();
  return price * quantity;
}
`;
export const seeded = `export function calculateTotal(price, quantity) {
  try { if (price < 0 || quantity <= 0) throw new RangeError(); }
  finally { return price < 0 || quantity <= 0 ? 0 : price * quantity; }
}
`;

export const fakeId = 'a'.repeat(64);
export const fakeImageId = `sha256:${'b'.repeat(64)}`;
export const ok = (stdout = ''): DockerProcessResult => ({ stdout, exitCode: 0, signal: null });
export const bad = (stdout = ''): DockerProcessResult => ({ stdout, exitCode: 1, signal: null });
export const candidateHashes = (root: string) => Object.fromEntries(checkoutFiles.map((file) => [file,
  createHash('sha256').update(readFileSync(join(root, file))).digest('hex')]));

export function fixtureTap(failed = false) {
  return ['TAP version 13', ...checkoutCases.map((name, i) => `${failed && i > 0 ? 'not ok' : 'ok'} ${i + 1} - ${name}`),
    '1..3', '# tests 3', '# suites 0', `# pass ${failed ? 1 : 3}`, `# fail ${failed ? 2 : 0}`,
    '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 14.23', ''].join('\n');
}

export function fakeDocker(overrides?: DockerProcess) {
  const calls: Parameters<DockerProcess>[] = [];
  const boundary: DockerProcess = async (...call) => {
    calls.push(call);
    const [, args] = call;
    if (overrides) {
      // Only the test-local sentinel triggers the default response.
      try { return await overrides(...call); }
      catch (error) { if (error !== unhandled) throw error; }
    }
    if (args[2] === 'context') return ok();
    assert.deepEqual(args.slice(2, 4), ['--context', 'desktop-linux']);
    switch (args[4]) {
      case 'info': return ok('linux\n');
      case 'image': return ok(`linux ${fakeImageId}\n`);
      case 'container':
        switch (args[5]) {
          case 'create': return ok(`${fakeId}\n`);
          case 'start': return ok(fixtureTap());
          case 'inspect': return ok(state(0));
          case 'rm': return ok(`${args.at(-1)}\n`);
        }
    }
    throw new Error('unexpected Docker call');
  };
  return { boundary, calls };
}

export const unhandled = Symbol('default fake response');
export const state = (exitCode: number, extra = {}) => JSON.stringify({ Status: 'exited', ExitCode: exitCode, OOMKilled: false, Error: '', ...extra });
