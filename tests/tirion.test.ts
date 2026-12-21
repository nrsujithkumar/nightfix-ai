import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { sonarSmokeRepairOptions } from '../scripts/sonar-smoke-config.js';
import { createTirionAdapter, parseTirionResult, runTirionProcess, spawnTirion, TirionError, type TirionRunner } from '../src/integrations/tirion.js';
import { createLogger } from '../src/logging/logger.js';

const validResult = {
  schema_version: 1,
  session_id: 'session-placeholder',
  outcome: { status: 'completed' },
  exit_code: 0,
  usage: { turn: { input_tokens: 100, output_tokens: 10 }, session: { input_tokens: null } },
  effective_model: 'qwen3.5:9b',
  model_steps: 2,
  sandbox_degraded: false,
  approval_bypass: false,
};

class MockChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kills: string[] = [];
  input = '';
  unreferenced = false;

  constructor() {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => { this.input += chunk; });
  }

  kill(signal: string): boolean {
    this.kills.push(signal);
    return true;
  }

  unref(): void {
    this.unreferenced = true;
  }

  close(stdout: string | Buffer = JSON.stringify(validResult), code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end(stdout);
    this.stderr.end();
    this.emit('close', code, signal);
  }
}

function setup(t: TestContext) {
  mkdirSync('logs', { recursive: true });
  const directory = realpathSync(mkdtempSync(join('logs', 'tirion-test-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'approved root');
  const workspace = join(root, 'repo with spaces');
  mkdirSync(workspace, { recursive: true });
  const executablePath = join(directory, 'Tirion CLI.exe');
  const logFile = join(directory, 'adapter.jsonl');
  const logger = createLogger('tirion-test', { logFile, writeTerminal: () => {} });
  const options = { authorizedRoot: root, authorizedWorkspaces: [workspace], executablePath, logger };
  const child = new MockChild();
  const calls: Parameters<TirionRunner>[] = [];
  let notifyStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const runner: TirionRunner = (...args) => {
    calls.push(args);
    notifyStarted();
    return child;
  };
  return { directory, root, workspace, executablePath, logFile, options, child, calls, started, runner };
}

function hasCode(code: TirionError['code'], exitCode?: number) {
  return (error: unknown) => error instanceof TirionError && error.code === code && error.exitCode === exitCode;
}

const prompt = 'Fix the failing unit test.';

test('uses fixed flags, sends prompt only on stdin, and returns a receipt rather than verification', async (t) => {
  const { options, workspace, executablePath, child, calls, started, runner, logFile } = setup(t);
  const adapter = createTirionAdapter({ ...options, limits: { timeoutSeconds: 13, maxModelRequests: 3 } }, runner);
  const input = '!hello & --access full\n@private-file $variable prompt-secret';
  const repair = adapter.repair({ workspacePath: workspace, prompt: input });
  await started;
  assert.deepEqual(calls, [[executablePath, [
    '--cd', workspace, '--build-provider-profile', 'ollama', '--build-base-model', 'qwen3.5:9b',
    '--mode', 'build', '--access', 'workspace', '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask', '--allow-tool', 'read_slice', '--allow-tool', 'list_dir',
    '--allow-tool', 'grep', '--allow-tool', 'glob', '--allow-tool', 'apply_patch', '--deny-tool', 'shell',
    '--no-subagents', '--no-memory-auto-save', '--ephemeral', '--max-model-requests', '3',
    '--timeout', '13', '--format', 'result-json', '--prompt', '-',
  ], workspace]]);
  assert.ok(child.input.startsWith('Repair the approved workspace.'));
  assert.ok(child.input.endsWith(`\n\n${input}`));
  child.stderr.write('stderr-secret');
  child.close(JSON.stringify({ ...validResult, final_text: 'model-secret: All tests passed.' }));
  assert.deepEqual(await repair, { status: 'verification_required', result: validResult });
  assert.deepEqual(child.kills, []);
  const log = readFileSync(logFile, 'utf8');
  assert.match(log, /independent verification required/);
  assert.doesNotMatch(log, /secret|repo with spaces|session-placeholder/);
});

test('rejects relative paths, traversal, unapproved repos, and non-directory or missing workspaces', async (t) => {
  const { directory, root, workspace, options, calls, runner } = setup(t);
  const unapproved = join(root, 'unapproved');
  const nested = join(workspace, 'nested');
  const outside = join(directory, 'approved root-copy');
  const file = join(root, 'file');
  const missing = join(root, 'missing');
  for (const path of [unapproved, nested, outside]) mkdirSync(path);
  writeFileSync(file, 'not a workspace');
  assert.throws(() => createTirionAdapter({ ...options, authorizedWorkspaces: [outside] }, runner), hasCode('invalid_configuration'));
  const adapter = createTirionAdapter({ ...options, authorizedWorkspaces: [workspace, file, missing] }, runner);
  for (const path of ['relative', `${workspace}${sep}..${sep}repo with spaces`, unapproved, nested, outside, file, missing]) {
    await assert.rejects(adapter.repair({ workspacePath: path, prompt }), hasCode('invalid_workspace'));
  }
  assert.equal(calls.length, 0);
});

test('rejects an allowlisted link to a repo outside the real root and linked aliases within the root', async (t) => {
  const { directory, root, workspace, options, calls, runner } = setup(t);
  const outside = join(directory, 'outside');
  mkdirSync(outside);
  const escape = join(root, 'escape');
  const alias = join(root, 'alias');
  const rootAlias = join(directory, 'root alias');
  try {
    symlinkSync(outside, escape, 'junction');
    symlinkSync(workspace, alias, 'junction');
    symlinkSync(root, rootAlias, 'junction');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
      t.skip(`Windows refused to create a junction fixture (${code})`);
      return;
    }
    throw error;
  }
  const adapter = createTirionAdapter({ ...options, authorizedWorkspaces: [workspace, escape, alias] }, runner);
  for (const workspacePath of [escape, alias]) {
    await assert.rejects(adapter.repair({ workspacePath, prompt }), hasCode('invalid_workspace'));
  }
  const workspaceAlias = join(rootAlias, 'repo with spaces');
  const aliasAdapter = createTirionAdapter({ ...options, authorizedRoot: rootAlias, authorizedWorkspaces: [workspaceAlias] }, runner);
  await assert.rejects(aliasAdapter.repair({ workspacePath: workspaceAlias, prompt }), hasCode('invalid_workspace'));
  assert.equal(calls.length, 0);
});

test('parses v1 usage and failure results that never opened a session', () => {
  assert.deepEqual(parseTirionResult(JSON.stringify(validResult)), validResult);
  const earlyFailure = {
    schema_version: 1, outcome: { status: 'failed' }, exit_code: 1, usage: {}, model_steps: 0,
    sandbox_degraded: false, approval_bypass: false,
  };
  assert.deepEqual(parseTirionResult(JSON.stringify({ ...earlyFailure, error: 'sensitive error' })), earlyFailure);
  const unknownCost = { ...validResult, usage: { session_incomplete: { reason: 'usage_unknown' } } };
  assert.deepEqual(parseTirionResult(JSON.stringify(unknownCost)), unknownCost);
});

test('rejects malformed or unversioned JSON and invalid field values', () => {
  const malformed = ['{', 'null', '[]', '{}', `${JSON.stringify(validResult)}\n{}`];
  const overrides = [
    { schema_version: 2 }, { session_id: 7 }, { session_id: ' ' }, { outcome: 'completed' },
    { outcome: { status: 'success' } }, { outcome: { status: 'incomplete', reason: [] } }, { exit_code: '0' },
    { exit_code: -1 }, { usage: [] }, { usage: { turn: [] } }, { usage: { session: { input_tokens: -1 } } },
    { usage: { turn: { output_tokens: 1.5 } } }, { usage: { session_incomplete: { reason: false } } },
    { effective_model: {} }, { model_steps: 0.5 }, { sandbox_degraded: undefined }, { approval_bypass: 'false' },
  ];
  for (const value of [...malformed, ...overrides.map((fields) => JSON.stringify({ ...validResult, ...fields }))]) {
    assert.throws(() => parseTirionResult(value), hasCode('invalid_result'));
  }
});

test('fails closed on unsafe flags, unsuccessful outcomes, wrong or missing model, and invalid stdout', async (t) => {
  const scenarios = [
    ['unsafe_result', { sandbox_degraded: true }],
    ['unsafe_result', { approval_bypass: true }],
    ['unsuccessful_result', { outcome: { status: 'incomplete', reason: 'step_limit' } }],
    ['unsuccessful_result', { exit_code: 1 }],
    ['unsuccessful_result', { effective_model: 'other' }],
    ['unsuccessful_result', { effective_model: null }],
    ['unsuccessful_result', { session_id: undefined }],
    ['unsuccessful_result', { model_steps: 13 }],
    ['unsuccessful_result', { model_steps: 0 }],
    ['invalid_result', 'not JSON'],
    ['invalid_result', Buffer.from([0xff])],
  ] as const;
  for (const [code, override] of scenarios) {
    const { options, runner, workspace, started, child } = setup(t);
    const repair = createTirionAdapter(options, runner).repair({ workspacePath: workspace, prompt });
    const failure = assert.rejects(repair, hasCode(code));
    await started;
    child.close(typeof override === 'string' || Buffer.isBuffer(override)
      ? override : JSON.stringify({ ...validResult, ...override }));
    await failure;
  }
});

test('enforces host timeout even if the process never closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { options, workspace, child, started, runner } = setup(t);
  const repair = createTirionAdapter({ ...options, limits: { timeoutSeconds: 1 } }, runner)
    .repair({ workspacePath: workspace, prompt });
  const failure = assert.rejects(repair, hasCode('timeout'));
  await started;
  t.mock.timers.tick(1_000);
  await failure;
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.equal(child.unreferenced, true);
  assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
});

test('Sonar smoke gives local repair 300 seconds without changing request limits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { options, workspace, child, started, runner, calls } = setup(t);
  const adapter = createTirionAdapter({ ...options, ...sonarSmokeRepairOptions(undefined) }, runner);
  const failure = assert.rejects(adapter.repair({ workspacePath: workspace, prompt }), hasCode('timeout'));
  await started;
  const [, args, , context] = calls[0];
  assert.equal(args[args.indexOf('--timeout') + 1], '300');
  assert.equal(args[args.indexOf('--max-model-requests') + 1], '12');
  assert.equal(context, 32_768);
  t.mock.timers.tick(299_999);
  assert.deepEqual(child.kills, []);
  t.mock.timers.tick(1);
  await failure;
  assert.deepEqual(child.kills, ['SIGKILL']);
});

