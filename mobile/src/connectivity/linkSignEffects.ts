/**
 * Asynchronous executor for the `sign` effects of the link authenticator.
 *
 * The authenticator (`linkAuthenticator.ts`) is a pure reducer: it emits `{ kind: 'sign', requestId,
 * stage, input }` and later expects `signature_ready` or `signature_failed` carrying the same
 * `connectionId` and `requestId`. This module is the small piece in between. It is NOT a second
 * state machine: it holds no protocol state, builds no statement, and never decides whether a
 * handshake succeeds. It only
 *
 *   1. checks that the request can be honoured by THIS device's identity,
 *   2. asks the native signer for exactly one signature of exactly the text it was given,
 *   3. hands the answer back as the existing event, to the connection and request that asked.
 *
 * Identity binding (fail closed, never repaired here). Before any signature is requested:
 *   - the trusted context (ride session id, local node id, local public key) must be available and
 *     canonical;
 *   - the statement's `signer` must be that local node id and its domain must be the requested
 *     stage (the text is only READ, never rebuilt: the original string is what gets signed);
 *   - `signer.getIdentity(sessionId)` must return an identity whose node id AND public key equal the
 *     context's. A missing identity is `identity_not_found`; a different one is `identity_mismatch`.
 * `ensureIdentity`, `releaseIdentity` and `listIdentities` are never called, nothing is retried, and
 * no failure ever causes an identity to be created or replaced.
 *
 * Correlation. `connectionId` and `requestId` are captured when `execute` is called and are never
 * recomputed. A result is delivered only if, at that moment, the request is still the live request
 * of its connection (not closed, not superseded, not disposed), the ride context is unchanged, and
 * (when supplied) `isOutstanding` still says the authenticator is waiting for it. Anything else is
 * dropped silently: the reducer would reject it anyway (`unknown_signature_request`), but a result
 * is never sent to a connection that has gone away.
 *
 * Timeouts. The 5 s signing timeout stays the authenticator's (a `tick` fails the attempt). The
 * runner adds none and never interrupts a native Keystore call; a late result is simply dropped.
 *
 * Nothing sensitive is reported: diagnostics carry the stage and a code, never statements, ids,
 * keys or signatures. `execute` never rejects, so nothing can become an unhandled rejection.
 *
 * Not activated in the ride flow: nothing imports this module yet.
 */

import type {
  LinkAuthEffect,
  LinkAuthEvent,
  LinkAuthState,
} from './linkAuthenticator';
import {
  LinkSignerError,
  type LinkSigner,
  type LinkSignerErrorCode,
} from './linkSigner';
import {
  LINK_AUTH_CONFIRM_DOMAIN,
  LINK_AUTH_PROOF_DOMAIN,
  LINK_AUTH_VERSION,
} from './protocol/linkAuth';
import {
  isCanonicalRideNodeId,
  isCanonicalRideSessionId,
} from './protocol/rideCredential';

export type LinkSignEffect = Extract<LinkAuthEffect, { kind: 'sign' }>;
export type LinkSignStage = LinkSignEffect['stage'];

/** The trusted ride context: who this device is in this ride session. */
export interface LinkSignContext {
  readonly sessionId: string;
  /** The local credential's node id. */
  readonly nodeId: string;
  /** The local credential's 65-byte uncompressed P-256 public key. */
  readonly publicKey: Uint8Array;
}

/**
 * Why a request failed. Native adapter codes pass through unchanged for the caller's policy; the
 * extra codes are the runner's own checks. Only `signature_failed` (without a code) reaches the
 * authenticator, which maps it to its own `signer_unavailable`.
 */
export type LinkSignFailureCode =
  | LinkSignerErrorCode
  | 'context_unavailable'
  | 'statement_mismatch'
  | 'invalid_effect';

export type LinkSignDropReason =
  | 'not_a_sign_effect'
  | 'invalid_effect'
  | 'duplicate'
  | 'connection_closed'
  | 'superseded'
  | 'disposed'
  | 'context_changed'
  | 'stale'
  | 'dispatch_failed';

/** What happened to one `execute` call. Contains no identifiers, statements or signatures. */
export type LinkSignOutcome =
  | { readonly kind: 'delivered'; readonly stage: LinkSignStage }
  | {
      readonly kind: 'failed';
      readonly stage: LinkSignStage | null;
      readonly code: LinkSignFailureCode;
      /** True when repeating the same request cannot succeed without outside intervention. */
      readonly permanent: boolean;
    }
  | {
      readonly kind: 'dropped';
      readonly stage: LinkSignStage | null;
      readonly reason: LinkSignDropReason;
    };

