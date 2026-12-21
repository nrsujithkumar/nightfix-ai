import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createSonarClient, SonarError } from '../src/integrations/sonar-api.js';

const projectKey = 'demo';
const settings = { projectKey, serverUrl: 'http://localhost:9000', readToken: 'fake_read_token_example' };
const signal = new AbortController().signal;
const isError = (code: string) => (error: unknown) => error instanceof SonarError && error.code === code;
const finding = (key: string) => ({ key, project: projectKey, component: 'demo:src/cart.mjs', rule: 'javascript:S1143',
  line: 5, issueStatus: 'OPEN', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], message: 'untrusted message' });
const page = (pageIndex: number, total: number, issues: unknown[]) => ({ paging: { pageIndex, pageSize: 100, total }, issues });

test('discovers MQR findings with project-scoped, bounded pagination and no untrusted prose', async () => {
  const seen: string[] = [];
  const client = createSonarClient(settings, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, settings.serverUrl);
    assert.equal(url.pathname, '/api/issues/search');
    assert.equal(url.searchParams.get('components'), projectKey);
    assert.equal(url.searchParams.get('ps'), '100');
    assert.equal(url.searchParams.get('impactSoftwareQualities'), 'RELIABILITY');
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${settings.readToken}`);
    assert.equal(init?.redirect, 'manual');
    const number = Number(url.searchParams.get('p'));
    seen.push(String(number));
    return Response.json(page(number, 101, number === 1 ? Array.from({ length: 100 }, (_, index) => finding(`x${index}`)) : [finding('last')]));
  });
  const issues = await client.discover(projectKey, signal);
  assert.deepEqual(seen, ['1', '2']);
  assert.equal(issues.length, 101);
  assert.deepEqual(issues.at(-1), { id: 'last', rule: 'javascript:S1143', component: 'demo:src/cart.mjs', line: 5,
    status: 'OPEN', resolution: undefined, impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], external: false });
  assert.doesNotMatch(JSON.stringify(issues), /untrusted message/);
});

test('rejects malformed paging, duplicate IDs, unexpected project, and malformed MQR fields', async () => {
  const cases = [
    [{ paging: { pageIndex: 0, pageSize: 100, total: 0 }, issues: [] }, 'api_invalid_response'],
    [page(1, 1, [{ ...finding('x'), impacts: [{ softwareQuality: 'RELIABILITY', severity: 'MAJOR' }] }]), 'api_invalid_response'],
    [page(1, 1, [{ ...finding('x'), line: -1 }]), 'api_invalid_response'],
    [page(1, 1, [{ ...finding('x'), project: 'other' }]), 'unauthorized_project'],
    [page(1, 2, [finding('x'), finding('x')]), 'api_pagination'],
    [page(1, 2, [finding('x')]), 'api_pagination'],
    [page(1, 2001, []), 'api_pagination'],
  ] as const;
  for (const [payload, code] of cases) {
    const client = createSonarClient(settings, async () => Response.json(payload));
    await assert.rejects(client.discover(projectKey, signal), isError(code));
  }
  for (const response of [new Response('{', { headers: { 'content-type': 'application/json' } }), new Response('not json'),
    Response.json({ data: 'x'.repeat(2 * 1024 * 1024) })]) {
    await assert.rejects(createSonarClient(settings, async () => response).discover(projectKey, signal), isError('api_invalid_response'));
  }
});

test('rejects unauthorized targets and refuses redirects without following them', async () => {
  let calls = 0;
  const client = createSonarClient(settings, async () => {
    calls++;
    return Response.redirect('https://example.com/');
  });
  await assert.rejects(client.discover('another-project', signal), isError('unauthorized_project'));
  assert.equal(calls, 0);
  await assert.rejects(client.discover(projectKey, signal), isError('api_redirect'));
  assert.equal(calls, 1);
  for (const serverUrl of ['http://localhost.evil.test', 'http://name@localhost:9000', 'http://localhost:9000/#x', 'http://localhost:9000/app']) {
    assert.throws(() => createSonarClient({ ...settings, serverUrl }), isError('invalid_configuration'));
  }
  await assert.rejects(client.gate(projectKey, 'unseen-task', signal), isError('analysis_not_current'));
});

test('distinguishes 401 and 403 from server health; errors omit upstream response text', async () => {
  for (const status of [401, 403, 500]) {
    const client = createSonarClient(settings, async (input, init) => {
      if (String(input).endsWith('/api/system/status')) {
        assert.equal(new Headers(init?.headers).has('Authorization'), false);
        return Response.json({ status: 'UP', version: '26.12.0.136340' });
      }
      return Response.json({ error: settings.readToken }, { status });
    });
    assert.equal((await client.health(signal)).version, '26.12.0.136340');
    await assert.rejects(client.discover(projectKey, signal), isError(status === 500 ? 'api_http' : 'api_authentication'));
  }
});

test('cancels in-flight requests and enforces request and CE deadlines', async () => {
  const delayed: typeof fetch = async (_input, init) => { await sleep(5_000, undefined, { signal: init?.signal ?? undefined }); return Response.json({}); };
  await assert.rejects(createSonarClient(settings, delayed, { requestMs: 15 }).discover(projectKey, signal), isError('api_timeout'));
  const controller = new AbortController();
  const inFlight = createSonarClient(settings, delayed).discover(projectKey, controller.signal);
  controller.abort();
  await assert.rejects(inFlight, isError('cancelled'));
  const ce = createSonarClient(settings, async () => Response.json({ queue: [] }), { ceMs: 15, pollMs: 2 });
  await assert.rejects(ce.waitForTask(projectKey, 'task-unseen', () => {}, signal), isError('ce_timeout'));
});

test('polls the exact project CE task through pending and in-progress to analysis ID', async () => {
  let poll = 0;
  const client = createSonarClient(settings, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/api/ce/component');
    assert.equal(url.searchParams.get('component'), projectKey);
    const task = { id: 'matching-task', type: 'REPORT', componentKey: projectKey };
    poll++;
    if (poll < 3) return Response.json({ queue: [{ ...task, status: poll === 1 ? 'PENDING' : 'IN_PROGRESS' }] });
    return Response.json({ queue: [], current: { ...task, status: 'SUCCESS', analysisId: 'analysis-exact' } });
  }, { pollMs: 1 });
  const statuses: string[] = [];
  assert.equal(await client.waitForTask(projectKey, 'matching-task', (status) => statuses.push(status), signal), 'analysis-exact');
  assert.deepEqual(statuses, ['PENDING', 'IN_PROGRESS', 'SUCCESS']);
});

test('requires explicit FIXED status and rejects missing, accepted, removed and replacement issues', async () => {
  for (const variant of ['fixed', 'missing', 'accepted', 'removed', 'replacement']) {
    const issue = { ...finding('original'), issueStatus: variant === 'accepted' ? 'ACCEPTED' : 'FIXED',
      resolution: variant === 'removed' ? 'REMOVED' : 'FIXED' };
    const client = createSonarClient(settings, async (input) => {
      const query = new URL(String(input)).searchParams;
      if (query.has('issues')) return Response.json(variant === 'missing' ? page(1, 0, []) : page(1, 1, [issue]));
      assert.equal(query.get('rules'), issue.rule);
      return Response.json(variant === 'replacement' ? page(1, 1, [finding('replacement')]) : page(1, 0, []));
    });
    const [baseline] = await createSonarClient(settings, async () => Response.json(page(1, 1, [finding('original')]))).discover(projectKey, signal);
    assert.equal(await client.isFixed(projectKey, baseline, signal), variant === 'fixed');
  }
});
