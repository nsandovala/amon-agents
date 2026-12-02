import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalEvent } from '../mission/approval-history';
import { ApprovalStore } from '../mission/approval-store';
import { MissionContract, planHash } from '../mission/contracts';
import {
  HostIdentity,
  TrustedCheckDefinition,
  TrustedGatePolicy,
  TrustedHostContext,
  TrustedStoreAdapter,
  adapterSymlinkCheck,
  contractual,
  createTrustedCheckRegistry,
  evaluateTrustedEvidenceGate,
  fixtureContentCheck,
  measureHostIdentity,
} from './trusted-evidence';

/* Classification (also recorded in the handoff):
 *  - contractual: gate/runner logic over the in-memory contractual store; no POSIX ApprovalStore,
 *    no HMAC persistence, no isolation is certified.
 *  - real-process: a host-registered command really executes on this host (execFile, no shell).
 *  - real-filesystem: host verification reads real fixture files / links with lstat/readlink.
 * Every case uses controlled fixtures; no arbitrary candidate code is executed. */

const NOW = '2026-12-01T19:10:00.000Z';
const APPROVED = '2026-12-01T19:05:00.000Z';
const EXPIRES = '2026-12-01T20:00:00.000Z';
const CONTENT = 'trusted-fixture-content\n';
const VERIFIER = path.resolve('src/guardian/trusted-evidence.ts');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const clock = () => new Date(NOW);

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function tmp(prefix = 'amon-r3-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
function fixture(content = CONTENT): string {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'fixture.txt'), content, 'utf8');
  return d;
}

function makeMission(): MissionContract {
  return {
    schemaVersion: '0.1', missionId: 'LAB-EVIDENCE-001', taskType: 'security_check',
    objective: 'Verify controlled check execution with trusted receipts', repositoryAlias: 'AMON-AGENTS',
    baseSha: 'a'.repeat(40), branch: 'feat/lab-evidence-001b', status: 'approved', planVersion: 1, evidenceRefs: [],
    authorizationPolicy: { mode: 'explicit', allowedActions: ['verify'], approverIds: ['human-approver'] },
    assignments: [{
      assignmentId: 'verify-controlled-fixture', missionId: 'LAB-EVIDENCE-001', role: 'qa',
      goal: 'Run controlled host check and emit trusted receipt', scope: 'controlled-fixture', dependencies: [],
      allowedActions: ['verify'], status: 'ready', evidenceRefs: [],
      expectedOutputs: {
        goal: 'Verify controlled fixture', scope: 'controlled-fixture', files_to_touch: ['src/guardian/trusted-evidence.ts'],
        plan: ['Run registered check', 'Verify receipt'], risks: ['Do not accept narrative or fabricated output'],
        validations: ['Host-measured identity + host-observed checks'], done_when: ['Trusted receipt verified'],
      },
    }],
  };
}

function approvedEvents(mission: MissionContract): ApprovalEvent[] {
  return [{
    sequence: 1, recordedAt: APPROVED, actorId: 'human-approver', kind: 'approved',
    authorization: {
      authorizationId: randomUUID(), missionId: mission.missionId, assignmentId: 'verify-controlled-fixture', action: 'verify',
      approvedBy: 'human-approver', planVersion: 1, planHash: planHash(mission), scope: 'controlled-fixture',
      issuedAt: APPROVED, approvedAt: APPROVED, expiresAt: EXPIRES, decision: 'approved',
    },
  }];
}

