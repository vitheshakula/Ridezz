import {
  createPersistentOutbox,
  type PersistentOutbox,
  type PersistentOutboxStore,
} from '../src/connectivity/persistentOutbox';
import { encodeBase64Url } from '../src/connectivity/protocol/base64url';
import { createRideMessage } from '../src/connectivity/protocol/rideMessage';
import {
  RIDE_CREDENTIAL_MAX_LIFETIME_MS,
  RIDE_CREDENTIAL_NOT_BEFORE_TOLERANCE_MS,
  type RideCredential,
} from '../src/connectivity/protocol/rideCredential';
import {
  LinkSignerError,
  type LinkSigner,
} from '../src/connectivity/linkSigner';
import {
  createRideIdentityBindingGuard,
  outboxEntryViews,
  planIdentityProvisioning,
  planRideTermination,
  probeLinkIdentity,
  reconcileRideIdentity,
  type IdentityProbe,
  type OutboxEntryView,
  type Reconciliation,
} from '../src/connectivity/rideIdentityReconciliation';

const bytes = (n: number, seed: number) =>
  Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7 + 1) % 256);
const SESSION = encodeBase64Url(bytes(16, 1));
const SESSION_2 = encodeBase64Url(bytes(16, 2));
const NODE = encodeBase64Url(bytes(32, 3));
const NODE_2 = encodeBase64Url(bytes(32, 4));
const ACKER = encodeBase64Url(bytes(32, 9));
const PUB = bytes(65, 5);
const PUB_2 = bytes(65, 6);
const RIDE = '12345';
const NOW = 1_700_000_000_000;
const ISSUED = NOW - 1_000;
const EXPIRES = NOW + 3_600_000;
const SIG_MARKER = 'SECRET-SIGNATURE-MARKER';

const credential = (over: Partial<RideCredential> = {}): RideCredential => ({
  v: 1,
  kid: 'k1',
  rideId: RIDE,
  sessionId: SESSION,
  nodeId: NODE,
  pub: encodeBase64Url(PUB),
  issuedAt: ISSUED,
  expiresAt: EXPIRES,
  sig: SIG_MARKER,
  ...over,
});

const present = (
  over: Partial<Extract<IdentityProbe, { kind: 'present' }>> = {},
): IdentityProbe => ({
  kind: 'present',
  sessionId: SESSION,
  nodeId: NODE,
  publicKey: PUB,
  ...over,
});

const entry = (
  id: string,
  over: Partial<OutboxEntryView> = {},
): OutboxEntryView => ({
  messageId: id,
  rideId: RIDE,
  originId: NODE,
  expiresAt: NOW + 60_000,
  ...over,
});

const reconcile = (
  probe: IdentityProbe,
  outbox: OutboxEntryView[] = [],
  cred = credential(),
  now = NOW,
) => reconcileRideIdentity({ credential: cred, probe, outbox, now });

// A real PersistentOutbox over an in-memory store (the same "disk" can be reopened).
function memoryStore(): PersistentOutboxStore & { value: () => string | null } {
  let value: string | null = null;
  return {
    load: async () => value,
    save: async serialized => {
      value = serialized;
    },
    value: () => value,
  };
}
const realMessage = (
  id: string,
  originId = NODE,
  rideId = RIDE,
  ttlMs = 600_000,
) =>
  createRideMessage({
    id,
    rideId,
    originId,
    type: 'sos',
    priority: 'critical',
    payload: { secretPayload: 'PAYLOAD-MARKER' },
    ttlMs,
    maxHops: 4,
    now: NOW,
  });
async function openOutbox(
  store: PersistentOutboxStore,
): Promise<PersistentOutbox> {
  const outbox = createPersistentOutbox({ store, random: () => 0 });
  await outbox.initialize(NOW);
  return outbox;
}

