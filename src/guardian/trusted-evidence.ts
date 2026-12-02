import { execFile as execFileCallback } from 'node:child_process';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { localApproverId } from '../mission/approval-host';
import { ApprovalEvent, replayApprovals } from '../mission/approval-history';
import { ApprovalPolicy, ApprovalStore } from '../mission/approval-store';
import { EvidenceContract, MissionContract, isEvidence, parseMission, planHash } from '../mission/contracts';
import { Context, canPerform } from '../mission/state';
import { captureIntegrity, safeRelative } from '../standards/integrity';
import { GUARDIAN_POLICY_VERSION, verdictFor } from './evidence-gate';
import { GuardianFinding, GuardianReview, GuardianVerdict } from './types';

/* Trust boundary (R3). Registry definitions, candidate files, verifier files and the authorized
 * reference are HOST inputs. Candidate stdout/stderr is captured evidence only; observedChecks
 * come from host verification. Identity measurements reduce, but do not eliminate, filesystem
 * races; no process or filesystem isolation is established by this module. */

export type EvidenceTrustLevel = 'reported' | 'captured' | 'verified';
export type ExecutionLayer = 'lexical' | 'synthetic' | 'unit' | 'integration' | 'http' | 'browser' | 'emulator';
export type CheckOutcome = 'passed' | 'failed' | 'skipped' | 'error';
export type StoreKind = 'posix-approval-store' | 'contractual-memory';
export type RegistryKind = 'builtin' | 'contractual';

export interface ObservedCheckResult {
  id: string;
  outcome: CheckOutcome;
  layer: ExecutionLayer;
  detail?: string;
}

export interface HostIdentity {
  candidateId: string;
  verifierSha256: string;
  policySha256: string;
}

export interface ExecutionCoverageSummary {
  runner: 'host-verifier';
  methodsExecuted: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  subtestsExecuted: number;
  subtestsFailed: number;
  discoveryErrors: number;
  criticalChecksRequired: string[];
  criticalChecksSkipped: string[];
  observedChecks: ObservedCheckResult[];
  layer: ExecutionLayer;
  rawLogRef: string;
  rawLogSha256: string;
}

/** What the evaluated process printed. Observational: never a source of coverage. */
export interface ProcessReport {
  status: 'absent' | 'malformed' | 'present';
  claimedChecks: ObservedCheckResult[];
}

export interface TrustedExecutionAttempt {
  kind: 'amon-trusted-attempt/2';
  attemptId: string;
  registryId: string;
  identityBefore: HostIdentity;
  missionId: string;
  assignmentId: string;
  planHash: string;
  authorizationIds: string[];
  command: string[];
  cwd: string;
  storeKind: StoreKind;
  registryKind: RegistryKind;
  startedAt: string;
}

export interface TrustedExecutionReceipt {
  kind: 'amon-trusted-execution/2';
  receiptId: string;
  attemptId: string;
  trustLevel: EvidenceTrustLevel;
  registryId: string;
  identityBefore: HostIdentity;
  identityAfter: HostIdentity;
  missionId: string;
  assignmentId: string;
  planHash: string;
  authorizationIds: string[];
  command: string[];
  cwd: string;
  environment: { platform: NodeJS.Platform; runtime: string; backend: 'host' };
  storeKind: StoreKind;
  registryKind: RegistryKind;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  terminalEventEmitted: boolean;
  stdoutRef: string;
  stdoutSha256: string;
  stderrRef: string;
  stderrSha256: string;
  processReport: ProcessReport;
  coverage: ExecutionCoverageSummary;
  evidence: EvidenceContract;
}

export interface TrustedCheckDefinition {
  readonly registryId: string;
  readonly layer: ExecutionLayer;
  /** Check ids the host verifier is able to produce and the policy requires. */
  readonly criticalChecks: readonly string[];
  readonly allowSkips: boolean;
  readonly allowEmptySuite: boolean;
  readonly expectedPlatform: NodeJS.Platform;
  /** Fixed observational command derived from host data only. */
  resolveCommand(candidateRoot: string): { command: string; args: string[]; cwd: string };
  /** Host-controlled verification; the only source of observedChecks. Must never follow links. */
  verify(candidateRoot: string): ObservedCheckResult[];
  /** Serializable parameters bound into the policy identity. */
  describe(): Record<string, unknown>;
}

export interface TrustedCheckRegistry {
  readonly kind: RegistryKind;
  ids(): string[];
  get(registryId: string): TrustedCheckDefinition | undefined;
  describe(candidateRoot: string): unknown;
}

export interface TrustedHostContext {
  registry: TrustedCheckRegistry;
  candidateRoot: string;
  candidateFiles: string[];
  /** Verifier sources hashed from disk; defaults to this module. */
  verifierFiles?: string[];
}

export interface TrustedGatePolicy {
  mission: MissionContract;
  assignmentId: string;
  registryIds: string[];
  /** Reference authorized earlier by the host (e.g. frozen candidate); never taken from a receipt. */
  authorized: HostIdentity;
  artifactCandidateId?: string;
  redPhaseReports?: Array<{
    source: string;
    methodsExecuted: number;
    passed: number;
    failed: number;
    errors: number;
    skipped: number;
    receiptId?: string;
    rawLogSha256?: string;
  }>;
}

export interface TrustedStoreAdapter {
  readonly kind: StoreKind;
  readonly directory: string;
  history(): ApprovalEvent[];
  policy(): ApprovalPolicy;
  approverIds(): string[];
  exclusive<T>(operation: () => T): T;
  writeExecutionRecord(name: string, value: unknown): void;
  readExecutionRecord(name: string): unknown;
  listRecordNames(): string[];
  writeArtifact(name: string, content: string | Buffer): { ref: string; sha256: string };
  readArtifact(ref: string): Buffer;
}

export interface TrustedGateResult {
  review: GuardianReview;
  trustLevel: EvidenceTrustLevel;
  verifiedReceiptIds: string[];
  authorizationGranted: false;
  assurance: { store: StoreKind; registry: RegistryKind; certifiesIsolation: false };
}

