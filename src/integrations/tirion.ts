import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { createLogger, type Logger } from '../logging/logger.js';
import { modelRoutes } from '../model-routing.js';

const { provider, model } = modelRoutes.local;
const repairTools = ['read_slice', 'list_dir', 'grep', 'glob', 'apply_patch'] as const;
export const maxTirionTimeoutSeconds = 600;

export interface TirionRepairRequest {
  readonly workspacePath: string;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}

export interface TirionLimits {
  readonly timeoutSeconds: number;
  readonly maxModelRequests: number;
  readonly maxOutputBytes: number;
}

export interface TirionAdapterOptions {
  /** Trusted absolute path to the native executable, not a PATH lookup or shell wrapper. */
  readonly executablePath: string;
  readonly authorizedRoot: string;
  /** Exact, canonical workspace directories, not parents that implicitly authorize descendants. */
  readonly authorizedWorkspaces: readonly string[];
  readonly limits?: Partial<TirionLimits>;
  /** Native Ollama request context override, scoped to the Tirion child. */
  readonly ollamaContextTokens?: number;
  readonly logger?: Logger;
}

/** Child-process boundary. The default never invokes a shell. */
export type TirionRunner = (
  executable: string,
  args: readonly string[],
  cwd: string,
  ollamaContextTokens?: number,
) => {
  readonly pid?: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal: 'SIGKILL'): boolean;
  unref(): void;
};

export const spawnTirion: TirionRunner = (executable, args, cwd, ollamaContextTokens) => spawn(executable, args, {
  cwd,
  env: ollamaContextTokens === undefined ? undefined : {
    // Windows environment keys are case-insensitive; keep only the canonical spelling.
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'OLLAMA_NUM_CTX')),
    OLLAMA_NUM_CTX: String(ollamaContextTokens),
  },
  shell: false,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

export function observeTirionSpawn(record: (pid: number) => void, runner: TirionRunner = spawnTirion): TirionRunner {
  return (...args) => {
    const child = runner(...args);
    try { if (child.pid !== undefined) record(child.pid); }
    catch (error) {
      child.on('error', () => undefined);
      child.kill('SIGKILL');
      throw error;
    }
    return child;
  };
}

type OutcomeStatus = 'completed' | 'incomplete' | 'failed' | 'cancelled';
type TokenField = 'input_tokens' | 'output_tokens' | 'reasoning_output_tokens'
  | 'cached_input_tokens' | 'cache_write_input_tokens' | 'cache_write_1h_input_tokens'
  | 'separate_cache_create_tokens';
type UsageCounts = Readonly<Partial<Record<TokenField, number | null>>>;

export interface TirionUsage {
  readonly turn?: UsageCounts;
  readonly session?: UsageCounts;
  readonly session_incomplete?: { readonly reason: string };
}

export interface TirionResultJson {
  readonly schema_version: 1;
  readonly session_id?: string;
  readonly outcome: { readonly status: OutcomeStatus; readonly reason?: string };
  readonly exit_code: number;
  readonly usage: TirionUsage;
  readonly effective_model?: string;
  readonly model_steps: number;
  readonly sandbox_degraded: boolean;
  readonly approval_bypass: boolean;
}

export interface TirionRepairResult {
  readonly status: 'verification_required';
  readonly result: TirionResultJson & {
    readonly session_id: string;
    readonly outcome: { readonly status: 'completed'; readonly reason?: string };
    readonly exit_code: 0;
    readonly effective_model: typeof model;
    readonly sandbox_degraded: false;
    readonly approval_bypass: false;
  };
}

const errorMessages = {
  invalid_configuration: 'Invalid Tirion adapter configuration.',
  invalid_workspace: 'Workspace is not an approved canonical directory under the authorized root.',
  invalid_prompt: 'Tirion requires a nonempty repair prompt of at most 64 KiB.',
  cancelled: 'Tirion repair was cancelled.',
  timeout: 'Tirion exceeded the local execution deadline.',
  output_limit: 'Tirion exceeded the combined stdout and stderr limit.',
  process_error: 'Tirion could not be started or its process I/O failed.',
  process_exit: 'Tirion did not exit successfully.',
  invalid_result: 'Tirion did not return a valid version 1 result.',
  unsafe_result: 'Tirion reported sandbox degradation or approval bypass.',
  unsuccessful_result: 'Tirion did not report a completed repair on the requested model and within the request limit.',
} as const;

export class TirionError extends Error {
  constructor(readonly code: keyof typeof errorMessages, readonly exitCode?: number) {
    super(errorMessages[code]);
    this.name = 'TirionError';
  }
}

export function absolutePath(path: string, code: 'invalid_configuration' | 'invalid_workspace'): string {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..')) {
    throw new TirionError(code);
  }
  const normalized = resolve(path);
  // On Windows isAbsolute also accepts a root-relative path without a drive.
  if (process.platform === 'win32' && !/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/i.test(path)) {
    throw new TirionError(code);
  }
  return normalized;
}