describe('probeLinkIdentity', () => {
  const signerWith = (getIdentity: () => Promise<unknown>) => {
    const forbidden = jest.fn();
    const signer = {
      getIdentity: jest.fn(getIdentity),
      ensureIdentity: forbidden,
      releaseIdentity: forbidden,
      listIdentities: forbidden,
      signLinkAuthStatement: forbidden,
    };
    return { signer: signer as unknown as LinkSigner, forbidden };
  };

  it('maps a present identity and returns its own copy of the public key', async () => {
    const shared = Uint8Array.from(PUB); // a misbehaving source that hands out the SAME array
    const { signer, forbidden } = signerWith(async () => ({
      sessionId: SESSION,
      nodeId: NODE,
      publicKey: () => shared,
    }));
    const probe = await probeLinkIdentity(signer, SESSION);
    expect(probe).toMatchObject({
      kind: 'present',
      sessionId: SESSION,
      nodeId: NODE,
    });
    const key = (probe as Extract<IdentityProbe, { kind: 'present' }>)
      .publicKey;
    expect(key).not.toBe(shared);
    key.fill(0); // mutating the probe must not reach the source...
    expect(Array.from(shared)).toEqual(Array.from(PUB));
    shared.fill(7); // ...and the source changing later must not reach the probe
    expect(Array.from(key)).toEqual(new Array(65).fill(0));
    expect(forbidden).not.toHaveBeenCalled();
  });

  it.each([
    ['absent on null', async () => null, 'absent'],
    [
      'absent on identity_not_found',
      async () => {
        throw new LinkSignerError('identity_not_found');
      },
      'absent',
    ],
    [
      'broken on identity_lost',
      async () => {
        throw new LinkSignerError('identity_lost');
      },
      'broken',
    ],
    [
      'broken on identity_mismatch',
      async () => {
        throw new LinkSignerError('identity_mismatch');
      },
      'broken',
    ],
    [
      'broken on invalid_metadata',
      async () => {
        throw new LinkSignerError('invalid_metadata');
      },
      'broken',
    ],
    [
      'unavailable on keystore_unavailable',
      async () => {
        throw new LinkSignerError('keystore_unavailable');
      },
      'unavailable',
    ],
    [
      'unavailable on native_unavailable',
      async () => {
        throw new LinkSignerError('native_unavailable');
      },
      'unavailable',
    ],
    [
      'unavailable on a foreign error',
      async () => {
        throw new Error('secret detail');
      },
      'unavailable',
    ],
    [
      'unavailable when publicKey() throws',
      async () => ({
        sessionId: SESSION,
        nodeId: NODE,
        publicKey: () => {
          throw new Error('boom');
        },
      }),
      'unavailable',
    ],
    [
      'unavailable when publicKey() returns no bytes',
      async () => ({
        sessionId: SESSION,
        nodeId: NODE,
        publicKey: () => 'not bytes',
      }),
      'unavailable',
    ],
  ])('%s', async (_name, fn, kind) => {
    const { signer, forbidden } = signerWith(fn as () => Promise<unknown>);
    expect((await probeLinkIdentity(signer, SESSION)).kind).toBe(kind);
    expect(forbidden).not.toHaveBeenCalled(); // never creates, releases or lists
  });
});

