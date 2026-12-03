/**
 * Debug-only verification harness for the REAL Android Keystore link signer (`RideazeLinkSigner`).
 *
 * Purpose: let a developer, on a physical phone, check that the native module is present, creates
 * and reuses a disposable identity, signs canonical PROOF / CONFIRM statements that the existing
 * TypeScript P-256 verifier accepts, keeps its key across an app restart, maps errors to the
 * documented codes and signs fast enough. Nothing here runs unless a person presses a button.
 *
 * Isolation (enforced by tests/nativeSignerHarness.test.ts):
 *   - it talks ONLY to the existing TypeScript adapter (`LinkSigner`); it has no rideId, no ride
 *     credential, no backend, no outbox and no connectivity import, so it cannot join a ride, ask
 *     for a credential, touch a production identity or modify stored messages;
 *   - every identity it creates uses a freshly generated random session id (never a constant), and
 *     the one record it keeps says which identity is the TEST one. It can release only that
 *     identity, after re-verifying it, and only on an explicit confirmation. It never releases
 *     anything at start-up or shutdown, and never accepts a session id from a caller;
 *   - results contain only PASS / FAIL / NOT_RUN, fixed text, error CODES, numbers and shortened
 *     identifiers: no private key (none exists in JavaScript), signature, statement, credential or
 *     native message is ever reported.
 *
 * This is a verification aid, not evidence: a PASS here means the checks ran on that device in that
 * run. The module is imported only under `__DEV__` (see index.js), so release bundles omit it.
 */

import { LinkSignerError } from '../connectivity/linkSigner';
import type {
  LinkSigner,
  LinkSignerIdentity,
  LinkSigningStage,
} from '../connectivity/linkSigner';
import {
  encodeBase64Url,
  isUint8Array,
} from '../connectivity/protocol/base64url';
import {
  linkAuthSigningInput,
  verifyLinkAuthSignature,
} from '../connectivity/protocol/linkAuth';
import {
  deriveRideNodeId,
  isCanonicalRideNodeId,
  isCanonicalRideSessionId,
} from '../connectivity/protocol/rideCredential';

/** Present in a bundle only if this module is. The release-exclusion check greps for it. */
export const HARNESS_BUNDLE_MARKER = 'rideaze-native-signer-harness-marker-v1';

export const HARNESS_STORAGE_KEY = 'rideaze.debug.nativeSignerHarness.v1';
export const RELEASE_CONFIRMATION = 'RELEASE_TEST_IDENTITY';
/** The authenticator's default `signerTimeoutMs` (linkAuthenticator.ts); a test guards the drift. */
export const SIGNER_TIMEOUT_REFERENCE_MS = 5_000;
export const SEQUENTIAL_SIGN_COUNT = 30;
export const BURST_SIGN_COUNT = 10;

export const NATIVE_METHODS = Object.freeze([
  'ensureIdentity',
  'getIdentity',
  'signLinkAuthStatement',
  'listIdentities',
  'releaseIdentity',
] as const);

export type DiagnosticId =
  | 'discovery'
  | 'identity'
  | 'signing'
  | 'restart'
  | 'errors'
  | 'latency'
  | 'release';

export type DiagnosticStatus = 'PASS' | 'FAIL' | 'NOT_RUN';

export const DIAGNOSTIC_ORDER: readonly DiagnosticId[] = Object.freeze([
  'discovery',
  'identity',
  'signing',
  'restart',
  'errors',
  'latency',
  'release',
]);

export const DIAGNOSTIC_TITLES: Readonly<Record<DiagnosticId, string>> =
  Object.freeze({
    discovery: 'A. Bridge discovery',
    identity: 'B. Test identity creation and reuse',
    signing: 'C. PROOF / CONFIRM signing and verification',
    restart: 'D. Persistence after app restart',
    errors: 'E. Error mapping',
    latency: 'G. Signing latency',
    release: 'F. Release the test identity (manual)',
  });

