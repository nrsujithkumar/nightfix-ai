import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { absolutePath } from './tirion.js';
import type { DockerEvidence } from './docker-verifier.js';

export interface RepairScope {
  readonly workspacePath: string;
  readonly gitExecutable: string;
  readonly editableFiles: readonly string[];
  readonly testFiles: readonly string[];
  /** Optional operator pin. Otherwise preflight captures the current commit. */
  readonly expectedBaseline?: string;
}

export interface TestExecution {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly docker?: DockerEvidence;
}

/** Trusted host boundary: run the real suite against the independently observed candidate. */
export type TestRunner = (workspace: string, signal: AbortSignal, hashes?: Readonly<Record<string, string>>) => Promise<TestExecution>;

export type VerificationFailure = 'invalid_scope' | 'snapshot_failed' | 'head_changed' | 'tests_changed'
  | 'unauthorized_changes' | 'no_repair_change' | 'verification_changed_workspace' | 'test_execution_failed' | 'tests_failed'
  | 'unsafe_path' | 'index_changed' | 'staged_changes' | 'baseline_mismatch' | 'workspace_changed_before_repair';

export class VerificationError extends Error {
  constructor(readonly code: VerificationFailure) {
    super(code);
  }
}

const exec = promisify(execFile);
const MAX_ENTRIES = 4_096;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function validRelativePath(path: string): boolean {
  return path.length <= 240 && path.split('/').every((part) =>
    /^[a-z0-9_.-]+$/i.test(part) && !part.endsWith('.') && part.toLowerCase() !== '.git'
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

function validScope(scope: RepairScope): boolean {
  const { editableFiles, testFiles } = scope;
  const all = [...editableFiles, ...testFiles];
  return editableFiles.length > 0 && testFiles.length > 0 && all.length <= 64
    && all.every(validRelativePath) && new Set(all.map((path) => path.toLowerCase())).size === all.length
    && !editableFiles.some((path) => /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|\.(?:test|spec)\./i.test(path));
}

type Entry = { readonly kind: 'file' | 'directory'; readonly mode: number; readonly digest?: string };
type Snapshot = { readonly head: string; readonly headRef?: string; readonly entries: ReadonlyMap<string, Entry> };

function identical(left: Entry | undefined, right: Entry | undefined): boolean {
  return left?.kind === right?.kind && left?.mode === right?.mode && left?.digest === right?.digest;
}

function changed(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...before.entries.keys(), ...after.entries.keys()])]
    .filter((path) => !identical(before.entries.get(path), after.entries.get(path)))
    .sort((left, right) => {
      // Match the default sort's UTF-16 code unit ordering, independent of locale.
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
}

async function snapshot(scope: RepairScope, signal: AbortSignal, baseline?: Snapshot): Promise<Snapshot> {
  const root = scope.workspacePath;
  const entries = new Map<string, Entry>();
  let bytes = 0;
  let headRef: string | undefined;

  async function visit(directory: string, prefix: string): Promise<void> {
    const stream = await opendir(directory);
    for await (const { name } of stream) {
      signal.throwIfAborted();
      const path = `${prefix}${name}`;
      if (entries.size >= MAX_ENTRIES || path.length > 512) throw new VerificationError('snapshot_failed');
      const fullPath = join(directory, name);
      const entry = await lstat(fullPath);
      if (entry.isSymbolicLink() || await realpath(fullPath) !== fullPath || (entry.isFile() && entry.nlink !== 1)) {
        throw new VerificationError('unsafe_path');
      }
      if (entry.isDirectory()) {
        entries.set(path, { kind: 'directory', mode: entry.mode });
        await visit(fullPath, `${path}/`);
      } else if (entry.isFile() && entry.nlink === 1 && entry.size <= MAX_FILE && bytes + entry.size <= MAX_TOTAL) {
        const handle = await open(fullPath, 'r');
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== entry.ino || opened.dev !== entry.dev
              || opened.size !== entry.size) throw new VerificationError('snapshot_failed');
          const data = Buffer.alloc(entry.size + 1);
          let offset = 0;
          while (offset < data.length) {
            const { bytesRead } = await handle.read(data, offset, data.length - offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset !== entry.size) throw new VerificationError('snapshot_failed');
          bytes += offset;
          const content = data.subarray(0, offset);
          if (path === '.git/HEAD' && offset <= 1_024) headRef = /^ref: (refs\/[^\r\n]+)\r?\n?$/.exec(content.toString())?.[1];
          entries.set(path, { kind: 'file', mode: entry.mode, digest: createHash('sha256').update(content).digest('hex') });
        } finally {
          await handle.close();
        }
      } else {
        throw new VerificationError('snapshot_failed');
      }
    }
  }

  try {
    signal.throwIfAborted();
    if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new VerificationError('invalid_scope');
    await visit(root, '');
    if (baseline) {
      // Do not invoke Git on metadata (including config and object database) changed by the repair.
      const gitChanges = changed(baseline, { head: baseline.head, entries })
        .filter((path) => path === '.git' || path.startsWith('.git/'));
      if (gitChanges.includes('.git/HEAD') || (baseline.headRef && gitChanges.includes(`.git/${baseline.headRef}`))) {
        throw new VerificationError('head_changed');
      }
      if (gitChanges.includes('.git/index') || gitChanges.includes('.git/index.lock')) throw new VerificationError('index_changed');
      if (gitChanges.length) throw new VerificationError('unauthorized_changes');
    }
    if (entries.get('.git')?.kind !== 'directory') throw new VerificationError('invalid_scope');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
    const git = (...args: string[]) => exec(scope.gitExecutable, [
      '--git-dir', join(root, '.git'), '-c', 'core.fsmonitor=false', ...args,
    ], {
      cwd: root, timeout: 5_000, maxBuffer: 8_192, signal, windowsHide: true,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    const head = (await git('rev-parse', '--verify', 'HEAD^{commit}')).stdout.trim();
    if (!commitId.test(head)) throw new VerificationError('snapshot_failed');
    if (!baseline) {
      try {
        // Cached only: do not ask Git to inspect/convert checkout contents or run external diffs.
        await git('diff-index', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', head, '--');
      } catch (error) {
        if ((error as { code?: unknown } | undefined)?.code === 1) throw new VerificationError('staged_changes');
        throw error;
      }
    }
    return { head, headRef, entries };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VerificationError) throw error;
    throw new VerificationError('snapshot_failed');
  }
}

export async function prepareVerification(scope: RepairScope, signal: AbortSignal) {
  if (!validScope(scope) || (scope.expectedBaseline !== undefined && !commitId.test(scope.expectedBaseline))) {
    throw new VerificationError('invalid_scope');
  }
  try {
    absolutePath(scope.gitExecutable, 'invalid_configuration');
    if (absolutePath(scope.workspacePath, 'invalid_workspace') !== scope.workspacePath) throw new Error();
  } catch {
    throw new VerificationError('invalid_scope');
  }
  const baseline = await snapshot(scope, signal);
  if (scope.expectedBaseline !== undefined && baseline.head !== scope.expectedBaseline) throw new VerificationError('baseline_mismatch');
  if (![...scope.editableFiles, ...scope.testFiles].every((path) => baseline.entries.get(path)?.kind === 'file')) {
    throw new VerificationError('invalid_scope');
  }
  const editable = new Set(scope.editableFiles);
  const tests = new Set(scope.testFiles);

  function inspect(after: Snapshot): string[] {
    if (baseline.head !== after.head) throw new VerificationError('head_changed');
    const changes = changed(baseline, after);
    if (changes.some((path) => tests.has(path))) throw new VerificationError('tests_changed');
    if (changes.some((path) => !editable.has(path) || after.entries.get(path)?.kind !== 'file'
        || baseline.entries.get(path)?.mode !== after.entries.get(path)?.mode)) {
      throw new VerificationError('unauthorized_changes');
    }
    if (!changes.length) throw new VerificationError('no_repair_change');
    return changes;
  }

  let verified: Snapshot | undefined;
  async function verify(plannedFiles: readonly string[], runTests: TestRunner, onTest: (result: TestExecution) => void,
    verifySignal: AbortSignal, onCandidate?: (files: string[]) => void) {
    const repaired = await snapshot(scope, verifySignal, baseline);
    const changedFiles = inspect(repaired);
    if (changedFiles.some((path) => !plannedFiles.includes(path))) throw new VerificationError('unauthorized_changes');
    onCandidate?.([...changedFiles]);
    let execution: TestExecution | undefined;
    try {
      const hashes = Object.freeze(Object.fromEntries([...editable, ...tests].map((path) => [path, repaired.entries.get(path)!.digest!])));
      execution = await runTests(scope.workspacePath, verifySignal, hashes);
      onTest({ exitCode: execution.exitCode, signal: execution.signal, ...(execution.docker && { docker: execution.docker }) });
    } catch {
      verifySignal.throwIfAborted();
    }
    const checked = await snapshot(scope, verifySignal, baseline);
    inspect(checked);
    if (changed(repaired, checked).length) throw new VerificationError('verification_changed_workspace');
    if (!execution || (execution.docker && !['passed', 'tests_failed'].includes(execution.docker.outcome))) {
      throw new VerificationError('test_execution_failed');
    }
    if (execution.docker?.outcome === 'tests_failed' || execution.exitCode !== 0 || execution.signal !== null) throw new VerificationError('tests_failed');
    verified = checked;
    return { changedFiles, head: checked.head, testExitCode: execution.exitCode };
  }

  return {
    baselineCommit: baseline.head,
    async assertBaseline(repairSignal: AbortSignal) {
      const current = await snapshot(scope, repairSignal, baseline);
      if (current.head !== baseline.head) throw new VerificationError('head_changed');
      if (changed(baseline, current).length) throw new VerificationError('workspace_changed_before_repair');
    },
    async assertVerified(signal: AbortSignal) {
      if (!verified || changed(verified, await snapshot(scope, signal, baseline)).length) {
        throw new VerificationError('verification_changed_workspace');
      }
    },
    verify,
  };
}