describe('planIdentityProvisioning', () => {
  const plan = (
    intent: 'new_session' | 'resume',
    probe: IdentityProbe,
    sessionId = SESSION,
  ) => planIdentityProvisioning({ intent, sessionId, probe });

  it('creates only for an explicit new session whose identity is absent', () => {
    expect(plan('new_session', { kind: 'absent' })).toEqual({
      action: 'create',
    });
  });
  it('never recreates a lost identity on resume or restart', () => {
    expect(plan('resume', { kind: 'absent' })).toEqual({
      action: 'blocked',
      reason: 'identity_missing',
      recovery: 'explicit',
    });
  });
  it('uses an existing identity and never regenerates it, for both intents', () => {
    expect(plan('resume', present())).toEqual({ action: 'use_existing' });
    expect(plan('new_session', present())).toEqual({ action: 'use_existing' });
  });
  it('blocks a probe answering for another session', () => {
    expect(plan('resume', present({ sessionId: SESSION_2 }))).toMatchObject({
      action: 'blocked',
      reason: 'session_mismatch',
    });
  });
  it('blocks a broken identity (no creation, no replacement) for both intents', () => {
    for (const intent of ['new_session', 'resume'] as const) {
      expect(plan(intent, { kind: 'broken' })).toEqual({
        action: 'blocked',
        reason: 'identity_broken',
        recovery: 'explicit',
      });
    }
  });
  it('treats an unavailable Keystore as retryable, never as absent', () => {
    expect(plan('new_session', { kind: 'unavailable' })).toEqual({
      action: 'blocked',
      reason: 'identity_unavailable',
      recovery: 'retry',
    });
  });
  it('rejects malformed input', () => {
    expect(plan('new_session', { kind: 'absent' }, 'nope')).toMatchObject({
      reason: 'invalid_input',
    });
    expect(plan('other' as never, { kind: 'absent' })).toMatchObject({
      reason: 'invalid_input',
    });
    expect(plan('resume', { kind: 'weird' } as never)).toMatchObject({
      reason: 'invalid_input',
    });
  });
});

describe('reconcileRideIdentity', () => {
  it('binds a valid identity and session; owned entries are deliverable', () => {
    expect(reconcile(present(), [entry('m1'), entry('m2')])).toMatchObject({
      status: 'bound',
      reason: null,
      recovery: 'none',
      authenticatedRoutingEligible: true,
      localNodeId: NODE,
      deliverable: ['m1', 'm2'],
      retained: [],
      expired: [],
      otherRide: 0,
    });
  });

  it('blocks and retains everything when the identity is missing (no regeneration)', () => {
    expect(reconcile({ kind: 'absent' }, [entry('m1')])).toMatchObject({
      status: 'blocked',
      reason: 'identity_missing',
      recovery: 'explicit',
      authenticatedRoutingEligible: false,
      localNodeId: null,
      deliverable: [],
      retained: ['m1'],
    });
  });

  it.each([
    [
      'broken',
      { kind: 'broken' } as IdentityProbe,
      'identity_broken',
      'explicit',
    ],
    [
      'unavailable',
      { kind: 'unavailable' } as IdentityProbe,
      'identity_unavailable',
      'retry',
    ],
    [
      'session mismatch',
      present({ sessionId: SESSION_2 }),
      'session_mismatch',
      'explicit',
    ],
    [
      'node id mismatch',
      present({ nodeId: NODE_2 }),
      'node_mismatch',
      'explicit',
    ],
    [
      'public key mismatch',
      present({ publicKey: PUB_2 }),
      'key_mismatch',
      'explicit',
    ],
  ])(
    'blocks on %s without granting routing or delivering',
    (_n, probe, reason, recovery) => {
      const r = reconcile(probe, [entry('m1')]);
      expect(r).toMatchObject({
        status: 'blocked',
        reason,
        recovery,
        authenticatedRoutingEligible: false,
        localNodeId: null,
      });
      expect(r.deliverable).toEqual([]);
      expect(r.retained).toEqual(['m1']);
    },
  );

  it('a same-length but different public key is a mismatch (byte comparison)', () => {
    const almost = PUB.slice();
    almost[64] ^= 1; // eslint-disable-line no-bitwise
    expect(reconcile(present({ publicKey: almost })).reason).toBe(
      'key_mismatch',
    );
  });

  it('isolates entries of an older session or legacy random origin: retained, never delivered', () => {
    const r = reconcile(present(), [
      entry('mine'),
      entry('old-session', { originId: NODE_2 }),
      entry('legacy', { originId: 'random-pre-auth-id' }),
    ]);
    expect(r.deliverable).toEqual(['mine']);
    expect(r.retained).toEqual(['old-session', 'legacy']);
  });

  it("ignores other rides and separates expired entries (expiry is the outbox's job)", () => {
    const r = reconcile(present(), [
      entry('other', { rideId: '54321' }),
      entry('dead', { expiresAt: NOW }), // [createdAt, expiresAt): expired exactly at expiresAt
      entry('live', { expiresAt: NOW + 1 }),
    ]);
    expect(r).toMatchObject({
      otherRide: 1,
      expired: ['dead'],
      deliverable: ['live'],
    });
  });

  it('is deterministic, frozen and does not mutate its inputs', () => {
    const outbox = [entry('a'), entry('b', { originId: NODE_2 })];
    const before = JSON.stringify(outbox);
    const probe = present();
    expect(reconcile(probe, outbox)).toEqual(reconcile(probe, outbox));
    expect(JSON.stringify(outbox)).toBe(before);
    expect(Object.isFrozen(reconcile(probe, outbox))).toBe(true);
  });

  it('rejects a structurally invalid credential or clock without throwing, granting nothing', () => {
    for (const bad of [
      credential({ rideId: 'abc' }),
      credential({ sessionId: 'short' }),
      credential({ nodeId: 'short' }),
      credential({ pub: 'AAAA' }),
      credential({ issuedAt: Number.NaN }),
      credential({ expiresAt: ISSUED }), // not after issuedAt
      credential({ expiresAt: ISSUED + RIDE_CREDENTIAL_MAX_LIFETIME_MS + 1 }),
      null as unknown as RideCredential,
    ]) {
      expect(reconcile(present(), [entry('m1')], bad)).toMatchObject({
        status: 'blocked',
        reason: 'invalid_input',
        localNodeId: null,
        deliverable: [],
      });
    }
    expect(reconcile(present(), [], credential(), Number.NaN)).toMatchObject({
      reason: 'invalid_input',
    });
  });
});

