import { setTimeout as sleep } from 'node:timers/promises';

export const sonarId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const projectId = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const tokenFormat = /^[a-z0-9_-]{16,256}$/i;
const pageSize = 100;
const maximumPages = 20;
const maximumBody = 2 * 1024 * 1024;

export type SonarFailure = 'invalid_configuration' | 'unauthorized_project' | 'credential_in_environment'
  | 'api_authentication' | 'api_redirect' | 'api_http' | 'api_timeout' | 'api_invalid_response' | 'api_pagination'
  | 'server_not_up' | 'docker_unavailable' | 'scanner_failed' | 'scanner_timeout' | 'scanner_receipt_invalid' | 'ce_timeout'
  | 'ce_failed' | 'ce_canceled' | 'analysis_not_current' | 'quality_gate_failed' | 'issue_unresolved'
  | 'no_eligible_issue' | 'ambiguous_issue' | 'unsafe_finding' | 'suppression_detected' | 'isolation_required'
  | 'workspace_busy' | 'omega_failed' | 'verification_failed' | 'unexpected_failure' | 'cancelled';

export class SonarError extends Error {
  constructor(readonly code: SonarFailure) { super(code); }
}

export interface SonarTarget { readonly serverUrl: string; readonly projectKey: string }
export const impactSeverity = ['INFO', 'LOW', 'MEDIUM', 'HIGH', 'BLOCKER'] as const;
export type ImpactSeverity = typeof impactSeverity[number];
export interface SonarImpact { readonly softwareQuality: 'RELIABILITY' | 'MAINTAINABILITY' | 'SECURITY'; readonly severity: ImpactSeverity }
export interface SonarIssue {
  readonly id: string;
  readonly rule: string;
  readonly component: string;
  readonly line?: number;
  readonly status: 'OPEN' | 'CONFIRMED' | 'ACCEPTED' | 'FALSE_POSITIVE' | 'FIXED' | 'IN_SANDBOX';
  readonly resolution?: string;
  readonly impacts: readonly SonarImpact[];
  readonly external: boolean;
}
export type CeStatus = 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED';
export type GateStatus = 'OK' | 'WARN' | 'ERROR' | 'NONE';

export function localOrigin(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        && (serverUrl === url.origin || serverUrl === `${url.origin}/`)) return url.origin;
  } catch { /* Return only a fixed diagnostic. */ }
  throw new SonarError('invalid_configuration');
}

export function validateSonarTarget(target: SonarTarget): SonarTarget {
  if (!projectId.test(target.projectKey)) throw new SonarError('invalid_configuration');
  return Object.freeze({ serverUrl: localOrigin(target.serverUrl), projectKey: target.projectKey });
}

export function validateToken(token: string): void {
  if (!tokenFormat.test(token)) throw new SonarError('invalid_configuration');
  // These capabilities belong in closures, not the inherited environment of Git, Tirion or the verifier.
  if (Object.values(process.env).some((value) => value?.includes(token))) throw new SonarError('credential_in_environment');
}

