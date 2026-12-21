import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { absolutePath } from './tirion.js';
import { SonarError } from './sonar-api.js';
import type { TestRunner } from './omega-verification.js';
import { checkStage, checkedDirectory, checkoutTest, hasCheckoutHashes, parseCheckoutTap, readCheckoutMaterial,
  stageCheckout, type CheckoutResults } from './docker-fixture.js';
import { DockerProcessError, dockerEnvironment, runDockerProcess, type DockerProcess } from './docker-process.js';

export const checkoutDockerImage = 'node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202';
const context = 'desktop-linux';
const endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const idPattern = /^[a-f0-9]{64}$/;
const recoveryLabel = 'io.nightfix.verification';
const containerPrefix = 'nightfix-verify-';
const reservedNamePattern = /^nightfix-verify-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ownershipFormat = `[{{json .Id}},{{json .Name}},{{json (index .Config.Labels "${recoveryLabel}")}},{{json .Mounts}}]`;
const controlTimeout = 10_000;

export interface DockerReservation {
  readonly containerName: string;
  readonly scratch: string;
}

interface DockerDurableBoundary {
  readonly reserve: (reservation: DockerReservation) => void;
}

type DockerOutcome = 'passed' | 'tests_failed' | 'invalid_results' | 'isolation_failed' | 'docker_unavailable'
  | 'timeout' | 'cancelled' | 'output_limit' | 'process_error' | 'cleanup_failed';

export interface DockerEvidence {
  readonly containerName: string;
  readonly containerId?: string;
  readonly context: typeof context;
  readonly image: typeof checkoutDockerImage;
  readonly imageId?: string;
  readonly durationMs: number;
  readonly containerExitCode?: number;
  readonly results?: CheckoutResults;
  readonly cleanup: { readonly container: 'not_created' | 'removed' | 'unconfirmed'; readonly staging: 'removed' | 'retained' | 'not_created' | 'failed' };
  readonly recoveryFile?: string;
  readonly outcome: DockerOutcome;
}

interface DockerVerifierOptions {
  readonly authorizedRoot: string;
  readonly workspacePath: string;
  readonly executable: string;
  readonly image: string;
}

function within(parent: string, path: string) {
  const delta = relative(parent, path);
  return delta === '' || !/^(?:\.\.(?:[\\/]|$)|[a-z]:|[\\/])/i.test(delta);
}