describe("credential validity window (the credential verifier's [issuedAt - tolerance, expiresAt))", () => {
  const at = (now: number) =>
    reconcile(
      present(),
      [entry('m1', { expiresAt: now + 60_000 })],
      credential(),
      now,
    );
  const T = RIDE_CREDENTIAL_NOT_BEFORE_TOLERANCE_MS;

  it('is valid from issuedAt - tolerance up to, but excluding, expiresAt', () => {
    expect(at(ISSUED - T).status).toBe('bound');
    expect(at(ISSUED).status).toBe('bound');
    expect(at(EXPIRES - 1).status).toBe('bound');
  });
  it('rejects a credential not yet valid, one millisecond before the tolerance window', () => {
    const r = at(ISSUED - T - 1);
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'credential_not_yet_valid',
      recovery: 'retry',
      localNodeId: null,
      authenticatedRoutingEligible: false,
    });
    expect(r.deliverable).toEqual([]);
    expect(r.retained).toEqual(['m1']); // retained, not lost
  });
  it('rejects an expired credential exactly at expiresAt (half-open)', () => {
    const r = at(EXPIRES);
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'credential_expired',
      recovery: 'explicit',
      localNodeId: null,
    });
    expect(r.deliverable).toEqual([]);
  });
  it('rejects timestamps far outside the window', () => {
    expect(at(0).reason).toBe('credential_not_yet_valid');
    expect(at(EXPIRES + 10 * RIDE_CREDENTIAL_MAX_LIFETIME_MS).reason).toBe(
      'credential_expired',
    );
  });
  it('an expired credential never binds, even with a matching identity', () => {
    const guard = createRideIdentityBindingGuard();
    expect(guard.bind(at(EXPIRES + 1))).toBeNull();
  });
});

