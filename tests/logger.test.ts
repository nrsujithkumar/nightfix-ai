import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLogger, type LogLevel } from '../src/logging/logger.js';

function setup(t: TestContext) {
  mkdirSync('logs', { recursive: true });
  const directory = mkdtempSync(join('logs', 'logger-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const logFile = join(directory, 'nested', 'test.jsonl');
  const terminal: { line: string; level: LogLevel }[] = [];
  const options = {
    logFile,
    writeTerminal: (line: string, level: LogLevel) => terminal.push({ line, level }),
  };
  return { logFile, options, terminal };
}

function readEntries(logFile: string) {
  const contents = readFileSync(logFile, 'utf8');
  assert.ok(contents.endsWith('\n'), 'each JSONL record should end with a newline');
  return contents.slice(0, -1).split('\n').map((line) => JSON.parse(line));
}

test('writes each level with a real ISO timestamp and readable terminal text', (t) => {
  const { logFile, options, terminal } = setup(t);
  const logger = createLogger('worker', options);
  const start = Date.now();
  logger.info('Started', { sessionId: 'session-1', taskId: 'task-1' });
  logger.warn('Warning');
  logger.error('Failed');
  logger.debug('Details');
  logger.success('Finished');
  const end = Date.now();

  const entries = readEntries(logFile);
  const levels = ['INFO', 'WARN', 'ERROR', 'DEBUG', 'SUCCESS'];
  assert.deepEqual(entries.map((entry) => entry.level), levels);
  assert.deepEqual(terminal.map((output) => output.level), levels);
  assert.deepEqual(entries.map((entry) => entry.message), [
    'Started', 'Warning', 'Failed', 'Details', 'Finished',
  ]);
  for (const entry of entries) {
    const time = new Date(entry.timestamp);
    assert.equal(time.toISOString(), entry.timestamp);
    assert.ok(time.getTime() >= start && time.getTime() <= end);
    assert.equal(entry.component, 'worker');
  }
  assert.equal(entries[0].sessionId, 'session-1');
  assert.equal(entries[0].taskId, 'task-1');
  assert.ok(!Object.hasOwn(entries[1], 'sessionId'));
  assert.ok(!Object.hasOwn(entries[1], 'taskId'));
  assert.equal(
    terminal[0].line,
    `${entries[0].timestamp} [INFO] [worker] session=session-1 task=task-1 Started`,
  );
});

test('appends across logger instances and keeps multiline messages in one record', (t) => {
  const { logFile, options, terminal } = setup(t);
  createLogger('first', options).info('first line\nsecond line');
  createLogger('second', options).info('another message', { taskId: 'task-2' });

  const entries = readEntries(logFile);
  assert.deepEqual(entries.map((entry) => entry.component), ['first', 'second']);
  assert.equal(entries[0].message, 'first line\nsecond line');
  assert.match(terminal[0].line, /first line\\nsecond line$/);
  assert.equal(entries[1].taskId, 'task-2');
  assert.ok(!Object.hasOwn(entries[1], 'sessionId'));
});

test('redacts labeled credential placeholders before either output', (t) => {
  const { logFile, options, terminal } = setup(t);
  createLogger('worker', options).warn(
    'password="sample one" Authorization: Bearer sample-two {"API_KEY":"sample-three"} refreshToken=sample-four tokenizer=keep',
    { sessionId: 'client_secret=sample-five', taskId: 'task-3' },
  );

  const [entry] = readEntries(logFile);
  assert.equal(
    entry.message,
    'password=[REDACTED] Authorization: [REDACTED] {"API_KEY":[REDACTED]} refreshToken=[REDACTED] tokenizer=keep',
  );
  assert.equal(entry.sessionId, 'client_secret=[REDACTED]');
  assert.equal(entry.taskId, 'task-3');
  for (const output of [readFileSync(logFile, 'utf8'), terminal[0].line]) {
    assert.doesNotMatch(output, /sample/);
    assert.match(output, /Authorization: \[REDACTED\]/);
    assert.match(output, /tokenizer=keep/);
  }
});