export type FixedExecFn = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

export interface TrustedRunOptions {
  store: TrustedStoreAdapter;
  host: TrustedHostContext;
  policy: TrustedGatePolicy;
  registryId: string;
}

export interface ContractualRunOptions extends TrustedRunOptions {
  execFn?: FixedExecFn;
  clock?: () => Date;
  timeoutMs?: number;
}

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const LAYERS: readonly ExecutionLayer[] = ['lexical', 'synthetic', 'unit', 'integration', 'http', 'browser', 'emulator'];
const OUTCOMES: readonly CheckOutcome[] = ['passed', 'failed', 'skipped', 'error'];
const REPORT_PREFIX = 'AMON_HARNESS_RESULT=';

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function fail(code: string, message: string, field?: string, expected?: unknown, actual?: unknown): GuardianFinding {
  return { code, severity: 'error', message, ...(field ? { field } : {}), ...(expected !== undefined ? { expected } : {}), ...(actual !== undefined ? { actual } : {}) };
}

function validIso(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isObservedCheck(v: unknown): v is ObservedCheckResult {
  const c = v as ObservedCheckResult;
  return !!c && typeof c === 'object' && typeof c.id === 'string' && c.id.length > 0 &&
    OUTCOMES.includes(c.outcome) && LAYERS.includes(c.layer);
}

/* ───────────── Identity measurement (host inputs only) ───────────── */

/** Reuses captureIntegrity (shared with pre-pr.ts). freezePrePrCandidate is not reused: it needs a Git
 * repository and the POSIX ApprovalStore. Only the listed files are measured. */
export function measureCandidateIdentity(root: string, files: string[]): { candidateId: string; entryCount: number } {
  const realRoot = fs.realpathSync(root);
  const capture = captureIntegrity(realRoot, files, new Set(files));
  if (capture.errors.length > 0) {
    throw new Error(`CANDIDATE_MEASUREMENT_FAILED:${capture.errors.join(',')}`);
  }
  const identities = capture.entries.map(({ contentBase64: _omit, ...id }) => id);
  return {
    candidateId: sha256(canonicalJson({ root: realRoot, entries: identities })),
    entryCount: identities.length,
  };
}

export function measureVerifierSha256(files: string[]): string {
  if (files.length === 0) throw new Error('VERIFIER_FILES_MISSING');
  return sha256(canonicalJson(files.map((f) => sha256(fs.readFileSync(fs.realpathSync(f))))));
}

export function measureHostIdentity(host: TrustedHostContext): HostIdentity {
  const root = fs.realpathSync(host.candidateRoot);
  const { candidateId } = measureCandidateIdentity(root, host.candidateFiles);
  const verifierSha256 = measureVerifierSha256(host.verifierFiles ?? [__filename]);
  const policySha256 = sha256(canonicalJson({ verifierSha256, registry: host.registry.describe(root) }));
  return { candidateId, verifierSha256, policySha256 };
}

/* ───────────── Trusted Check Registry ───────────── */

const BUILTIN = Symbol('amon.trusted-check.builtin');

function stampBuiltin(def: TrustedCheckDefinition): TrustedCheckDefinition {
  Object.defineProperty(def, BUILTIN, { value: true });
  return Object.freeze(def);
}

function makeRegistry(defs: TrustedCheckDefinition[], kind: RegistryKind): TrustedCheckRegistry {
  const map = new Map<string, TrustedCheckDefinition>();
  for (const def of defs) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(def.registryId) || map.has(def.registryId)) {
      throw new Error('INVALID_OR_DUPLICATE_CHECK_DEFINITION');
    }
    map.set(def.registryId, def);
  }
  return Object.freeze({
    kind,
    ids: () => [...map.keys()].sort(),
    get: (id: string) => map.get(id),
    describe: (candidateRoot: string) => [...map.values()]
      .sort((a, b) => a.registryId.localeCompare(b.registryId))
      .map((d) => ({
        registryId: d.registryId,
        layer: d.layer,
        criticalChecks: [...d.criticalChecks],
        allowSkips: d.allowSkips,
        allowEmptySuite: d.allowEmptySuite,
        expectedPlatform: d.expectedPlatform,
        params: d.describe(),
        command: d.resolveCommand(candidateRoot),
      })),
  });
}

/** Production registry: only built-in definitions created by this module are accepted. */
export function createTrustedCheckRegistry(defs: TrustedCheckDefinition[]): TrustedCheckRegistry {
  if (!defs.every((d) => (d as unknown as Record<symbol, unknown>)[BUILTIN] === true)) {
    throw new Error('CHECK_DEFINITION_NOT_BUILTIN');
  }
  return makeRegistry(defs, 'builtin');
}

const CONTENT_SCRIPT = [
  "const fs=require('node:fs'),crypto=require('node:crypto');let outcome='error';",
  'try{const s=fs.lstatSync(process.argv[1]);',
  "if(s.isFile()){outcome=crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex')===process.argv[2]?'passed':'failed';}else{outcome='failed';}}catch(e){}",
  "console.log('" + REPORT_PREFIX + "'+JSON.stringify({observedChecks:[{id:'fixture-content-check',outcome,layer:'integration'}]}));",
  "process.exit(outcome==='passed'?0:1);",
].join('');

const SYMLINK_SCRIPT = [
  "const fs=require('node:fs'),path=require('node:path');",
  "const root=process.argv[1],links=JSON.parse(process.argv[2]);let outcome='passed';",
  'for(const l of links){try{const p=path.join(root,l.path);const s=fs.lstatSync(p);',
  "if(!s.isSymbolicLink()){if(outcome!=='error')outcome='failed';continue;}",
  "if(fs.readlinkSync(p).replace(/\\\\/g,'/')!==l.target&&outcome!=='error')outcome='failed';}catch(e){outcome='error';}}",
  "console.log('" + REPORT_PREFIX + "'+JSON.stringify({observedChecks:[{id:'adapter-symlink-check',outcome,layer:'integration'}]}));",
  "process.exit(outcome==='passed'?0:1);",
].join('');

