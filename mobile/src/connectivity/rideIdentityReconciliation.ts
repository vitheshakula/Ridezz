/**
 * Reconciliation policy between the device's ride-session identity (Android Keystore, reached
 * through `LinkSigner`), the ride credential and the persistent offline outbox.
 *
 * It is a set of PURE, deterministic decisions plus one tiny stale-event guard. It is not an
 * authentication state machine (`linkAuthenticator.ts` owns the handshake), performs no I/O of
 * its own, holds no secrets, and never mutates anything: it only says what the caller may do.
 *
 * What the existing code establishes (and what it does not):
 *   - An identity is per RIDE SESSION: `sessionId` (server issued, 16 bytes) -> one Keystore key ->
 *     `nodeId = SHA-256(publicKey)`. The room code (`rideId`) is REUSED by the same host.
 *   - An outbox record is a `RideMessage` scoped by `rideId` and `originId`. It carries NO session
 *     id. The only link between a record and an identity is `originId === nodeId` (a node id is a
 *     hash of a per-session public key, so equality is a sound ownership proof). Records whose
 *     origin is anything else (the random per-ride ids used before authentication, or another
 *     session of the same room code) cannot be attributed to this identity.
 *
 * Policy (the guarantees the tests pin):
 *   - Identities are never regenerated, replaced, migrated or released here. `create` is offered
 *     only for an explicit brand-new session whose identity is genuinely absent; a lost, broken
 *     or mismatching identity blocks, it is never "fixed".
 *   - Outbox records are never deleted here. Records that cannot be sent under the current
 *     identity are RETAINED (`retained`), not discarded; expired ones are left to
 *     `PersistentOutbox.expire`, which already owns removal.
 *   - Only records owned by the bound identity are `deliverable`, and only while it is bound.
 *   - The credential is cryptographically verified INSIDE the reconciler (the project's
 *     `createRideCredentialVerifier`, built from independently trusted ride, session and issuer
 *     keys); no caller-supplied verification result is accepted.
 *   - A blocked, replaced, revoked or EXPIRED binding grants no authenticated-routing eligibility,
 *     and late results captured under an older binding are refused. A binding is built only from
 *     a reconciliation this module produced; the ride and session it covers are the trusted
 *     expectations, and its expiry is the verified credential's, enforced on every admission.
 *   - An identity release is NEVER authorized here (see `planRideTermination`): the outbox has no
 *     complete read-only enumeration, so absence of pending messages cannot be proven.
 *   - Decisions carry only ids that are already non-secret protocol identifiers (message ids,
 *     status codes); no key, signature or credential signature appears in any result.
 */

import type { PersistentOutboxRecord } from './persistentOutbox';
import { decodeBase64Url, isUint8Array } from './protocol/base64url';
import {
  createRideCredentialVerifier,
  isCanonicalRideSessionId,
  type RideCredentialRejection,
  type RideCredentialTrustedKey,
  type RideCredentialVerifierOptions,
} from './protocol/rideCredential';
import { LinkSignerError, type LinkSigner } from './linkSigner';

// ---- inputs -----------------------------------------------------------------------------------

/** What the native identity store says about one ride session. */
export type IdentityProbe =
  | {
      readonly kind: 'present';
      readonly sessionId: string;
      readonly nodeId: string;
      readonly publicKey: Uint8Array;
    }
  | { readonly kind: 'absent' }
  /** A key or metadata exists but the identity is unusable (lost key, orphan key, bad metadata). */
  | { readonly kind: 'broken' }
  /** The probe could not run (Keystore or bridge unavailable): nothing is known. */
  | { readonly kind: 'unavailable' };

/** Reads only `getIdentity`: never `ensureIdentity`, `releaseIdentity` or `listIdentities`. */
export async function probeLinkIdentity(
  signer: Pick<LinkSigner, 'getIdentity'>,
  sessionId: string,
): Promise<IdentityProbe> {
  try {
    const identity = await signer.getIdentity(sessionId);
    if (identity === null) {
      return { kind: 'absent' };
    }
    const publicKey = identity.publicKey();
    if (!isUint8Array(publicKey)) {
      return { kind: 'unavailable' };
    }
    return {
      kind: 'present',
      sessionId: identity.sessionId,
      nodeId: identity.nodeId,
      publicKey: Uint8Array.from(publicKey), // the probe owns its bytes
    };
  } catch (error) {
    const code = error instanceof LinkSignerError ? error.code : null;
    if (code === 'identity_not_found') {
      return { kind: 'absent' };
    }
    return code === 'identity_lost' ||
      code === 'identity_mismatch' ||
      code === 'invalid_metadata'
      ? { kind: 'broken' }
      : { kind: 'unavailable' };
  }
}

