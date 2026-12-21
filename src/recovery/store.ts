import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RoutingSnapshot } from '../model-routing.js';
import { validState, type RunBinding, type RunState } from './records.js';

export class RecoveryError extends Error {
  constructor(readonly code: string) { super(code); }
}

export const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const limit = 8 * 1024 * 1024;
const host = hostname();
const now = () => new Date().toISOString();

type Row = { id: string; payload: string; checksum: string; workspace: string; project: string; blocked: number; owner: number | null; host: string | null };
const workspaceKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const blocked = (state: RunState) => Number(['running', 'quarantined'].includes(state.status));

function decode(row: Row): RunState {
  if (typeof row.payload !== 'string' || Buffer.byteLength(row.payload) > limit || digestOf(row.payload) !== row.checksum) {
    throw new RecoveryError('corrupt_state');
  }
  let state: unknown;
  try { state = JSON.parse(row.payload); } catch { throw new RecoveryError('corrupt_state'); }
  if (!validState(state) || state.id !== row.id || workspaceKey(state.binding.workspace) !== row.workspace
      || state.binding.project.toLowerCase() !== row.project || blocked(state) !== row.blocked
      || (row.owner === null ? row.host !== null : !Number.isSafeInteger(row.owner) || row.owner < 1 || !row.host)) {
    throw new RecoveryError('invalid_state_schema');
  }
  return state;
}

function occupied(pid: number, ownerHost: string | null) {
  // No unsafe TTL overrides, including on hosts with PID reuse or insufficient permissions.
  if (ownerHost !== host) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function privateDirectory(path: string) {
  if (resolve(path) !== path || realpathSync(dirname(path)) !== dirname(path)) throw new RecoveryError('unsafe_state_directory');
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const directory = lstatSync(path);
  if (!directory.isDirectory() || realpathSync(path) !== path || (process.platform !== 'win32'
      && ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()))) throw new RecoveryError('unsafe_state_directory');
}

/** One local private SQLite database. No transaction is held open across external operations. */
export class RecoveryStore {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    privateDirectory(directory);
    const file = join(directory, 'runs.sqlite');
    for (const path of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
      try {
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.nlink !== 1 || realpathSync(path) !== path) throw new RecoveryError('unsafe_state_file');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=EXTRA; PRAGMA trusted_schema=OFF;');
      this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 0 && !this.db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()) {
          this.db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL,
            workspace TEXT NOT NULL, project TEXT NOT NULL, blocked INTEGER NOT NULL, owner INTEGER, host TEXT) STRICT;
            CREATE UNIQUE INDEX workspace_claim ON runs(workspace) WHERE blocked=1;
            CREATE UNIQUE INDEX project_claim ON runs(project) WHERE blocked=1;
            PRAGMA user_version=1;`);
        } else if (version !== 1) throw new RecoveryError('unsupported_store_version');
      });
      if (this.db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new RecoveryError('corrupt_store');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private row(id: string): Row {
    if (!runId.test(id)) throw new RecoveryError('invalid_run_id');
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new RecoveryError('run_not_found');
    return row;
  }

  private encode(state: RunState) {
    const payload = JSON.stringify(state);
    if (Buffer.byteLength(payload) > limit || !validState(JSON.parse(payload))) throw new RecoveryError('invalid_state_schema');
    return [payload, digestOf(payload)] as const;
  }

  create(binding: RunBinding, budget: RoutingSnapshot) {
    return this.transaction(() => {
      const workspace = workspaceKey(binding.workspace);
      const project = binding.project.toLowerCase();
      if (this.db.prepare('SELECT id FROM runs WHERE blocked=1 AND (workspace=? OR project=?)').get(workspace, project)) {
        throw new RecoveryError('target_or_project_busy');
      }
      const id = randomUUID();
      const startedAt = now();
      const state: RunState = { version: 1, id, attemptId: randomUUID(), binding, startedAt, status: 'running',
        budget, stages: {}, checkpoints: [], events: [{ at: startedAt, kind: 'run_started', pid: process.pid }] };
      this.db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?,?)').run(id, ...this.encode(state), workspace, project, 1, process.pid, host);
      return state;
    });
  }

  // A stale owner is replaced only while holding SQLite's writer lock.
  claim(id: string, binding: RunBinding) {
    return this.transaction(() => {
      const row = this.row(id);
      const state = decode(row);
      if (state.status !== 'running') throw new RecoveryError('run_is_terminal');
      if (state.binding.workspace !== binding.workspace || state.binding.project !== binding.project
          || state.binding.server !== binding.server || state.binding.configDigest !== binding.configDigest) throw new RecoveryError('binding_mismatch');
      if (row.owner !== null && occupied(row.owner, row.host)) throw new RecoveryError('run_busy');
      if (row.owner !== null) state.events.push({ at: now(), kind: 'interruption_detected', pid: row.owner, stage: state.stage });
      this.db.prepare('UPDATE runs SET payload=?, checksum=?, owner=?, host=? WHERE id=?').run(...this.encode(state), process.pid, host, id);
      return state;
    });
  }

  save(state: RunState) {
    const terminal = state.status !== 'running';
    const result = this.db.prepare('UPDATE runs SET payload=?, checksum=?, blocked=?, owner=?, host=? WHERE id=? AND owner=? AND host=?')
      .run(...this.encode(state), blocked(state), terminal ? null : process.pid, terminal ? null : host, state.id, process.pid, host);
    if (result.changes !== 1) throw new RecoveryError('run_not_owned');
  }

  inspect(id?: string) {
    const rows = id === undefined ? this.db.prepare('SELECT * FROM runs ORDER BY rowid DESC').all() as Row[] : [this.row(id)];
    return rows.map((row) => ({ state: decode(row), ownerPid: row.owner, active: row.owner !== null && occupied(row.owner, row.host) }));
  }
}