test('the Ollama context override reaches only the spawned process', async (t) => {
  const { workspace } = setup(t);
  const parentContext = process.env.OLLAMA_NUM_CTX;
  const result = await runTirionProcess(
    (exe, args, cwd) => spawnTirion(exe, args, cwd, 32_768),
    process.execPath, ['-p', 'process.env.OLLAMA_NUM_CTX'], workspace,
    { timeoutSeconds: 10, maxModelRequests: 1, maxOutputBytes: 4_096 }, '',
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString().trim(), '32768');
  assert.equal(process.env.OLLAMA_NUM_CTX, parentContext);
});

test('validates the Sonar smoke timeout override as bounded decimal seconds', () => {
  for (const [input, expected] of [['1', 1], [' 275 ', 275], ['600', 600]] as const) {
    assert.equal(sonarSmokeRepairOptions(input).limits?.timeoutSeconds, expected);
  }
  for (const input of ['', ' ', '0', '-1', '601', '1.5', '0x10', '1e2', 'Infinity', 'NaN', '9007199254740993', '1 second']) {
    assert.throws(() => sonarSmokeRepairOptions(input), hasCode('invalid_configuration'));
  }
});

test('honors cancellation before spawn and during the process without exposing the reason', async (t) => {
  const { options, workspace, calls, child, started, runner, logFile } = setup(t);
  const adapter = createTirionAdapter(options, runner);
  const reason = 'private cancellation reason';
  await assert.rejects(adapter.repair({ workspacePath: workspace, prompt, signal: AbortSignal.abort(reason) }), hasCode('cancelled'));
  assert.equal(calls.length, 0);
  const controller = new AbortController();
  const failure = assert.rejects(adapter.repair({ workspacePath: workspace, prompt, signal: controller.signal }), hasCode('cancelled'));
  await started;
  controller.abort(reason);
  await failure;
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /private cancellation reason/);
});