interface Built {
  dir: string; mission: MissionContract; events: ApprovalEvent[]; store: TrustedStoreAdapter;
  host: TrustedHostContext; policy: TrustedGatePolicy;
}
function build(o: {
  dir: string; defs: TrustedCheckDefinition[]; contractualRegistry?: boolean; files?: string[];
  verifierFiles?: string[] | null; store?: TrustedStoreAdapter; events?: ApprovalEvent[];
  registryIds?: string[]; authorized?: Partial<HostIdentity>;
}): Built {
  const mission = makeMission();
  const events = o.events ?? approvedEvents(mission);
  const store = o.store ?? contractual.createMemoryStore(path.join(os.tmpdir(), `amon-r3-store-${randomUUID()}`),
    { repositoryAliases: ['AMON-AGENTS'], allowedActions: ['verify'] }, events, randomBytes(32));
  const registry = o.contractualRegistry ? contractual.createRegistry(o.defs) : createTrustedCheckRegistry(o.defs);
  const host: TrustedHostContext = {
    registry, candidateRoot: o.dir, candidateFiles: o.files ?? ['fixture.txt'],
    ...(o.verifierFiles === null ? {} : { verifierFiles: o.verifierFiles ?? [VERIFIER] }),
  };
  const policy: TrustedGatePolicy = {
    mission, assignmentId: 'verify-controlled-fixture', registryIds: o.registryIds ?? o.defs.map((d) => d.registryId),
    authorized: { ...measureHostIdentity(host), ...(o.authorized ?? {}) },
  };
  return { dir: o.dir, mission, events, store, host, policy };
}
const run = (b: Built, registryId: string, extra: Partial<Parameters<typeof contractual.runTrustedCheck>[0]> = {}) =>
  contractual.runTrustedCheck({ store: b.store, host: b.host, policy: b.policy, registryId, clock, ...extra });
const gate = (b: Built, extra: Partial<Parameters<typeof evaluateTrustedEvidenceGate>[0]> = {}) =>
  evaluateTrustedEvidenceGate({ store: b.store, host: b.host, policy: b.policy, reviewedAt: NOW, ...extra });
const codes = (r: ReturnType<typeof gate>) => r.review.findings.map((f) => f.code);
const contentDef = (expected = CONTENT) => fixtureContentCheck({ subject: 'fixture.txt', expectedSha256: sha(expected) });

/** Contractual-only definition: lets a test play a dishonest or ill-defined check. */
function ctDef(over: Partial<TrustedCheckDefinition> & { registryId: string; script?: string }): TrustedCheckDefinition {
  const { script, ...rest } = over;
  return {
    layer: 'integration', criticalChecks: ['fixture-content-check'], allowSkips: false, allowEmptySuite: false,
    expectedPlatform: process.platform,
    resolveCommand: (root) => ({ command: process.execPath, args: ['-e', script ?? "console.log('observational')"], cwd: root }),
    verify: () => [{ id: 'fixture-content-check', outcome: 'passed', layer: 'integration' }],
    describe: () => ({ kind: 'contractual-test-definition' }),
    ...rest,
  };
}
const claim = (id: string, outcome: string) =>
  `console.log('AMON_HARNESS_RESULT='+JSON.stringify({observedChecks:[{id:'${id}',outcome:'${outcome}',layer:'integration'}]}))`;