export interface DiagnosticCheck {
  readonly name: string;
  /** null: the check could not run. */
  readonly ok: boolean | null;
  /**
   * Coverage note only: never counted as passed, failed or skipped, so it cannot change the
   * status. Use it for coverage this harness cannot exercise (and says so), with `ok: null`.
   */
  readonly informational?: boolean;
  /** Fixed text, error codes, numbers or shortened ids only. */
  readonly note?: string;
}

export interface LatencyStats {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface LatencyMetrics {
  readonly sequential: LatencyStats;
  /** Submitted together: later calls wait in the native queue, so this shows queueing. */
  readonly burst: LatencyStats;
  readonly timeoutMs: number;
}

export interface DiagnosticResult {
  readonly id: DiagnosticId;
  readonly status: DiagnosticStatus;
  readonly summary: string;
  readonly checks: readonly DiagnosticCheck[];
  readonly metrics?: LatencyMetrics;
}

/** Minimal, debug-only persistence for the single test-identity record. */
export interface HarnessStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

export interface HarnessCrypto {
  readonly sha256: (data: Uint8Array) => Uint8Array;
  readonly verifySignature: (
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array,
  ) => boolean;
}

export interface HarnessDeps {
  readonly platform: string;
  /** The raw `NativeModules.RideazeLinkSigner`, used ONLY to list which methods are exposed. */
  readonly native: unknown;
  /** The real adapter (`createDefaultLinkSigner`). */
  readonly signer: LinkSigner;
  readonly crypto: HarnessCrypto;
  /** Cryptographically secure bytes. Must throw if no secure source exists; never fall back. */
  readonly randomBytes: (length: number) => Uint8Array;
  /** Monotonic milliseconds for latency (performance.now). */
  readonly nowMs: () => number;
  readonly store: HarnessStore;
}

export interface TestIdentityRecord {
  readonly v: 1;
  readonly sessionId: string;
  readonly nodeId: string;
  readonly createdAtMs: number;
  /** Which app launch created it; a restart check only counts from a DIFFERENT launch. */
  readonly launchId: string;
}

export interface TestIdentityView {
  readonly session: string;
  readonly node: string;
}

export interface NativeSignerHarness {
  discover(): Promise<DiagnosticResult>;
  createTestIdentity(): Promise<DiagnosticResult>;
  signAndVerify(): Promise<DiagnosticResult>;
  verifyAfterRestart(): Promise<DiagnosticResult>;
  checkErrorMapping(): Promise<DiagnosticResult>;
  measureLatency(): Promise<DiagnosticResult>;
  /** Takes NO session id: it can only release the recorded test identity, after re-verifying it. */
  releaseTestIdentity(confirmation: string): Promise<DiagnosticResult>;
  results(): readonly DiagnosticResult[];
  /** Shortened ids of the recorded test identity, or null. */
  testIdentity(): Promise<TestIdentityView | null>;
}

// ---- helpers ----------------------------------------------------------------------------------

const utf8 = new TextEncoder();

/** `abcdef…wxyz`: enough to recognise an id, not enough to reproduce it. */
export function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`;
}

/** Only a stable code ever leaves an error. Messages and causes are never read. */
export function errorCode(error: unknown): string {
  return error instanceof LinkSignerError ? error.code : 'unexpected_error';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Nearest-rank percentile of an ascending array (empty input gives 0). */
export function percentile(
  sortedAscending: readonly number[],
  p: number,
): number {
  if (sortedAscending.length === 0) {
    return 0;
  }
  const rank = Math.ceil((p / 100) * sortedAscending.length);
  return sortedAscending[
    Math.min(sortedAscending.length, Math.max(1, rank)) - 1
  ];
}

export function latencyStats(samples: readonly number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  return Object.freeze({
    count: sorted.length,
    p50Ms: round1(percentile(sorted, 50)),
    p95Ms: round1(percentile(sorted, 95)),
    maxMs: round1(sorted.length === 0 ? 0 : sorted[sorted.length - 1]),
  });
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

function parseRecord(raw: string | null): TestIdentityRecord | null {
  if (raw === null) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof value === 'object' &&
      value !== null &&
      value.v === 1 &&
      isCanonicalRideSessionId(value.sessionId) &&
      isCanonicalRideNodeId(value.nodeId) &&
      typeof value.createdAtMs === 'number' &&
      Number.isSafeInteger(value.createdAtMs) &&
      typeof value.launchId === 'string' &&
      value.launchId.length > 0 &&
      value.launchId.length <= 32
    ) {
      return Object.freeze({
        v: 1,
        sessionId: value.sessionId,
        nodeId: value.nodeId,
        createdAtMs: value.createdAtMs,
        launchId: value.launchId,
      });
    }
  } catch {
    // Treated as no record.
  }
  return null;
}

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** Plain text for the screen log / logcat: statuses, fixed names and sanitized notes only. */
export function formatResult(result: DiagnosticResult): string {
  const lines = [
    `[${result.status}] ${DIAGNOSTIC_TITLES[result.id]}: ${result.summary}`,
  ];
  for (const check of result.checks) {
    const mark = check.informational
      ? 'INFO'
      : check.ok === null
      ? 'SKIP'
      : check.ok
      ? 'PASS'
      : 'FAIL';
    lines.push(
      `  ${mark} ${check.name}${check.note ? ` (${check.note})` : ''}`,
    );
  }
  return lines.join('\n');
}

// ---- harness ----------------------------------------------------------------------------------

export function createNativeSignerHarness(
  deps: HarnessDeps,
): NativeSignerHarness {
  const { signer, crypto, store } = deps;
  const launchId = hex(deps.randomBytes(8));
  const latest = new Map<DiagnosticId, DiagnosticResult>();
  let busy = false;

  const finish = (
    id: DiagnosticId,
    checks: DiagnosticCheck[],
    options: { notRunWhenNothingRan?: boolean; metrics?: LatencyMetrics } = {},
  ): DiagnosticResult => {
    // Only mandatory checks decide the status. Informational ones are listed, never counted.
    const mandatory = checks.filter(c => c.informational !== true);
    const informational = checks.length - mandatory.length;
    const failed = mandatory.filter(c => c.ok === false);
    const ran = mandatory.filter(c => c.ok !== null);
    const skipped = mandatory.length - ran.length;
    const info = informational > 0 ? `; ${informational} informational` : '';
    let status: DiagnosticStatus;
    let summary: string;
    if (failed.length > 0) {
      status = 'FAIL';
      summary = `${failed.length} of ${mandatory.length} checks failed${info}`;
    } else if (ran.length === 0) {
      status = 'NOT_RUN';
      summary = `Nothing could run${info}`;
    } else if (skipped > 0) {
      status = 'NOT_RUN';
      summary = `${ran.length} checks passed, ${skipped} could not run${info}`;
    } else {
      status = 'PASS';
      summary = `${ran.length} of ${mandatory.length} checks passed${info}`;
    }
    const result: DiagnosticResult = Object.freeze({
      id,
      status,
      summary,
      checks: Object.freeze(checks.map(c => Object.freeze({ ...c }))),
      ...(options.metrics !== undefined && { metrics: options.metrics }),
    });
    latest.set(id, result);
    return result;
  };

  const notRun = (id: DiagnosticId, why: string): DiagnosticResult => {
    const result: DiagnosticResult = Object.freeze({
      id,
      status: 'NOT_RUN',
      summary: why,
      checks: Object.freeze([]),
    });
    latest.set(id, result);
    return result;
  };

  /** One action at a time: a double tap must not interleave two identity operations. */
  const exclusive = async (
    id: DiagnosticId,
    work: () => Promise<DiagnosticResult>,
  ): Promise<DiagnosticResult> => {
    if (busy) {
      return notRun(id, 'Another diagnostic is still running');
    }
    busy = true;
    try {
      return await work();
    } catch (error) {
      return finish(id, [
        { name: 'Unexpected failure', ok: false, note: errorCode(error) },
      ]);
    } finally {
      busy = false;
    }
  };

  const readRecord = async (): Promise<TestIdentityRecord | null> => {
    try {
      return parseRecord(await store.read());
    } catch {
      return null;
    }
  };

  const freshSessionId = (): string => {
    const id = encodeBase64Url(deps.randomBytes(16));
    if (!isCanonicalRideSessionId(id)) {
      throw new RangeError('random session id was not canonical');
    }
    return id;
  };

  const randomNodeId = (): string => {
    const id = encodeBase64Url(deps.randomBytes(32));
    if (!isCanonicalRideNodeId(id)) {
      throw new RangeError('random node id was not canonical');
    }
    return id;
  };

  /** A canonical statement for `signerNodeId` using the existing protocol helper. */
  const buildStatement = (
    stage: LinkSigningStage,
    signerNodeId: string,
    transcript?: string,
  ): { statement: string; peer: string; transcript: string } => {
    let peer = randomNodeId();
    while (peer === signerNodeId) {
      peer = randomNodeId();
    }
    const hash =
      transcript ?? encodeBase64Url(crypto.sha256(deps.randomBytes(32)));
    return {
      statement: linkAuthSigningInput(stage, {
        signer: signerNodeId,
        peer,
        transcript: hash,
      }),
      peer,
      transcript: hash,
    };
  };

  const identityMatches = (
    identity: LinkSignerIdentity,
    expectedSession: string,
    expectedNode: string,
  ): boolean => {
    if (
      identity.sessionId !== expectedSession ||
      identity.nodeId !== expectedNode
    ) {
      return false;
    }
    try {
      return (
        deriveRideNodeId(identity.publicKey(), crypto.sha256) === expectedNode
      );
    } catch {
      return false;
    }
  };

  /** Signs one statement with the real signer and checks it with the existing verifiers. */
  const signAndCheck = async (
    stage: LinkSigningStage,
    identity: LinkSignerIdentity,
  ): Promise<{ ok: boolean; note: string }> => {
    const built = buildStatement(stage, identity.nodeId);
    const before = encodeBase64Url(crypto.sha256(utf8.encode(built.statement)));
    const signature = await signer.signLinkAuthStatement(
      identity.sessionId,
      stage,
      built.statement,
    );
    const statementBytes = utf8.encode(built.statement);
    const unchanged =
      before === encodeBase64Url(crypto.sha256(statementBytes)) &&
      isUint8Array(signature) &&
      signature.length === 64;
    const publicKey = identity.publicKey();
    const input = {
      stage,
      signer: identity.nodeId,
      peer: built.peer,
      transcript: built.transcript,
      signerPublicKey: publicKey,
      signature,
    };
    const viaProtocol = verifyLinkAuthSignature(
      input,
      crypto.verifySignature,
      crypto.sha256,
    );
    const viaRawBytes = crypto.verifySignature(
      publicKey,
      statementBytes,
      signature,
    );
    // The verifier must not be vacuous: a different transcript, other stage or other bytes fails.
    const otherStage: LinkSigningStage =
      stage === 'proof' ? 'confirm' : 'proof';
    const tamperedTranscript = encodeBase64Url(
      crypto.sha256(deps.randomBytes(32)),
    );
    const rejectsTranscript = !verifyLinkAuthSignature(
      { ...input, transcript: tamperedTranscript },
      crypto.verifySignature,
      crypto.sha256,
    );
    const rejectsOtherStage = !verifyLinkAuthSignature(
      { ...input, stage: otherStage },
      crypto.verifySignature,
      crypto.sha256,
    );
    const flipped = Uint8Array.from(statementBytes);
    flipped[flipped.length - 2] = (flipped[flipped.length - 2] + 1) % 256;
    const rejectsFlippedBytes = !crypto.verifySignature(
      publicKey,
      flipped,
      signature,
    );
    const ok =
      unchanged &&
      viaProtocol &&
      viaRawBytes &&
      rejectsTranscript &&
      rejectsOtherStage &&
      rejectsFlippedBytes;
    return {
      ok,
      note: ok
        ? 'native signature verified; tampered inputs rejected'
        : `unchanged=${unchanged} protocol=${viaProtocol} raw=${viaRawBytes} ` +
          `tamperRejected=${
            rejectsTranscript && rejectsOtherStage && rejectsFlippedBytes
          }`,
    };
  };

  const expectCode = async (
    name: string,
    expected: string,
    action: () => Promise<unknown>,
  ): Promise<DiagnosticCheck> => {
    try {
      await action();
      return { name, ok: false, note: `expected ${expected}, got success` };
    } catch (error) {
      const code = errorCode(error);
      const messageIsCode =
        error instanceof LinkSignerError && error.message === code;
      return {
        name,
        ok: code === expected && messageIsCode,
        note: `expected ${expected}, got ${code}`,
      };
    }
  };

  // ---- A ----

  const discover = (): Promise<DiagnosticResult> =>
    exclusive('discovery', async () => {
      const checks: DiagnosticCheck[] = [
        {
          name: 'Platform is Android',
          ok: deps.platform === 'android',
          note: deps.platform,
        },
      ];
      const present = typeof deps.native === 'object' && deps.native !== null;
      checks.push({ name: 'RideazeLinkSigner module present', ok: present });
      const missing: string[] = [];
      for (const method of NATIVE_METHODS) {
        let isFunction = false;
        try {
          isFunction =
            present &&
            typeof (deps.native as Record<string, unknown>)[method] ===
              'function';
        } catch {
          isFunction = false;
        }
        if (!isFunction) {
          missing.push(method);
        }
        checks.push({ name: `Method ${method}`, ok: isFunction });
      }
      if (missing.length > 0) {
        checks.push({
          name: 'Missing methods',
          ok: false,
          note: missing.join(', '),
        });
      }
      return finish('discovery', checks);
    });

  // ---- B ----

  const createTestIdentity = (): Promise<DiagnosticResult> =>
    exclusive('identity', async () => {
      const existing = await readRecord();
      if (existing !== null) {
        return notRun(
          'identity',
          `A test identity already exists (${shortId(
            existing.nodeId,
          )}); release it first`,
        );
      }
      // Pick an unused random id; an existing identity under it would mean a collision.
      let sessionId = '';
      for (let attempt = 0; attempt < 3 && sessionId === ''; attempt++) {
        const candidate = freshSessionId();
        const found = await signer.getIdentity(candidate);
        const listed = (await signer.listIdentities()).some(
          row => row.sessionId === candidate,
        );
        if (found === null && !listed) {
          sessionId = candidate;
        }
      }
      if (sessionId === '') {
        return finish('identity', [
          { name: 'Unused random session id', ok: false, note: 'collision x3' },
        ]);
      }
      const checks: DiagnosticCheck[] = [
        { name: 'Unused random session id', ok: true },
      ];
      const first = await signer.ensureIdentity(sessionId);
      if (!first.created) {
        // Something already lived under this id: it is not ours. Never record it, so cleanup can
        // never release it, and never touch it again.
        checks.push({
          name: 'First ensureIdentity created the key',
          ok: false,
          note: 'an identity already existed: not recorded, not owned',
        });
        return finish('identity', checks);
      }
      // The record is written at once, so a failure below still leaves the test identity releasable.
      await store.write(
        JSON.stringify({
          v: 1,
          sessionId,
          nodeId: first.nodeId,
          createdAtMs: first.createdAtMs,
          launchId,
        }),
      );
      checks.push({
        name: 'First ensureIdentity created the key',
        ok: first.created,
      });
      checks.push({
        name: 'Public key is 65 bytes and derives the node id',
        ok:
          first.publicKey().length === 65 &&
          identityMatches(first, sessionId, first.nodeId),
      });
      checks.push({
        name: 'Native security level reported',
        ok: true,
        note: first.securityLevel,
      });
      const second = await signer.ensureIdentity(sessionId);
      checks.push({
        name: 'Second ensureIdentity reused the same key',
        ok:
          !second.created &&
          second.nodeId === first.nodeId &&
          sameBytes(second.publicKey(), first.publicKey()) &&
          second.createdAtMs === first.createdAtMs,
      });
      const found = await signer.getIdentity(sessionId);
      checks.push({
        name: 'getIdentity returns the same identity',
        ok: found !== null && sameBytes(found.publicKey(), first.publicKey()),
      });
      checks.push({
        name: 'Test identity recorded',
        ok: true,
        note: `${shortId(sessionId)} / ${shortId(first.nodeId)}`,
      });
      return finish('identity', checks);
    });

  // ---- C ----

  const signAndVerify = (): Promise<DiagnosticResult> =>
    exclusive('signing', async () => {
      const record = await readRecord();
      if (record === null) {
        return notRun('signing', 'Create the test identity first');
      }
      const identity = await signer.getIdentity(record.sessionId);
      if (
        identity === null ||
        !identityMatches(identity, record.sessionId, record.nodeId)
      ) {
        return finish('signing', [
          {
            name: 'Recorded test identity is present and unchanged',
            ok: false,
          },
        ]);
      }
      const checks: DiagnosticCheck[] = [
        { name: 'Recorded test identity is present and unchanged', ok: true },
      ];
      for (const stage of ['proof', 'confirm'] as const) {
        const outcome = await signAndCheck(stage, identity);
        checks.push({
          name: `${stage.toUpperCase()} signed natively and verified in TypeScript`,
          ok: outcome.ok,
          note: outcome.note,
        });
      }
      return finish('signing', checks);
    });

  // ---- D ----

  const verifyAfterRestart = (): Promise<DiagnosticResult> =>
    exclusive('restart', async () => {
      const record = await readRecord();
      if (record === null) {
        return notRun('restart', 'Create the test identity first');
      }
      if (record.launchId === launchId) {
        return notRun(
          'restart',
          'Same app launch: force-stop the app, relaunch it, then run this check',
        );
      }
      const identity = await signer.getIdentity(record.sessionId);
      if (identity === null) {
        return finish('restart', [
          {
            name: 'Identity survived the restart',
            ok: false,
            note: 'not found',
          },
        ]);
      }
      const checks: DiagnosticCheck[] = [
        { name: 'Different app launch than the one that created it', ok: true },
        {
          name: 'Identity survived with the same node id and public key',
          ok:
            !identity.created &&
            identityMatches(identity, record.sessionId, record.nodeId),
          note: `${shortId(identity.nodeId)}, ${identity.securityLevel}`,
        },
      ];
      for (const stage of ['proof', 'confirm'] as const) {
        const outcome = await signAndCheck(stage, identity);
        checks.push({
          name: `${stage.toUpperCase()} still signs and verifies`,
          ok: outcome.ok,
          note: outcome.note,
        });
      }
      return finish('restart', checks);
    });

  // ---- E ----

  const checkErrorMapping = (): Promise<DiagnosticResult> =>
    exclusive('errors', async () => {
      const checks: DiagnosticCheck[] = [];
      const record = await readRecord();
      const identity =
        record === null ? null : await signer.getIdentity(record.sessionId);

      if (record !== null && identity !== null) {
        const good = buildStatement('proof', identity.nodeId).statement;
        checks.push(
          await expectCode(
            'Malformed statement (extra whitespace)',
            'statement_rejected',
            () =>
              signer.signLinkAuthStatement(
                record.sessionId,
                'proof',
                ` ${good}`,
              ),
          ),
        );
        checks.push(
          await expectCode(
            'Statement naming a different signer',
            'statement_rejected',
            () =>
              signer.signLinkAuthStatement(
                record.sessionId,
                'proof',
                buildStatement('proof', randomNodeId()).statement,
              ),
          ),
        );
        checks.push(
          await expectCode(
            'Stage does not match the statement domain',
            'statement_rejected',
            () =>
              signer.signLinkAuthStatement(record.sessionId, 'confirm', good),
          ),
        );
        checks.push(
          await expectCode(
            'Release with the wrong expected node id',
            'identity_mismatch',
            () => signer.releaseIdentity(record.sessionId, randomNodeId()),
          ),
        );
        const still = await signer.getIdentity(record.sessionId);
        checks.push({
          name: 'Identity still present after the refused release',
          ok:
            still !== null &&
            identityMatches(still, record.sessionId, record.nodeId),
        });
      } else {
        for (const name of [
          'Malformed statement (extra whitespace)',
          'Statement naming a different signer',
          'Stage does not match the statement domain',
          'Release with the wrong expected node id',
          'Identity still present after the refused release',
        ]) {
          checks.push({ name, ok: null, note: 'needs the test identity' });
        }
      }

      // Cases that need no identity. The random session id is never created.
      const absent = freshSessionId();
      checks.push(
        await expectCode(
          'Signing for a session with no identity',
          'identity_not_found',
          () =>
            signer.signLinkAuthStatement(
              absent,
              'proof',
              buildStatement('proof', randomNodeId()).statement,
            ),
        ),
      );
      const lookup = await signer.getIdentity(absent);
      const listed = (await signer.listIdentities()).some(
        row => row.sessionId === absent,
      );
      checks.push({
        name: 'Lookup of an unknown session is null and creates nothing',
        ok: lookup === null && !listed,
      });
      checks.push(
        await expectCode(
          'Non-canonical session id (adapter validation)',
          'invalid_argument',
          () => signer.ensureIdentity('not-a-canonical-session-id'),
        ),
      );
      checks.push({
        name: 'Native-level invalid_argument',
        ok: null,
        informational: true,
        note: 'not exercised: unreachable through the adapter, which validates first',
      });
      return finish('errors', checks);
    });

  // ---- G ----

  const measureLatency = (): Promise<DiagnosticResult> =>
    exclusive('latency', async () => {
      const record = await readRecord();
      if (record === null) {
        return notRun('latency', 'Create the test identity first');
      }
      const identity = await signer.getIdentity(record.sessionId);
      if (
        identity === null ||
        !identityMatches(identity, record.sessionId, record.nodeId)
      ) {
        return finish('latency', [
          {
            name: 'Recorded test identity is present and unchanged',
            ok: false,
          },
        ]);
      }
      const stageAt = (i: number): LinkSigningStage =>
        i % 2 === 0 ? 'proof' : 'confirm';
      const prepared = (count: number) =>
        Array.from({ length: count }, (_, i) => {
          const stage = stageAt(i);
          return { stage, ...buildStatement(stage, identity.nodeId) };
        });

      // One at a time: the cost of a single native signing call.
      const sequentialInputs = prepared(SEQUENTIAL_SIGN_COUNT);
      const sequential: number[] = [];
      const sequentialSignatures: Uint8Array[] = [];
      for (const item of sequentialInputs) {
        const start = deps.nowMs();
        const signature = await signer.signLinkAuthStatement(
          identity.sessionId,
          item.stage,
          item.statement,
        );
        sequential.push(deps.nowMs() - start);
        sequentialSignatures.push(signature);
      }

      // All at once: later calls wait in the native FIFO queue, so completion times grow.
      const burstInputs = prepared(BURST_SIGN_COUNT);
      const burstStart = deps.nowMs();
      const burstSignatures = await Promise.all(
        burstInputs.map(async item => {
          const signature = await signer.signLinkAuthStatement(
            identity.sessionId,
            item.stage,
            item.statement,
          );
          return { signature, doneAt: deps.nowMs() - burstStart };
        }),
      );

      // Verification is outside every timed window.
      const verifiesAll = (
        inputs: typeof sequentialInputs,
        signatures: readonly Uint8Array[],
      ): boolean =>
        inputs.every((item, i) =>
          verifyLinkAuthSignature(
            {
              stage: item.stage,
              signer: identity.nodeId,
              peer: item.peer,
              transcript: item.transcript,
              signerPublicKey: identity.publicKey(),
              signature: signatures[i],
            },
            crypto.verifySignature,
            crypto.sha256,
          ),
        );
      const metrics: LatencyMetrics = Object.freeze({
        sequential: latencyStats(sequential),
        burst: latencyStats(burstSignatures.map(entry => entry.doneAt)),
        timeoutMs: SIGNER_TIMEOUT_REFERENCE_MS,
      });
      const checks: DiagnosticCheck[] = [
        {
          name: `${SEQUENTIAL_SIGN_COUNT} sequential signatures all verify`,
          ok: verifiesAll(sequentialInputs, sequentialSignatures),
        },
        {
          name: `${BURST_SIGN_COUNT} concurrent signatures all verify`,
          ok: verifiesAll(
            burstInputs,
            burstSignatures.map(entry => entry.signature),
          ),
        },
        {
          name: `Sequential max below the ${SIGNER_TIMEOUT_REFERENCE_MS} ms signer timeout`,
          ok: metrics.sequential.maxMs < SIGNER_TIMEOUT_REFERENCE_MS,
          note: `p50 ${metrics.sequential.p50Ms} / p95 ${metrics.sequential.p95Ms} / max ${metrics.sequential.maxMs} ms`,
        },
        {
          name: `Burst max below the ${SIGNER_TIMEOUT_REFERENCE_MS} ms signer timeout`,
          ok: metrics.burst.maxMs < SIGNER_TIMEOUT_REFERENCE_MS,
          note: `p50 ${metrics.burst.p50Ms} / p95 ${metrics.burst.p95Ms} / max ${metrics.burst.maxMs} ms`,
        },
      ];
      return finish('latency', checks, { metrics });
    });

  // ---- F ----

  const releaseTestIdentity = (
    confirmation: string,
  ): Promise<DiagnosticResult> =>
    exclusive('release', async () => {
      if (confirmation !== RELEASE_CONFIRMATION) {
        return notRun('release', 'Confirmation missing: nothing was released');
      }
      const record = await readRecord();
      if (record === null) {
        return notRun(
          'release',
          'No recorded test identity: nothing to release',
        );
      }
      const identity = await signer.getIdentity(record.sessionId);
      if (identity === null) {
        await store.clear();
        return notRun(
          'release',
          'The test identity was already gone; its record was cleared',
        );
      }
      const checks: DiagnosticCheck[] = [];
      const exact = identityMatches(identity, record.sessionId, record.nodeId);
      checks.push({
        name: 'Identity is exactly the recorded test identity',
        ok: exact,
      });
      if (!exact) {
        return finish('release', checks); // never release something that is not the recorded one
      }
      const row = (await signer.listIdentities()).find(
        entry => entry.sessionId === record.sessionId,
      );
      const listedOk =
        row !== undefined &&
        row.status === 'ok' &&
        row.nodeId === record.nodeId;
      checks.push({
        name: 'Inventory agrees (status ok, same node id)',
        ok: listedOk,
      });
      if (!listedOk) {
        return finish('release', checks);
      }
      await signer.releaseIdentity(record.sessionId, record.nodeId);
      const after = await signer.getIdentity(record.sessionId);
      checks.push({
        name: 'Native key and metadata removed',
        ok: after === null,
      });
      if (after === null) {
        await store.clear();
        checks.push({ name: 'Test record cleared', ok: true });
      }
      return finish('release', checks);
    });

  return Object.freeze({
    discover,
    createTestIdentity,
    signAndVerify,
    verifyAfterRestart,
    checkErrorMapping,
    measureLatency,
    releaseTestIdentity,
    results(): readonly DiagnosticResult[] {
      return DIAGNOSTIC_ORDER.map(
        id =>
          latest.get(id) ??
          Object.freeze({
            id,
            status: 'NOT_RUN' as const,
            summary: 'Not run yet',
            checks: Object.freeze([]),
          }),
      );
    },
    async testIdentity(): Promise<TestIdentityView | null> {
      const record = await readRecord();
      return record === null
        ? null
        : { session: shortId(record.sessionId), node: shortId(record.nodeId) };
    },
  });
}