/** The part of an outbox record the policy needs. No payload, no key material. */
export interface OutboxEntryView {
  readonly messageId: string;
  readonly rideId: string;
  readonly originId: string;
  readonly expiresAt: number;
}

export function outboxEntryViews(
  records: readonly PersistentOutboxRecord[],
): readonly OutboxEntryView[] {
  return records.map(record =>
    Object.freeze({
      messageId: record.message.id,
      rideId: record.message.rideId,
      originId: record.message.originId,
      expiresAt: record.message.expiresAt,
    }),
  );
}

// ---- provisioning (before a credential exists) -----------------------------------------------

export type ProvisioningIntent = 'new_session' | 'resume';

export type BlockReason =
  | 'invalid_input'
  | 'credential_wrong_ride'
  | 'credential_wrong_session'
  | 'credential_untrusted_issuer'
  | 'credential_invalid'
  | 'credential_signature_invalid'
  | 'credential_expired'
  | 'credential_not_yet_valid'
  | 'identity_missing'
  | 'identity_broken'
  | 'identity_unavailable'
  | 'session_mismatch'
  | 'node_mismatch'
  | 'key_mismatch';

export type ProvisioningPlan =
  /** The caller may call `ensureIdentity(sessionId)` once; it creates only if nothing exists. */
  | { readonly action: 'create' }
  | { readonly action: 'use_existing' }
  | {
      readonly action: 'blocked';
      readonly reason: BlockReason;
      /** `retry` = transient, try the probe again; `explicit` = needs an explicit user/admin step. */
      readonly recovery: 'retry' | 'explicit';
    };

const blockedPlan = (
  reason: BlockReason,
  recovery: 'retry' | 'explicit',
): ProvisioningPlan => Object.freeze({ action: 'blocked', reason, recovery });

/**
 * Decides whether this device may create an identity for `sessionId`. Creation is offered only for
 * an explicit new session whose identity is absent. A resumed session with no identity is a LOSS
 * (the credential issued for it names a key that no longer exists): it blocks and is never
 * recreated silently.
 */
export function planIdentityProvisioning(input: {
  readonly intent: ProvisioningIntent;
  readonly sessionId: string;
  readonly probe: IdentityProbe;
}): ProvisioningPlan {
  const { intent, sessionId, probe } = input;
  if (
    (intent !== 'new_session' && intent !== 'resume') ||
    !isCanonicalRideSessionId(sessionId)
  ) {
    return blockedPlan('invalid_input', 'explicit');
  }
  switch (probe.kind) {
    case 'present':
      return probe.sessionId === sessionId
        ? Object.freeze({ action: 'use_existing' })
        : blockedPlan('session_mismatch', 'explicit');
    case 'absent':
      return intent === 'new_session'
        ? Object.freeze({ action: 'create' })
        : blockedPlan('identity_missing', 'explicit');
    case 'broken':
      return blockedPlan('identity_broken', 'explicit');
    case 'unavailable':
      return blockedPlan('identity_unavailable', 'retry');
    default:
      return blockedPlan('invalid_input', 'explicit');
  }
}

// ---- reconciliation (credential present) ------------------------------------------------------

export interface Reconciliation {
  readonly status: 'bound' | 'blocked';
  readonly reason: BlockReason | null;
  readonly recovery: 'none' | 'retry' | 'explicit';
  /** Necessary (not sufficient) for authenticated routing: the per-connection handshake decides. */
  readonly authenticatedRoutingEligible: boolean;
  /** The node id to use as the local origin: the credential's, only while bound. */
  readonly localNodeId: string | null;
  /** Unexpired records of this ride authored under the bound identity: may be sent. */
  readonly deliverable: readonly string[];
  /** Unexpired records of this ride that must NOT be sent now (foreign origin, or blocked). Kept. */
  readonly retained: readonly string[];
  /** Records past their lifetime: `PersistentOutbox.expire` removes them, not this policy. */
  readonly expired: readonly string[];
  /** Records belonging to another room code: ignored entirely. */
  readonly otherRide: number;
}

