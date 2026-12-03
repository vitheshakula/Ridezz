/// <reference types="node" />
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from 'crypto';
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
  deriveRideNodeId,
  rideCredentialSigningInput,
  type RideCredential,
  type UnsignedRideCredential,
} from '../src/connectivity/protocol/rideCredential';
import {
  LinkSignerError,
  type LinkSigner,
} from '../src/connectivity/linkSigner';
import {
  createRideIdentityReconciler,
  outboxEntryViews,
  planIdentityProvisioning,
  planRideTermination,
  probeLinkIdentity,
  type IdentityProbe,
  type OutboxEntryView,
  type Reconciliation,
} from '../src/connectivity/rideIdentityReconciliation';

// =================================================================================================
// Real cryptographic fixtures: a backend (issuer) key, an attacker key, and device keys.
// =================================================================================================

interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: Uint8Array;
}
function newKeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(Buffer.from(jwk.x as string, 'base64url'), 1);
  point.set(Buffer.from(jwk.y as string, 'base64url'), 33);
  return { privateKey, publicKey: point };
}
const sha256 = (data: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(data).digest());
const publicKeyObject = (point: Uint8Array): KeyObject =>
  createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(point.subarray(1, 33)).toString('base64url'),
      y: Buffer.from(point.subarray(33, 65)).toString('base64url'),
    },
    format: 'jwk',
  });
const nodeVerifySignature = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean =>
  nodeVerify(
    'sha256',
    message,
    { key: publicKeyObject(publicKey), dsaEncoding: 'ieee-p1363' },
    signature,
  );
const signText = (text: string, key: KeyObject): Uint8Array =>
  new Uint8Array(
    nodeSign('sha256', Buffer.from(text, 'utf8'), {
      key,
      dsaEncoding: 'ieee-p1363',
    }),
  );

const server = newKeyPair(); // the trusted backend issuer
const attacker = newKeyPair(); // an untrusted issuer
const devA = newKeyPair(); // the local device (session 1)
const devB = newKeyPair(); // the local device (session 2)
const nodeIdOf = (k: KeyPair) => deriveRideNodeId(k.publicKey, sha256);
const NODE = nodeIdOf(devA);
const NODE_2 = nodeIdOf(devB);

const bytes = (n: number, seed: number) =>
  Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7 + 1) % 256);
const SESSION = encodeBase64Url(bytes(16, 1));
const SESSION_2 = encodeBase64Url(bytes(16, 2));
const ACKER = encodeBase64Url(bytes(32, 9));
const RIDE = '12345';
const RIDE_2 = '54321';
const KID = 'srv-1';
const NOW = 1_700_000_060_000;
const ISSUED = NOW - 1_000;
const EXPIRES = NOW + 3_600_000;
const TOL = RIDE_CREDENTIAL_NOT_BEFORE_TOLERANCE_MS;

/** A signed credential; malformed bodies get a junk signature (the verifier rejects them first). */
function issue(
  over: Partial<UnsignedRideCredential> = {},
  issuerKey: KeyObject = server.privateKey,
  device: KeyPair = devA,
): RideCredential {
  const body: UnsignedRideCredential = {
    v: 1,
    kid: KID,
    rideId: RIDE,
    sessionId: SESSION,
    nodeId: nodeIdOf(device),
    pub: encodeBase64Url(device.publicKey),
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    ...over,
  };
  let sig: string;
  try {
    sig = encodeBase64Url(
      signText(rideCredentialSigningInput(body), issuerKey),
    );
  } catch {
    sig = encodeBase64Url(new Uint8Array(64));
  }
  return { ...body, sig };
}

const clock = { now: NOW };
const trustedKeys = () =>
  new Map([
    [
      KID,
      {
        publicKey: server.publicKey,
        notBefore: NOW - 30 * 86_400_000,
        notAfter: Number.MAX_SAFE_INTEGER,
      },
    ],
  ]);

function makeReconciler(
  rideId = RIDE,
  sessionId = SESSION,
  now: () => number = () => clock.now,
) {
  return createRideIdentityReconciler({
    rideId,
    sessionId,
    keys: trustedKeys(),
    verifySignature: nodeVerifySignature,
    sha256,
    clock: now,
  });
}
// One reconciler (and so one clock and one scope registry) per test, shared by the default helpers.
let rec = makeReconciler();
const makeGuard = () => rec.createBindingGuard();