/** Verifies the CONTENT of one file. It says nothing about links. */
export function fixtureContentCheck(params: { subject: string; expectedSha256: string }): TrustedCheckDefinition {
  if (!safeRelative(params.subject) || !SHA256_RE.test(params.expectedSha256)) throw new Error('INVALID_CHECK_PARAMETERS');
  const layer: ExecutionLayer = 'integration';
  return stampBuiltin({
    registryId: 'fixture-content-check',
    layer,
    criticalChecks: ['fixture-content-check'],
    allowSkips: false,
    allowEmptySuite: false,
    expectedPlatform: process.platform,
    resolveCommand: (root) => ({
      command: process.execPath,
      args: ['-e', CONTENT_SCRIPT, path.join(root, params.subject), params.expectedSha256],
      cwd: root,
    }),
    verify: (root) => {
      let outcome: CheckOutcome = 'error';
      let detail: string | undefined;
      try {
        const target = path.join(root, params.subject);
        const stat = fs.lstatSync(target);
        if (!stat.isFile()) {
          outcome = 'failed';
          detail = 'subject-is-not-an-ordinary-file';
        } else {
          outcome = sha256(fs.readFileSync(target)) === params.expectedSha256 ? 'passed' : 'failed';
        }
      } catch (e) {
        detail = (e as NodeJS.ErrnoException).code ?? 'error';
      }
      return [{ id: 'fixture-content-check', outcome, layer, ...(detail ? { detail } : {}) }];
    },
    describe: () => ({ subject: params.subject, expectedSha256: params.expectedSha256, scriptSha256: sha256(CONTENT_SCRIPT) }),
  });
}

/** Verifies that each path is a real link with the expected lexical target, using lstat/readlink only
 * (no link is ever followed). Without native link support the outcome is failed, never passed. */
export function adapterSymlinkCheck(params: { links: Array<{ path: string; target: string }> }): TrustedCheckDefinition {
  if (params.links.length === 0 || !params.links.every((l) => safeRelative(l.path) && typeof l.target === 'string' && l.target.length > 0)) {
    throw new Error('INVALID_CHECK_PARAMETERS');
  }
  const layer: ExecutionLayer = 'integration';
  const links = params.links.map((l) => ({ path: l.path, target: l.target })).sort((a, b) => a.path.localeCompare(b.path));
  return stampBuiltin({
    registryId: 'adapter-symlink-check',
    layer,
    criticalChecks: ['adapter-symlink-check'],
    allowSkips: false,
    allowEmptySuite: false,
    expectedPlatform: process.platform,
    resolveCommand: (root) => ({ command: process.execPath, args: ['-e', SYMLINK_SCRIPT, root, JSON.stringify(links)], cwd: root }),
    verify: (root) => {
      let outcome: CheckOutcome = 'passed';
      const details: string[] = [];
      const mark = (o: CheckOutcome, why: string) => {
        details.push(why);
        if (outcome !== 'error') outcome = o;
      };
      for (const link of links) {
        try {
          let parent = root;
          for (const part of link.path.split('/').slice(0, -1)) {
            parent = path.join(parent, part);
            if (fs.lstatSync(parent).isSymbolicLink()) throw Object.assign(new Error('ancestor'), { code: 'ANCESTOR_LINK' });
          }
          const file = path.join(root, link.path);
          if (!fs.lstatSync(file).isSymbolicLink()) { mark('failed', `${link.path}:not-a-symlink`); continue; }
          const actual = fs.readlinkSync(file).replace(/\\/g, '/');
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(link.path), actual));
          if (actual !== link.target) mark('failed', `${link.path}:target-mismatch`);
          else if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) mark('failed', `${link.path}:target-outside-root`);
        } catch (e) {
          mark('error', `${link.path}:${(e as NodeJS.ErrnoException).code ?? 'error'}`);
        }
      }
      return [{ id: 'adapter-symlink-check', outcome, layer, ...(details.length ? { detail: details.join(';') } : {}) }];
    },
    describe: () => ({ links, scriptSha256: sha256(SYMLINK_SCRIPT) }),
  });
}

/* ───────────── Stores ───────────── */

export function defaultFixedExec(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = execFileCallback(
      command,
      args,
      { cwd: options.cwd, encoding: 'utf8', timeout: options.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        const exitCode = e ? (typeof e.code === 'number' ? e.code : 1) : 0;
        resolvePromise({ exitCode, stdout: stdout ?? '', stderr: stderr || e?.message || '' });
      }
    );
    child.stdin?.end();
  });
}

/** Wraps the canonical POSIX ApprovalStore. On Windows its constructor-time checks still throw
 * UNSUPPORTED_APPROVAL_HOST; there is no bypass. Not exercised on this host. */
export function createPosixTrustedStoreAdapter(store: ApprovalStore): TrustedStoreAdapter {
  const artifactsDir = path.join(store.directory, 'artifacts');
  return {
    kind: 'posix-approval-store',
    directory: store.directory,
    history: () => store.history(),
    policy: () => store.policy(),
    approverIds: () => [localApproverId()],
    exclusive: (op) => store.exclusive(op),
    writeExecutionRecord: (name, value) => store.writeExecutionRecord(name, value),
    readExecutionRecord: (name) => store.readExecutionRecord(name),
    listRecordNames: () =>
      fs.readdirSync(store.directory)
        .filter((n) => /^(attempt|result)-[a-f0-9-]{36}\.json$/.test(n))
        .map((n) => n.slice(0, -5))
        .sort(),
    writeArtifact: (name, content) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error('INVALID_ARTIFACT_NAME');
      store.policy();
      if (!fs.existsSync(artifactsDir)) fs.mkdirSync(artifactsDir, { mode: 0o700 });
      const fd = fs.openSync(path.join(artifactsDir, name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return { ref: `artifacts/${name}`, sha256: sha256(content) };
    },
    readArtifact: (ref) => {
      if (!/^artifacts\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ref)) throw new Error('INVALID_ARTIFACT_REF');
      store.policy();
      return fs.readFileSync(path.join(store.directory, ref));
    },
  };
}