const PERMANENT_CODES: readonly LinkSignFailureCode[] = [
  'invalid_argument',
  'identity_not_found',
  'identity_lost',
  'identity_mismatch',
  'invalid_metadata',
  'statement_rejected',
  'invalid_signature_encoding',
  'native_unavailable',
  'invalid_native_response',
  'context_unavailable',
  'statement_mismatch',
  'invalid_effect',
];

/**
 * Permanent: needs outside intervention (a lost identity does not come back, a rejected statement
 * stays rejected). Transient: `busy`, `keystore_unavailable`, `signing_failed`, `native_error`.
 * The runner itself never retries either kind.
 */
export function isPermanentLinkSignFailure(code: LinkSignFailureCode): boolean {
  return PERMANENT_CODES.includes(code);
}

export interface LinkSignEffectRunnerLimits {
  /** Requests waiting for a native answer, over all connections. 1..64, default 16. */
  readonly maxPending?: number;
  /** Per connection: one PROOF and one CONFIRM at most. 1..16, default 2. */
  readonly maxPendingPerConnection?: number;
}

export interface LinkSignEffectRunnerDeps {
  readonly signer: LinkSigner;
  /**
   * The trusted ride context, read at the start of every request and again before a result is
   * delivered. Return null when there is no ride (a result is then dropped).
   */
  readonly getContext: () => LinkSignContext | null;
  /** Applies an event to the authenticator for its `connectionId`. May throw: that is contained. */
  readonly dispatch: (event: LinkAuthEvent) => void;
  /** The same clocks the authenticator's events carry (`monoNow` is monotonic). */
  readonly clocks: () => { readonly monoNow: number; readonly wallNow: number };
  /**
   * Optional liveness check against the authenticator's latest state, e.g.
   * `(c, r) => isSignRequestOutstanding(latestState(c), r)`. When it returns false the result is
   * dropped as stale (the attempt timed out, restarted or failed meanwhile).
   */
  readonly isOutstanding?: (connectionId: string, requestId: string) => boolean;
  /** Sanitised diagnostics, one call per execute. Exceptions from it are contained. */
  readonly onOutcome?: (outcome: LinkSignOutcome) => void;
  readonly limits?: LinkSignEffectRunnerLimits;
}

export interface LinkSignEffectRunner {
  /**
   * Executes one authenticator effect for `connectionId`. Only `sign` effects do anything. Resolves
   * (never rejects) once the request has been delivered, failed, or dropped.
   */
  execute(
    connectionId: string,
    effect: LinkAuthEffect,
  ): Promise<LinkSignOutcome>;
  /** Executes every `sign` effect of a reduction, independently and concurrently. */
  executeAll(
    connectionId: string,
    effects: readonly LinkAuthEffect[],
  ): Promise<readonly LinkSignOutcome[]>;
  /**
   * The connection is gone: its pending results will be dropped. A native call already running is
   * NOT interrupted (a Keystore operation cannot be cancelled safely); only its result is dropped.
   */
  closeConnection(connectionId: string): void;
  /** Ends the runner (e.g. the ride ended): every pending result is dropped, new work is refused. */
  dispose(): void;
  /** Requests currently waiting for a native answer. */
  pendingCount(): number;
}

/** True while the authenticator is waiting for the signature of `requestId` on this connection. */
export function isSignRequestOutstanding(
  state: LinkAuthState,
  requestId: string,
): boolean {
  const attempt = state.attempt;
  if (state.phase !== 'active' || attempt === null) {
    return false;
  }
  return [attempt.localProof, attempt.localConfirm].some(
    slot => slot.state === 'signing' && slot.requestId === requestId,
  );
}

const ID_MAX_LENGTH = 128; // the authenticator's connection id bound
const PUBLIC_KEY_BYTES = 65;
const COMPLETED_MEMORY = 256;
const DEFAULT_MAX_PENDING = 16;
const DEFAULT_MAX_PER_CONNECTION = 2;

type EndedBy = 'closed' | 'superseded' | 'disposed';