const ids = (list: readonly string[]): readonly string[] =>
  Object.freeze(list.slice());

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i]; // eslint-disable-line no-bitwise
  }
  return diff === 0;
};

const REJECTION_REASON: Readonly<Record<RideCredentialRejection, BlockReason>> =
  Object.freeze({
    invalid: 'invalid_input',
    wrong_ride: 'credential_wrong_ride',
    wrong_session: 'credential_wrong_session',
    unknown_key: 'credential_untrusted_issuer',
    node_id_mismatch: 'credential_invalid',
    not_yet_valid: 'credential_not_yet_valid',
    expired: 'credential_expired',
    bad_signature: 'credential_signature_invalid',
  });

/**
 * Trusted configuration of one ride session's reconciler. `rideId`, `sessionId` and `keys` are the
 * INDEPENDENTLY trusted expectations (what this device joined, and the backend verification keys),
 * never values read from the credential being checked. The credential verifier is built from them
 * inside the reconciler, so a caller can neither supply a verification result nor substitute a
 * verifier: the only way to obtain a bound reconciliation is to present a credential that the
 * project's `createRideCredentialVerifier` accepts for exactly this ride and session.
 *
 * `verifySignature` and `sha256` are the same injected cryptographic primitives the verifier
 * requires (see `RideCredentialVerifierOptions`); they are the root of trust and are not
 * validated further here. `clock` is wall-clock epoch milliseconds (the unit of `issuedAt`,
 * `expiresAt` and message expiry).
 */
export interface RideIdentityReconcilerOptions {
  readonly rideId: string;
  readonly sessionId: string;
  readonly keys: ReadonlyMap<string, RideCredentialTrustedKey>;
  readonly verifySignature: RideCredentialVerifierOptions['verifySignature'];
  readonly sha256: RideCredentialVerifierOptions['sha256'];
  readonly clock: () => number;
}

export interface RideIdentityReconciler {
  /**
   * Verifies the credential (issuer, ride, session, node id, validity window, signature), then
   * compares it with the native identity and classifies the outbox entries. NEVER throws, whatever
   * the runtime input: a malformed input object, probe or outbox entry, a hostile getter, an
   * unusable clock or any internal failure yields a blocked, sanitized `invalid_input` result that
   * grants nothing. (A legitimately unavailable Keystore is the distinct `identity_unavailable`.)
   */
  reconcile(input: {
    /** Untrusted: the raw credential value as received. Verified here, never taken on trust. */
    readonly credential: unknown;
    readonly probe: IdentityProbe;
    readonly outbox: readonly OutboxEntryView[];
  }): Reconciliation;
  /**
   * A binding guard OWNED by this reconciler. It uses this reconciler's clock and accepts only
   * reconciliations this reconciler produced, so reconciliation and admission cannot disagree about
   * whether a credential has expired. A shared clock prevents that configuration disagreement; it
   * does not make the device wall clock tamper-proof. Each call returns an independent guard.
   */
  createBindingGuard(): RideIdentityBindingGuard;
}

/** Structural copy of a probe, or null if it is malformed. Each field is read exactly once. */
function readProbe(value: unknown): IdentityProbe | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const probe = value as Record<string, unknown>;
  const kind = probe.kind;
  if (kind === 'absent' || kind === 'broken' || kind === 'unavailable') {
    return Object.freeze({ kind });
  }
  if (kind === 'present') {
    const { sessionId, nodeId, publicKey } = probe;
    if (
      typeof sessionId !== 'string' ||
      typeof nodeId !== 'string' ||
      !isUint8Array(publicKey)
    ) {
      return null;
    }
    return Object.freeze({
      kind: 'present',
      sessionId,
      nodeId,
      publicKey: Uint8Array.from(publicKey),
    });
  }
  return null;
}

/** Structural copy of one outbox entry, or null if it is malformed. */
function readEntry(value: unknown): OutboxEntryView | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const entry = value as Record<string, unknown>;
  const { messageId, rideId, originId, expiresAt } = entry;
  if (
    typeof messageId !== 'string' ||
    typeof rideId !== 'string' ||
    typeof originId !== 'string' ||
    typeof expiresAt !== 'number' ||
    Number.isNaN(expiresAt)
  ) {
    return null;
  }
  return Object.freeze({ messageId, rideId, originId, expiresAt });
}

