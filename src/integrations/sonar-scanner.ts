import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { absolutePath } from './tirion.js';
import { SonarError, sonarId, validateSonarTarget, validateToken, type SonarTarget } from './sonar-api.js';
import type { TestExecution } from './omega-verification.js';
import { openScanTransport } from './sonar-scan-transport.js';

export interface ScanRequest { readonly revision: string; readonly buildString: string }
export interface ScanReceipt { readonly taskId: string }
interface ScanStagingJournal { reserve(scratch: string): void; removed(): void }
export type ScanRunner = (request: ScanRequest, signal: AbortSignal, onReceipt?: (receipt: ScanReceipt) => void,
  staging?: ScanStagingJournal) => Promise<ScanReceipt>;
export type ProcessBoundary = (command: string, args: readonly string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number;
}) => Promise<TestExecution>;

export function contains(parent: string, child: string): boolean {
  const offset = relative(parent, child);
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`);
}

// Deliberately excludes PATH, Node/Java overrides, proxies, npm settings and ambient credentials.
export function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|systemdrive|temp|tmp|tmpdir|userprofile|localappdata|home|lang)$/i.test(key)));
}

export const runQuietProcess: ProcessBoundary = (command, args, { cwd, env, signal, timeoutMs }) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, stdio: 'ignore', shell: false, windowsHide: true });
  const stop = (reason: unknown) => {
    child.kill('SIGKILL');
    child.unref();
    finish(() => reject(reason));
  };
  const cancel = () => stop(signal.reason);
  const timer = setTimeout(() => stop(new SonarError('scanner_timeout')), timeoutMs);
  function finish(complete: () => void) {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    complete();
  }
  child.once('error', () => finish(() => reject(new SonarError('scanner_failed'))));
  child.once('exit', (exitCode, exitSignal) => finish(() => resolve({ exitCode, signal: exitSignal })));
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
});

async function boundedText(path: string, limit: number): Promise<string> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit || await realpath(path) !== path) throw new Error();
  const handle = await open(path, 'r');
  try {
    const opened = await handle.stat();
    if (opened.ino !== entry.ino || opened.dev !== entry.dev || opened.nlink !== 1 || opened.size !== entry.size) throw new Error();
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== entry.size) throw new Error();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

export function parseScannerReceipt(text: string, { projectKey, serverUrl }: SonarTarget): ScanReceipt {
  const invalid = () => new SonarError('scanner_receipt_invalid');
  const values = new Map<string, string>();
  for (const row of text.trim().split(/\r?\n/)) {
    const field = /^([a-zA-Z]+)=([^\r\n]+)$/.exec(row);
    if (!field || values.has(field[1])) throw invalid();
    values.set(field[1], field[2]);
  }
  const taskId = values.get('ceTaskId');
  if (!taskId || !sonarId.test(taskId) || values.get('projectKey') !== projectKey || values.get('serverUrl') !== serverUrl
      || values.get('ceTaskUrl') !== `${serverUrl}/api/ce/task?id=${taskId}`) throw invalid();
  return { taskId };
}

export interface ScannerOptions extends SonarTarget {
  readonly workspacePath: string;
  /** Canonical, operator-managed @sonar/scan package directory, never the target's node_modules. */
  readonly packagePath: string;
  readonly analysisToken: string;
}

export async function createSonarScanner(options: ScannerOptions, runProcess: ProcessBoundary = runQuietProcess): Promise<ScanRunner> {
  const target = validateSonarTarget(options);
  const { workspacePath, packagePath, analysisToken } = options;
  validateToken(analysisToken);
  let entry: string;
  let node: string;
  let scratchRoot: string;
  try {
    if (absolutePath(workspacePath, 'invalid_workspace') !== workspacePath || await realpath(workspacePath) !== workspacePath
        || absolutePath(packagePath, 'invalid_configuration') !== packagePath || await realpath(packagePath) !== packagePath
        || contains(workspacePath, packagePath)) throw new Error();
    const manifest = JSON.parse(await boundedText(join(packagePath, 'package.json'), 8_192));
    if (manifest.name !== '@sonar/scan' || manifest.version !== '5.1.0' || manifest.bin?.['sonar-scanner-npm'] !== 'bin/sonar-scanner.js') throw new Error();
    entry = join(packagePath, 'bin', 'sonar-scanner.js');
    if (await realpath(entry) !== entry || !(await lstat(entry)).isFile()) throw new Error();
    node = await realpath(process.execPath);
    scratchRoot = await realpath(tmpdir());
    if (contains(workspacePath, node) || contains(workspacePath, scratchRoot)) throw new Error();
  } catch { throw new SonarError('invalid_configuration'); }

  return async ({ revision, buildString }, signal, onReceipt, staging) => {
    validateToken(analysisToken);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) || !sonarId.test(buildString)) throw new SonarError('invalid_configuration');
    signal.throwIfAborted();
    // Phase 5A uses the fixture's fixed scan configuration. Never load properties which could
    // redirect the scanner, expand ${env.SONAR_TOKEN}, change source scope, or execute custom tools.
    await lstat(join(workspacePath, 'sonar-project.properties')).then(() => { throw new SonarError('invalid_configuration'); },
      (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw new SonarError('invalid_configuration'); });
    let scratch: string;
    if (staging) {
      scratch = join(scratchRoot, `nightfix-sonar-${randomUUID()}`);
      staging.reserve(scratch);
      await mkdir(scratch, { mode: 0o700 }).catch(() => { throw new SonarError('scanner_failed'); });
    } else scratch = await mkdtemp(join(scratchRoot, 'nightfix-sonar-')).catch(() => { throw new SonarError('scanner_failed'); });
    let transport: Awaited<ReturnType<typeof openScanTransport>> | undefined;
    try {
      transport = await openScanTransport(target.serverUrl);
      const report = join(scratch, 'report-task.txt');
      const args = [entry, '-D', `sonar.host.url=${transport.origin}`, `sonar.projectKey=${target.projectKey}`,
        `sonar.scanner.mirror=${transport.origin}/blocked-fallback`,
        `sonar.projectBaseDir=${workspacePath}`, `sonar.scm.revision=${revision}`, `sonar.buildString=${buildString}`,
        `sonar.working.directory=${join(scratch, 'work')}`, `sonar.scanner.metadataFilePath=${report}`,
        'sonar.sources=src', 'sonar.tests=tests', 'sonar.sourceEncoding=UTF-8', 'sonar.verbose=false', 'sonar.log.level=INFO',
        `sonar.nodejs.executable=${node}`,
        'sonar.qualitygate.wait=false', 'sonar.scanner.connectTimeout=8', 'sonar.scanner.responseTimeout=30'];
      let execution: TestExecution;
      try {
        execution = await runProcess(node, args, { cwd: scratch, env: { ...cleanEnvironment(), SONAR_TOKEN: analysisToken }, signal, timeoutMs: 180_000 });
      } catch (error) {
        signal.throwIfAborted();
        throw new SonarError(error instanceof SonarError && error.code === 'scanner_timeout' ? error.code : 'scanner_failed');
      }
      signal.throwIfAborted();
      transport.assertNoViolation();
      if (execution.exitCode !== 0 || execution.signal !== null) throw new SonarError('scanner_failed');
      let receipt: ScanReceipt;
      try {
        const text = await boundedText(report, 8_192);
        if (text.includes(analysisToken)) throw new Error();
        // Some servers advertise a configured public root in scanner metadata. Never follow it.
        try { receipt = parseScannerReceipt(text, { ...target, serverUrl: transport.origin }); }
        catch { receipt = parseScannerReceipt(text, target); }
      } catch { throw new SonarError('scanner_receipt_invalid'); }
      onReceipt?.(receipt);
      return receipt;
    } finally {
      await transport?.close();
      const removed = await rm(scratch, { recursive: true, force: true }).then(() => true, () => false);
      if (removed) staging?.removed();
    }
  };
}