describe('planRideTermination: identity release is never authorized', () => {
  const probes: IdentityProbe[] = [
    present(),
    present({ nodeId: NODE_2 }),
    { kind: 'absent' },
    { kind: 'broken' },
    { kind: 'unavailable' },
  ];
  const outboxes: OutboxEntryView[][] = [
    [],
    [entry('mine')],
    [entry('theirs', { originId: NODE_2 })],
    [entry('dead', { expiresAt: NOW })],
    [entry('other', { rideId: '54321' })],
  ];

  it('no input combination yields a permitted release', () => {
    for (const probe of probes) {
      for (const outbox of outboxes) {
        for (const explicitReleaseRequested of [
          true,
          false,
          'yes' as never,
          undefined as never,
        ]) {
          const t = planRideTermination({
            explicitReleaseRequested,
            reconciliation: reconcile(probe, outbox),
          });
          expect(['not_requested', 'blocked']).toContain(t.release.release);
          expect(JSON.stringify(t.release)).not.toContain('permitted');
        }
      }
    }
  });

  it('a caller-supplied completeness claim is ignored', () => {
    const t = planRideTermination({
      explicitReleaseRequested: true,
      reconciliation: reconcile(present(), []),
      outboxComplete: true,
      verified: true,
      complete: true,
    } as never);
    expect(t.release).toEqual({
      release: 'blocked',
      reason: 'outbox_completeness_unverified',
    });
  });

  it('a hand-forged reconciliation cannot authorize release either', () => {
    const forged = {
      ...reconcile(present(), []),
      status: 'bound',
      deliverable: [],
      retained: [],
      expired: [],
    } as Reconciliation;
    expect(
      planRideTermination({
        explicitReleaseRequested: true,
        reconciliation: forged,
      }).release.release,
    ).toBe('blocked');
  });

  it('reports the specific blocking reasons', () => {
    const release = (probe: IdentityProbe, outbox: OutboxEntryView[]) =>
      planRideTermination({
        explicitReleaseRequested: true,
        reconciliation: reconcile(probe, outbox),
      }).release;
    expect(release(present(), [entry('mine')])).toEqual({
      release: 'blocked',
      reason: 'outbox_pending',
    });
    expect(release(present({ nodeId: NODE_2 }), [])).toEqual({
      release: 'blocked',
      reason: 'not_bound',
    });
    expect(release(present(), [])).toEqual({
      release: 'blocked',
      reason: 'outbox_completeness_unverified',
    });
  });

  it('retains every unexpired entry and does nothing when release is not requested', () => {
    const r = reconcile(present(), [
      entry('mine'),
      entry('theirs', { originId: NODE_2 }),
    ]);
    const t = planRideTermination({
      explicitReleaseRequested: false,
      reconciliation: r,
    });
    expect(t.retain).toEqual(['mine', 'theirs']);
    expect(t.release).toEqual({ release: 'not_requested' });
  });

  it('REAL outbox: a message in retry backoff is invisible to due() yet still blocks release', async () => {
    const outbox = await openOutbox(memoryStore());
    await outbox.enqueue(realMessage('owned-1'), undefined, NOW);
    await outbox.recordAttempt('owned-1', NOW); // failed attempt: now waiting out its backoff
    expect(outbox.size).toBe(1);

    const views = outboxEntryViews(outbox.due(NOW, RIDE));
    expect(views).toEqual([]); // the partial snapshot proves nothing
    const r = reconcile(present(), [...views]);
    expect(r.deliverable).toEqual([]); // looks empty...
    const t = planRideTermination({
      explicitReleaseRequested: true,
      reconciliation: r,
    });
    expect(t.release).toEqual({
      release: 'blocked',
      reason: 'outbox_completeness_unverified',
    }); // ...yet blocked
    expect(outbox.size).toBe(1); // nothing deleted or mutated
  });
});

