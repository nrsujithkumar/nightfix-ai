import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SonarError } from '../src/integrations/sonar-api.js';
import { openScanTransport } from '../src/integrations/sonar-scan-transport.js';
import { createSonarScanner, parseScannerReceipt } from '../src/integrations/sonar-scanner.js';

const serverUrl = 'http://localhost:9000';
const projectKey = 'fixtures';
const target = { serverUrl, projectKey };
const analysisToken = 'synthetic_scanner_only_token';
const revision = 'f'.repeat(40);
const buildString = 'baseline-marker';
const signal = new AbortController().signal;
const receipt = (origin: string) => `projectKey=${projectKey}\nserverUrl=${origin}\nserverVersion=26.12.0.136340\n`
  + `dashboardUrl=${origin}/dashboard?id=${projectKey}\nceTaskId=task-id\nceTaskUrl=${origin}/api/ce/task?id=task-id\n`;
const isError = (code: string) => (error: unknown) => error instanceof SonarError && error.code === code;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightfix-scanner-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packagePath = join(root, 'scan');
  const workspacePath = join(root, 'workspace');
  mkdirSync(join(packagePath, 'bin'), { recursive: true });
  mkdirSync(workspacePath);
  writeFileSync(join(packagePath, 'package.json'), JSON.stringify({ name: '@sonar/scan', version: '5.1.0',
    bin: { 'sonar-scanner-npm': 'bin/sonar-scanner.js' } }));
  writeFileSync(join(packagePath, 'bin', 'sonar-scanner.js'), '// must not be executed by this test\n');
  return { ...target, packagePath, workspacePath, analysisToken };
}

test('passes the analysis token only in the scanner environment and uses a fresh external metadata file', async (t) => {
  const options = fixture(t);
  let launches = 0;
  const scan = await createSonarScanner(options, async (command, args, child) => {
    launches++;
    assert.equal(command, realpathSync(process.execPath));
    assert.equal(args[0], join(options.packagePath, 'bin', 'sonar-scanner.js'));
    assert.equal(args[1], '-D');
    assert.ok(args.includes(`sonar.projectKey=${projectKey}`));
    assert.ok(args.includes(`sonar.projectBaseDir=${options.workspacePath}`));
    assert.ok(args.includes(`sonar.scm.revision=${revision}`));
    assert.ok(args.includes(`sonar.buildString=${buildString}`));
    assert.ok(args.includes('sonar.sources=src'));
    assert.equal(child.signal, signal);
    assert.notEqual(child.cwd, options.workspacePath);
    assert.equal(child.env.SONAR_TOKEN, analysisToken);
    assert.equal(Object.keys(child.env).filter((key) => /^sonar/i.test(key)).length, 1);
    assert.equal(child.env.NODE_OPTIONS, undefined);
    assert.doesNotMatch(JSON.stringify([command, args, child.cwd]), new RegExp(analysisToken));
    const report = args.find((arg) => arg.startsWith('sonar.scanner.metadataFilePath='))!.split('=')[1];
    const origin = args.find((arg) => arg.startsWith('sonar.host.url='))!.split('=')[1];
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(report, join(child.cwd, 'report-task.txt'));
    writeFileSync(report, receipt(origin));
    return { exitCode: 0, signal: null };
  });
  assert.deepEqual(await scan({ revision, buildString }, signal), { taskId: 'task-id' });
  assert.equal(launches, 1);
  assert.equal(process.env.SONAR_TOKEN === analysisToken, false);
  writeFileSync(join(options.workspacePath, 'sonar-project.properties'), 'sonar.host.url=http://bad.invalid\n');
  await assert.rejects(scan({ revision, buildString }, signal), isError('invalid_configuration'));
  assert.equal(launches, 1);
});

test('scanner rejects failed execution, absent receipts, stale metadata URLs, and inherited analysis tokens', async (t) => {
  const options = fixture(t);
  const failed = await createSonarScanner(options, async () => ({ exitCode: 1, signal: null }));
  await assert.rejects(failed({ revision, buildString }, signal), isError('scanner_failed'));
  const missing = await createSonarScanner(options, async () => ({ exitCode: 0, signal: null }));
  await assert.rejects(missing({ revision, buildString }, signal), isError('scanner_receipt_invalid'));
  const timeout = await createSonarScanner(options, async () => { throw new SonarError('scanner_timeout'); });
  await assert.rejects(timeout({ revision, buildString }, signal), isError('scanner_timeout'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(missing({ revision, buildString }, controller.signal), { name: 'AbortError' });
  assert.deepEqual(parseScannerReceipt(receipt(serverUrl), target), { taskId: 'task-id' });
  assert.throws(() => parseScannerReceipt(receipt('https://other.example'), target), isError('scanner_receipt_invalid'));
  assert.throws(() => parseScannerReceipt(`${receipt(serverUrl)}ceTaskId=second\n`, target), isError('scanner_receipt_invalid'));
  process.env.TEST_NIGHTFIX_SCANNER_SECRET = analysisToken;
  try { await assert.rejects(createSonarScanner(options), isError('credential_in_environment')); }
  finally { delete process.env.TEST_NIGHTFIX_SCANNER_SECRET; }
});

test('scanner relay forwards only to its loopback upstream and rejects redirects and external provisioning URLs', async (t) => {
  const seen: string[] = [];
  const backend = createServer((req, res) => {
    seen.push(req.url ?? '');
    assert.equal(req.headers.authorization, `Bearer ${analysisToken}`);
    if (req.url === '/api/v2/analysis/engine') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ downloadUrl: 'http://example.invalid/engine.jar' }));
    } else if (req.url === '/api/v2/analysis/jres') {
      // The body shape must be checked even if it has an unexpected Content-Type.
      res.end(JSON.stringify([{ downloadUrl: `http://${req.headers.host}/api/v2/analysis/jres/1` }]));
    } else if (req.url === '/api/redirect') {
      res.writeHead(302, { Location: '/api/nevertouch' });
      res.end();
    } else {
      res.end('ok');
    }
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => backend.close(() => resolve())));
  const address = backend.address();
  assert.ok(address && typeof address !== 'string');
  const transport = await openScanTransport(`http://127.0.0.1:${address.port}`);
  try {
    const get = (path: string) => fetch(`${transport.origin}${path}`, { headers: { Authorization: `Bearer ${analysisToken}` } });
    const health = await get('/api/system/status');
    assert.equal(await health.text(), 'ok');
    transport.assertNoViolation();
    const jres = await get('/api/v2/analysis/jres');
    assert.equal(jres.status, 200);
    assert.deepEqual(await jres.json(), [{ downloadUrl: `${transport.origin}/api/v2/analysis/jres/1` }]);
    transport.assertNoViolation();
    const redirect = await get('/api/redirect');
    assert.equal(redirect.status, 502);
    await redirect.text();
    assert.throws(() => transport.assertNoViolation(), isError('api_redirect'));
    const external = await get('/api/v2/analysis/engine');
    assert.equal(external.status, 502);
    await external.text();
    assert.deepEqual(seen, ['/api/system/status', '/api/v2/analysis/jres', '/api/redirect', '/api/v2/analysis/engine']);
  } finally { await transport.close(); }
});