/** In-memory HMAC store for CONTRACTUAL tests only. It does not certify persistence, key isolation
 * or OS permissions, and never replaces ApprovalStore. History is replayed with the real
 * replayApprovals, so events must satisfy the production journal rules. */
export function createContractualMemoryStore(
  directory: string,
  policy: ApprovalPolicy,
  events: ApprovalEvent[],
  hmacKey: Buffer,
  approverIds: string[] = ['human-approver']
): TrustedStoreAdapter {
  const records = new Map<string, { payload: string; mac: string }>();
  const artifacts = new Map<string, Buffer>();
  let locked = false;
  const sign = (name: string, payload: string) => createHmac('sha256', hmacKey).update(`${name}\0${payload}`).digest('hex');
  replayApprovals(events);
  return {
    kind: 'contractual-memory',
    directory,
    history: () => structuredClone(events),
    policy: () => structuredClone(policy),
    approverIds: () => [...approverIds],
    exclusive: <T>(operation: () => T): T => {
      if (locked) throw new Error('APPROVAL_STORE_BUSY');
      locked = true;
      try {
        const res = operation();
        if (res && typeof (res as { then?: unknown }).then === 'function') throw new Error('ASYNC_APPROVAL_TRANSACTION');
        return res;
      } finally { locked = false; }
    },
    writeExecutionRecord: (name, value) => {
      if (!/^(fixture|attempt|result)-[a-f0-9-]{36}$/.test(name)) throw new Error('INVALID_EXECUTION_RECORD_NAME');
      if (records.has(name)) throw new Error('EXECUTION_RECORD_EXISTS');
      const payload = JSON.stringify(value);
      records.set(name, { payload, mac: sign(name, payload) });
    },
    readExecutionRecord: (name) => {
      if (!/^(fixture|attempt|result)-[a-f0-9-]{36}$/.test(name)) throw new Error('INVALID_EXECUTION_RECORD_NAME');
      const entry = records.get(name);
      if (!entry) throw new Error('EXECUTION_RECORD_INVALID');
      const expected = Buffer.from(sign(name, entry.payload), 'hex');
      const actual = Buffer.from(entry.mac, 'hex');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('EXECUTION_RECORD_INVALID');
      return JSON.parse(entry.payload);
    },
    listRecordNames: () => [...records.keys()].filter((k) => /^(attempt|result)-/.test(k)).sort(),
    writeArtifact: (name, content) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error('INVALID_ARTIFACT_NAME');
      const buf = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
      const ref = `artifacts/${name}`;
      if (artifacts.has(ref)) throw new Error('ARTIFACT_EXISTS');
      artifacts.set(ref, buf);
      return { ref, sha256: sha256(buf) };
    },
    readArtifact: (ref) => {
      const buf = artifacts.get(ref);
      if (!buf) throw new Error('ARTIFACT_MISSING');
      return Buffer.from(buf);
    },
  };
}

/* ───────────── Authorization ───────────── */

function contextAt(store: TrustedStoreAdapter, at: Date): Context {
  const events = store.history().filter((e) => Date.parse(e.recordedAt) <= at.getTime());
  const policy = store.policy();
  return {
    now: at,
    authorizations: replayApprovals(events),
    evidence: [],
    repositoryAliases: [...policy.repositoryAliases],
    approverIds: store.approverIds(),
    allowedActions: [...policy.allowedActions],
  };
}

function authorizeVerification(store: TrustedStoreAdapter, mission: MissionContract, assignmentId: string, at: Date): string[] {
  const result = canPerform(mission, assignmentId, 'verify', contextAt(store, at));
  if (!result.ok) throw new Error(result.errors[0] || 'NOT_AUTHORIZED');
  return [...new Set(
    result.checks.filter((c) => c.code === 'AUTHORIZATION_SELECTED' && c.assignmentId === assignmentId)
      .map((c) => String(c.facts.authorizationId))
  )].sort();
}

/** Grants must have been valid when the attempt began and not revoked before it finished. */
function historicalAuthorizationFailure(store: TrustedStoreAdapter, mission: MissionContract, assignmentId: string,
  receipt: TrustedExecutionReceipt): string | null {
  let ids: string[];
  try {
    ids = authorizeVerification(store, mission, assignmentId, new Date(receipt.startedAt));
  } catch { return 'AUTHORIZATION_HISTORY_INVALID'; }
  if (JSON.stringify(ids) !== JSON.stringify([...receipt.authorizationIds].sort())) return 'AUTHORIZATION_HISTORY_INVALID';
  const finished = Date.parse(receipt.finishedAt);
  const revoked = store.history().some((e) => e.kind === 'revoked' &&
    ids.includes(e.authorization.authorizationId) && Date.parse(e.recordedAt) <= finished);
  return revoked ? 'AUTHORIZATION_REVOKED_DURING_EXECUTION' : null;
}

/* ───────────── Runner ───────────── */

export function parseProcessReport(stdout: string): ProcessReport {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(REPORT_PREFIX));
  if (!line) return { status: 'absent', claimedChecks: [] };
  try {
    const parsed = JSON.parse(line.slice(REPORT_PREFIX.length)) as { observedChecks?: unknown };
    if (!Array.isArray(parsed.observedChecks) || !parsed.observedChecks.every(isObservedCheck)) throw new Error('shape');
    return { status: 'present', claimedChecks: (parsed.observedChecks as ObservedCheckResult[]).map((c) => ({ id: c.id, outcome: c.outcome, layer: c.layer })) };
  } catch { return { status: 'malformed', claimedChecks: [] }; }
}

function hostVerify(def: TrustedCheckDefinition, root: string): ObservedCheckResult[] {
  try {
    const observed = def.verify(root);
    if (Array.isArray(observed) && observed.every(isObservedCheck)) return observed.map((c) => ({ ...c }));
  } catch { /* fall through to error outcome */ }
  return def.criticalChecks.map((id) => ({ id, outcome: 'error' as const, layer: def.layer, detail: 'host-verifier-failed' }));
}