describe('binding guard: scope comes from the verified reconciliation', () => {
  const bound = (
    over: Partial<RideCredential> = {},
    probe: IdentityProbe = present(),
  ) => reconcile(probe, [], credential(over));
  const ownResult = (ownOriginId: string, rideId = RIDE) => ({
    kind: 'own_message_result' as const,
    rideId,
    ownOriginId,
  });
  const rideEvent = (rideId = RIDE) => ({
    kind: 'ride_event' as const,
    rideId,
  });

  it("binds the credential's ride and session; events for that ride are admitted", () => {
    const guard = createRideIdentityBindingGuard();
    const token = guard.bind(bound());
    expect(token).not.toBeNull();
    expect(guard.admit(token, rideEvent())).toEqual({ admitted: true });
    expect(guard.admit(token, ownResult(NODE))).toEqual({ admitted: true });
  });

  it('refuses to bind a wrong-ride or wrong-session reconciliation (both are blocked)', () => {
    const guard = createRideIdentityBindingGuard();
    expect(guard.bind(bound({}, present({ sessionId: SESSION_2 })))).toBeNull(); // wrong session
    expect(guard.bind(bound({ rideId: 'abc' }))).toBeNull(); // wrong ride id (malformed)
    expect(guard.bind(bound({ sessionId: 'not-a-session' }))).toBeNull(); // malformed session
  });

  it("ignores any caller-supplied scope: the bound ride is the credential's", () => {
    const guard = createRideIdentityBindingGuard();
    const token = (
      guard.bind as unknown as (r: Reconciliation, extra: unknown) => unknown
    )(bound(), {
      rideId: '99999',
      sessionId: SESSION_2,
      nodeId: NODE_2,
    }) as ReturnType<typeof guard.bind>;
    expect(guard.admit(token, rideEvent('99999'))).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guard.admit(token, ownResult(NODE_2))).toEqual({
      admitted: false,
      reason: 'wrong_origin',
    });
    expect(guard.admit(token, rideEvent())).toEqual({ admitted: true });
  });

  it('only a reconciliation produced by reconcileRideIdentity can bind (copies and forgeries cannot)', () => {
    const guard = createRideIdentityBindingGuard();
    const genuine = bound();
    expect(guard.bind({ ...genuine })).toBeNull();
    expect(
      guard.bind({
        ...genuine,
        localNodeId: NODE,
        status: 'bound',
      } as Reconciliation),
    ).toBeNull();
    expect(guard.bind(null as never)).toBeNull();
    expect(guard.bind(genuine)).not.toBeNull();
  });

  it('a blocked reconciliation never binds and revokes the previous binding', () => {
    const guard = createRideIdentityBindingGuard();
    const token = guard.bind(bound());
    expect(guard.bind(reconcile({ kind: 'unavailable' }))).toBeNull();
    expect(guard.admit(token, rideEvent())).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });

  it('rebinding to another valid session invalidates old tokens and moves the scope', () => {
    const guard = createRideIdentityBindingGuard();
    const old = guard.bind(bound());
    const next = guard.bind(
      reconcile(
        present({ sessionId: SESSION_2, nodeId: NODE_2, publicKey: PUB_2 }),
        [],
        credential({
          sessionId: SESSION_2,
          nodeId: NODE_2,
          pub: encodeBase64Url(PUB_2),
          rideId: '54321',
        }),
      ),
    );
    expect(next).not.toBeNull();
    expect(guard.admit(old, rideEvent())).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
    expect(guard.admit(old, rideEvent('54321'))).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
    expect(guard.admit(next, rideEvent('54321'))).toEqual({ admitted: true });
    expect(guard.admit(next, rideEvent())).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guard.admit(next, ownResult(NODE, '54321'))).toEqual({
      admitted: false,
      reason: 'wrong_origin',
    }); // old node
  });

  it('re-binding the same identity (reconnect) also invalidates older tokens', () => {
    const guard = createRideIdentityBindingGuard();
    const old = guard.bind(bound());
    const again = guard.bind(bound());
    expect(guard.admit(old, rideEvent())).toMatchObject({
      reason: 'stale_binding',
    });
    expect(guard.admit(again, rideEvent())).toEqual({ admitted: true });
  });

  it('revoke drops all privileges; null and undefined tokens are never admitted', () => {
    const guard = createRideIdentityBindingGuard();
    const token = guard.bind(bound());
    expect(guard.admit(null, rideEvent())).toMatchObject({ admitted: false });
    expect(guard.admit(undefined, rideEvent())).toMatchObject({
      admitted: false,
    });
    guard.revoke();
    expect(guard.admit(token, rideEvent())).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });

  it('rejects cross-ride events and malformed events', () => {
    const guard = createRideIdentityBindingGuard();
    const token = guard.bind(bound());
    expect(guard.admit(token, rideEvent('54321'))).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guard.admit(token, ownResult(NODE, '54321'))).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guard.admit(token, null as never)).toEqual({
      admitted: false,
      reason: 'invalid_event',
    });
    expect(
      guard.admit(token, { kind: 'other', rideId: RIDE } as never),
    ).toEqual({ admitted: false, reason: 'invalid_event' });
    expect(guard.admit(token, { rideId: RIDE } as never)).toEqual({
      admitted: false,
      reason: 'invalid_event',
    });
  });

  describe('acknowledgement-shaped events', () => {
    // An ack message: `originId` is the node that SENT the ack; `payload.originalOriginId` is the
    // origin of the message being acknowledged. Only the latter may establish ownership.
    const ack = (originalOriginId: string | undefined, rideId = RIDE) => ({
      rideId,
      originId: ACKER,
      payload: { originalMessageId: 'm1', originalOriginId },
    });
    const toEvent = (a: ReturnType<typeof ack>) => ({
      kind: 'own_message_result' as const,
      rideId: a.rideId,
      ownOriginId: a.payload.originalOriginId as string,
    });

    it('admits an ack for a message this identity authored', () => {
      const guard = createRideIdentityBindingGuard();
      const token = guard.bind(bound());
      expect(guard.admit(token, toEvent(ack(NODE)))).toEqual({
        admitted: true,
      });
    });
    it('rejects an ack for a message another node authored, whoever sent it', () => {
      const guard = createRideIdentityBindingGuard();
      const token = guard.bind(bound());
      expect(guard.admit(token, toEvent(ack(NODE_2)))).toEqual({
        admitted: false,
        reason: 'wrong_origin',
      });
    });
    it("never accepts the acknowledger's own origin as proof of ownership", () => {
      const guard = createRideIdentityBindingGuard();
      const token = guard.bind(bound());
      const mistaken = {
        kind: 'own_message_result' as const,
        rideId: RIDE,
        ownOriginId: ack(NODE).originId,
      };
      expect(guard.admit(token, mistaken)).toEqual({
        admitted: false,
        reason: 'wrong_origin',
      });
    });
    it('does not let a missing ownership value bypass the check', () => {
      const guard = createRideIdentityBindingGuard();
      const token = guard.bind(bound());
      for (const missing of [undefined, null, '', 42]) {
        expect(
          guard.admit(token, {
            kind: 'own_message_result',
            rideId: RIDE,
            ownOriginId: missing as never,
          }),
        ).toEqual({
          admitted: false,
          reason: 'missing_ownership',
        });
      }
      expect(
        guard.admit(token, {
          kind: 'own_message_result',
          rideId: RIDE,
        } as never),
      ).toEqual({
        admitted: false,
        reason: 'missing_ownership',
      });
    });
    it('still rejects a stale token and a foreign ride for ack-shaped events', () => {
      const guard = createRideIdentityBindingGuard();
      const old = guard.bind(bound());
      const current = guard.bind(bound());
      expect(guard.admit(old, toEvent(ack(NODE)))).toMatchObject({
        reason: 'stale_binding',
      });
      expect(guard.admit(current, toEvent(ack(NODE, '54321')))).toMatchObject({
        reason: 'wrong_ride',
      });
    });
  });
});