function invalid(): never { throw new SonarError('api_invalid_response'); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : invalid(); }
function id(value: unknown): string { return typeof value === 'string' && sonarId.test(value) ? value : invalid(); }
function oneOf<const T extends string>(value: unknown, options: readonly T[]): T {
  return typeof value === 'string' && (options as readonly string[]).includes(value) ? value as T : invalid();
}
function parseIssue(value: unknown, project: string): SonarIssue {
  const issue = object(value);
  if (issue.project !== project) throw new SonarError('unauthorized_project');
  if (typeof issue.rule !== 'string' || !/^[a-z0-9_][a-z0-9_.-]{0,63}:[a-z0-9_.-]{1,64}$/i.test(issue.rule)
      || typeof issue.component !== 'string' || issue.component.length > 512
      || (issue.component !== project && !issue.component.startsWith(`${project}:`))
      || (issue.line !== undefined && (!Number.isSafeInteger(issue.line) || Number(issue.line) < 1))
      || (issue.resolution !== undefined && typeof issue.resolution !== 'string') || issue.branch !== undefined
      || issue.pullRequest !== undefined) return invalid();
  const impactRows = issue.impacts === undefined ? [] : array(issue.impacts);
  if (impactRows.length > 3) return invalid();
  const impacts = impactRows.map((value): SonarImpact => {
    const { softwareQuality, severity } = object(value);
    return { softwareQuality: oneOf(softwareQuality, ['RELIABILITY', 'MAINTAINABILITY', 'SECURITY']),
      severity: oneOf(severity, impactSeverity) };
  });
  if (new Set(impacts.map(({ softwareQuality }) => softwareQuality)).size !== impacts.length) return invalid();
  return { id: id(issue.key), rule: issue.rule, component: issue.component, line: issue.line as number | undefined,
    status: oneOf(issue.issueStatus, ['OPEN', 'CONFIRMED', 'ACCEPTED', 'FALSE_POSITIVE', 'FIXED', 'IN_SANDBOX']),
    resolution: issue.resolution as string | undefined, impacts, external: issue.externalRuleEngine !== undefined };
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) return invalid();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBody) return invalid();
      chunks.push(value);
    }
    try { return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))); }
    catch { return invalid(); }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export function createSonarClient(configuration: SonarTarget & { readonly readToken: string },
  transport: typeof fetch = fetch, limits: { requestMs?: number; pollMs?: number; ceMs?: number } = {}) {
  const target = validateSonarTarget(configuration);
  // Don't let Node's opt-in global proxy forward the privileged loopback API traffic.
  if (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.some((arg) => arg.includes('--use-env-proxy'))
      || process.env.NODE_OPTIONS?.includes('--use-env-proxy')) throw new SonarError('invalid_configuration');
  const { readToken } = configuration;
  validateToken(readToken);
  const analysesByTask = new Map<string, string>();
  const { requestMs = 8_000, pollMs = 1_000, ceMs = 120_000 } = limits;
  if (![requestMs <= 30_000 && requestMs, pollMs <= 5_000 && pollMs, ceMs <= 300_000 && ceMs]
    .every((ms) => typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0)) throw new SonarError('invalid_configuration');
  function authorize(project: string): void {
    if (project !== target.projectKey) throw new SonarError('unauthorized_project');
  }
  async function get(path: string, params: Record<string, string>, signal: AbortSignal, authenticated = true) {
    const url = new URL(path, target.serverUrl);
    url.search = new URLSearchParams(params).toString();
    const deadline = AbortSignal.timeout(requestMs);
    const requestSignal = AbortSignal.any([signal, deadline]);
    try {
      requestSignal.throwIfAborted();
      const response = await transport(url, { method: 'GET', redirect: 'manual', signal: requestSignal,
        headers: authenticated ? { Authorization: `Bearer ${readToken}`, Accept: 'application/json' } : { Accept: 'application/json' } });
      try {
        if (response.redirected || (response.status >= 300 && response.status < 400)) throw new SonarError('api_redirect');
        if (response.status === 401 || response.status === 403) throw new SonarError('api_authentication');
        if (!response.ok) throw new SonarError('api_http');
        const data = await readResponse(response);
        if (JSON.stringify(data).includes(readToken)) return invalid();
        requestSignal.throwIfAborted();
        return data;
      } finally {
        if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (signal.aborted) throw new SonarError('cancelled');
      if (deadline.aborted) throw new SonarError('api_timeout');
      if (error instanceof SonarError) throw error;
      throw new SonarError('api_http');
    }
  }

  async function search(project: string, filters: Record<string, string>, signal: AbortSignal): Promise<SonarIssue[]> {
    authorize(project);
    const items = new Map<string, SonarIssue>();
    let total: number | undefined;
    for (let page = 1; page <= maximumPages; page++) {
      const result = await get('/api/issues/search', { ...filters, components: project, p: String(page), ps: String(pageSize) }, signal);
      const paging = object(result.paging);
      const rows = array(result.issues);
      if (paging.pageIndex !== page || paging.pageSize !== pageSize || typeof paging.total !== 'number'
          || !Number.isSafeInteger(paging.total) || paging.total < 0) return invalid();
      total ??= paging.total;
      if (total !== paging.total || total > pageSize * maximumPages || rows.length !== Math.min(pageSize, total - items.size)) {
        throw new SonarError('api_pagination');
      }
      for (const row of rows) {
        const issue = parseIssue(row, project);
        if (items.has(issue.id)) throw new SonarError('api_pagination');
        items.set(issue.id, issue);
      }
      if (items.size === total) return [...items.values()];
    }
    throw new SonarError('api_pagination');
  }

  return {
    async health(signal: AbortSignal) {
      const result = await get('/api/system/status', {}, signal, false);
      if (typeof result.status !== 'string' || typeof result.version !== 'string' || !/^\d+(?:\.\d+){2,4}$/.test(result.version)) return invalid();
      if (result.status !== 'UP') throw new SonarError('server_not_up');
      return { version: result.version };
    },
    discover(project: string, signal: AbortSignal) {
      return search(project, { issueStatuses: 'OPEN,CONFIRMED', scopes: 'MAIN', impactSoftwareQualities: 'RELIABILITY' }, signal);
    },
    async waitForTask(project: string, taskId: string, onStatus: (status: CeStatus) => void, signal: AbortSignal) {
      authorize(project);
      id(taskId);
      const deadline = AbortSignal.timeout(ceMs);
      const pollSignal = AbortSignal.any([signal, deadline]);
      try {
        for (;;) {
          // Unlike api/ce/task this project-scoped endpoint only needs Browse permission.
          const { queue, current } = await get('/api/ce/component', { component: project }, pollSignal);
          const tasks = [...array(queue), ...(current === undefined ? [] : [current])].map(object);
          const matching = tasks.filter((task) => task.id === taskId);
          if (matching.length > 1) return invalid();
          if (matching.length === 1) {
            const task = matching[0];
            if (task.componentKey !== project || task.type !== 'REPORT') return invalid();
            const status = oneOf(task.status, ['PENDING', 'IN_PROGRESS', 'SUCCESS', 'FAILED', 'CANCELED']);
            onStatus(status);
            if (status === 'SUCCESS') {
              const analysisId = id(task.analysisId);
              if (analysesByTask.size >= 64) analysesByTask.delete(analysesByTask.keys().next().value!);
              analysesByTask.set(taskId, analysisId);
              return analysisId;
            }
            if (status === 'FAILED') throw new SonarError('ce_failed');
            if (status === 'CANCELED') throw new SonarError('ce_canceled');
          }
          await sleep(pollMs, undefined, { signal: pollSignal });
        }
      } catch (error) {
        if (signal.aborted) throw new SonarError('cancelled');
        if (deadline.aborted) throw new SonarError('ce_timeout');
        throw error;
      }
    },
    async assertCurrent(project: string, analysisId: string, revision: string, buildString: string, signal: AbortSignal) {
      authorize(project);
      const { analyses } = await get('/api/project_analyses/search', { project, p: '1', ps: '1' }, signal);
      const rows = array(analyses);
      if (rows.length !== 1) throw new SonarError('analysis_not_current');
      const latest = object(rows[0]);
      if (latest.key !== analysisId || latest.revision !== revision || latest.buildString !== buildString) {
        throw new SonarError('analysis_not_current');
      }
    },
    async gate(project: string, taskId: string, signal: AbortSignal, pinnedAnalysisId?: string): Promise<GateStatus> {
      authorize(project);
      const analysisId = pinnedAnalysisId === undefined ? analysesByTask.get(taskId) : id(pinnedAnalysisId);
      if (!analysisId) throw new SonarError('analysis_not_current');
      const { projectStatus } = await get('/api/qualitygates/project_status', { analysisId }, signal);
      return oneOf(object(projectStatus).status, ['OK', 'WARN', 'ERROR', 'NONE']);
    },
    async isFixed(project: string, original: SonarIssue, signal: AbortSignal) {
      authorize(project);
      const rows = await search(project, { issues: id(original.id) }, signal);
      const [issue] = rows;
      if (rows.length !== 1 || issue.id !== original.id || issue.rule !== original.rule || issue.component !== original.component
          || issue.status !== 'FIXED' || issue.resolution !== 'FIXED' || issue.external) return false;
      // The old key being fixed is insufficient if a replacement finding appeared at another line.
      const open = await search(project, { rules: original.rule, resolved: 'false', scopes: 'MAIN' }, signal);
      return !open.some((item) => item.rule === original.rule && item.component === original.component);
    },
  };
}

export type SonarClient = ReturnType<typeof createSonarClient>;