function summarize(def: TrustedCheckDefinition, observed: ObservedCheckResult[], rawLogRef: string, rawLogSha256: string): ExecutionCoverageSummary {
  const count = (o: CheckOutcome) => observed.filter((c) => c.outcome === o).length;
  return {
    runner: 'host-verifier',
    methodsExecuted: observed.length,
    passed: count('passed'), failed: count('failed'), errors: count('error'), skipped: count('skipped'),
    subtestsExecuted: 0, subtestsFailed: 0, discoveryErrors: 0,
    criticalChecksRequired: [...def.criticalChecks],
    criticalChecksSkipped: observed.filter((c) => c.outcome === 'skipped' && def.criticalChecks.includes(c.id)).map((c) => c.id),
    observedChecks: observed,
    layer: def.layer,
    rawLogRef, rawLogSha256,
  };
}

const sameIdentity = (a: HostIdentity, b: HostIdentity) =>
  a.candidateId === b.candidateId && a.verifierSha256 === b.verifierSha256 && a.policySha256 === b.policySha256;

async function runInternal(options: ContractualRunOptions): Promise<{ attemptId: string; receiptId: string; receipt: TrustedExecutionReceipt }> {
  const clock = options.clock ?? (() => new Date());
  const execFn = options.execFn ?? defaultFixedExec;
  const { store, host, policy } = options;

  const def = host.registry.get(options.registryId);
  if (!def || !policy.registryIds.includes(options.registryId)) throw new Error('CHECK_NOT_REGISTERED');
  const authorized = policy.authorized;
  if (![authorized.candidateId, authorized.verifierSha256, authorized.policySha256].every((h) => SHA256_RE.test(h))) {
    throw new Error('INVALID_TRUSTED_POLICY');
  }
  const root = fs.realpathSync(host.candidateRoot);
  const mission = parseMission(policy.mission);
  const mHash = planHash(mission);

  const before = measureHostIdentity(host);
  if (before.candidateId !== authorized.candidateId) throw new Error('CANDIDATE_IDENTITY_MISMATCH');
  if (before.verifierSha256 !== authorized.verifierSha256 || before.policySha256 !== authorized.policySha256) {
    throw new Error('VERIFIER_OR_POLICY_IDENTITY_MISMATCH');
  }

  const spec = def.resolveCommand(root);
  const command = [spec.command, ...spec.args];
  const attemptId = randomUUID();
  const receiptId = randomUUID();
  let startedAt = '';
  let authorizationIds: string[] = [];

  store.exclusive(() => {
    const now = clock();
    startedAt = now.toISOString();
    authorizationIds = authorizeVerification(store, mission, policy.assignmentId, now);
    const attempt: TrustedExecutionAttempt = {
      kind: 'amon-trusted-attempt/2', attemptId, registryId: def.registryId, identityBefore: before,
      missionId: mission.missionId, assignmentId: policy.assignmentId, planHash: mHash, authorizationIds,
      command, cwd: spec.cwd, storeKind: store.kind, registryKind: host.registry.kind, startedAt,
    };
    store.writeExecutionRecord(`attempt-${attemptId}`, attempt);
  });

  const exec = await execFn(spec.command, spec.args, { cwd: spec.cwd, timeoutMs: options.timeoutMs ?? 60_000 });
  // Host verification is the only source of coverage; stdout is stored but never trusted for it.
  const observed = hostVerify(def, root);
  const after = measureHostIdentity(host);
  const finishedAt = clock().toISOString();
  if (Date.parse(finishedAt) < Date.parse(startedAt)) throw new Error('INVALID_EXECUTION_CLOCK');

  const postIds = store.exclusive(() => authorizeVerification(store, mission, policy.assignmentId, new Date(finishedAt)));
  if (JSON.stringify(postIds) !== JSON.stringify(authorizationIds)) throw new Error('AUTHORIZATION_CHANGED_DURING_RUN');

  const stdoutArtifact = store.writeArtifact(`stdout-${receiptId}.log`, exec.stdout);
  const stderrArtifact = store.writeArtifact(`stderr-${receiptId}.log`, exec.stderr);
  const rawLogArtifact = store.writeArtifact(`raw-${receiptId}.log`, `${exec.stdout}\n${exec.stderr}`);
  const coverage = summarize(def, observed, rawLogArtifact.ref, rawLogArtifact.sha256);
  const stable = sameIdentity(before, after);

  const evidence: EvidenceContract = {
    source: 'assignment', jobId: `result-${receiptId}`, action: 'verify',
    status: exec.exitCode === 0 && coverage.failed === 0 && coverage.errors === 0 && stable ? 'done' : 'failed',
    observedAt: finishedAt, verifiedBaseSha: mission.baseSha, verifiedBranch: mission.branch,
    evidenceReference: `result-${receiptId}`, missionId: mission.missionId, assignmentId: policy.assignmentId, planHash: mHash,
  };
  const receipt: TrustedExecutionReceipt = {
    kind: 'amon-trusted-execution/2', receiptId, attemptId, trustLevel: 'captured', registryId: def.registryId,
    identityBefore: before, identityAfter: after, missionId: mission.missionId, assignmentId: policy.assignmentId,
    planHash: mHash, authorizationIds, command, cwd: spec.cwd,
    environment: { platform: process.platform, runtime: `node-${process.version}`, backend: 'host' },
    storeKind: store.kind, registryKind: host.registry.kind, startedAt, finishedAt, exitCode: exec.exitCode,
    terminalEventEmitted: true, stdoutRef: stdoutArtifact.ref, stdoutSha256: stdoutArtifact.sha256,
    stderrRef: stderrArtifact.ref, stderrSha256: stderrArtifact.sha256,
    processReport: parseProcessReport(exec.stdout), coverage, evidence,
  };
  store.writeExecutionRecord(`result-${receiptId}`, receipt);
  return { attemptId, receiptId, receipt };
}

/** Production path: the caller selects only a host-registered check id. Command, parser, coverage and
 * clock are not injectable here. */