const present = (
  over: Partial<Extract<IdentityProbe, { kind: 'present' }>> = {},
): IdentityProbe => ({
  kind: 'present',
  sessionId: SESSION,
  nodeId: NODE,
  publicKey: devA.publicKey,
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

/** Reconciles for the default ride/session at `at` (default NOW). */
function reconcile(
  probe: IdentityProbe,
  outbox: OutboxEntryView[] = [],
  credential: unknown = issue(),
  at = NOW,
) {
  clock.now = at;
  return rec.reconcile({ credential, probe, outbox });
}

beforeEach(() => {
  clock.now = NOW;
  rec = makeReconciler();
});

// A real PersistentOutbox over an in-memory store (the same "disk" can be reopened).
function memoryStore(): PersistentOutboxStore {
  let value: string | null = null;
  return {
    load: async () => value,
    save: async serialized => {
      value = serialized;
    },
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

// =================================================================================================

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
    const shared = Uint8Array.from(devA.publicKey); // a misbehaving source that hands out the SAME array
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
    key.fill(0);
    expect(Array.from(shared)).toEqual(Array.from(devA.publicKey));
    shared.fill(7);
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
    expect(forbidden).not.toHaveBeenCalled();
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

describe('reconciler construction', () => {
  const base = () => ({
    rideId: RIDE,
    sessionId: SESSION,
    keys: trustedKeys(),
    verifySignature: nodeVerifySignature,
    sha256,
    clock: () => NOW,
  });
  it('accepts a valid trusted configuration', () => {
    expect(() => createRideIdentityReconciler(base())).not.toThrow();
  });
  it.each([
    ['a malformed ride', { rideId: 'abc' }],
    ['a malformed session', { sessionId: 'short' }],
    ['no keys', { keys: undefined }],
    ['no signature primitive', { verifySignature: undefined }],
    ['no clock', { clock: undefined }],
  ])('fails loudly for %s', (_n, over) => {
    expect(() =>
      createRideIdentityReconciler({ ...base(), ...over } as never),
    ).toThrow(TypeError);
    expect(() => createRideIdentityReconciler(null as never)).toThrow(
      TypeError,
    );
  });
  it('each guard comes from the reconciler and is independent', () => {
    const a = rec.createBindingGuard();
    const b = rec.createBindingGuard();
    const r = reconcile(present());
    const ta = a.bind(r);
    expect(ta).not.toBeNull();
    expect(b.admit(ta, { kind: 'ride_event', rideId: RIDE })).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });
});

describe('N2: the credential is verified inside the reconciler', () => {
  it('binds an authentic credential for the expected ride and session', () => {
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

  it('rejects a correctly formed, correctly signed credential for the WRONG RIDE', () => {
    const r = reconcile(present(), [entry('m1')], issue({ rideId: RIDE_2 }));
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'credential_wrong_ride',
      localNodeId: null,
      authenticatedRoutingEligible: false,
    });
    expect(r.deliverable).toEqual([]);
    expect(r.retained).toEqual(['m1']); // retained, never lost
  });

  it('rejects a correctly formed, correctly signed credential for the WRONG SESSION', () => {
    expect(
      reconcile(present(), [], issue({ sessionId: SESSION_2 })),
    ).toMatchObject({
      status: 'blocked',
      reason: 'credential_wrong_session',
      localNodeId: null,
    });
  });

  it('rejects an invalid signature', () => {
    const good = issue();
    const sig = Buffer.from(good.sig, 'base64url');
    sig[10] ^= 0xff; // eslint-disable-line no-bitwise
    const bad = { ...good, sig: sig.toString('base64url') };
    expect(reconcile(present(), [entry('m1')], bad)).toMatchObject({
      status: 'blocked',
      reason: 'credential_signature_invalid',
      localNodeId: null,
      deliverable: [],
    });
  });

  it('rejects a field altered after signing', () => {
    const good = issue();
    expect(
      reconcile(present(), [], { ...good, expiresAt: good.expiresAt + 1 }),
    ).toMatchObject({ reason: 'credential_signature_invalid' });
  });

  it('rejects an untrusted issuer (right kid, wrong key) and an unknown kid', () => {
    expect(
      reconcile(present(), [], issue({}, attacker.privateKey)),
    ).toMatchObject({
      status: 'blocked',
      reason: 'credential_signature_invalid',
    });
    expect(
      reconcile(present(), [], issue({ kid: 'rogue-1' }, attacker.privateKey)),
    ).toMatchObject({
      status: 'blocked',
      reason: 'credential_untrusted_issuer',
    });
  });

  it('a credential whose node id does not derive from its key is rejected', () => {
    expect(reconcile(present(), [], issue({ nodeId: NODE_2 }))).toMatchObject({
      status: 'blocked',
      reason: 'credential_invalid',
    });
  });

  it.each([
    ['a verified-looking wrapper', () => ({ ok: true, credential: issue() })],
    ['a verified flag', () => ({ ...issue(), verified: true })],
    [
      'a verified flag instead of a signature',
      () => ({ ...issue(), sig: undefined, verified: true }),
    ],
    ['a stripped signature', () => ({ ...issue(), sig: '' })],
    ['null', () => null],
    ['a string', () => 'credential'],
    ['malformed ids', () => issue({ rideId: 'abc' })],
    ['malformed session', () => issue({ sessionId: 'short' })],
  ])('rejects %s', (_n, make) => {
    const r = reconcile(present(), [entry('m1')], make());
    expect(r).toMatchObject({
      status: 'blocked',
      localNodeId: null,
      authenticatedRoutingEligible: false,
      deliverable: [],
    });
    expect(r.retained).toEqual(['m1']);
    expect(makeGuard().bind(r)).toBeNull();
  });

  it('a matching local Keystore identity without a valid credential gets no authorization', () => {
    const forged = issue({}, attacker.privateKey); // names exactly this device, session and ride
    const r = reconcile(present(), [entry('m1')], forged);
    expect(r.status).toBe('blocked');
    expect(r.authenticatedRoutingEligible).toBe(false);
    expect(makeGuard().bind(r)).toBeNull();
  });

  it('keeps every native identity check', () => {
    const almost = devA.publicKey.slice();
    almost[64] ^= 1; // eslint-disable-line no-bitwise
    for (const [probe, reason, recovery] of [
      [{ kind: 'absent' } as IdentityProbe, 'identity_missing', 'explicit'],
      [{ kind: 'broken' } as IdentityProbe, 'identity_broken', 'explicit'],
      [
        { kind: 'unavailable' } as IdentityProbe,
        'identity_unavailable',
        'retry',
      ],
      [present({ sessionId: SESSION_2 }), 'session_mismatch', 'explicit'],
      [present({ nodeId: NODE_2 }), 'node_mismatch', 'explicit'],
      [present({ publicKey: devB.publicKey }), 'key_mismatch', 'explicit'],
      [present({ publicKey: almost }), 'key_mismatch', 'explicit'],
    ] as const) {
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
    }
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
      entry('other', { rideId: RIDE_2 }),
      entry('dead', { expiresAt: NOW }),
      entry('live', { expiresAt: NOW + 1 }),
    ]);
    expect(r).toMatchObject({
      otherRide: 1,
      expired: ['dead'],
      deliverable: ['live'],
    });
  });

  it('classifies the outbox by the TRUSTED ride even when the credential is unusable', () => {
    const r = reconcile(
      present(),
      [entry('other', { rideId: RIDE_2 }), entry('mine')],
      null,
    );
    expect(r).toMatchObject({
      status: 'blocked',
      otherRide: 1,
      retained: ['mine'],
      deliverable: [],
    });
  });

  it('is deterministic, frozen and does not mutate its inputs', () => {
    const outbox = [entry('a'), entry('b', { originId: NODE_2 })];
    const before = JSON.stringify(outbox);
    const credential = issue();
    expect(reconcile(present(), outbox, credential)).toEqual(
      reconcile(present(), outbox, credential),
    );
    expect(JSON.stringify(outbox)).toBe(before);
    expect(Object.isFrozen(reconcile(present(), outbox))).toBe(true);
  });

  it('a getter-backed credential cannot change between verification and binding', () => {
    let reads = 0;
    const honest = issue();
    const sneaky = new Proxy(honest, {
      get(target, key) {
        if (key === 'nodeId') {
          reads += 1;
          return reads > 1 ? NODE_2 : target.nodeId;
        }
        return (target as never)[key];
      },
    });
    const r = reconcile(present(), [], sneaky);
    // Either rejected outright or bound to the single value that was verified; never to a mix.
    expect(r.localNodeId === null || r.localNodeId === NODE).toBe(true);
  });

  it('fails closed on an unusable clock', () => {
    for (const bad of [
      () => {
        throw new Error('clock');
      },
      () => Number.NaN,
      () => '1' as never,
      () => Infinity,
    ]) {
      const r = makeReconciler(RIDE, SESSION, bad).reconcile({
        credential: issue(),
        probe: present(),
        outbox: [entry('m1')],
      });
      expect(r).toMatchObject({
        status: 'blocked',
        reason: 'invalid_input',
        recovery: 'retry',
        localNodeId: null,
        deliverable: [],
        retained: ['m1'],
      });
    }
  });
});

describe("credential validity window (the credential verifier's [issuedAt - tolerance, expiresAt))", () => {
  const at = (now: number) =>
    reconcile(
      present(),
      [entry('m1', { expiresAt: now + 60_000 })],
      issue(),
      now,
    );

  it('is valid from issuedAt - tolerance up to, but excluding, expiresAt', () => {
    expect(at(ISSUED - TOL).status).toBe('bound');
    expect(at(ISSUED).status).toBe('bound');
    expect(at(EXPIRES - 1).status).toBe('bound');
  });
  it('rejects a credential not yet valid, one millisecond before the tolerance window', () => {
    const r = at(ISSUED - TOL - 1);
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'credential_not_yet_valid',
      recovery: 'retry',
      localNodeId: null,
      authenticatedRoutingEligible: false,
    });
    expect(r.deliverable).toEqual([]);
    expect(r.retained).toEqual(['m1']);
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
    expect(at(ISSUED - 10 * RIDE_CREDENTIAL_MAX_LIFETIME_MS).reason).toBe(
      'credential_not_yet_valid',
    );
    expect(at(EXPIRES + 10 * RIDE_CREDENTIAL_MAX_LIFETIME_MS).reason).toBe(
      'credential_expired',
    );
  });
  it('rejects structurally invalid lifetimes', () => {
    expect(reconcile(present(), [], issue({ expiresAt: ISSUED })).reason).toBe(
      'invalid_input',
    );
    expect(
      reconcile(
        present(),
        [],
        issue({ expiresAt: ISSUED + RIDE_CREDENTIAL_MAX_LIFETIME_MS + 1 }),
      ).reason,
    ).toBe('invalid_input');
    expect(
      reconcile(present(), [], issue({ issuedAt: Number.NaN })).reason,
    ).toBe('invalid_input');
  });
  it('an expired credential never binds, even with a matching identity', () => {
    expect(makeGuard().bind(at(EXPIRES + 1))).toBeNull();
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
    [entry('other', { rideId: RIDE_2 })],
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
    await outbox.recordAttempt('owned-1', NOW);
    expect(outbox.size).toBe(1);
    const views = outboxEntryViews(outbox.due(NOW, RIDE));
    expect(views).toEqual([]);
    const r = reconcile(present(), [...views]);
    expect(r.deliverable).toEqual([]);
    expect(
      planRideTermination({ explicitReleaseRequested: true, reconciliation: r })
        .release,
    ).toEqual({ release: 'blocked', reason: 'outbox_completeness_unverified' });
    expect(outbox.size).toBe(1);
  });
});