describe('restart with persisted state (real outbox, fresh guard)', () => {
  it('rebuilds the same decisions from disk and carries no privilege across the restart', async () => {
    const store = memoryStore();
    const first = await openOutbox(store);
    await first.enqueue(realMessage('mine-1'), undefined, NOW);
    await first.enqueue(realMessage('old-session-1', NODE_2), undefined, NOW);
    await first.enqueue(
      realMessage('other-ride-1', NODE, '54321'),
      undefined,
      NOW,
    );
    const guard1 = createRideIdentityBindingGuard();
    const before = reconcile(present(), [...outboxEntryViews(first.due(NOW))]);
    const token1 = guard1.bind(before);
    expect(token1).not.toBeNull();

    // "App restart": new outbox over the same persisted bytes, a fresh guard, a fresh probe.
    const second = await openOutbox(store);
    const guard2 = createRideIdentityBindingGuard();
    const after = reconcile(present(), [...outboxEntryViews(second.due(NOW))]);
    expect(after).toEqual(before);
    expect(after).toMatchObject({
      deliverable: ['mine-1'],
      retained: ['old-session-1'],
      otherRide: 1,
    });

    // Nothing is bound until the new process binds again; the old token is worthless.
    expect(guard2.admit(token1, { kind: 'ride_event', rideId: RIDE })).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
    const token2 = guard2.bind(after);
    expect(guard2.admit(token1, { kind: 'ride_event', rideId: RIDE })).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
    expect(guard2.admit(token2, { kind: 'ride_event', rideId: RIDE })).toEqual({
      admitted: true,
    });
  });

  it('after a restart that finds the identity gone, everything stays retained and nothing is created', async () => {
    const store = memoryStore();
    const first = await openOutbox(store);
    await first.enqueue(realMessage('mine-1'), undefined, NOW);
    const second = await openOutbox(store);
    const r = reconcile({ kind: 'absent' }, [
      ...outboxEntryViews(second.due(NOW)),
    ]);
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'identity_missing',
      deliverable: [],
      retained: ['mine-1'],
    });
    expect(second.size).toBe(1);
  });
});