interface Entry {
  readonly connectionId: string;
  readonly requestId: string;
  readonly stage: LinkSignStage;
  endedBy: EndedBy | null;
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= ID_MAX_LENGTH;

const keyOf = (connectionId: string, requestId: string): string =>
  `${connectionId.length}:${connectionId}:${requestId}`;

function boundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError('link sign runner limit out of range');
  }
  return value;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    // eslint-disable-next-line no-bitwise -- constant-time style comparison of key bytes
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** Reads (never rebuilds) a statement: it must be the signer's own PROOF/CONFIRM for `stage`. */
function statementMatches(
  input: string,
  stage: LinkSignStage,
  localNodeId: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const s = parsed as Record<string, unknown>;
  const keys = Object.keys(s).sort();
  const expected = ['domain', 'peer', 'signer', 'transcript', 'v'];
  if (
    keys.length !== expected.length ||
    keys.some((k, i) => k !== expected[i])
  ) {
    return false;
  }
  const domain =
    stage === 'proof' ? LINK_AUTH_PROOF_DOMAIN : LINK_AUTH_CONFIRM_DOMAIN;
  return (
    s.domain === domain &&
    s.v === LINK_AUTH_VERSION &&
    s.signer === localNodeId &&
    isCanonicalRideNodeId(s.peer) &&
    s.peer !== s.signer
  );
}

function readContext(
  getContext: () => LinkSignContext | null,
): LinkSignContext | null {
  let ctx: LinkSignContext | null;
  try {
    ctx = getContext();
  } catch {
    return null;
  }
  if (typeof ctx !== 'object' || ctx === null) {
    return null;
  }
  try {
    const { sessionId, nodeId, publicKey } = ctx;
    if (
      !isCanonicalRideSessionId(sessionId) ||
      !isCanonicalRideNodeId(nodeId) ||
      !(publicKey instanceof Uint8Array) ||
      publicKey.length !== PUBLIC_KEY_BYTES
    ) {
      return null;
    }
    return { sessionId, nodeId, publicKey: Uint8Array.from(publicKey) };
  } catch {
    return null;
  }
}

const sameContext = (a: LinkSignContext, b: LinkSignContext | null): boolean =>
  b !== null &&
  a.sessionId === b.sessionId &&
  a.nodeId === b.nodeId &&
  bytesEqual(a.publicKey, b.publicKey);