function mountSafe(path: string) {
  return !/[,"\x00-\x1f]/.test(path) && (process.platform !== 'win32' || /^[a-z]:\\/i.test(path));
}

function isMountSource(source: unknown, work: string) {
  if (source === work) return true;
  if (process.platform !== 'win32' || typeof source !== 'string') return false;
  // Desktop may report the bind from the Linux VM's view instead of the original Windows path.
  const drive = work[0].toLowerCase();
  const tail = work.slice(3).replaceAll('\\', '/');
  return /^[a-z]:[\\/]/i.test(source)
    ? source[0].toLowerCase() === drive && source.slice(3).replaceAll('\\', '/') === tail
    : source === `/run/desktop/mnt/host/${drive}/${tail}` || source === `/host_mnt/${drive}/${tail}`;
}

const succeeded = (result: { exitCode: number | null; signal: NodeJS.Signals | null }) => result.exitCode === 0 && result.signal === null;

export async function createCheckoutDockerVerifier(options: DockerVerifierOptions, processBoundary: DockerProcess = runDockerProcess,
    durable?: DockerDurableBoundary): Promise<{
  readonly preflight: (signal: AbortSignal) => Promise<void>;
  readonly run: TestRunner;
  readonly recover: (reservation: DockerReservation, signal: AbortSignal) => Promise<'removed' | 'unconfirmed'>;
}> {
  const { executable, image, authorizedRoot, workspacePath } = options;
  let scratchRoot: string;
  try {
    if (image !== checkoutDockerImage || (processBoundary === runDockerProcess && process.platform !== 'win32')
        || ![executable, authorizedRoot, workspacePath].every((path) => absolutePath(path, 'invalid_configuration') === path && mountSafe(path))
        || !within(authorizedRoot, workspacePath) || authorizedRoot === workspacePath || within(workspacePath, executable)
        || (process.platform === 'win32' && extname(executable).toLowerCase() !== '.exe')) throw new Error();
    await checkedDirectory(authorizedRoot);
    await checkedDirectory(workspacePath);
    const entry = await lstat(executable);
    if (!entry.isFile() || entry.nlink !== 1 || await realpath(executable) !== executable) throw new Error();
    scratchRoot = await realpath(tmpdir());
    if (!mountSafe(scratchRoot) || within(workspacePath, scratchRoot)) throw new Error();
  } catch { throw new SonarError('isolation_required'); }

  const command = (scratch: string, args: readonly string[], signal: AbortSignal, timeoutMs = controlTimeout) =>
    processBoundary(executable, ['--config', join(scratch, 'config'), ...args], { cwd: scratch, env: dockerEnvironment(), signal, timeoutMs });
  const session = (scratch: string, args: readonly string[], signal: AbortSignal, timeoutMs?: number) =>
    command(scratch, ['--context', context, ...args], signal, timeoutMs);

  const reservedScratch = (name: string) => join(scratchRoot, `nightfix-docker-${name.slice(containerPrefix.length)}`);

  async function localContext(scratch: string, signal: AbortSignal) {
    await mkdir(join(scratch, 'config'), { mode: 0o700 });
    // Never read or trust the user's Docker contexts/config. Create the same named Desktop context in private scratch.
    const created = await command(scratch, ['context', 'create', context, '--docker', `host=${endpoint}`], signal);
    if (!succeeded(created)) throw new Error('context_failed');
  }

  async function localImage(scratch: string, signal: AbortSignal) {
    await localContext(scratch, signal);
    const info = await session(scratch, ['info', '--format', '{{.OSType}}'], signal);
    if (!succeeded(info) || info.stdout.trim() !== 'linux') throw new Error('engine_unavailable');
    const inspected = await session(scratch, ['image', 'inspect', '--format', '{{.Os}} {{.Id}}', image], signal);
    const match = /^linux (sha256:[a-f0-9]{64})$/.exec(inspected.stdout.trim());
    if (!succeeded(inspected) || !match) throw new Error('image_unavailable');
    return match[1];
  }

  async function preflight(signal: AbortSignal) {
    signal.throwIfAborted();
    try { await readCheckoutMaterial(workspacePath, signal); }
    catch { signal.throwIfAborted(); throw new SonarError('isolation_required'); }
    let scratch: string;
    if (durable) {
      const containerName = `${containerPrefix}${randomUUID()}`;
      scratch = reservedScratch(containerName);
      durable.reserve({ containerName, scratch });
      signal.throwIfAborted();
      await checkedDirectory(scratchRoot);
      await mkdir(scratch, { mode: 0o700 });
    } else scratch = await mkdtemp(join(scratchRoot, 'nightfix-docker-preflight-'));
    try { await localImage(scratch, signal); }
    catch { signal.throwIfAborted(); throw new SonarError('docker_unavailable'); }
    finally { await rm(scratch, { recursive: true, force: true }).catch(() => { throw new SonarError('isolation_required'); }); }
  }

  async function requireReservedScratch({ containerName, scratch }: DockerReservation) {
    if (typeof containerName !== 'string' || !reservedNamePattern.test(containerName) || scratch !== reservedScratch(containerName)) {
      throw new Error('invalid_reservation');
    }
    await checkedDirectory(scratchRoot);
    const entry = await lstat(scratch);
    if (!entry.isDirectory() || await realpath(scratch) !== scratch || (process.getuid &&
        (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0))) throw new Error('unsafe_scratch');
    await checkedDirectory(join(scratch, 'material'));
    return entry;
  }

  async function removeTarget(cliScratch: string, target: string, signal: AbortSignal) {
    const removed = await session(cliScratch, ['container', 'rm', '--force', '--volumes', target], signal);
    return succeeded(removed) && removed.stdout.trim() === target;
  }

  async function removeReservedContainer(cliScratch: string, { containerName, scratch }: DockerReservation, signal: AbortSignal) {
    signal.throwIfAborted();
    const inspected = await session(cliScratch, ['container', 'inspect', '--format', ownershipFormat, containerName], signal);
    // A killed create client could still have submitted a request that the daemon hasn't applied yet.
    if (!succeeded(inspected)) return false;
    const data: unknown = JSON.parse(inspected.stdout);
    if (!Array.isArray(data) || data.length !== 4) return false;
    const [id, name, label, mounts] = data;
    if (typeof id !== 'string' || !idPattern.test(id) || name !== `/${containerName}` || label !== containerName
        || !Array.isArray(mounts) || mounts.length !== 1) return false;
    const [mount] = mounts;
    if (mount?.Type !== 'bind' || mount.Destination !== '/work' || mount.RW !== false
        || !isMountSource(mount.Source, join(scratch, 'material'))) return false;
    signal.throwIfAborted();
    // The inspected name could be reassigned; remove only the exact immutable ID.
    return removeTarget(cliScratch, id, signal);
  }

  async function recover(reservation: DockerReservation, signal: AbortSignal): Promise<'removed' | 'unconfirmed'> {
    let cliScratch: string | undefined;
    try {
      signal.throwIfAborted();
      const saved = { containerName: reservation.containerName, scratch: reservation.scratch };
      const entry = await requireReservedScratch(saved);
      // Rebuild the pinned local context independently of any config left by the interrupted run.
      cliScratch = await mkdtemp(join(scratchRoot, 'nightfix-docker-recover-'));
      await localContext(cliScratch, signal);
      if (!await removeReservedContainer(cliScratch, saved, signal)) return 'unconfirmed';
      const current = await requireReservedScratch(saved);
      if (entry.dev !== current.dev || entry.ino !== current.ino) return 'unconfirmed';
      await rm(saved.scratch, { recursive: true });
      return 'removed';
    } catch { return 'unconfirmed'; }
    finally { if (cliScratch) await rm(cliScratch, { recursive: true, force: true }).catch(() => {}); }
  }

  const run: TestRunner = async (workspace, signal, hashes) => {
    const start = performance.now();
    const deadline = AbortSignal.timeout(60_000);
    const callSignal = AbortSignal.any([signal, deadline]);
    const containerName = `${containerPrefix}${randomUUID()}`;
    let stage: DockerOutcome = 'isolation_failed';
    let outcome: DockerOutcome = stage;
    let containerId: string | undefined;
    let imageId: string | undefined;
    let containerExitCode: number | undefined;
    let results: CheckoutResults | undefined;
    let exitSignal: NodeJS.Signals | null = null;
    let scratch: string | undefined;
    let reservation: DockerReservation | undefined;
    let recoveryFile: string | undefined;
    let attempted = false;
    let container: DockerEvidence['cleanup']['container'] = 'not_created';
    let staging: DockerEvidence['cleanup']['staging'] = 'not_created';
    try {
      callSignal.throwIfAborted();
      if (workspace !== workspacePath || !hasCheckoutHashes(hashes)) throw new Error('unapproved_material');
      if (durable) {
        reservation = Object.freeze({ containerName, scratch: reservedScratch(containerName) });
        await durable.reserve(reservation);
        callSignal.throwIfAborted();
        await checkedDirectory(scratchRoot);
        // Claim this path exclusively; never clean it up if mkdir fails (e.g. a collision).
        await mkdir(reservation.scratch, { mode: 0o700 });
        scratch = reservation.scratch;
      } else scratch = await mkdtemp(join(scratchRoot, 'nightfix-docker-'));
      await checkedDirectory(scratch);
      const work = join(scratch, 'material');
      await stageCheckout(workspace, work, callSignal, hashes);
      stage = 'docker_unavailable';
      imageId = await localImage(scratch, callSignal);
      stage = 'isolation_failed';
      recoveryFile = join(scratch, 'recovery.json');
      await writeFile(recoveryFile, JSON.stringify({ version: 1, context, endpoint, containerName, label: recoveryLabel,
        image, imageId, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600, flush: true });
      callSignal.throwIfAborted();
      attempted = true;
      const created = await session(scratch, ['container', 'create', '--name', containerName, '--label', `${recoveryLabel}=${containerName}`,
        '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=1000:1000',
        '--memory=512m', '--memory-swap=512m', '--cpus=1', '--pids-limit=64', '--restart=no', '--log-driver=none', '--no-healthcheck',
        '--mount', `type=bind,source=${work},target=/work,readonly,bind-recursive=disabled`, '--workdir=/work',
        '--env=NODE_OPTIONS=--test-reporter=tap', '--entrypoint=/usr/local/bin/node', image, '--test', checkoutTest], callSignal);
      const identity = created.stdout.trim();
      if (!succeeded(created) || !idPattern.test(identity)) throw new Error('create_failed');
      containerId = identity;
      await checkStage(work, callSignal, hashes);
      stage = 'process_error';
      const started = await session(scratch, ['container', 'start', '--attach', containerId], callSignal, 45_000);
      exitSignal = started.signal;
      const state = await session(scratch, ['container', 'inspect', '--format', '{{json .State}}', containerId], callSignal);
      stage = 'invalid_results';
      if (!succeeded(state)) throw new Error('state_unavailable');
      const parsed = JSON.parse(state.stdout);
      if (parsed?.Status !== 'exited' || !Number.isInteger(parsed.ExitCode)) throw new Error('invalid_state');
      containerExitCode = parsed.ExitCode;
      if (parsed.OOMKilled !== false || parsed.Error !== '' || started.signal !== null || started.exitCode !== containerExitCode) {
        throw new Error('incomplete_execution');
      }
      results = parseCheckoutTap(started.stdout, containerExitCode!);
      if (!results) throw new Error('incomplete_results');
      stage = 'isolation_failed';
      await checkStage(work, callSignal, hashes);
      outcome = results.failed ? 'tests_failed' : 'passed';
    } catch (error) {
      outcome = signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : error instanceof DockerProcessError
        ? (stage === 'docker_unavailable' && error.code === 'process_error' ? stage : error.code) : stage;
    } finally {
      if (scratch && attempted) {
        container = 'unconfirmed';
        try {
          // Never inherit the cancelled signal or rely on killing the attach client. A create with no ID is ambiguous.
          const cleanupSignal = new AbortController().signal;
          const removed = reservation && !containerId
            ? await removeReservedContainer(scratch, reservation, cleanupSignal)
            : await removeTarget(scratch, containerId ?? containerName, cleanupSignal);
          if (removed) container = 'removed';
        } catch { /* retain the attempt's recovery metadata */ }
      }
      if (scratch) {
        if (container === 'unconfirmed') staging = 'retained';
        else {
          try { await rm(scratch, { recursive: true, force: true }); staging = 'removed'; }
          catch { staging = 'failed'; }
        }
      }
    }
    if (container === 'unconfirmed' || staging === 'failed') outcome = 'cleanup_failed';
    else if (signal.aborted) outcome = 'cancelled';
    else if (deadline.aborted) outcome = 'timeout';
    return { exitCode: containerExitCode ?? null, signal: exitSignal, docker: {
      containerName, containerId, context, image, imageId, durationMs: Math.round(performance.now() - start), containerExitCode,
      results, cleanup: { container, staging }, recoveryFile: staging === 'retained' || staging === 'failed' ? recoveryFile : undefined, outcome,
    } };
  };
  return { preflight, run, recover };
}