const blockedResult = (
  reason: BlockReason,
  recovery: Reconciliation['recovery'],
  lists: {
    retained?: readonly string[];
    expired?: readonly string[];
    otherRide?: number;
  } = {},
): Reconciliation =>
  Object.freeze({
    status: 'blocked',
    reason,
    recovery,
    authenticatedRoutingEligible: false,
    localNodeId: null,
    deliverable: ids([]),
    retained: ids(lists.retained ?? []),
    expired: ids(lists.expired ?? []),
    otherRide: lists.otherRide ?? 0,
  });

export function createRideIdentityReconciler(
  options: RideIdentityReconcilerOptions,
): RideIdentityReconciler {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('A ride identity reconciler needs options');
  }
  const { rideId, sessionId, keys, verifySignature, sha256, clock } = options;
  if (typeof clock !== 'function') {
    throw new TypeError('A ride identity reconciler needs a clock');
  }
  // Throws TypeError for an invalid ride, session, key set or primitive: misconfiguration is
  // loud, never a silent fallback.
  const verifier = createRideCredentialVerifier({
    rideId,
    sessionId,
    keys,
    verifySignature,
    sha256,
  });

  /**
   * What each BOUND reconciliation of THIS reconciler was computed for. Private to this reconciler
   * and its guards: a reconciliation from anywhere else (another reconciler, a copy, a hand-built
   * object) has no scope here and cannot bind. Nothing in it appears in any result.
   */
  const scopes = new WeakMap<object, BindingScope>();

  const sampleClock = (): number | null => {
    try {
      const sampled = clock();
      return typeof sampled === 'number' && Number.isFinite(sampled)
        ? sampled
        : null;
    } catch {
      return null;
    }
  };

  function reconcileChecked(input: unknown): Reconciliation {
    if (typeof input !== 'object' || input === null) {
      return blockedResult('invalid_input', 'explicit');
    }
    const fields = input as Record<string, unknown>;
    const credential = fields.credential;
    const probe = readProbe(fields.probe);
    const rawOutbox = fields.outbox;

    // Outbox: well-formed entries are classified; any malformed entry blocks the whole result.
    const entries: OutboxEntryView[] = [];
    let outboxMalformed = !Array.isArray(rawOutbox);
    if (Array.isArray(rawOutbox)) {
      for (const raw of rawOutbox) {
        const entry = readEntry(raw);
        if (entry === null) {
          outboxMalformed = true;
        } else {
          entries.push(entry);
        }
      }
    }

    const now = sampleClock();
    let reason: BlockReason | null = null;
    let recovery: Reconciliation['recovery'] = 'none';
    let verified: {
      nodeId: string;
      pub: Uint8Array;
      expiresAt: number;
    } | null = null;

    if (now === null) {
      reason = 'invalid_input';
      recovery = 'retry';
    } else if (probe === null || outboxMalformed) {
      reason = 'invalid_input';
      recovery = 'explicit';
    } else {
      const outcome = verifier.verify(credential, now);
      if (outcome.ok !== true) {
        reason = REJECTION_REASON[outcome.reason] ?? 'invalid_input';
        recovery = reason === 'credential_not_yet_valid' ? 'retry' : 'explicit';
      } else {
        const c = outcome.credential; // frozen copy produced by the verifier
        const pub = decodeBase64Url(c.pub);
        if (pub === null) {
          reason = 'invalid_input';
          recovery = 'explicit';
        } else {
          verified = { nodeId: c.nodeId, pub, expiresAt: c.expiresAt };
        }
      }
    }

    if (verified !== null && probe !== null) {
      if (probe.kind === 'unavailable') {
        reason = 'identity_unavailable';
        recovery = 'retry';
      } else if (probe.kind === 'broken') {
        reason = 'identity_broken';
        recovery = 'explicit';
      } else if (probe.kind === 'absent') {
        reason = 'identity_missing';
        recovery = 'explicit';
      } else {
        // The verifier already proved credential.sessionId === the expected session.
        if (probe.sessionId !== sessionId) {
          reason = 'session_mismatch';
        } else if (probe.nodeId !== verified.nodeId) {
          reason = 'node_mismatch';
        } else if (!sameBytes(probe.publicKey, verified.pub)) {
          reason = 'key_mismatch';
        }
        recovery = reason === null ? 'none' : 'explicit';
      }
    }

    const ownerNodeId =
      reason === null && verified !== null && now !== null
        ? verified.nodeId
        : null;
    const deliverable: string[] = [];
    const retained: string[] = [];
    const expired: string[] = [];
    let otherRide = 0;
    for (const entry of entries) {
      // The ride is the trusted expectation, so classification works for any blocked result.
      if (entry.rideId !== rideId) {
        otherRide += 1;
      } else if (now !== null && now >= entry.expiresAt) {
        expired.push(entry.messageId);
      } else if (ownerNodeId !== null && entry.originId === ownerNodeId) {
        deliverable.push(entry.messageId);
      } else {
        retained.push(entry.messageId);
      }
    }
    const result: Reconciliation = Object.freeze({
      status: ownerNodeId !== null ? 'bound' : 'blocked',
      reason,
      recovery,
      authenticatedRoutingEligible: ownerNodeId !== null,
      localNodeId: ownerNodeId,
      deliverable: ids(deliverable),
      retained: ids(retained),
      expired: ids(expired),
      otherRide,
    });
    if (verified !== null && ownerNodeId !== null) {
      scopes.set(
        result,
        Object.freeze({
          rideId,
          sessionId,
          nodeId: verified.nodeId,
          expiresAt: verified.expiresAt,
        }),
      );
    }
    return result;
  }

  const reconciler: RideIdentityReconciler = {
    reconcile(input): Reconciliation {
      try {
        return reconcileChecked(input);
      } catch {
        // Hostile getters, proxies or any unexpected failure: sanitized, grants nothing.
        return blockedResult('invalid_input', 'explicit');
      }
    },
    createBindingGuard(): RideIdentityBindingGuard {
      return createBindingGuard(sampleClock, scopes);
    },
  };
  return Object.freeze(reconciler);
}