export function runTrustedCheck(options: TrustedRunOptions) {
  return runInternal({ store: options.store, host: options.host, policy: options.policy, registryId: options.registryId });
}

/** Test seams (arbitrary definitions, injected exec/clock, in-memory store) live ONLY here. */
export const contractual = Object.freeze({
  createRegistry: (defs: TrustedCheckDefinition[]): TrustedCheckRegistry => makeRegistry(defs, 'contractual'),
  createMemoryStore: createContractualMemoryStore,
  runTrustedCheck: (options: ContractualRunOptions) => runInternal(options),
});

/* ───────────── Guardian gate ───────────── */

function attemptMatchesReceipt(a: TrustedExecutionAttempt, r: TrustedExecutionReceipt): boolean {
  return a.attemptId === r.attemptId && a.registryId === r.registryId && sameIdentity(a.identityBefore, r.identityBefore) &&
    a.missionId === r.missionId && a.assignmentId === r.assignmentId && a.planHash === r.planHash &&
    JSON.stringify(a.command) === JSON.stringify(r.command) && a.cwd === r.cwd &&
    JSON.stringify(a.authorizationIds) === JSON.stringify(r.authorizationIds) &&
    a.storeKind === r.storeKind && a.registryKind === r.registryKind && a.startedAt === r.startedAt;
}