describe('binding guard: scope comes from the verified reconciliation', () => {
  const ownResult = (ownOriginId: string, rideId = RIDE) => ({
    kind: 'own_message_result' as const,
    rideId,
    ownOriginId,
  });
  const rideEvent = (rideId = RIDE) => ({
    kind: 'ride_event' as const,
    rideId,
  });
  const bound = (
    credential: unknown = issue(),
    probe: IdentityProbe = present(),
  ) => reconcile(probe, [], credential);

  it("binds the credential's ride and session; events for that ride are admitted", () => {
    const guard = makeGuard();
    const token = guard.bind(bound());
    expect(token).not.toBeNull();
    expect(guard.admit(token, rideEvent())).toEqual({ admitted: true });
    expect(guard.admit(token, ownResult(NODE))).toEqual({ admitted: true });
  });

  it('refuses to bind wrong-ride, wrong-session or malformed reconciliations', () => {
    const guard = makeGuard();
    expect(
      guard.bind(bound(issue(), present({ sessionId: SESSION_2 }))),
    ).toBeNull();
    expect(guard.bind(bound(issue({ rideId: RIDE_2 })))).toBeNull(); // well-formed but wrong ride
    expect(guard.bind(bound(issue({ sessionId: SESSION_2 })))).toBeNull(); // well-formed but wrong session
    expect(guard.bind(bound(issue({ rideId: 'abc' })))).toBeNull();
    expect(guard.bind(bound(issue({ sessionId: 'not-a-session' })))).toBeNull();
  });

  it('ignores any caller-supplied scope', () => {
    const guard = makeGuard();
    const token = (
      guard.bind as unknown as (r: Reconciliation, extra: unknown) => unknown
    )(bound(), {
      rideId: '99999',
      sessionId: SESSION_2,
      nodeId: NODE_2,
      expiresAt: Number.MAX_SAFE_INTEGER,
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

  it('only a reconciliation produced by a reconciler can bind (copies and forgeries cannot)', () => {
    const guard = makeGuard();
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
    const guard = makeGuard();
    const token = guard.bind(bound());
    expect(guard.bind(reconcile({ kind: 'unavailable' }))).toBeNull();
    expect(guard.admit(token, rideEvent())).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });

  it('a reconciliation from another reconciler (another session) cannot bind here, and revokes', () => {
    const guard = makeGuard();
    const old = guard.bind(bound());
    expect(old).not.toBeNull();
    const other = makeReconciler(RIDE_2, SESSION_2); // another ride session, its own scope registry
    const foreign = other.reconcile({
      credential: issue(
        { rideId: RIDE_2, sessionId: SESSION_2 },
        server.privateKey,
        devB,
      ),
      probe: present({
        sessionId: SESSION_2,
        nodeId: NODE_2,
        publicKey: devB.publicKey,
      }),
      outbox: [],
    });
    expect(foreign.status).toBe('bound'); // genuinely bound for ITS reconciler...
    expect(guard.bind(foreign)).toBeNull(); // ...but not bindable by this reconciler's guard
    expect(guard.admit(old, rideEvent())).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });

  it("another session's own guard is a separate world: tokens never cross", () => {
    const guardA = makeGuard();
    const tokenA = guardA.bind(bound());
    const other = makeReconciler(RIDE_2, SESSION_2);
    const guardB = other.createBindingGuard();
    const tokenB = guardB.bind(
      other.reconcile({
        credential: issue(
          { rideId: RIDE_2, sessionId: SESSION_2 },
          server.privateKey,
          devB,
        ),
        probe: present({
          sessionId: SESSION_2,
          nodeId: NODE_2,
          publicKey: devB.publicKey,
        }),
        outbox: [],
      }),
    );
    expect(tokenB).not.toBeNull();
    expect(guardB.admit(tokenA, rideEvent(RIDE_2))).toMatchObject({
      admitted: false,
    });
    expect(guardA.admit(tokenB, rideEvent())).toMatchObject({
      admitted: false,
    });
    expect(guardB.admit(tokenB, rideEvent(RIDE_2))).toEqual({ admitted: true });
    expect(guardB.admit(tokenB, rideEvent())).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guardB.admit(tokenB, ownResult(NODE, RIDE_2))).toEqual({
      admitted: false,
      reason: 'wrong_origin',
    });
  });

  it('re-binding the same identity (reconnect) also invalidates older tokens', () => {
    const guard = makeGuard();
    const old = guard.bind(bound());
    const again = guard.bind(bound());
    expect(guard.admit(old, rideEvent())).toMatchObject({
      reason: 'stale_binding',
    });
    expect(guard.admit(again, rideEvent())).toEqual({ admitted: true });
  });

  it('revoke drops all privileges; null and undefined tokens are never admitted', () => {
    const guard = makeGuard();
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
    const guard = makeGuard();
    const token = guard.bind(bound());
    expect(guard.admit(token, rideEvent(RIDE_2))).toEqual({
      admitted: false,
      reason: 'wrong_ride',
    });
    expect(guard.admit(token, ownResult(NODE, RIDE_2))).toEqual({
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
    // `originId` is the node that SENT the ack; `payload.originalOriginId` is the origin of the
    // acknowledged message. Only the latter may establish ownership.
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
      const guard = makeGuard();
      expect(guard.admit(guard.bind(bound()), toEvent(ack(NODE)))).toEqual({
        admitted: true,
      });
    });
    it('rejects an ack for a message another node authored, whoever sent it', () => {
      const guard = makeGuard();
      expect(guard.admit(guard.bind(bound()), toEvent(ack(NODE_2)))).toEqual({
        admitted: false,
        reason: 'wrong_origin',
      });
    });
    it("never accepts the acknowledger's own origin as proof of ownership", () => {
      const guard = makeGuard();
      const token = guard.bind(bound());
      expect(
        guard.admit(token, {
          kind: 'own_message_result',
          rideId: RIDE,
          ownOriginId: ack(NODE).originId,
        }),
      ).toEqual({ admitted: false, reason: 'wrong_origin' });
    });
    it('does not let a missing ownership value bypass the check', () => {
      const guard = makeGuard();
      const token = guard.bind(bound());
      for (const missing of [undefined, null, '', 42]) {
        expect(
          guard.admit(token, {
            kind: 'own_message_result',
            rideId: RIDE,
            ownOriginId: missing as never,
          }),
        ).toEqual({ admitted: false, reason: 'missing_ownership' });
      }
      expect(
        guard.admit(token, {
          kind: 'own_message_result',
          rideId: RIDE,
        } as never),
      ).toEqual({ admitted: false, reason: 'missing_ownership' });
    });
    it('still rejects a stale token and a foreign ride for ack-shaped events', () => {
      const guard = makeGuard();
      const old = guard.bind(bound());
      const current = guard.bind(bound());
      expect(guard.admit(old, toEvent(ack(NODE)))).toMatchObject({
        reason: 'stale_binding',
      });
      expect(guard.admit(current, toEvent(ack(NODE, RIDE_2)))).toMatchObject({
        reason: 'wrong_ride',
      });
    });
  });
});

describe('N1: a binding never outlives its credential', () => {
  const ride = { kind: 'ride_event' as const, rideId: RIDE };
  const bindAt = (guard = makeGuard(), at = NOW, credential = issue()) => {
    const token = guard.bind(reconcile(present(), [], credential, at));
    return { guard, token };
  };

  it('admits before expiry, including the last millisecond', () => {
    const { guard, token } = bindAt();
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
    clock.now = EXPIRES - 1;
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
  });

  it('rejects at the expiry boundary (half-open) and after', () => {
    const { guard, token } = bindAt();
    clock.now = EXPIRES;
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
    clock.now = EXPIRES + 1_000_000;
    expect(guard.admit(token, ride)).not.toEqual({ admitted: true });
  });

  it('a binding established shortly before expiry lives only until expiry', () => {
    clock.now = EXPIRES - 5;
    const guard = makeGuard();
    const token = guard.bind(reconcile(present(), [], issue(), EXPIRES - 5));
    expect(token).not.toBeNull();
    clock.now = EXPIRES - 1;
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
    clock.now = EXPIRES;
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
  });

  it('a reconciliation that expired before bind() cannot bind', () => {
    const guard = makeGuard();
    const r = reconcile(present(), [], issue(), EXPIRES - 1);
    expect(r.status).toBe('bound');
    clock.now = EXPIRES;
    expect(guard.bind(r)).toBeNull();
  });

  it('winding the clock back cannot restore an expired binding or token', () => {
    const { guard, token } = bindAt();
    clock.now = EXPIRES + 10;
    expect(guard.admit(token, ride)).toMatchObject({ admitted: false });
    clock.now = NOW; // time "changes" back
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
    expect(guard.admit(null, ride)).toMatchObject({ admitted: false });
  });

  it('a stale token stays refused after expiry and after a fresh rebind', () => {
    const { guard, token: old } = bindAt();
    clock.now = EXPIRES + 10;
    expect(guard.admit(old, ride)).toMatchObject({ admitted: false });
    const fresh = issue({ issuedAt: EXPIRES, expiresAt: EXPIRES + 3_600_000 });
    const next = guard.bind(reconcile(present(), [], fresh, EXPIRES + 10));
    expect(next).not.toBeNull();
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
    expect(guard.admit(next, ride)).toEqual({ admitted: true });
  });

  it('rebinding to a longer-lived credential extends only the NEW token', () => {
    const { guard, token: old } = bindAt();
    const longer = issue({ expiresAt: EXPIRES + 1_000_000 });
    const next = guard.bind(reconcile(present(), [], longer));
    clock.now = EXPIRES + 1;
    expect(guard.admit(old, ride)).toMatchObject({ admitted: false });
    expect(guard.admit(next, ride)).toEqual({ admitted: true });
  });

  it('fails closed for a throwing, non-finite or non-numeric clock (admit and bind)', () => {
    for (const bad of [
      () => {
        throw new Error('boom');
      },
      () => Number.NaN,
      () => Infinity,
      () => '1' as never,
      () => undefined as never,
    ]) {
      let broken = false;
      rec = makeReconciler(RIDE, SESSION, () => {
        if (broken) {
          return (bad as () => number)();
        }
        return clock.now;
      });
      const guard = makeGuard();
      const valid = reconcile(present()); // a genuinely bound reconciliation
      const token = guard.bind(valid);
      expect(token).not.toBeNull();
      broken = true;
      expect(guard.admit(token, ride)).toEqual({
        admitted: false,
        reason: 'clock_unavailable',
      });
      expect(guard.bind(valid)).toBeNull(); // an unusable clock cannot establish a binding
      broken = false;
      expect(guard.admit(token, ride)).toEqual({
        admitted: false,
        reason: 'not_bound',
      }); // the failed bind revoked
    }
  });

  it('a clock failure on admit does not itself restore or destroy a valid binding', () => {
    let broken = false;
    rec = makeReconciler(RIDE, SESSION, () => {
      if (broken) {
        throw new Error('boom');
      }
      return clock.now;
    });
    const guard = makeGuard();
    const token = guard.bind(reconcile(present()));
    broken = true;
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'clock_unavailable',
    });
    broken = false;
    expect(guard.admit(token, ride)).toEqual({ admitted: true }); // a transient clock fault is not an expiry
  });

  it('a late result from an expired binding is refused even for the right ride and origin', () => {
    const { guard, token } = bindAt();
    const lateAck = {
      kind: 'own_message_result' as const,
      rideId: RIDE,
      ownOriginId: NODE,
    };
    expect(guard.admit(token, lateAck)).toEqual({ admitted: true });
    clock.now = EXPIRES;
    expect(guard.admit(token, lateAck)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
  });
});

describe('restart with persisted state (real outbox, fresh reconciler and guard)', () => {
  it('rebuilds the same decisions from disk and carries no privilege across the restart', async () => {
    const store = memoryStore();
    const first = await openOutbox(store);
    await first.enqueue(realMessage('mine-1'), undefined, NOW);
    await first.enqueue(realMessage('old-session-1', NODE_2), undefined, NOW);
    await first.enqueue(
      realMessage('other-ride-1', NODE, RIDE_2),
      undefined,
      NOW,
    );
    const rec1 = makeReconciler();
    const guard1 = rec1.createBindingGuard();
    const credential = issue();
    const before = rec1.reconcile({
      credential,
      probe: present(),
      outbox: [...outboxEntryViews(first.due(NOW))],
    });
    const token1 = guard1.bind(before);
    expect(token1).not.toBeNull();

    const second = await openOutbox(store); // "app restart"
    const rec2 = makeReconciler();
    const guard2 = rec2.createBindingGuard();
    const after = rec2.reconcile({
      credential,
      probe: present(),
      outbox: [...outboxEntryViews(second.due(NOW))],
    });
    expect(after).toEqual(before);
    expect(after).toMatchObject({
      deliverable: ['mine-1'],
      retained: ['old-session-1'],
      otherRide: 1,
    });

    const ride = { kind: 'ride_event' as const, rideId: RIDE };
    expect(guard2.admit(token1, ride)).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
    const token2 = guard2.bind(after);
    expect(guard2.admit(token1, ride)).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
    expect(guard2.admit(token2, ride)).toEqual({ admitted: true });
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
    const credential = issue();
    const guard = makeGuard();
    const r = reconcile(
      present(),
      [...outboxEntryViews(outbox.due(NOW))],
      credential,
    );
    const token = guard.bind(r);
    clock.now = EXPIRES;
    const texts = [
      JSON.stringify(r),
      JSON.stringify(token),
      JSON.stringify(
        planRideTermination({
          explicitReleaseRequested: true,
          reconciliation: r,
        }),
      ),
      JSON.stringify(guard.admit(token, { kind: 'ride_event', rideId: RIDE })),
      JSON.stringify(reconcile(present(), [], issue({}, attacker.privateKey))),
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
        credential.sig,
        'PAYLOAD-MARKER',
        credential.pub,
        SESSION,
        RIDE,
        String(EXPIRES),
      ]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(Object.keys(r)).toEqual(
      expect.not.arrayContaining(['rideId', 'sessionId', 'expiresAt']),
    );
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

// =================================================================================================
// Task 2.5.7B.1.1
// =================================================================================================

describe('D1: reconcile never throws and fails closed on malformed runtime input', () => {
  const good = () => ({
    credential: issue(),
    probe: present(),
    outbox: [entry('m1')],
  });
  const expectBlockedInvalid = (r: Reconciliation) => {
    expect(r).toMatchObject({
      status: 'blocked',
      reason: 'invalid_input',
      authenticatedRoutingEligible: false,
      localNodeId: null,
      deliverable: [],
    });
    expect(rec.createBindingGuard().bind(r)).toBeNull();
  };

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'input'],
    ['a number', 42],
    ['an empty object', {}],
  ])('contains a malformed input object: %s', (_n, input) => {
    expect(() => rec.reconcile(input as never)).not.toThrow();
    expectBlockedInvalid(rec.reconcile(input as never));
  });

  it.each([
    ['a null probe', null],
    ['an undefined probe', undefined],
    ['a string probe', 'present'],
    ['an unknown kind', { kind: 'weird' }],
    [
      'a present probe with no public key',
      { kind: 'present', sessionId: SESSION, nodeId: NODE },
    ],
    [
      'a present probe with a string key',
      { kind: 'present', sessionId: SESSION, nodeId: NODE, publicKey: 'AAAA' },
    ],
    [
      'a present probe with a plain array key',
      {
        kind: 'present',
        sessionId: SESSION,
        nodeId: NODE,
        publicKey: Array.from(devA.publicKey),
      },
    ],
    [
      'a present probe with a null key',
      { kind: 'present', sessionId: SESSION, nodeId: NODE, publicKey: null },
    ],
    [
      'a present probe with a numeric session',
      {
        kind: 'present',
        sessionId: 7,
        nodeId: NODE,
        publicKey: devA.publicKey,
      },
    ],
    [
      'a present probe with no node id',
      { kind: 'present', sessionId: SESSION, publicKey: devA.publicKey },
    ],
  ])('contains %s', (_n, probe) => {
    const input = { ...good(), probe };
    expect(() => rec.reconcile(input as never)).not.toThrow();
    const r = rec.reconcile(input as never);
    expectBlockedInvalid(r);
    expect(r.retained).toEqual(['m1']); // the outbox entry is still kept
  });

  it('keeps malformed input distinct from a legitimately unavailable identity', () => {
    const unavailable = rec.reconcile({
      ...good(),
      probe: { kind: 'unavailable' },
    });
    expect(unavailable).toMatchObject({
      reason: 'identity_unavailable',
      recovery: 'retry',
    });
    const malformed = rec.reconcile({ ...good(), probe: null as never });
    expect(malformed).toMatchObject({
      reason: 'invalid_input',
      recovery: 'explicit',
    });
  });

  it.each([
    ['an outbox that is not an array', 'nope'],
    ['an outbox with a null entry', [entry('ok'), null]],
    [
      'an entry with no id',
      [entry('ok'), { rideId: RIDE, originId: NODE, expiresAt: NOW + 1 }],
    ],
    [
      'an entry with a NaN expiry',
      [entry('ok'), { ...entry('bad'), expiresAt: Number.NaN }],
    ],
    [
      'an entry with a numeric origin',
      [entry('ok'), { ...entry('bad'), originId: 7 }],
    ],
  ])('blocks on %s, never delivering', (_n, outbox) => {
    const r = rec.reconcile({ ...good(), outbox: outbox as never });
    expectBlockedInvalid(r);
    expect(r.retained.includes('bad')).toBe(false);
  });

  it('contains hostile getters and proxies without leaking their messages', () => {
    const boom = () => {
      throw new Error('SECRET-GETTER-MESSAGE');
    };
    const hostile: unknown[] = [
      {
        get credential() {
          return boom();
        },
        probe: present(),
        outbox: [],
      },
      {
        credential: issue(),
        get probe() {
          return boom();
        },
        outbox: [],
      },
      {
        credential: issue(),
        probe: present(),
        get outbox() {
          return boom();
        },
      },
      {
        credential: issue(),
        probe: {
          kind: 'present',
          sessionId: SESSION,
          nodeId: NODE,
          get publicKey() {
            return boom();
          },
        },
        outbox: [],
      },
      {
        credential: issue(),
        probe: present(),
        outbox: [
          {
            get messageId() {
              return boom();
            },
            rideId: RIDE,
            originId: NODE,
            expiresAt: NOW,
          },
        ],
      },
      new Proxy({}, { get: boom }),
      new Proxy(good(), { ownKeys: boom, get: boom }),
    ];
    for (const input of hostile) {
      let r: Reconciliation | undefined;
      expect(() => {
        r = rec.reconcile(input as never);
      }).not.toThrow();
      expectBlockedInvalid(r as Reconciliation);
      expect(JSON.stringify(r)).not.toContain('SECRET-GETTER-MESSAGE');
    }
  });

  it('a hostile credential value cannot make the verifier path throw either', () => {
    const boom = () => {
      throw new Error('SECRET-CREDENTIAL-MESSAGE');
    };
    for (const credential of [
      new Proxy({}, { get: boom }),
      {
        get kid() {
          return boom();
        },
      },
    ]) {
      const r = rec.reconcile({ ...good(), credential } as never);
      expect(r.status).toBe('blocked');
      expect(r.localNodeId).toBeNull();
      expect(JSON.stringify(r)).not.toContain('SECRET-CREDENTIAL-MESSAGE');
    }
  });

  it('a mutated probe key after the call cannot change the decision (it is copied)', () => {
    const key = Uint8Array.from(devA.publicKey);
    const probe = present({ publicKey: key });
    const r = rec.reconcile({ credential: issue(), probe, outbox: [] });
    key.fill(0);
    expect(r.status).toBe('bound'); // decided on the bytes seen at the call
  });

  it('well-formed input still binds (no regression)', () => {
    expect(rec.reconcile(good())).toMatchObject({
      status: 'bound',
      deliverable: ['m1'],
    });
  });
});

describe('D2: the clock high-water mark is per binding', () => {
  const ride = { kind: 'ride_event' as const, rideId: RIDE };

  it('an old binding expires after a large clock jump, and stays dead', () => {
    const guard = makeGuard();
    const old = guard.bind(reconcile(present()));
    clock.now = 1e15;
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
    clock.now = NOW;
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
  });

  it('a corrected clock supports a new valid binding; the old token stays invalid', () => {
    const guard = makeGuard();
    const old = guard.bind(reconcile(present()));
    clock.now = 1e15; // one bogus reading expires the old binding
    expect(guard.admit(old, ride)).toMatchObject({ admitted: false });
    clock.now = NOW + 10; // the clock is corrected
    const fresh = reconcile(present(), [], issue(), NOW + 10);
    expect(fresh.status).toBe('bound');
    const next = guard.bind(fresh); // not blocked by the poisoned reading
    expect(next).not.toBeNull();
    expect(guard.admit(next, ride)).toEqual({ admitted: true });
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
  });

  it('a rollback within the new binding cannot restore expired authorization', () => {
    const guard = makeGuard();
    const token = guard.bind(reconcile(present()));
    clock.now = EXPIRES + 5;
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
    for (const rolledBack of [EXPIRES - 1, NOW, 0]) {
      clock.now = rolledBack;
      expect(guard.admit(token, ride)).toEqual({
        admitted: false,
        reason: 'not_bound',
      });
    }
  });

  it('within a live binding the mark only moves forward (a backward reading is ignored)', () => {
    const guard = makeGuard();
    const token = guard.bind(reconcile(present()));
    clock.now = EXPIRES - 1;
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
    clock.now = NOW - 1_000_000; // the clock goes backwards
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
    clock.now = EXPIRES; // and forward again to the boundary
    expect(guard.admit(token, ride)).toEqual({
      admitted: false,
      reason: 'credential_expired',
    });
  });

  it('a failed bind does not poison or reset anything, and restores no authorization', () => {
    const guard = makeGuard();
    const old = guard.bind(reconcile(present()));
    const valid = reconcile(present()); // bound at NOW
    clock.now = 1e15;
    expect(guard.bind(valid)).toBeNull(); // fails: expired at this reading
    expect(guard.bind(reconcile({ kind: 'absent' }))).toBeNull(); // fails: blocked
    clock.now = NOW; // clock corrected: a clean slate, but the old token is not revived
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'not_bound',
    });
    const next = guard.bind(reconcile(present(), [], issue(), NOW));
    expect(next).not.toBeNull(); // the failed binds left no poisoned mark
    expect(guard.admit(next, ride)).toEqual({ admitted: true });
    expect(guard.admit(old, ride)).toEqual({
      admitted: false,
      reason: 'stale_binding',
    });
  });

  it('revoke and rebind still invalidate older tokens', () => {
    const guard = makeGuard();
    const a = guard.bind(reconcile(present()));
    guard.revoke();
    expect(guard.admit(a, ride)).toMatchObject({ reason: 'not_bound' });
    const b = guard.bind(reconcile(present()));
    const c = guard.bind(reconcile(present()));
    expect(guard.admit(b, ride)).toMatchObject({ reason: 'stale_binding' });
    expect(guard.admit(c, ride)).toEqual({ admitted: true });
  });

  it('a clock that fails at bind establishes nothing', () => {
    let broken = false;
    rec = makeReconciler(RIDE, SESSION, () => {
      if (broken) {
        throw new Error('clock');
      }
      return clock.now;
    });
    const guard = makeGuard();
    const valid = reconcile(present());
    broken = true;
    expect(guard.bind(valid)).toBeNull();
    broken = false;
    expect(guard.bind(valid)).not.toBeNull(); // a transient fault is not permanent poison
  });
});

describe('D3: the reconciler and its guard own one shared clock', () => {
  const ride = { kind: 'ride_event' as const, rideId: RIDE };

  it('the guard is reachable only through its reconciler (no free-standing guard factory)', () => {
    const mod =
      require('../src/connectivity/rideIdentityReconciliation') as Record<
        string,
        unknown
      >;
    expect(mod.createRideIdentityBindingGuard).toBeUndefined();
    expect(typeof mod.createRideIdentityReconciler).toBe('function');
  });

  it('both read the same injected clock function', () => {
    const calls: string[] = [];
    let phase = 'reconcile';
    rec = makeReconciler(RIDE, SESSION, () => {
      calls.push(phase);
      return clock.now;
    });
    const guard = makeGuard();
    const r = reconcile(present());
    phase = 'bind';
    const token = guard.bind(r);
    phase = 'admit';
    guard.admit(token, ride);
    expect(calls).toEqual(['reconcile', 'bind', 'admit']);
  });

  it('they agree on the expiry boundary at every point', () => {
    for (const [at, bound, admitted] of [
      [EXPIRES - 2, true, true],
      [EXPIRES - 1, true, true],
      [EXPIRES, false, false],
      [EXPIRES + 1, false, false],
    ] as const) {
      rec = makeReconciler();
      const guard = makeGuard();
      const token = guard.bind(reconcile(present(), [], issue(), NOW));
      clock.now = at;
      expect(reconcile(present(), [], issue(), at).status === 'bound').toBe(
        bound,
      );
      expect(guard.admit(token, ride).admitted).toBe(admitted);
    }
  });

  it('a clock change is seen by reconciler and guard together', () => {
    const guard = makeGuard();
    const token = guard.bind(reconcile(present()));
    clock.now = EXPIRES - 1;
    expect(guard.admit(token, ride)).toEqual({ admitted: true });
    expect(reconcile(present(), [], issue(), EXPIRES - 1).status).toBe('bound');
    clock.now = EXPIRES;
    expect(guard.admit(token, ride)).toMatchObject({ admitted: false });
    expect(reconcile(present(), [], issue(), EXPIRES).reason).toBe(
      'credential_expired',
    );
  });

  it('a guard refuses a reconciliation from another reconciler, even with identical configuration', () => {
    const twin = makeReconciler(); // same ride, session, keys and clock, but its own scope registry
    const r = twin.reconcile({
      credential: issue(),
      probe: present(),
      outbox: [],
    });
    expect(r.status).toBe('bound');
    expect(rec.createBindingGuard().bind(r)).toBeNull();
    expect(twin.createBindingGuard().bind(r)).not.toBeNull();
  });

  it('a guard does not accept a clock of its own', () => {
    const guard = (
      rec.createBindingGuard as unknown as (
        extra: unknown,
      ) => ReturnType<typeof rec.createBindingGuard>
    )({ clock: () => 0 });
    const token = guard.bind(reconcile(present()));
    clock.now = EXPIRES + 1; // the reconciler's clock decides, not the extra argument
    expect(guard.admit(token, ride)).toMatchObject({ admitted: false });
  });
});