// ---- termination ------------------------------------------------------------------------------

/**
 * Identity release is never authorized by this module. `PersistentOutbox` offers no complete,
 * read-only enumeration: `due(now, rideId)` hides records waiting in retry backoff, so a snapshot
 * built from it cannot prove that no owned message is still pending, and releasing a key orphans
 * every message authored under it. No caller-supplied flag is accepted as proof of completeness.
 *
 * A future verified complete-outbox API and a serialized release operation (outbox check and
 * `releaseIdentity` under one lock) are required before a `permitted` outcome may exist; until
 * then the type has no such member.
 */
export type ReleaseDecision =
  | { readonly release: 'not_requested' }
  | {
      readonly release: 'blocked';
      readonly reason:
        | 'not_bound'
        | 'outbox_pending'
        | 'outbox_completeness_unverified';
    };

/**
 * What may happen when a ride ends. Nothing is executed. Unexpired records are always retained;
 * release is never permitted (see `ReleaseDecision`).
 */
export function planRideTermination(input: {
  readonly explicitReleaseRequested: boolean;
  readonly reconciliation: Reconciliation;
}): {
  readonly retain: readonly string[];
  readonly release: ReleaseDecision;
} {
  const { explicitReleaseRequested, reconciliation: r } = input;
  const retain = ids([...r.deliverable, ...r.retained]);
  let release: ReleaseDecision;
  if (explicitReleaseRequested !== true) {
    release = { release: 'not_requested' };
  } else if (r.status !== 'bound') {
    release = { release: 'blocked', reason: 'not_bound' };
  } else if (r.deliverable.length > 0) {
    release = { release: 'blocked', reason: 'outbox_pending' };
  } else {
    release = { release: 'blocked', reason: 'outbox_completeness_unverified' };
  }
  return Object.freeze({ retain, release: Object.freeze(release) });
}

// ---- stale-event guard ------------------------------------------------------------------------

/** The ride, session and node a binding covers. Internal: never exposed on tokens or results. */
interface BindingScope {
  readonly rideId: string;
  readonly sessionId: string;
  readonly nodeId: string;
  /** The verified credential's expiry (epoch ms): admission is refused at and after it. */
  readonly expiresAt: number;
}

declare const bindingTokenBrand: unique symbol;
/** Opaque: capture it when an asynchronous operation starts, present it when the result arrives. */
export type BindingToken = Readonly<{ readonly [bindingTokenBrand]: true }>;

/**
 * An event presented to the guard.
 *
 *   own_message_result  Reports on a message THIS identity authored (an acknowledgement, a delivery
 *                       result, a failure). `ownOriginId` is REQUIRED and names the origin of the
 *                       message being reported on. For an acknowledgement that is
 *                       `payload.originalOriginId`, NEVER `message.originId`: the latter is the node
 *                       that sent the acknowledgement and proves nothing about who owns the
 *                       acknowledged message.
 *   ride_event          Concerns the ride only and asserts no ownership (for example a signature
 *                       result already bound to its connection elsewhere).
 */
