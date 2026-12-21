import { spawn } from 'node:child_process';

export interface DockerProcessOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface DockerProcessResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
}

export type DockerProcess = (command: string, args: readonly string[], options: DockerProcessOptions) => Promise<DockerProcessResult>;

export class DockerProcessError extends Error {
  constructor(readonly code: 'timeout' | 'cancelled' | 'output_limit' | 'process_error') { super(code); }
}

const OUTPUT_LIMIT = 64 * 1024;

/** Capture stdout for protocol parsing only; drain but never retain stderr. */
export const runDockerProcess: DockerProcess = (command, args, { cwd, env, signal, timeoutMs }) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(new DockerProcessError('cancelled')); return; }
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const cancel = () => stop('cancelled');
  const timer = setTimeout(() => stop('timeout'), timeoutMs);

  function finish() {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    return true;
  }

  function stop(code: DockerProcessError['code']) {
    if (!finish()) return;
    child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    reject(new DockerProcessError(code));
  }

  function collect(chunk: Buffer, capture: boolean) {
    if (settled) return;
    size += chunk.length;
    if (size > OUTPUT_LIMIT) stop('output_limit');
    else if (capture) chunks.push(chunk);
  }

  child.stdout.on('data', (chunk: Buffer) => collect(chunk, true));
  child.stderr.on('data', (chunk: Buffer) => collect(chunk, false));
  child.once('error', () => stop('process_error'));
  child.once('close', (exitCode, exitSignal) => {
    if (finish()) resolve({ exitCode, signal: exitSignal, stdout: Buffer.concat(chunks).toString('utf8') });
  });
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
});

export function dockerEnvironment(): NodeJS.ProcessEnv {
  // No home, PATH, Docker endpoint/config overrides, credential helpers, proxies, or tokens.
  const systemRoot = process.env.SystemRoot;
  return process.platform === 'win32' && systemRoot ? { SystemRoot: systemRoot } : {};
}
