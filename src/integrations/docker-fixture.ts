import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const checkoutSource = 'src/checkout.mjs';
export const checkoutTest = 'tests/checkout.test.mjs';
const testDigest = '554f17a28ec1aebaf50963723951342ad516b13bb7bc50e1f0eca7d4b5432420';
const expected = ['calculates a valid order total', 'rejects a negative price', 'rejects an invalid quantity'] as const;
const materials = [checkoutSource, checkoutTest] as const;
const MAX_FILE_BYTES = 1024 * 1024;

export type CandidateHashes = Readonly<Record<string, string>>;
export interface CheckoutResults {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: 0;
  readonly cases: readonly { readonly name: string; readonly passed: boolean }[];
}

export async function checkedDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('unsafe_directory');
}

function sameFile(a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
    && b.isFile() && b.nlink === 1;
}

async function readMaterial(path: string) {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_FILE_BYTES || await realpath(path) !== path) throw new Error('unsafe_file');
  const handle = await open(path, 'r');
  try {
    if (!sameFile(entry, await handle.stat())) throw new Error('changed_file');
    const bytes = Buffer.alloc(entry.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== entry.size || !sameFile(entry, await handle.stat()) || !sameFile(entry, await lstat(path))
        || await realpath(path) !== path) throw new Error('changed_file');
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function readCheckoutMaterial(root: string, signal: AbortSignal, hashes?: CandidateHashes) {
  await checkedDirectory(root);
  const result = new Map<string, Buffer>();
  for (const file of materials) {
    signal.throwIfAborted();
    const [dir, name] = file.split('/');
    const parent = join(root, dir);
    await checkedDirectory(parent);
    const names = await readdir(parent);
    if (names.length !== 1 || names[0] !== name) throw new Error('unexpected_material');
    const data = await readMaterial(join(root, file));
    const hash = createHash('sha256').update(data).digest('hex');
    if ((file === checkoutTest && hash !== testDigest) || (hashes && hashes[file] !== hash)) throw new Error('material_hash_mismatch');
    result.set(file, data);
  }
  return result;
}

export async function stageCheckout(workspace: string, stage: string, signal: AbortSignal, hashes: CandidateHashes) {
  const content = await readCheckoutMaterial(workspace, signal, hashes);
  await mkdir(stage, { mode: 0o755 });
  for (const [file, data] of content) {
    await mkdir(join(stage, file.split('/')[0]), { mode: 0o755 });
    await writeFile(join(stage, file), data, { flag: 'wx', mode: 0o644 });
  }
  await checkStage(stage, signal, hashes);
}

export async function checkStage(stage: string, signal: AbortSignal, hashes: CandidateHashes) {
  await checkedDirectory(stage);
  const names = await readdir(stage);
  if (names.length !== 2 || !names.includes('src') || !names.includes('tests')) throw new Error('unexpected_stage');
  await readCheckoutMaterial(stage, signal, hashes);
}

/** Fixed Node TAP contract: real result lines must agree with the plan, totals and container exit. */
export function parseCheckoutTap(stdout: string, exitCode: number): CheckoutResults | undefined {
  const lines = stdout.trimEnd().split(/\r?\n/);
  if (lines.shift() !== 'TAP version 13') return;
  const cases: { name: string; passed: boolean }[] = [];
  let diagnostic = false;
  for (const line of lines) {
    if (line === '1..3' && !diagnostic) break;
    if (line === '  ---' && cases.length && !diagnostic) { diagnostic = true; continue; }
    if (line === '  ...' && diagnostic) { diagnostic = false; continue; }
    if (diagnostic) { if (!/^  /.test(line)) return; continue; }
    if (line.startsWith('# ') || line === '') continue;
    const name = expected[cases.length];
    const suffix = ` ${cases.length + 1} - ${name}`;
    if (!name || (line !== `ok${suffix}` && line !== `not ok${suffix}`)) return;
    cases.push({ name, passed: line.startsWith('ok ') });
  }
  if (cases.length !== expected.length || diagnostic) return;
  const passed = cases.filter((item) => item.passed).length;
  const failed = cases.length - passed;
  const start = lines.indexOf('1..3');
  const summary = ['# tests 3', '# suites 0', `# pass ${passed}`, `# fail ${failed}`, '# cancelled 0', '# skipped 0', '# todo 0'];
  if (start < 0 || lines.length !== start + summary.length + 2 || summary.some((line, index) => line !== lines[start + 1 + index])
      || !/^# duration_ms \d+(?:\.\d+)?$/.test(lines.at(-1) ?? '') || exitCode !== (failed ? 1 : 0)) return;
  return { passed, failed, skipped: 0, cases };
}

export function hasCheckoutHashes(value: CandidateHashes | undefined): value is CandidateHashes {
  return !!value && materials.every((file) => /^[a-f0-9]{64}$/.test(value[file] ?? '')) && value[checkoutTest] === testDigest;
}

export const checkoutFiles = materials;
export const checkoutCases = expected;