export type GuardEvent =
  | {
      readonly kind: 'own_message_result';
      readonly rideId: string;
      readonly ownOriginId: string;
    }
  | { readonly kind: 'ride_event'; readonly rideId: string };

export type AdmitResult =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      readonly reason:
        | 'invalid_event'
        | 'stale_binding'
        | 'not_bound'
        | 'clock_unavailable'
        | 'credential_expired'
        | 'wrong_ride'
        | 'missing_ownership'
        | 'wrong_origin';
    };

export interface RideIdentityBindingGuard {
  /**
   * Binds ONLY a `bound` reconciliation produced by the reconciler that owns this guard; the ride, session and
   * node come from that reconciliation's verified credential. A blocked, hand-built or copied
   * reconciliation (or any previous binding) only revokes. Returns the new token, or null.
   */
  bind(reconciliation: Reconciliation): BindingToken | null;
  revoke(): void;
  /** Admits a late result only if `token` is the current binding and the event fits its scope. */
  admit(token: BindingToken | null | undefined, event: GuardEvent): AdmitResult;
}

/**
 * The guard's behaviour, shared by every guard a reconciler creates. `sampleClock` is that
 * reconciler's own clock (finite number or null) and `scopes` its private scope registry, so the
 * guard and the reconciler cannot disagree about time or accept each other's foreign results.
 *
 * Expiry: `bind` refuses a credential that is already expired; every `admit` samples the clock and
 * refuses at and after `expiresAt` (half-open, like the credential verifier), dropping the binding
 * for good. A clock that throws or returns anything but a finite number fails closed.
 *
 * Rollback: each binding keeps its OWN high-water mark (the largest time it has seen), and an
 * admission never uses an earlier time within that binding. A new successful bind starts a new
 * binding whose mark is the time read at that moment, so an old binding's mark (for example one
 * poisoned by a single bogus clock reading) cannot block a legitimate new binding. A failed bind
 * establishes nothing and revokes the active binding; it never raises or lowers any mark.
 */
function createBindingGuard(
  sampleClock: () => number | null,
  scopes: WeakMap<object, BindingScope>,
): RideIdentityBindingGuard {
  let current: {
    token: BindingToken;
    scope: BindingScope;
    highWater: number;
  } | null = null;

  return {
    bind(reconciliation) {
      current = null;
      const scope =
        typeof reconciliation === 'object' && reconciliation !== null
          ? scopes.get(reconciliation)
          : undefined;
      if (
        scope === undefined ||
        reconciliation.status !== 'bound' ||
        reconciliation.localNodeId !== scope.nodeId
      ) {
        return null;
      }
      const now = sampleClock();
      if (now === null || now >= scope.expiresAt) {
        return null; // already expired (or no trustworthy time): nothing to bind
      }
      const token = Object.freeze({}) as BindingToken;
      current = { token, scope, highWater: now };
      return token;
    },
    revoke() {
      current = null;
    },
    admit(token, event) {
      if (current === null) {
        return { admitted: false, reason: 'not_bound' };
      }
      if (token !== current.token) {
        return { admitted: false, reason: 'stale_binding' };
      }
      const sampled = sampleClock();
      if (sampled === null) {
        return { admitted: false, reason: 'clock_unavailable' };
      }
      const now = Math.max(current.highWater, sampled);
      current.highWater = now;
      if (now >= current.scope.expiresAt) {
        current = null; // expired for good: this token can never be admitted again
        return { admitted: false, reason: 'credential_expired' };
      }
      if (
        typeof event !== 'object' ||
        event === null ||
        typeof event.rideId !== 'string'
      ) {
        return { admitted: false, reason: 'invalid_event' };
      }
      if (event.rideId !== current.scope.rideId) {
        return { admitted: false, reason: 'wrong_ride' };
      }
      if (event.kind === 'ride_event') {
        return { admitted: true };
      }
      if (event.kind !== 'own_message_result') {
        return { admitted: false, reason: 'invalid_event' };
      }
      if (typeof event.ownOriginId !== 'string' || event.ownOriginId === '') {
        return { admitted: false, reason: 'missing_ownership' };
      }
      return event.ownOriginId === current.scope.nodeId
        ? { admitted: true }
        : { admitted: false, reason: 'wrong_origin' };
    },
  };
}