test('bounds combined stdout and stderr in bytes, including UTF-8 multibyte characters', async (t) => {
  const { options, workspace, child, started, runner } = setup(t);
  const failure = assert.rejects(createTirionAdapter({ ...options, limits: { maxOutputBytes: 5 } }, runner)
    .repair({ workspacePath: workspace, prompt }), hasCode('output_limit'));
  await started;
  child.stdout.write('éé');
  assert.deepEqual(child.kills, []);
  child.stderr.write('é');
  await failure;
  assert.deepEqual(child.kills, ['SIGKILL']);
});

test('handles synchronous launch failures, process errors, nonzero exits, and signal exits', async (t) => {
  const { options, workspace, logFile } = setup(t);
  const sensitiveError = new Error('private OS path or credential');
  const throwingRunner: TirionRunner = () => { throw sensitiveError; };
  await assert.rejects(createTirionAdapter(options, throwingRunner).repair({ workspacePath: workspace, prompt }), hasCode('process_error'));
  const scenarios = [
    { code: 'process_error', finish: (child: MockChild) => child.emit('error', sensitiveError) },
    { code: 'process_error', finish: (child: MockChild) => child.stderr.emit('error', sensitiveError) },
    { code: 'process_exit', exitCode: 17, finish(child: MockChild) {
      child.stderr.write('private stderr');
      child.close(JSON.stringify({ ...validResult, exit_code: 17, outcome: { status: 'failed', reason: 'private reason' },
        final_text: 'private output' }), 17);
    } },
    // Tirion also uses 143 for termination unrelated to the deadline.
    { code: 'process_exit', exitCode: 143, finish: (child: MockChild) => child.close('private malformed stdout', 143) },
    { code: 'process_exit', finish: (child: MockChild) => child.close('', null, 'SIGTERM') },
  ] as const;
  for (const scenario of scenarios) {
    const { runner, child, started } = setup(t);
    const repair = createTirionAdapter(options, runner).repair({ workspacePath: workspace, prompt });
    const failure = assert.rejects(repair, hasCode(scenario.code, 'exitCode' in scenario ? scenario.exitCode : undefined));
    await started;
    scenario.finish(child);
    await failure;
  }
  const log = readFileSync(logFile, 'utf8');
  assert.deepEqual(log.split('\n').filter((line) => line.includes('process_exit')).map((line) => JSON.parse(line).message), [
    'Repair rejected: process_exit exitCode=17 signal=none reportedStatus=failed reportedModelSteps=2',
    'Repair rejected: process_exit exitCode=143 signal=none',
    'Repair rejected: process_exit exitCode=none signal=SIGTERM',
  ]);
  assert.doesNotMatch(log, /private |session-placeholder/);
});

test('rejects invalid operator limits and oversized or blank prompts before launch', async (t) => {
  const { options, workspace, runner, calls } = setup(t);
  for (const limits of [{ timeoutSeconds: 601 }, { maxModelRequests: 0 }, { maxOutputBytes: 1.5 }]) {
    assert.throws(() => createTirionAdapter({ ...options, limits }, runner), hasCode('invalid_configuration'));
  }
  for (const ollamaContextTokens of [0, 1.5, Infinity, 100_000_001]) {
    assert.throws(() => createTirionAdapter({ ...options, ollamaContextTokens }, runner), hasCode('invalid_configuration'));
  }
  const adapter = createTirionAdapter(options, runner);
  for (const input of ['  ', 'x'.repeat(65_537), 'é'.repeat(32_769)]) {
    await assert.rejects(adapter.repair({ workspacePath: workspace, prompt: input }), hasCode('invalid_prompt'));
  }
  assert.equal(calls.length, 0);
});