export function evaluateTrustedEvidenceGate(options: {
  store: TrustedStoreAdapter;
  host: TrustedHostContext;
  policy: TrustedGatePolicy;
  reportedClaims?: unknown[];
  reviewedAt?: string;
  requireCurrentAuthorization?: boolean;
}): TrustedGateResult {
  const reviewedAt = options.reviewedAt ?? new Date().toISOString();
  const findings: GuardianFinding[] = [];
  const verifiedReceiptIds: string[] = [];
  const { store, host, policy } = options;
  const mission = parseMission(policy.mission);
  const expectedPlanHash = planHash(mission);
  const authorized = policy.authorized;

  if (![authorized.candidateId, authorized.verifierSha256, authorized.policySha256].every((h) => typeof h === 'string' && SHA256_RE.test(h))) {
    findings.push(fail('INVALID_TRUSTED_POLICY', 'Authorized reference identities are not valid SHA-256 digests', 'authorized'));
  }
  if (policy.registryIds.length === 0) {
    findings.push(fail('NO_REQUIRED_CHECKS', 'Policy requires no registered checks; nothing can be verified', 'registryIds'));
  }

  // Current measurement from host inputs: never from a receipt or a declared hash.
  let currentOk = false;
  try {
    const current = measureHostIdentity(host);
    if (current.candidateId !== authorized.candidateId) {
      findings.push(fail('CANDIDATE_IDENTITY_MISMATCH', 'Currently measured candidate differs from the authorized reference', 'candidateId', authorized.candidateId, current.candidateId));
    }
    if (current.verifierSha256 !== authorized.verifierSha256 || current.policySha256 !== authorized.policySha256) {
      findings.push(fail('VERIFIER_OR_POLICY_TAMPERED', 'Currently measured verifier or policy differs from the authorized reference', 'policySha256', authorized.policySha256, current.policySha256));
    }
    currentOk = sameIdentity(current, authorized);
  } catch (e) {
    findings.push(fail('CANDIDATE_MEASUREMENT_FAILED', `Host measurement failed: ${(e as Error).message.slice(0, 200)}`, 'candidateId'));
  }

  if (policy.artifactCandidateId && policy.artifactCandidateId !== authorized.candidateId) {
    findings.push(fail('ARTIFACT_CANDIDATE_MISMATCH', 'Published artifact candidateId differs from approved candidateId', 'artifactCandidateId', authorized.candidateId, policy.artifactCandidateId));
  }

  const attempts = new Map<string, TrustedExecutionAttempt>();
  const receipts: TrustedExecutionReceipt[] = [];
  let names: string[] = [];
  try { names = store.listRecordNames(); } catch { findings.push(fail('EXECUTION_RECORD_INVALID', 'Unable to list trusted execution records')); }
  for (const name of names) {
    try {
      const value = store.readExecutionRecord(name) as Record<string, unknown>;
      if (name.startsWith('attempt-') && value?.kind === 'amon-trusted-attempt/2') {
        attempts.set((value as unknown as TrustedExecutionAttempt).attemptId, value as unknown as TrustedExecutionAttempt);
      } else if (name.startsWith('result-') && value?.kind === 'amon-trusted-execution/2') {
        receipts.push(value as unknown as TrustedExecutionReceipt);
      }
    } catch { findings.push(fail('EXECUTION_RECORD_INVALID', `Corrupt or tampered execution record: ${name}`, name)); }
  }

  const artifactDigestsOk = (r: TrustedExecutionReceipt): boolean => {
    try {
      return sha256(store.readArtifact(r.stdoutRef)) === r.stdoutSha256 && sha256(store.readArtifact(r.stderrRef)) === r.stderrSha256 &&
        sha256(store.readArtifact(r.coverage.rawLogRef)) === r.coverage.rawLogSha256;
    } catch { return false; }
  };

  for (const red of policy.redPhaseReports ?? []) {
    const sum = red.passed + red.failed + red.errors + red.skipped;
    const match = red.receiptId ? receipts.find((r) => r.receiptId === red.receiptId) : undefined;
    const verified = !!match && !!red.rawLogSha256 && SHA256_RE.test(red.rawLogSha256) && match.coverage.rawLogSha256 === red.rawLogSha256 &&
      artifactDigestsOk(match) && sum === red.methodsExecuted && match.coverage.methodsExecuted === red.methodsExecuted &&
      match.coverage.passed === red.passed && match.coverage.failed === red.failed &&
      match.coverage.errors === red.errors && match.coverage.skipped === red.skipped;
    if (!verified) {
      findings.push(fail('RED_EVIDENCE_UNVERIFIED', `RED phase claim from ${red.source} has no matching recoverable receipt/log or inconsistent counts`, 'redPhaseReports', red.methodsExecuted, sum));
    }
  }
  if (new Set((policy.redPhaseReports ?? []).map((r) => r.passed)).size > 1) {
    findings.push(fail('EVIDENCE_COUNT_MISMATCH', 'Conflicting RED phase pass counts across reports', 'redPhaseReports'));
  }

  const perAttempt = new Map<string, number>();
  for (const r of receipts) perAttempt.set(r.attemptId, (perAttempt.get(r.attemptId) ?? 0) + 1);
  for (const [id, n] of perAttempt) {
    if (n > 1) findings.push(fail('DUPLICATE_RECEIPT_FOR_ATTEMPT', `Multiple receipts for attempt ${id}`, 'attemptId', 1, n));
  }
  for (const a of attempts.values()) {
    if (a.identityBefore.candidateId !== authorized.candidateId) continue;
    if (!receipts.some((r) => r.attemptId === a.attemptId && r.terminalEventEmitted === true)) {
      findings.push(fail('TERMINAL_EVENT_MISSING', `Attempt ${a.attemptId} has no correlated terminal receipt`, 'attemptId', a.attemptId));
    }
  }

  const forCandidate = receipts.filter((r) => r.identityBefore?.candidateId === authorized.candidateId);
  if (receipts.length > 0 && forCandidate.length === 0) {
    findings.push(fail('CANDIDATE_MISMATCH', 'Receipts exist only for a different candidate identity', 'candidateId', authorized.candidateId));
  }
  if (forCandidate.length === 0) {
    findings.push(fail('TRUSTED_RECEIPT_MISSING', 'No trusted execution receipt found for the authorized candidate', 'candidateId', authorized.candidateId));
  }

  for (const registryId of policy.registryIds) {
    const def = host.registry.get(registryId);
    if (!def) { findings.push(fail('CHECK_NOT_REGISTERED', `Check is not registered by the host: ${registryId}`, 'registryIds', registryId)); continue; }
    const mine = forCandidate.filter((r) => r.registryId === registryId);
    if (mine.length === 0) { findings.push(fail('REQUIRED_CHECK_MISSING', `Required registered check has no receipt: ${registryId}`, 'registryIds', registryId)); continue; }

    let expectedSpec: { command: string[]; cwd: string } | undefined;
    try {
      const s = def.resolveCommand(fs.realpathSync(host.candidateRoot));
      expectedSpec = { command: [s.command, ...s.args], cwd: s.cwd };
    } catch { findings.push(fail('CANDIDATE_MEASUREMENT_FAILED', 'Unable to resolve the registered command', 'registryIds', registryId)); }

    for (const r of mine) {
      let sound = currentOk;
      const bad = (f: GuardianFinding) => { findings.push(f); sound = false; };
      const attempt = attempts.get(r.attemptId);

      if (r.trustLevel !== 'captured' || !UUID_RE.test(r.receiptId) || !UUID_RE.test(r.attemptId) || !attempt) {
        bad(fail('EXECUTION_RECORD_INVALID', 'Receipt lacks a valid correlated attempt', 'attemptId', r.attemptId));
      } else if (!attemptMatchesReceipt(attempt, r)) {
        bad(fail('ATTEMPT_RECEIPT_MISMATCH', 'Receipt does not match its recorded attempt', 'attemptId', attempt.attemptId, r.attemptId));
      }
      if (r.terminalEventEmitted !== true) bad(fail('TERMINAL_EVENT_MISSING', 'Receipt lacks terminal marker', 'terminalEventEmitted', true, r.terminalEventEmitted));
      if (r.missionId !== mission.missionId || r.assignmentId !== policy.assignmentId || r.planHash !== expectedPlanHash) {
        bad(fail('PLAN_OR_POLICY_MISMATCH', 'Receipt mission, assignment or planHash mismatch', 'planHash', expectedPlanHash, r.planHash));
      }
      if (expectedSpec && (JSON.stringify(r.command) !== JSON.stringify(expectedSpec.command) || r.cwd !== expectedSpec.cwd)) {
        bad(fail('REGISTRY_SPEC_MISMATCH', 'Receipt command/cwd differs from the host-registered check', 'command'));
      }
      if (r.identityAfter?.candidateId !== r.identityBefore.candidateId) {
        bad(fail('CANDIDATE_CHANGED_DURING_EXECUTION', 'Candidate identity changed between pre- and post-execution measurement', 'identityAfter.candidateId', r.identityBefore.candidateId, r.identityAfter?.candidateId));
      }
      if (!r.identityAfter || r.identityBefore.verifierSha256 !== authorized.verifierSha256 || r.identityAfter.verifierSha256 !== authorized.verifierSha256 ||
          r.identityBefore.policySha256 !== authorized.policySha256 || r.identityAfter.policySha256 !== authorized.policySha256) {
        bad(fail('VERIFIER_OR_POLICY_TAMPERED', 'Verifier or policy identity differs from the authorized reference', 'policySha256', authorized.policySha256, r.identityAfter?.policySha256));
      }
      if (r.storeKind !== store.kind || r.registryKind !== host.registry.kind) {
        bad(fail('ASSURANCE_KIND_MISMATCH', 'Receipt was produced under a different store/registry kind', 'storeKind', store.kind, r.storeKind));
      }
      if (!isEvidence(r.evidence) || r.evidence.planHash !== expectedPlanHash || r.evidence.missionId !== mission.missionId ||
          !validIso(r.startedAt) || !validIso(r.finishedAt) || r.startedAt > r.finishedAt) {
        bad(fail('EXECUTION_RECORD_INVALID', 'Invalid embedded EvidenceContract or timestamps', 'evidence'));
      }
      if (!artifactDigestsOk(r)) bad(fail('EXECUTION_RECORD_INVALID', 'Captured log artifact missing or digest mismatch', 'rawLogSha256'));
      const authFailure = historicalAuthorizationFailure(store, mission, policy.assignmentId, r);
      if (authFailure) bad(fail(authFailure, 'Authorization used by this execution is not historically valid', 'authorizationIds'));
      if (r.environment.platform !== def.expectedPlatform) {
        findings.push(fail('PLATFORM_CLAIM_EXCEEDED', `Receipt platform ${r.environment.platform} does not satisfy ${def.expectedPlatform}`, 'environment.platform', def.expectedPlatform, r.environment.platform));
      }
      if (sound) { verifiedReceiptIds.push(r.receiptId); }

      // Validity of the tests themselves (separate from provenance/integrity above).
      const cov = r.coverage;
      const counts = [cov.methodsExecuted, cov.passed, cov.failed, cov.errors, cov.skipped, cov.subtestsExecuted, cov.subtestsFailed, cov.discoveryErrors];
      const observed = Array.isArray(cov.observedChecks) && cov.observedChecks.every(isObservedCheck) ? cov.observedChecks : null;
      if (!counts.every(isNonNegInt) || !observed) {
        findings.push(fail('INVALID_COVERAGE_METADATA', 'Coverage counts must be non-negative safe integers with well-formed observed checks', 'coverage'));
      } else {
        const derived = (o: CheckOutcome) => observed.filter((c) => c.outcome === o).length;
        if (cov.passed + cov.failed + cov.errors + cov.skipped !== cov.methodsExecuted) {
          findings.push(fail('COVERAGE_ARITHMETIC_INVALID', 'Coverage counts do not sum to methodsExecuted', 'coverage.methodsExecuted', cov.methodsExecuted, cov.passed + cov.failed + cov.errors + cov.skipped));
        } else if (cov.methodsExecuted !== observed.length || cov.passed !== derived('passed') || cov.failed !== derived('failed') ||
                   cov.errors !== derived('error') || cov.skipped !== derived('skipped')) {
          findings.push(fail('COVERAGE_ARITHMETIC_INVALID', 'Coverage counts do not match the observed checks', 'coverage'));
        }
        if (cov.discoveryErrors > 0) findings.push(fail('DISCOVERY_ERRORS_PRESENT', `Test discovery reported ${cov.discoveryErrors} error(s)`, 'coverage.discoveryErrors', 0, cov.discoveryErrors));
        if (!def.allowEmptySuite && cov.methodsExecuted === 0) findings.push(fail('EMPTY_SUITE_NOT_ALLOWED', `Check ${registryId} executed 0 methods with exitCode=${r.exitCode}`, 'coverage.methodsExecuted', '>0', 0));
        if (!def.allowSkips && cov.skipped > 0) findings.push(fail('CRITICAL_COVERAGE_SKIPPED', `Check ${registryId} skipped coverage`, 'coverage.skipped', 0, cov.skipped));
        if (cov.layer !== def.layer) findings.push(fail('CRITICAL_COVERAGE_LAYER_MISMATCH', `Check ${registryId} reports layer ${cov.layer}, requires ${def.layer}`, 'coverage.layer', def.layer, cov.layer));
        for (const id of def.criticalChecks) {
          const seen = observed.find((c) => c.id === id);
          if (!seen) findings.push(fail('CRITICAL_CHECK_NOT_OBSERVED', `Critical check was not observed by the host verifier: ${id}`, 'coverage.observedChecks', id));
          else if (seen.layer !== def.layer) findings.push(fail('CRITICAL_COVERAGE_LAYER_MISMATCH', `Critical check ${id} observed at layer ${seen.layer}, requires ${def.layer}`, 'coverage.observedChecks', def.layer, seen.layer));
          else if (seen.outcome === 'skipped') findings.push(fail('CRITICAL_COVERAGE_SKIPPED', `Critical check ${id} was skipped`, 'coverage.observedChecks', 'passed', seen.outcome));
          else if (seen.outcome !== 'passed') findings.push(fail('CRITICAL_CHECK_FAILED', `Critical check ${id} did not pass (${seen.outcome})`, 'coverage.observedChecks', 'passed', seen.outcome));
        }
        // Observational process output must agree with, and cannot add to, host verification.
        if (r.processReport?.status === 'malformed') {
          findings.push({ code: 'PROCESS_REPORT_MALFORMED', severity: 'warn', message: 'Process printed a malformed structured report (observational only)' });
        }
        for (const claim of r.processReport?.claimedChecks ?? []) {
          const host = observed.find((c) => c.id === claim.id);
          if (!host) findings.push(fail('UNVERIFIED_PROCESS_CLAIM', `Process claimed a check the host did not verify: ${claim.id}`, 'processReport', claim.id));
          else if (host.outcome !== claim.outcome) findings.push(fail('PROCESS_CLAIM_CONTRADICTS_HOST', `Process claimed ${claim.outcome} for ${claim.id}; host observed ${host.outcome}`, 'processReport', host.outcome, claim.outcome));
        }
      }
      if (r.exitCode !== 0 || cov.failed > 0 || cov.errors > 0 || r.evidence?.status !== 'done') {
        findings.push(fail('EXECUTION_FAILED', `Execution did not succeed for ${registryId} (exitCode=${r.exitCode}, failed=${cov.failed}, errors=${cov.errors})`, 'exitCode', 0, r.exitCode));
      }
    }
  }

  if (options.requireCurrentAuthorization) {
    try { authorizeVerification(store, mission, policy.assignmentId, new Date(reviewedAt)); }
    catch { findings.push(fail('AUTHORIZATION_NOT_CURRENT', 'No currently valid authorization for this decision', 'authorizationIds')); }
  }

  const trustLevel: EvidenceTrustLevel = verifiedReceiptIds.length > 0 ? 'verified' : (receipts.length > 0 && (options.reportedClaims?.length ?? 0) === 0 ? 'captured' : 'reported');
  const verdict: GuardianVerdict = verdictFor(findings);
  return {
    review: {
      reviewId: `TRUST-${randomUUID()}`, workerJobId: authorized.candidateId, verdict, reviewedAt,
      policyVersion: GUARDIAN_POLICY_VERSION, findings,
      summary: `${verdict} (${trustLevel}): ${findings.length} findings; authorizationGranted=false`,
    },
    trustLevel, verifiedReceiptIds, authorizationGranted: false,
    assurance: { store: store.kind, registry: host.registry.kind, certifiesIsolation: false },
  };
}