describe('diagnostic sanitization', () => {
  it('results and tokens never serialize identifiers, keys, signatures or payloads', async () => {
    const outbox = await openOutbox(memoryStore());
    await outbox.enqueue(realMessage('m1'), undefined, NOW);
    const guard = createRideIdentityBindingGuard();
    const r = reconcile(present(), [...outboxEntryViews(outbox.due(NOW))]);
    const token = guard.bind(r);
    const termination = planRideTermination({
      explicitReleaseRequested: true,
      reconciliation: r,
    });
    const texts = [
      JSON.stringify(r),
      JSON.stringify(token),
      JSON.stringify(termination),
      JSON.stringify(guard.admit(token, { kind: 'ride_event', rideId: RIDE })),
      JSON.stringify(
        guard.admit(token, {
          kind: 'own_message_result',
          rideId: RIDE,
          ownOriginId: NODE_2,
        }),
      ),
      JSON.stringify(
        planIdentityProvisioning({
          intent: 'new_session',
          sessionId: SESSION,
          probe: present(),
        }),
      ),
    ];
    for (const text of texts) {
      for (const secret of [
        SIG_MARKER,
        'PAYLOAD-MARKER',
        encodeBase64Url(PUB),
        SESSION,
        RIDE,
      ]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(Object.keys(r)).not.toContain('rideId');
    expect(Object.keys(r)).not.toContain('sessionId');
  });

  it('outboxEntryViews of real records keep only ids, ride, origin and expiry', async () => {
    const outbox = await openOutbox(memoryStore());
    await outbox.enqueue(realMessage('m1'), undefined, NOW);
    const [view] = outboxEntryViews(outbox.due(NOW));
    expect(Object.keys(view).sort()).toEqual([
      'expiresAt',
      'messageId',
      'originId',
      'rideId',
    ]);
    expect(JSON.stringify(view)).not.toContain('PAYLOAD-MARKER');
  });
});