export function createLinkSignEffectRunner(
  deps: LinkSignEffectRunnerDeps,
): LinkSignEffectRunner {
  if (
    typeof deps !== 'object' ||
    deps === null ||
    typeof deps.getContext !== 'function' ||
    typeof deps.dispatch !== 'function' ||
    typeof deps.clocks !== 'function' ||
    typeof deps.signer !== 'object' ||
    deps.signer === null
  ) {
    throw new TypeError(
      'The link sign runner needs a signer, getContext, dispatch and clocks',
    );
  }
  const maxPending = boundedInt(
    deps.limits?.maxPending,
    DEFAULT_MAX_PENDING,
    1,
    64,
  );
  const maxPerConnection = boundedInt(
    deps.limits?.maxPendingPerConnection,
    DEFAULT_MAX_PER_CONNECTION,
    1,
    16,
  );

  const live = new Map<string, Entry>();
  const completed: string[] = [];
  const completedSet = new Set<string>();
  let disposed = false;

  const remember = (key: string): void => {
    if (completedSet.has(key)) {
      return;
    }
    completedSet.add(key);
    completed.push(key);
    while (completed.length > COMPLETED_MEMORY) {
      completedSet.delete(completed.shift() as string);
    }
  };

  const forgetCompleted = (connectionId: string): void => {
    const prefix = `${connectionId.length}:${connectionId}:`;
    let kept = 0;
    for (const key of completed) {
      if (key.startsWith(prefix)) {
        completedSet.delete(key);
      } else {
        completed[kept++] = key;
      }
    }
    completed.length = kept;
  };

  const report = (outcome: LinkSignOutcome): LinkSignOutcome => {
    try {
      deps.onOutcome?.(outcome);
    } catch {
      // diagnostics must never affect signing
    }
    return outcome;
  };

  const dropped = (
    stage: LinkSignStage | null,
    reason: LinkSignDropReason,
  ): LinkSignOutcome => report({ kind: 'dropped', stage, reason });

  const end = (entry: Entry, by: EndedBy): void => {
    if (entry.endedBy === null) {
      entry.endedBy = by;
    }
    const key = keyOf(entry.connectionId, entry.requestId);
    if (live.get(key) === entry) {
      live.delete(key);
    }
  };

  /** Why the entry may no longer deliver, or null if it is still the live request. */
  const deadReason = (entry: Entry): LinkSignDropReason | null => {
    if (entry.endedBy === 'disposed' || disposed) {
      return 'disposed';
    }
    if (entry.endedBy === 'closed') {
      return 'connection_closed';
    }
    if (entry.endedBy === 'superseded') {
      return 'superseded';
    }
    if (live.get(keyOf(entry.connectionId, entry.requestId)) !== entry) {
      return 'stale';
    }
    let outstanding = true;
    try {
      outstanding =
        deps.isOutstanding === undefined ||
        deps.isOutstanding(entry.connectionId, entry.requestId) === true;
    } catch {
      outstanding = false;
    }
    return outstanding ? null : 'stale';
  };

  const clocks = (): { monoNow: number; wallNow: number } | null => {
    try {
      const { monoNow, wallNow } = deps.clocks();
      return typeof monoNow === 'number' && typeof wallNow === 'number'
        ? { monoNow, wallNow }
        : null;
    } catch {
      return null;
    }
  };

  const deliver = (
    entry: Entry,
    build: (c: { monoNow: number; wallNow: number }) => LinkAuthEvent,
  ): boolean => {
    const c = clocks();
    if (c === null) {
      return false;
    }
    try {
      deps.dispatch(build(c));
      return true;
    } catch {
      return false; // a throwing consumer is contained; the message is never kept
    }
  };

  const fail = (
    entry: Entry,
    ctx: LinkSignContext | null,
    code: LinkSignFailureCode,
  ): LinkSignOutcome => {
    const reason = deadReason(entry);
    if (reason !== null) {
      end(entry, entry.endedBy ?? 'closed');
      return dropped(entry.stage, reason);
    }
    if (ctx !== null && !sameContext(ctx, readContext(deps.getContext))) {
      end(entry, 'closed');
      return dropped(entry.stage, 'context_changed');
    }
    end(entry, 'closed');
    remember(keyOf(entry.connectionId, entry.requestId));
    const sent = deliver(entry, c => ({
      kind: 'signature_failed',
      connectionId: entry.connectionId,
      requestId: entry.requestId,
      ...c,
    }));
    if (!sent) {
      return dropped(entry.stage, 'dispatch_failed');
    }
    return report({
      kind: 'failed',
      stage: entry.stage,
      code,
      permanent: isPermanentLinkSignFailure(code),
    });
  };

  const codeOf = (error: unknown): LinkSignFailureCode =>
    error instanceof LinkSignerError ? error.code : 'native_error';

  async function run(
    entry: Entry,
    effect: LinkSignEffect,
  ): Promise<LinkSignOutcome> {
    const ctx = readContext(deps.getContext);
    if (ctx === null) {
      return fail(entry, null, 'context_unavailable');
    }
    if (!statementMatches(effect.input, entry.stage, ctx.nodeId)) {
      return fail(entry, ctx, 'statement_mismatch');
    }

    // 1. The native identity of this ride session must be the local credential's identity.
    let identityCode: LinkSignFailureCode | null = null;
    try {
      const identity = await deps.signer.getIdentity(ctx.sessionId);
      if (identity === null) {
        identityCode = 'identity_not_found';
      } else if (
        identity.sessionId !== ctx.sessionId ||
        identity.nodeId !== ctx.nodeId ||
        !bytesEqual(identity.publicKey(), ctx.publicKey)
      ) {
        identityCode = 'identity_mismatch';
      }
    } catch (error) {
      identityCode = codeOf(error);
    }
    if (identityCode !== null) {
      return fail(entry, ctx, identityCode);
    }

    // 2. Nothing is signed for a request nobody is waiting for any more.
    const before = deadReason(entry);
    if (before !== null) {
      end(entry, entry.endedBy ?? 'closed');
      return dropped(entry.stage, before);
    }

    // 3. Exactly one signature of exactly the original text.
    let signature: Uint8Array;
    try {
      signature = await deps.signer.signLinkAuthStatement(
        ctx.sessionId,
        entry.stage,
        effect.input,
      );
    } catch (error) {
      return fail(entry, ctx, codeOf(error));
    }

    // 4. Deliver only to the connection and request that asked, and only while it is still live.
    const after = deadReason(entry);
    if (after !== null) {
      end(entry, entry.endedBy ?? 'closed');
      return dropped(entry.stage, after);
    }
    if (!sameContext(ctx, readContext(deps.getContext))) {
      end(entry, 'closed');
      return dropped(entry.stage, 'context_changed');
    }
    end(entry, 'closed');
    remember(keyOf(entry.connectionId, entry.requestId));
    const sent = deliver(entry, c => ({
      kind: 'signature_ready',
      connectionId: entry.connectionId,
      requestId: entry.requestId,
      signature: Uint8Array.from(signature),
      ...c,
    }));
    return sent
      ? report({ kind: 'delivered', stage: entry.stage })
      : dropped(entry.stage, 'dispatch_failed');
  }

  const pruneOrphans = (connectionId: string): void => {
    // An entry the authenticator no longer waits for is only occupying capacity: its result will be
    // dropped when (if) it arrives, so it must not block new requests.
    if (deps.isOutstanding === undefined) {
      return;
    }
    for (const entry of Array.from(live.values())) {
      if (entry.connectionId !== connectionId) {
        continue;
      }
      let outstanding = true;
      try {
        outstanding =
          deps.isOutstanding(entry.connectionId, entry.requestId) === true;
      } catch {
        outstanding = false;
      }
      if (!outstanding) {
        end(entry, 'superseded');
      }
    }
  };

  const countFor = (connectionId: string): number => {
    let n = 0;
    for (const entry of live.values()) {
      if (entry.connectionId === connectionId) {
        n++;
      }
    }
    return n;
  };

  async function execute(
    connectionId: string,
    effect: LinkAuthEffect,
  ): Promise<LinkSignOutcome> {
    try {
      if (disposed) {
        return dropped(null, 'disposed');
      }
      if (
        typeof effect !== 'object' ||
        effect === null ||
        effect.kind !== 'sign'
      ) {
        return dropped(null, 'not_a_sign_effect');
      }
      const { requestId, stage, input } = effect;
      if (!isId(connectionId) || !isId(requestId)) {
        return dropped(null, 'invalid_effect');
      }
      const key = keyOf(connectionId, requestId);
      if (live.has(key) || completedSet.has(key)) {
        return dropped(
          stage === 'proof' || stage === 'confirm' ? stage : null,
          'duplicate',
        );
      }
      if (
        (stage !== 'proof' && stage !== 'confirm') ||
        typeof input !== 'string'
      ) {
        // The request id is well formed, so the authenticator is told rather than left waiting.
        remember(key);
        const sent = deliver(
          { connectionId, requestId, stage: 'proof', endedBy: null },
          c => ({ kind: 'signature_failed', connectionId, requestId, ...c }),
        );
        return sent
          ? report({
              kind: 'failed',
              stage: null,
              code: 'invalid_effect',
              permanent: true,
            })
          : dropped(null, 'dispatch_failed');
      }

      // A newer request for the same stage of the same connection replaces the older one.
      for (const other of Array.from(live.values())) {
        if (other.connectionId === connectionId && other.stage === stage) {
          end(other, 'superseded');
        }
      }
      pruneOrphans(connectionId);
      const entry: Entry = { connectionId, requestId, stage, endedBy: null };
      if (
        live.size >= maxPending ||
        countFor(connectionId) >= maxPerConnection
      ) {
        remember(key);
        const sent = deliver(entry, c => ({
          kind: 'signature_failed',
          connectionId,
          requestId,
          ...c,
        }));
        return sent
          ? report({ kind: 'failed', stage, code: 'busy', permanent: false })
          : dropped(stage, 'dispatch_failed');
      }
      live.set(key, entry);
      try {
        return await run(entry, effect);
      } catch {
        // Defensive: run() contains its own failures, so this is unreachable in practice.
        end(entry, 'closed');
        return dropped(stage, 'dispatch_failed');
      }
    } catch {
      return dropped(null, 'dispatch_failed');
    }
  }

  return Object.freeze({
    execute,

    executeAll(
      connectionId: string,
      effects: readonly LinkAuthEffect[],
    ): Promise<readonly LinkSignOutcome[]> {
      const list = Array.isArray(effects) ? effects : [];
      return Promise.all(
        list
          .filter(
            effect =>
              typeof effect === 'object' &&
              effect !== null &&
              effect.kind === 'sign',
          )
          .map(effect => execute(connectionId, effect)),
      );
    },

    closeConnection(connectionId: string): void {
      // A fresh authenticator may reuse this connection id and so repeat its request ids: the closed
      // connection's completed history must not make the new one's first request a "duplicate".
      // Entries of this connection that are still in flight are ended as 'closed' below and never
      // remember anything afterwards, so a late result cannot re-poison the history.
      forgetCompleted(connectionId);
      for (const entry of Array.from(live.values())) {
        if (entry.connectionId === connectionId) {
          end(entry, 'closed');
        }
      }
    },

    dispose(): void {
      disposed = true;
      for (const entry of Array.from(live.values())) {
        end(entry, 'disposed');
      }
    },

    pendingCount(): number {
      return live.size;
    },
  });
}
