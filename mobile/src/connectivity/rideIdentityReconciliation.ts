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
 *   - A blocked, replaced or revoked binding grants no authenticated-routing eligibility, and
 *     late results captured under an older binding are refused. A binding is built only from a
 *     reconciliation this module produced; the ride and session it covers come from the verified
 *     credential, never from the caller.
 *   - An identity release is NEVER authorized here (see `planRideTermination`): the outbox has no
 *     complete read-only enumeration, so absence of pending messages cannot be proven.
 *   - Decisions carry only ids that are already non-secret protocol identifiers (message ids,
 *     status codes); no key, signature or credential signature appears in any result.
 */

import type { PersistentOutboxRecord } from './persistentOutbox';
import { decodeBase64Url, isUint8Array } from './protocol/base64url';
import {
  RIDE_CREDENTIAL_MAX_LIFETIME_MS,
  RIDE_CREDENTIAL_NOT_BEFORE_TOLERANCE_MS,
  RIDE_CREDENTIAL_PUBLIC_KEY_BYTES,
  isCanonicalRideNodeId,
  isCanonicalRideSessionId,
  isValidRideCredentialRideId,
  type RideCredential,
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

/**
 * The ride/session/node a BOUND reconciliation was computed for, kept outside the result object so
 * that it never appears in serialized or logged output. Only reconciliations produced by
 * `reconcileRideIdentity` are in it: a hand-built or copied object has no scope and cannot bind.
 */
const verifiedScopes = new WeakMap<object, BindingScope>();

const ids = (list: readonly string[]): readonly string[] =>
  Object.freeze(list.slice());

function credentialShapeOk(credential: RideCredential): Uint8Array | null {
  try {
    if (
      typeof credential !== 'object' ||
      credential === null ||
      !isValidRideCredentialRideId(credential.rideId) ||
      !isCanonicalRideSessionId(credential.sessionId) ||
      !isCanonicalRideNodeId(credential.nodeId) ||
      typeof credential.pub !== 'string' ||
      !Number.isSafeInteger(credential.issuedAt) ||
      !Number.isSafeInteger(credential.expiresAt) ||
      credential.expiresAt <= credential.issuedAt ||
      credential.expiresAt - credential.issuedAt >
        RIDE_CREDENTIAL_MAX_LIFETIME_MS
    ) {
      return null;
    }
    const pub = decodeBase64Url(credential.pub);
    return pub !== null && pub.length === RIDE_CREDENTIAL_PUBLIC_KEY_BYTES
      ? pub
      : null;
  } catch {
    return null;
  }
}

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

/**
 * Reconciles the (already verified) ride credential with the native identity and the outbox
 * entries. The credential must have been verified elsewhere (`createRideCredentialVerifier`); this
 * only compares it with what the Keystore holds.
 */
export function reconcileRideIdentity(input: {
  readonly credential: RideCredential;
  readonly probe: IdentityProbe;
  readonly outbox: readonly OutboxEntryView[];
  readonly now: number;
}): Reconciliation {
  const { credential, probe, outbox, now } = input;
  const entries = Array.isArray(outbox) ? outbox : [];
  const pub = credentialShapeOk(credential);

  let reason: BlockReason | null = null;
  let recovery: Reconciliation['recovery'] = 'none';
  if (pub === null || !Number.isFinite(now)) {
    reason = 'invalid_input';
    recovery = 'explicit';
  } else if (
    now <
    credential.issuedAt - RIDE_CREDENTIAL_NOT_BEFORE_TOLERANCE_MS
  ) {
    // Same window as the credential verifier: [issuedAt - tolerance, expiresAt).
    reason = 'credential_not_yet_valid';
    recovery = 'retry';
  } else if (now >= credential.expiresAt) {
    reason = 'credential_expired';
    recovery = 'explicit';
  } else if (probe.kind === 'unavailable') {
    reason = 'identity_unavailable';
    recovery = 'retry';
  } else if (probe.kind === 'broken') {
    reason = 'identity_broken';
    recovery = 'explicit';
  } else if (probe.kind === 'absent') {
    reason = 'identity_missing';
    recovery = 'explicit';
  } else if (probe.kind === 'present') {
    if (probe.sessionId !== credential.sessionId) {
      reason = 'session_mismatch';
    } else if (probe.nodeId !== credential.nodeId) {
      reason = 'node_mismatch';
    } else if (!sameBytes(probe.publicKey, pub as Uint8Array)) {
      reason = 'key_mismatch';
    }
    recovery = reason === null ? 'none' : 'explicit';
  } else {
    reason = 'invalid_input';
    recovery = 'explicit';
  }

  const bound = reason === null;
  const deliverable: string[] = [];
  const retained: string[] = [];
  const expired: string[] = [];
  let otherRide = 0;
  // An unusable credential names no ride: nothing can be attributed, so everything is retained.
  const rideId = pub === null ? null : credential.rideId;
  for (const entry of entries) {
    if (rideId !== null && entry.rideId !== rideId) {
      otherRide += 1;
    } else if (Number.isFinite(now) && now >= entry.expiresAt) {
      expired.push(entry.messageId);
    } else if (bound && entry.originId === credential.nodeId) {
      deliverable.push(entry.messageId);
    } else {
      retained.push(entry.messageId);
    }
  }
  const result: Reconciliation = Object.freeze({
    status: bound ? 'bound' : 'blocked',
    reason,
    recovery,
    authenticatedRoutingEligible: bound,
    localNodeId: bound ? credential.nodeId : null,
    deliverable: ids(deliverable),
    retained: ids(retained),
    expired: ids(expired),
    otherRide,
  });
  if (bound) {
    verifiedScopes.set(
      result,
      Object.freeze({
        rideId: credential.rideId,
        sessionId: credential.sessionId,
        nodeId: credential.nodeId,
      }),
    );
  }
  return result;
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
        | 'wrong_ride'
        | 'missing_ownership'
        | 'wrong_origin';
    };

export interface RideIdentityBindingGuard {
  /**
   * Binds ONLY a `bound` reconciliation produced by `reconcileRideIdentity`; the ride, session and
   * node come from that reconciliation's verified credential. A blocked, hand-built or copied
   * reconciliation (or any previous binding) only revokes. Returns the new token, or null.
   */
  bind(reconciliation: Reconciliation): BindingToken | null;
  revoke(): void;
  /** Admits a late result only if `token` is the current binding and the event fits its scope. */
  admit(token: BindingToken | null | undefined, event: GuardEvent): AdmitResult;
}

export function createRideIdentityBindingGuard(): RideIdentityBindingGuard {
  let current: { token: BindingToken; scope: BindingScope } | null = null;
  return {
    bind(reconciliation) {
      current = null;
      const scope =
        typeof reconciliation === 'object' && reconciliation !== null
          ? verifiedScopes.get(reconciliation)
          : undefined;
      if (
        scope === undefined ||
        reconciliation.status !== 'bound' ||
        reconciliation.localNodeId !== scope.nodeId
      ) {
        return null;
      }
      const token = Object.freeze({}) as BindingToken;
      current = { token, scope };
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