describe('LAB-EVIDENCE-001B-R3 Trusted Verification Boundary', () => {
  it.skipIf(process.platform !== 'win32')('preserves UNSUPPORTED_APPROVAL_HOST on Windows without bypass (real ApprovalStore guard)', () => {
    const d = tmp('amon-win-store-');
    expect(() => new ApprovalStore(path.join(d, 'store')).initialize({ repositoryAliases: ['AMON-AGENTS'], allowedActions: ['verify'] }))
      .toThrow('UNSUPPORTED_APPROVAL_HOST');
  });

  /* ───────── E01–E18 (preserved intent, new API) ───────── */

  it('E01 [contractual]: invented PASS without execution is reported, never verified', () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const r = gate(b, { reportedClaims: [{ verdict: 'PASS', summary: 'All tests passed (narrative)' }] });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(r.trustLevel).toBe('reported');
    expect(r.authorizationGranted).toBe(false);
    expect(codes(r)).toContain('TRUSTED_RECEIPT_MISSING');
  });

  it('E02 [contractual]: exit 0 with skipped critical coverage at a lower layer is blocked', async () => {
    const def = ctDef({ registryId: 'ct-skip', criticalChecks: ['critical-x'],
      verify: () => [{ id: 'critical-x', outcome: 'skipped', layer: 'synthetic' }] });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    await run(b, 'ct-skip');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['CRITICAL_COVERAGE_SKIPPED', 'CRITICAL_COVERAGE_LAYER_MISMATCH']));
  });

  it('E03 [contractual]: receipt belonging to another candidate is rejected', async () => {
    const a = build({ dir: fixture(), defs: [contentDef()] });
    await run(a, 'fixture-content-check');
    const other = build({ dir: fixture('another candidate\n'), defs: [contentDef('another candidate\n')], store: a.store, events: a.events });
    const r = gate(other);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CANDIDATE_MISMATCH');
  });

  it('E04 [contractual]: a record that fails authentication is not evidence', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check');
    const tampered: TrustedStoreAdapter = { ...b.store, readExecutionRecord: (n) => {
      if (n === `result-${receipt.receiptId}`) throw new Error('EXECUTION_RECORD_INVALID');
      return b.store.readExecutionRecord(n);
    } };
    const r = evaluateTrustedEvidenceGate({ store: tampered, host: b.host, policy: b.policy, reviewedAt: NOW });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('EXECUTION_RECORD_INVALID');
  });

  it('E05 [contractual]: attempt without terminal receipt blocks even with a positive narrative', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    await expect(run(b, 'fixture-content-check', { execFn: async () => { throw new Error('CRASH_BEFORE_TERMINAL'); } }))
      .rejects.toThrow('CRASH_BEFORE_TERMINAL');
    const r = gate(b, { reportedClaims: [{ verdict: 'PASS' }] });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('TERMINAL_EVENT_MISSING');
  });

  it('E06 [real-process, real-filesystem]: adapters registered as links but materialized as ordinary files are blocked', async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, '.claude')); fs.mkdirSync(path.join(d, '.opencode'));
    fs.writeFileSync(path.join(d, '.claude', 'skills'), '../.agents/skills', 'utf8');
    fs.writeFileSync(path.join(d, '.opencode', 'skills'), '../.agents/skills', 'utf8');
    const def = adapterSymlinkCheck({ links: [
      { path: '.claude/skills', target: '../.agents/skills' }, { path: '.opencode/skills', target: '../.agents/skills' }] });
    const b = build({ dir: d, defs: [def], files: ['.claude/skills', '.opencode/skills'] });
    const { receipt } = await run(b, 'adapter-symlink-check');
    expect(receipt.coverage.observedChecks[0]).toMatchObject({ id: 'adapter-symlink-check', outcome: 'failed' });
    expect(receipt.coverage.observedChecks[0].detail).toContain('not-a-symlink');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CRITICAL_CHECK_FAILED');
    expect(r.trustLevel).toBe('verified');
  });

  it('E07 [contractual]: artifact identity different from the approved candidate is blocked', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    await run(b, 'fixture-content-check');
    b.policy.artifactCandidateId = '2'.repeat(64);
    expect(codes(gate(b))).toContain('ARTIFACT_CANDIDATE_MISMATCH');
  });

  it('E08 [contractual]: EVID-002 conflicting RED counts without recoverable evidence are not verified', () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    b.policy.redPhaseReports = [
      { source: 'copilot-narrative', methodsExecuted: 24, passed: 20, failed: 1, errors: 3, skipped: 2 },
      { source: 'handoff-LAB-01A', methodsExecuted: 24, passed: 21, failed: 1, errors: 3, skipped: 2 },
    ];
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['RED_EVIDENCE_UNVERIFIED', 'EVIDENCE_COUNT_MISMATCH']));
  });

  it('E09 [contractual]: empty suite with exit code 0 is blocked', async () => {
    const def = ctDef({ registryId: 'ct-empty', verify: () => [] });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    const { receipt } = await run(b, 'ct-empty');
    expect(receipt.exitCode).toBe(0);
    expect(codes(gate(b))).toContain('EMPTY_SUITE_NOT_ALLOWED');
  });

  it('E10 [real-filesystem]: verifier altered after execution is detected from disk, not from a declared hash', async () => {
    const copy = path.join(tmp(), 'verifier-copy.ts');
    fs.copyFileSync(VERIFIER, copy);
    const b = build({ dir: fixture(), defs: [contentDef()], verifierFiles: [copy] });
    await run(b, 'fixture-content-check');
    expect(gate(b).review.verdict).toBe('PASS');
    fs.appendFileSync(copy, '\n// altered after execution\n');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('VERIFIER_OR_POLICY_TAMPERED');
    expect(r.trustLevel).not.toBe('verified');
  });

  it('E10b [contractual]: policy (registry parameters) changed after execution is detected', async () => {
    const d = fixture();
    const b = build({ dir: d, defs: [contentDef()] });
    await run(b, 'fixture-content-check');
    const altered: TrustedHostContext = { ...b.host, registry: createTrustedCheckRegistry([contentDef('weaker expectation\n')]) };
    const r = evaluateTrustedEvidenceGate({ store: b.store, host: altered, policy: b.policy, reviewedAt: NOW });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['VERIFIER_OR_POLICY_TAMPERED', 'REGISTRY_SPEC_MISMATCH']));
  });

  it('E11 [real-process, real-filesystem]: registered content check really runs and is verified; no authorization is granted', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()], verifierFiles: null });
    const { receipt } = await run(b, 'fixture-content-check');
    expect(receipt.exitCode).toBe(0);
    expect(receipt.coverage).toMatchObject({ runner: 'host-verifier', methodsExecuted: 1, passed: 1, failed: 0, errors: 0, skipped: 0 });
    expect(receipt.processReport.status).toBe('present');
    expect(sha(b.store.readArtifact(receipt.stdoutRef).toString('utf8'))).toBe(receipt.stdoutSha256);
    const r = gate(b);
    expect(r.review.verdict).toBe('PASS');
    expect(r.trustLevel).toBe('verified');
    expect(r.verifiedReceiptIds).toEqual([receipt.receiptId]);
    expect(r.authorizationGranted).toBe(false);
    expect(r.assurance).toEqual({ store: 'contractual-memory', registry: 'builtin', certifiesIsolation: false });
  });

  it('E12 [real-process, real-filesystem]: authentic failing execution keeps verifiable evidence but does not accept the capability', async () => {
    const b = build({ dir: fixture(), defs: [contentDef('content the fixture does not have\n')] });
    const { receipt } = await run(b, 'fixture-content-check');
    expect(receipt.exitCode).toBe(1);
    const r = gate(b);
    expect(r.trustLevel).toBe('verified');
    expect(r.verifiedReceiptIds).toEqual([receipt.receiptId]);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['EXECUTION_FAILED', 'CRITICAL_CHECK_FAILED']));
    expect(r.authorizationGranted).toBe(false);
  });

  it('E13 [real-process, contractual]: fabricated unittest text is captured as evidence but accredits no coverage', async () => {
    const text = 'test_one ... ok\ntest_two ... ok\nRan 2 tests in 0.002s\n\nOK';
    const def = ctDef({ registryId: 'ct-fabricated-text', script: `console.log(${JSON.stringify(text)})` });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    const { receipt } = await run(b, 'ct-fabricated-text');
    expect(b.store.readArtifact(receipt.stdoutRef).toString('utf8')).toContain('Ran 2 tests');
    expect(sha(b.store.readArtifact(receipt.stdoutRef).toString('utf8'))).toBe(receipt.stdoutSha256);
    expect(receipt.processReport.status).toBe('absent');
    expect(receipt.coverage.methodsExecuted).toBe(1);
    expect(receipt.coverage.methodsExecuted).not.toBe(2);
    const strict = ctDef({ registryId: 'ct-fabricated-text', script: `console.log(${JSON.stringify(text)})`, criticalChecks: ['integration-suite-check'] });
    const b2 = build({ dir: fixture(), defs: [strict], contractualRegistry: true });
    await run(b2, 'ct-fabricated-text');
    const r = gate(b2);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CRITICAL_CHECK_NOT_OBSERVED');
  });

  it('E14 [contractual]: receipt associated with an incompatible attempt is rejected', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check');
    const swapped: TrustedStoreAdapter = { ...b.store, readExecutionRecord: (n) => {
      const rec = b.store.readExecutionRecord(n) as Record<string, unknown>;
      return n === `attempt-${receipt.attemptId}` ? { ...rec, command: ['other-binary', '--other'] } : rec;
    } };
    const r = evaluateTrustedEvidenceGate({ store: swapped, host: b.host, policy: b.policy, reviewedAt: NOW });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('ATTEMPT_RECEIPT_MISMATCH');
    expect(r.trustLevel).not.toBe('verified');
  });

  it('E15 [contractual]: a required critical check that the host verifier never observed is blocked', async () => {
    const def = ctDef({ registryId: 'ct-unobserved', criticalChecks: ['undeclared-critical-check'] });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    await run(b, 'ct-unobserved');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CRITICAL_CHECK_NOT_OBSERVED');
  });

  it('E16 [real-filesystem]: an identity that cannot be measured is blocked, never assumed', () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const broken: TrustedHostContext = { ...b.host, candidateFiles: ['fixture.txt', 'missing.txt'] };
    const r = evaluateTrustedEvidenceGate({ store: b.store, host: broken, policy: b.policy, reviewedAt: NOW });
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CANDIDATE_MEASUREMENT_FAILED');
  });

  it('E17 [contractual]: RED evidence pointing at nonexistent receipt/log is not verified', () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    b.policy.redPhaseReports = [{ source: 'claimed-red', methodsExecuted: 2, passed: 1, failed: 1, errors: 0, skipped: 0,
      receiptId: randomUUID(), rawLogSha256: '9'.repeat(64) }];
    expect(codes(gate(b))).toContain('RED_EVIDENCE_UNVERIFIED');
  });

  it('E18 [contractual]: invalid coverage metadata is rejected even if a record were authenticated', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check');
    const withCoverage = (patch: Record<string, unknown>): TrustedStoreAdapter => ({ ...b.store, readExecutionRecord: (n) => {
      const rec = b.store.readExecutionRecord(n) as { coverage?: Record<string, unknown> };
      return n === `result-${receipt.receiptId}` ? { ...rec, coverage: { ...rec.coverage, ...patch } } : rec;
    } });
    const negative = evaluateTrustedEvidenceGate({ store: withCoverage({ failed: -1, passed: 2 }), host: b.host, policy: b.policy, reviewedAt: NOW });
    expect(negative.review.verdict).toBe('BLOCKED');
    expect(codes(negative)).toContain('INVALID_COVERAGE_METADATA');
    const discovery = evaluateTrustedEvidenceGate({ store: withCoverage({ discoveryErrors: 1 }), host: b.host, policy: b.policy, reviewedAt: NOW });
    expect(codes(discovery)).toContain('DISCOVERY_ERRORS_PRESENT');
    const inflated = evaluateTrustedEvidenceGate({ store: withCoverage({ methodsExecuted: 24, passed: 24 }), host: b.host, policy: b.policy, reviewedAt: NOW });
    expect(codes(inflated)).toContain('COVERAGE_ARITHMETIC_INVALID');
  });

  /* ───────── E19–E22 (baseline defects from R2) ───────── */

  it('E19a [real-process, contractual]: a process printing a structured claim the host did not verify is blocked', async () => {
    const def = ctDef({ registryId: 'ct-fake-claim', script: claim('integration-suite-check', 'passed') });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    const { receipt } = await run(b, 'ct-fake-claim');
    expect(receipt.processReport).toMatchObject({ status: 'present' });
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('UNVERIFIED_PROCESS_CLAIM');
  });

  it('E19b [real-process, contractual]: a process claiming PASS where host verification fails is blocked', async () => {
    const def = ctDef({ registryId: 'ct-lying-pass', script: claim('fixture-content-check', 'passed'),
      verify: () => [{ id: 'fixture-content-check', outcome: 'failed', layer: 'integration' }] });
    const b = build({ dir: fixture(), defs: [def], contractualRegistry: true });
    await run(b, 'ct-lying-pass');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['PROCESS_CLAIM_CONTRADICTS_HOST', 'CRITICAL_CHECK_FAILED']));
  });

  it('E19c [real-process, real-filesystem]: control — the registered real check still PASSES', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    await run(b, 'fixture-content-check');
    const r = gate(b);
    expect(r.review.verdict).toBe('PASS');
    expect(r.trustLevel).toBe('verified');
  });

  it('E20 [contractual]: declared identity that differs from the host measurement cannot run or be accepted; measured control PASSES', async () => {
    const d = fixture();
    const bad = build({ dir: d, defs: [contentDef()], authorized: { candidateId: 'f'.repeat(64) } });
    await expect(run(bad, 'fixture-content-check')).rejects.toThrow('CANDIDATE_IDENTITY_MISMATCH');
    const r = gate(bad);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CANDIDATE_IDENTITY_MISMATCH');
    const good = build({ dir: fixture(), defs: [contentDef()] });
    await run(good, 'fixture-content-check');
    expect(gate(good).review.verdict).toBe('PASS');
  });

  it('E21a [real-filesystem]: fixture modified after authorization and before execution cannot run', async () => {
    const d = fixture();
    const b = build({ dir: d, defs: [contentDef()] });
    fs.writeFileSync(path.join(d, 'fixture.txt'), 'after\n');
    await expect(run(b, 'fixture-content-check')).rejects.toThrow('CANDIDATE_IDENTITY_MISMATCH');
    expect(gate(b).review.verdict).toBe('BLOCKED');
  });

  it('E21b [real-filesystem, contractual]: fixture modified during execution is recorded and blocked', async () => {
    const d = fixture();
    const b = build({ dir: d, defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check', {
      execFn: async () => { fs.writeFileSync(path.join(d, 'fixture.txt'), 'mutated\n'); return { exitCode: 0, stdout: '', stderr: '' }; },
    });
    expect(receipt.identityAfter.candidateId).not.toBe(receipt.identityBefore.candidateId);
    expect(receipt.evidence.status).toBe('failed');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toEqual(expect.arrayContaining(['CANDIDATE_CHANGED_DURING_EXECUTION', 'CANDIDATE_IDENTITY_MISMATCH']));
    expect(r.trustLevel).not.toBe('verified');
  });

  it('E21c [real-filesystem]: fixture modified after execution no longer matches the verified identity; stable control PASSES', async () => {
    const d = fixture();
    const b = build({ dir: d, defs: [contentDef()] });
    await run(b, 'fixture-content-check');
    expect(gate(b).review.verdict).toBe('PASS');
    fs.writeFileSync(path.join(d, 'fixture.txt'), 'after\n');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CANDIDATE_IDENTITY_MISMATCH');
    expect(r.trustLevel).not.toBe('verified');
  });

  it('E22a [real-process, real-filesystem]: an ordinary file cannot satisfy adapter-symlink-check', async () => {
    const d = fixture();
    expect(fs.lstatSync(path.join(d, 'fixture.txt')).isSymbolicLink()).toBe(false);
    const def = adapterSymlinkCheck({ links: [{ path: 'fixture.txt', target: 'elsewhere' }] });
    const b = build({ dir: d, defs: [def] });
    await run(b, 'adapter-symlink-check');
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('CRITICAL_CHECK_FAILED');
  });

  it('E22b [real-process, real-filesystem]: the same ordinary file passes only the semantically named content check', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check');
    expect(receipt.coverage.criticalChecksRequired).toEqual(['fixture-content-check']);
    expect(receipt.coverage.criticalChecksRequired).not.toContain('adapter-symlink-check');
    expect(gate(b).review.verdict).toBe('PASS');
  });

  it('E22c [real-filesystem]: a real symlink with the expected target passes; explicit SKIP without link privilege', async (ctx) => {
    const d = tmp();
    fs.mkdirSync(path.join(d, '.agents', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(d, '.agents', 'skills', 'SKILL.md'), 'skill\n');
    fs.mkdirSync(path.join(d, '.claude'));
    try {
      fs.symlinkSync('../.agents/skills', path.join(d, '.claude', 'skills'), 'dir');
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { errno?: number };
      if (['EPERM', 'EACCES'].includes(err.code ?? '') || err.errno === 1314) ctx.skip();
      throw e;
    }
    const def = adapterSymlinkCheck({ links: [{ path: '.claude/skills', target: '../.agents/skills' }] });
    const b = build({ dir: d, defs: [def], files: ['.agents/skills/SKILL.md', '.claude/skills'] });
    const { receipt } = await run(b, 'adapter-symlink-check');
    expect(receipt.coverage.observedChecks[0].outcome).toBe('passed');
    expect(gate(b).review.verdict).toBe('PASS');
  });

  /* ───────── Registry, correlation and authorization ───────── */

  it('E23 [contractual]: only host-registered checks run; unknown or unlisted ids are rejected', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    await expect(run(b, 'arbitrary-agent-check')).rejects.toThrow('CHECK_NOT_REGISTERED');
    const stray = build({ dir: fixture(), defs: [contentDef()], registryIds: ['fixture-content-check', 'not-in-registry'] });
    expect(codes(gate(stray))).toContain('CHECK_NOT_REGISTERED');
  });

  it('E24 [contractual]: the production registry refuses non-built-in definitions', () => {
    expect(() => createTrustedCheckRegistry([ctDef({ registryId: 'ct-any' })])).toThrow('CHECK_DEFINITION_NOT_BUILTIN');
    expect(contractual.createRegistry([ctDef({ registryId: 'ct-any' })]).kind).toBe('contractual');
  });

  it('E25 [contractual]: authorization revoked while the check ran is rejected; current authorization is enforced on request', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const times = ['2026-12-01T19:08:00.000Z', '2026-12-01T19:10:00.000Z'];
    let n = 0;
    await run(b, 'fixture-content-check', { clock: () => new Date(times[Math.min(n++, 1)]) });
    expect(gate(b).review.verdict).toBe('PASS');
    const grant = b.events[0].authorization;
    b.events.push({ sequence: 2, recordedAt: '2026-12-01T19:09:00.000Z', actorId: 'human-approver', kind: 'revoked',
      authorization: { ...grant, decision: 'revoked' } });
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('AUTHORIZATION_REVOKED_DURING_EXECUTION');

    const c = build({ dir: fixture(), defs: [contentDef()] });
    await run(c, 'fixture-content-check');
    expect(gate(c, { requireCurrentAuthorization: true }).review.verdict).toBe('PASS');
    const late = gate(c, { requireCurrentAuthorization: true, reviewedAt: '2026-12-01T21:00:00.000Z' });
    expect(codes(late)).toContain('AUTHORIZATION_NOT_CURRENT');
  });

  it('E26 [contractual]: more than one receipt for the same attempt is rejected', async () => {
    const b = build({ dir: fixture(), defs: [contentDef()] });
    const { receipt } = await run(b, 'fixture-content-check');
    b.store.writeExecutionRecord(`result-${randomUUID()}`, { ...receipt, receiptId: randomUUID() });
    const r = gate(b);
    expect(r.review.verdict).toBe('BLOCKED');
    expect(codes(r)).toContain('DUPLICATE_RECEIPT_FOR_ATTEMPT');
  });
});