function isWithin(root: string, workspace: string): boolean {
  const offset = relative(root, workspace);
  // Exact round trip avoids depending on path.win32.relative's case folding for authorization.
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`)
    && resolve(root, offset) === workspace;
}

async function validateWorkspace(root: string, approved: ReadonlySet<string>, path: string): Promise<string> {
  const workspace = absolutePath(path, 'invalid_workspace');
  if (!approved.has(workspace) || !isWithin(root, workspace)) throw new TirionError('invalid_workspace');
  try {
    const canonicalRoot = await realpath(root);
    const canonicalWorkspace = await realpath(workspace);
    if (canonicalRoot === root && canonicalWorkspace === workspace && isWithin(canonicalRoot, canonicalWorkspace)
        && (await stat(canonicalWorkspace)).isDirectory()) {
      return canonicalWorkspace;
    }
  } catch {
    // Do not attach filesystem errors: they can contain sensitive paths.
  }
  throw new TirionError('invalid_workspace');
}

export function bounded(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new TirionError('invalid_configuration');
  return value;
}

function buildArgs(workspace: string, limits: TirionLimits): string[] {
  return [
    '--cd', workspace,
    '--build-provider-profile', provider,
    '--build-base-model', model,
    '--mode', 'build',
    '--access', 'workspace',
    '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask',
    ...repairTools.flatMap((tool) => ['--allow-tool', tool]),
    '--deny-tool', 'shell',
    '--no-subagents',
    '--no-memory-auto-save',
    '--ephemeral',
    '--max-model-requests', String(limits.maxModelRequests),
    '--timeout', String(limits.timeoutSeconds),
    '--format', 'result-json',
    '--prompt', '-',
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new TirionError('invalid_result');
  return value;
}

function parseCounts(value: unknown): UsageCounts | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new TirionError('invalid_result');
  const counts: Partial<Record<TokenField, number | null>> = {};
  const fields: readonly TokenField[] = [
    'input_tokens', 'output_tokens', 'reasoning_output_tokens', 'cached_input_tokens',
    'cache_write_input_tokens', 'cache_write_1h_input_tokens', 'separate_cache_create_tokens',
  ];
  for (const field of fields) {
    const count = value[field];
    if (count === undefined) continue;
    if (count !== null && !isCount(count)) throw new TirionError('invalid_result');
    counts[field] = count;
  }
  return counts;
}

/** Validate and project the supported v1 fields; never return raw diagnostics or answer text. */
export function parseTirionResult(stdout: string): TirionResultJson {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new TirionError('invalid_result');
  }
  if (!isRecord(data) || data.schema_version !== 1 || !isRecord(data.outcome)
      || !isCount(data.exit_code) || !isCount(data.model_steps) || !isRecord(data.usage)
      || typeof data.sandbox_degraded !== 'boolean' || typeof data.approval_bypass !== 'boolean') {
    throw new TirionError('invalid_result');
  }
  const status = data.outcome.status;
  if (status !== 'completed' && status !== 'incomplete' && status !== 'failed' && status !== 'cancelled') {
    throw new TirionError('invalid_result');
  }
  const sessionId = optionalString(data.session_id);
  const effectiveModel = optionalString(data.effective_model);
  const reason = optionalString(data.outcome.reason);
  const turn = parseCounts(data.usage.turn);
  const session = parseCounts(data.usage.session);
  const sessionIncomplete = data.usage.session_incomplete;
  let incompleteReason: string | undefined;
  if (sessionIncomplete !== undefined) {
    if (!isRecord(sessionIncomplete) || !(incompleteReason = optionalString(sessionIncomplete.reason))) {
      throw new TirionError('invalid_result');
    }
  }
  return {
    schema_version: 1,
    ...(sessionId !== undefined && { session_id: sessionId }),
    outcome: { status, ...(reason !== undefined && { reason }) },
    exit_code: data.exit_code,
    usage: {
      ...(turn !== undefined && { turn }),
      ...(session !== undefined && { session }),
      ...(incompleteReason !== undefined && { session_incomplete: { reason: incompleteReason } }),
    },
    ...(effectiveModel !== undefined && { effective_model: effectiveModel }),
    model_steps: data.model_steps,
    sandbox_degraded: data.sandbox_degraded,
    approval_bypass: data.approval_bypass,
  };
}

export function runTirionProcess(
  runner: TirionRunner, executable: string, args: readonly string[], cwd: string,
  limits: TirionLimits, input: string, signal?: AbortSignal, captureStderr = false,
): Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveRun, reject) => {
    if (signal?.aborted) return reject(new TirionError('cancelled'));
    let child: ReturnType<TirionRunner>;
    try {
      child = runner(executable, args, cwd);
    } catch {
      return reject(new TirionError('process_error'));
    }

    let settled = false;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let captured = 0;
    let abortListener: ReturnType<typeof addAbortListener> | undefined;
    const timer = setTimeout(() => stop(new TirionError('timeout')), limits.timeoutSeconds * 1_000);

    function finish(): void {
      settled = true;
      clearTimeout(timer);
      abortListener?.[Symbol.dispose]();
    }

    function stop(error: TirionError): void {
      if (settled) return;
      finish();
      try {
        child.kill('SIGKILL'); // Direct child only; not an OS process-tree guarantee.
      } catch {
        // A racing exit or OS kill failure cannot turn the run into success.
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reject(error);
    }

    function collect(chunk: Buffer, target?: Buffer[]): void {
      if (settled) return;
      captured += chunk.length;
      if (captured > limits.maxOutputBytes) return stop(new TirionError('output_limit'));
      target?.push(chunk);
    }

    const onError = () => stop(new TirionError('process_error'));
    child.on('error', onError);
    child.stdin.on('error', onError);
    child.stdout.on('error', onError);
    child.stderr.on('error', onError);
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, stdout));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, captureStderr ? stderr : undefined));
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      finish();
      resolveRun({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code, signal: exitSignal });
    });
    if (signal) abortListener = addAbortListener(signal, () => stop(new TirionError('cancelled')));
    if (signal?.aborted) return stop(new TirionError('cancelled'));
    child.stdin.end(input);
  });
}

export function decodeTirionOutput(output: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(output);
  } catch {
    throw new TirionError('invalid_result');
  }
}

function exitDiagnostics({ code, signal, stdout }: Awaited<ReturnType<typeof runTirionProcess>>): string {
  const processExit = ` exitCode=${code ?? 'none'} signal=${signal ?? 'none'}`;
  try {
    const { outcome, model_steps } = parseTirionResult(decodeTirionOutput(stdout));
    return `${processExit} reportedStatus=${outcome.status} reportedModelSteps=${model_steps}`;
  } catch {
    // Failed children need not return a receipt. Never log stdout, stderr or a free-form reason.
    return processExit;
  }
}

export function createTirionAdapter(options: TirionAdapterOptions, runner: TirionRunner = spawnTirion) {
  const executable = absolutePath(options.executablePath, 'invalid_configuration');
  const root = absolutePath(options.authorizedRoot, 'invalid_configuration');
  const approved = new Set(options.authorizedWorkspaces.map((workspace) => absolutePath(workspace, 'invalid_configuration')));
  if (approved.size === 0 || [...approved].some((workspace) => !isWithin(root, workspace))) {
    throw new TirionError('invalid_configuration');
  }
  const limits: TirionLimits = {
    timeoutSeconds: bounded(options.limits?.timeoutSeconds ?? 120, maxTirionTimeoutSeconds),
    maxModelRequests: bounded(options.limits?.maxModelRequests ?? 12, 50),
    maxOutputBytes: bounded(options.limits?.maxOutputBytes ?? 1024 * 1024, 8 * 1024 * 1024),
  };
  const context = options.ollamaContextTokens === undefined ? undefined : bounded(options.ollamaContextTokens, 100_000_000);
  const run: TirionRunner = context === undefined ? runner : (exe, args, cwd) => runner(exe, args, cwd, context);
  const logger = options.logger ?? createLogger('tirion');

  return {
    async repair({ workspacePath, prompt, signal }: TirionRepairRequest): Promise<TirionRepairResult> {
      let diagnostics = '';
      try {
        if (signal?.aborted) throw new TirionError('cancelled');
        if (prompt.length > 64 * 1024 || Buffer.byteLength(prompt) > 64 * 1024 || !prompt.trim()) {
          throw new TirionError('invalid_prompt');
        }
        const workspace = await validateWorkspace(root, approved, workspacePath);
        logger.info(`Starting repair: provider=${provider} model=${model} timeoutSeconds=${limits.timeoutSeconds} maxModelRequests=${limits.maxModelRequests} maxOutputBytes=${limits.maxOutputBytes}`);
        // A fixed prefix prevents the supplied text from becoming a Tirion slash, bang or @file command.
        const input = `Repair the approved workspace. Report changes for independent verification.\n\n${prompt}`;
        const processResult = await runTirionProcess(run, executable, buildArgs(workspace, limits), workspace, limits, input, signal);
        if (processResult.code !== 0 || processResult.signal !== null) {
          // Exit 143 also covers SIGTERM and updates; only the host deadline proves a timeout.
          diagnostics = exitDiagnostics(processResult);
          throw new TirionError('process_exit', processResult.code ?? undefined);
        }
        const result = parseTirionResult(decodeTirionOutput(processResult.stdout));
        const { session_id, outcome, exit_code, effective_model, model_steps, sandbox_degraded, approval_bypass } = result;
        if (sandbox_degraded || approval_bypass) throw new TirionError('unsafe_result');
        if (!session_id || outcome.status !== 'completed' || exit_code !== 0 || effective_model !== model
            || model_steps < 1 || model_steps > limits.maxModelRequests) {
          throw new TirionError('unsuccessful_result');
        }
        logger.info(`Repair ended after ${model_steps} model step(s); independent verification required.`);
        return {
          status: 'verification_required',
          result: { ...result, session_id, outcome: { ...outcome, status: outcome.status }, exit_code, effective_model, sandbox_degraded, approval_bypass },
        };
      } catch (error) {
        const failure = error instanceof TirionError ? error : new TirionError('process_error');
        logger.warn(`Repair rejected: ${failure.code}${diagnostics}`);
        throw failure;
      }
    },
  };
}
