export interface AdvisoryEvidence {
  readonly summary: string;
  readonly verification: readonly string[];
  readonly files: readonly { readonly path: string; readonly excerpt?: string }[];
}

export interface RepairAdvice {
  readonly rootCause: string;
  readonly affectedFiles: readonly string[];
  readonly repairSteps: readonly string[];
  readonly risks: readonly string[];
  readonly regressionTests: readonly string[];
  readonly acceptanceCriteria: readonly string[];
}

export class AdvisoryError extends Error {
  constructor(readonly code: 'invalid_evidence' | 'invalid_advice' | 'suspected_secret_exposure' | 'invalid_receipt'
    | 'unsafe_runtime' | 'rate_limit' | 'quota' | 'request_failed' | 'cancelled' | 'issue_blocked') {
    super(`Advisory rejected: ${code}.`);
    this.name = 'AdvisoryError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type DataError = 'invalid_evidence' | 'invalid_advice';
const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[a-z\d_]{12,}|github_pat_[a-z\d_]{12,}|sk-[a-z\d_-]{12,}|AKIA[A-Z\d]{16})\b|\bbearer[ \t]+[a-z\d._~+/=-]{8,}|\b(?:[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization)[\w-]*)['"]?\s*[:=]\s*['"]?[^\s'",;}]{4,}|:\/\/[^\s/@:]+:[^\s/@]+@/i;

export function rejectSuspectedSecrets(value: string): void {
  if (secret.test(value)) throw new AdvisoryError('suspected_secret_exposure');
}

function text(value: unknown, maxBytes: number, code: DataError): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxBytes
      || /[^\P{C}\t\r\n]|[\u2028\u2029]/u.test(value)) throw new AdvisoryError(code);
  rejectSuspectedSecrets(value);
  const sanitized = value.replace(/\r\n?/g, '\n').trim();
  if (!sanitized) throw new AdvisoryError(code);
  return sanitized;
}

function path(value: unknown, code: DataError): string {
  const sanitized = text(value, 200, code);
  if (/(?:^|\/)(?:\.?env(?:\.[^/]+)?|id_(?:rsa|ed25519)|(?:[^/]*[-_.])?(?:credentials?|secrets?)(?:[-_.][^/]*)?)(?:$|\/)|\.(?:pem|key|pfx|p12|kdbx)(?:$|\/)/i.test(sanitized)) {
    throw new AdvisoryError('suspected_secret_exposure');
  }
  if (sanitized !== value || !sanitized.split('/').every((part) => /^[a-z\d_][a-z\d_.-]*$/i.test(part) && !part.endsWith('.'))) {
    throw new AdvisoryError(code);
  }
  return sanitized;
}

function list<T>(value: unknown, max: number, parse: (value: unknown) => T, code: DataError): T[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) throw new AdvisoryError(code);
  return Array.from(value, parse);
}

export function sanitizeEvidence(value: unknown): AdvisoryEvidence {
  const code = 'invalid_evidence';
  if (!isRecord(value)) throw new AdvisoryError(code);
  const summary = text(value.summary, 1_500, code);
  const verification = list(value.verification, 5, (entry) => text(entry, 500, code), code);
  const files = list(value.files, 8, (file) => {
    if (!isRecord(file)) throw new AdvisoryError(code);
    return { path: path(file.path, code), ...(file.excerpt !== undefined && { excerpt: text(file.excerpt, 1_500, code) }) };
  }, code);
  const evidence = { summary, verification, files };
  if (new Set(files.map((file) => file.path)).size !== files.length || Buffer.byteLength(JSON.stringify(evidence)) > 12_000) {
    throw new AdvisoryError(code);
  }
  return evidence;
}

const shape = {
  rootCause: { type: 'string' },
  ...Object.fromEntries(['affectedFiles', 'repairSteps', 'risks', 'regressionTests', 'acceptanceCriteria']
    .map((key) => [key, { type: 'array', items: { type: 'string' } }])),
};
export const adviceSchema = JSON.stringify({ type: 'object', properties: shape, required: Object.keys(shape), additionalProperties: false });

export function validateAdvice(value: unknown, authorizedPaths: ReadonlySet<string>): RepairAdvice {
  const code = 'invalid_advice';
  if (!isRecord(value) || Object.keys(value).length !== Object.keys(shape).length
      || !Object.keys(shape).every((key) => Object.hasOwn(value, key))) throw new AdvisoryError(code);
  const affectedFiles = list(value.affectedFiles, 8, (entry) => path(entry, code), code);
  if (new Set(affectedFiles).size !== affectedFiles.length || affectedFiles.some((file) => !authorizedPaths.has(file))) {
    throw new AdvisoryError(code);
  }
  const items = (entries: unknown) => list(entries, 8, (entry) => text(entry, 700, code), code);
  const advice = {
    affectedFiles, rootCause: text(value.rootCause, 1_000, code), repairSteps: items(value.repairSteps),
    risks: items(value.risks), regressionTests: items(value.regressionTests), acceptanceCriteria: items(value.acceptanceCriteria),
  };
  if (Buffer.byteLength(JSON.stringify(advice)) > 8_000) throw new AdvisoryError(code);
  return advice;
}
