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
  createLinkAuthenticator,
  linkAuthStatus,
  type LinkAuthEffect,
  type LinkAuthEvent,
  type LinkAuthState,
} from '../src/connectivity/linkAuthenticator';
import {
  LinkSignerError,
  NATIVE_LINK_SIGNER_ERROR_CODES,
  type LinkSigner,
  type LinkSignerIdentity,
} from '../src/connectivity/linkSigner';
import {
  createLinkSignEffectRunner,
  isPermanentLinkSignFailure,
  isSignRequestOutstanding,
  type LinkSignContext,
  type LinkSignEffect,
  type LinkSignEffectRunnerDeps,
  type LinkSignOutcome,
} from '../src/connectivity/linkSignEffects';
import { encodeBase64Url } from '../src/connectivity/protocol/base64url';
import {
  buildLinkAuthConfirm,
  buildLinkAuthHello,
  buildLinkAuthProof,
  linkAuthSigningInput,
  linkAuthTranscript,
  type LocalChannelBinding,
} from '../src/connectivity/protocol/linkAuth';
import {
  createRideCredentialVerifier,
  deriveRideNodeId,
  rideCredentialSigningInput,
  type RideCredential,
  type UnsignedRideCredential,
} from '../src/connectivity/protocol/rideCredential';

// =================================================================================================
// Fixtures: real P-256 keys, real credentials, a controllable fake of the native signer
// =================================================================================================

const RIDE = '54321';
const SESSION = 'AAECAwQFBgcICQoLDA0ODw';
const OTHER_SESSION = '__79_Pv6-fj39vX08_Lx8A';
const KID = 'srv-2026-11a';
const T0 = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const MONO0 = 1_000;
const WALL0 = T0 + 60_000;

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

function publicKeyObject(point: Uint8Array): KeyObject {
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(point.subarray(1, 33)).toString('base64url'),
      y: Buffer.from(point.subarray(33, 65)).toString('base64url'),
    },
    format: 'jwk',
  });
}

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

const server = newKeyPair();
const devA = newKeyPair(); // the local device
const devB = newKeyPair(); // the remote device
const devC = newKeyPair(); // some other key
const nodeIdOf = (k: KeyPair) => deriveRideNodeId(k.publicKey, sha256);
const NODE_A = nodeIdOf(devA);
const NODE_B = nodeIdOf(devB);
const TRANSCRIPT = encodeBase64Url(sha256(Buffer.from('transcript-1')));
const TRANSCRIPT_2 = encodeBase64Url(sha256(Buffer.from('transcript-2')));
/** A distinct canonical transcript hash per label, so every request has a unique statement. */
const tr = (label: string) =>
  encodeBase64Url(sha256(Buffer.from(`transcript:${label}`)));
const verifies = (effect: LinkSignEffect, signature: Uint8Array) =>
  nodeVerifySignature(
    devA.publicKey,
    Buffer.from(effect.input, 'utf8'),
    signature,
  );
const SECRET = `secret-detail ${SESSION} ${NODE_A} rideaze.linkauth.v1.alias`;

function credentialFor(device: KeyPair): RideCredential {
  const body: UnsignedRideCredential = {
    v: 1,
    kid: KID,
    rideId: RIDE,
    sessionId: SESSION,
    nodeId: nodeIdOf(device),
    pub: encodeBase64Url(device.publicKey),
    issuedAt: T0,
    expiresAt: T0 + 3 * DAY,
  };
  return {
    ...body,
    sig: encodeBase64Url(
      signText(rideCredentialSigningInput(body), server.privateKey),
    ),
  };
}

const trustedVerifier = () =>
  createRideCredentialVerifier({
    rideId: RIDE,
    sessionId: SESSION,
    keys: new Map([
      [
        KID,
        {
          publicKey: server.publicKey,
          notBefore: T0 - 30 * DAY,
          notAfter: Number.MAX_SAFE_INTEGER,
        },
      ],
    ]),
    verifySignature: nodeVerifySignature,
    sha256,
  });

function seededBytes(seed: string): (length: number) => Uint8Array {
  let counter = 0;
  return length => {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const block = createHash('sha256')
        .update(`${seed}:${counter++}`)
        .digest();
      const take = Math.min(block.length, length - filled);
      out.set(block.subarray(0, take), filled);
      filled += take;
    }
    return out;
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function identityFor(
  key: KeyPair,
  sessionId = SESSION,
  nodeId = nodeIdOf(key),
): LinkSignerIdentity {
  return Object.freeze({
    sessionId,
    nodeId,
    createdAtMs: 1_700_000_000_000,
    securityLevel: 'tee' as const,
    created: false,
    publicKey: () => Uint8Array.from(key.publicKey),
  });
}

type SignerMock = {
  ensureIdentity: jest.Mock;
  getIdentity: jest.Mock;
  signLinkAuthStatement: jest.Mock;
  listIdentities: jest.Mock;
  releaseIdentity: jest.Mock;
};

/** A fake of the adapter. Anything beyond getIdentity/signLinkAuthStatement must never be called. */
function fakeSigner(key: KeyPair = devA): LinkSigner & SignerMock {
  const forbidden = (name: string) =>
    jest.fn(async () => {
      throw new Error(`${name} must never be called by the sign runner`);
    });
  return {
    ensureIdentity: forbidden('ensureIdentity'),
    releaseIdentity: forbidden('releaseIdentity'),
    listIdentities: forbidden('listIdentities'),
    getIdentity: jest.fn(async (sessionId: string) =>
      sessionId === SESSION ? identityFor(key) : null,
    ),
    signLinkAuthStatement: jest.fn(
      async (_sessionId: string, _stage: string, statement: string) =>
        signText(statement, key.privateKey),
    ),
  } as unknown as LinkSigner & SignerMock;
}

const expectNoForbiddenCalls = (signer: SignerMock) => {
  expect(signer.ensureIdentity).not.toHaveBeenCalled();
  expect(signer.releaseIdentity).not.toHaveBeenCalled();
  expect(signer.listIdentities).not.toHaveBeenCalled();
};

const context = (over: Partial<LinkSignContext> = {}): LinkSignContext => ({
  sessionId: SESSION,
  nodeId: NODE_A,
  publicKey: devA.publicKey,
  ...over,
});

function signEffect(
  stage: 'proof' | 'confirm',
  requestId: string,
  over: { signer?: string; peer?: string; transcript?: string } = {},
): LinkSignEffect {
  return {
    kind: 'sign',
    requestId,
    stage,
    input: linkAuthSigningInput(stage, {
      signer: over.signer ?? NODE_A,
      peer: over.peer ?? NODE_B,
      transcript: over.transcript ?? TRANSCRIPT,
    }),
  };
}

type SignalEvent = Extract<
  LinkAuthEvent,
  { kind: 'signature_ready' | 'signature_failed' }
>;

function rig(over: Partial<LinkSignEffectRunnerDeps> = {}) {
  const events: SignalEvent[] = [];
  const outcomes: LinkSignOutcome[] = [];
  const signer = fakeSigner();
  const ctxRef: { current: LinkSignContext | null } = { current: context() };
  const clock = { mono: MONO0, wall: WALL0 };
  const runner = createLinkSignEffectRunner({
    signer,
    getContext: () => ctxRef.current,
    dispatch: event => {
      events.push(event as SignalEvent);
    },
    clocks: () => ({ monoNow: clock.mono, wallNow: clock.wall }),
    onOutcome: outcome => {
      outcomes.push(outcome);
    },
    ...over,
  });
  return { runner, events, outcomes, signer, ctxRef, clock };
}

// Unhandled rejections: Jest itself fails a test when a Promise rejects without a handler (verified with a
// control test: a deliberate `void Promise.reject(...)` fails the test, a `.catch`ed one passes). A
// process-level listener would NOT see them, because Jest sandboxes `process`. The settling pass below
// gives any stray rejection from a finished test a chance to surface inside that test.
afterEach(async () => {
  await tick();
  await tick();
});

// =================================================================================================
// Success
// =================================================================================================

describe('successful signing', () => {
  it.each(['proof', 'confirm'] as const)(
    'signs a %s statement and delivers signature_ready for the original connection and request',
    async stage => {
      const { runner, events, outcomes, signer } = rig();
      const effect = signEffect(stage, `conn-1#1#${stage}`);
      const outcome = await runner.execute('conn-1', effect);

      expect(outcome).toEqual({ kind: 'delivered', stage });
      expect(outcomes).toEqual([{ kind: 'delivered', stage }]);
      expect(events).toHaveLength(1);
      const event = events[0] as Extract<
        SignalEvent,
        { kind: 'signature_ready' }
      >;
      expect(event.kind).toBe('signature_ready');
      expect(event.connectionId).toBe('conn-1');
      expect(event.requestId).toBe(`conn-1#1#${stage}`);
      expect(event.monoNow).toBe(MONO0);
      expect(event.wallNow).toBe(WALL0);
      const returned = (await signer.signLinkAuthStatement.mock.results[0]
        .value) as Uint8Array;
      expect(Buffer.from(event.signature).toString('hex')).toBe(
        Buffer.from(returned).toString('hex'),
      );
      expect(verifies(effect, event.signature)).toBe(true);
      expect(signer.getIdentity).toHaveBeenCalledTimes(1);
      expect(signer.getIdentity).toHaveBeenCalledWith(SESSION);
      expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1);
      expect(signer.signLinkAuthStatement).toHaveBeenCalledWith(
        SESSION,
        stage,
        effect.input,
      );
      expectNoForbiddenCalls(signer);
      expect(runner.pendingCount()).toBe(0);
    },
  );

  it('delivers a private copy of the signature', async () => {
    const shared = signText(
      signEffect('proof', 'c#1#proof').input,
      devA.privateKey,
    );
    const keep = Uint8Array.from(shared);
    const { runner, events, signer } = rig();
    signer.signLinkAuthStatement.mockResolvedValueOnce(shared);
    await runner.execute('c', signEffect('proof', 'c#1#proof'));
    shared.fill(0);
    expect(
      Buffer.from((events[0] as { signature: Uint8Array }).signature).toString(
        'hex',
      ),
    ).toBe(Buffer.from(keep).toString('hex'));
  });

  it('executeAll runs only the sign effects of a reduction', async () => {
    const { runner, events, signer } = rig();
    const effects = [
      { kind: 'rejected', reason: 'malformed' },
      signEffect('proof', 'c#1#proof'),
      { kind: 'failed', reason: 'timeout' },
    ] as unknown as LinkAuthEffect[];
    const outcomes = await runner.executeAll('c', effects);
    expect(outcomes).toEqual([{ kind: 'delivered', stage: 'proof' }]);
    expect(events).toHaveLength(1);
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1);
  });

  it('ignores every non-sign effect without touching the signer', async () => {
    const { runner, events, signer } = rig();
    const outcome = await runner.execute('c', {
      kind: 'rejected',
      reason: 'malformed',
    } as LinkAuthEffect);
    expect(outcome).toEqual({
      kind: 'dropped',
      stage: null,
      reason: 'not_a_sign_effect',
    });
    expect(events).toEqual([]);
    expect(signer.getIdentity).not.toHaveBeenCalled();
  });
});

// =================================================================================================
// Identity binding
// =================================================================================================

describe('identity binding', () => {
  const failedWith = async (
    over: Partial<LinkSignEffectRunnerDeps>,
    effect = signEffect('proof', 'c#1#proof'),
  ) => {
    const r = rig(over);
    const outcome = await r.runner.execute('c', effect);
    return { ...r, outcome };
  };

  it('fails closed when there is no native identity, and never creates one', async () => {
    const signer = fakeSigner();
    signer.getIdentity.mockResolvedValue(null);
    const { outcome, events, signer: s } = await failedWith({ signer });
    expect(outcome).toEqual({
      kind: 'failed',
      stage: 'proof',
      code: 'identity_not_found',
      permanent: true,
    });
    expect(events).toEqual([
      {
        kind: 'signature_failed',
        connectionId: 'c',
        requestId: 'c#1#proof',
        monoNow: MONO0,
        wallNow: WALL0,
      },
    ]);
    expect(s.signLinkAuthStatement).not.toHaveBeenCalled();
    expectNoForbiddenCalls(s);
  });

  it('fails closed when the native identity is lost or its metadata is gone', async () => {
    for (const code of [
      'identity_lost',
      'identity_mismatch',
      'invalid_metadata',
    ] as const) {
      const signer = fakeSigner();
      signer.getIdentity.mockRejectedValue(new LinkSignerError(code));
      const { outcome, signer: s } = await failedWith({ signer });
      expect(outcome).toMatchObject({ kind: 'failed', code, permanent: true });
      expect(s.signLinkAuthStatement).not.toHaveBeenCalled();
      expectNoForbiddenCalls(s);
    }
  });

  it('rejects an identity whose node id differs from the local credential', async () => {
    const signer = fakeSigner(devC);
    signer.getIdentity.mockResolvedValue(identityFor(devC));
    const { outcome, signer: s, events } = await failedWith({ signer });
    expect(outcome).toMatchObject({
      kind: 'failed',
      code: 'identity_mismatch',
    });
    expect(events[0].kind).toBe('signature_failed');
    expect(s.signLinkAuthStatement).not.toHaveBeenCalled();
  });

  it('rejects an identity with the right node id but a different public key', async () => {
    const signer = fakeSigner();
    signer.getIdentity.mockResolvedValue(identityFor(devC, SESSION, NODE_A));
    const { outcome, signer: s } = await failedWith({ signer });
    expect(outcome).toMatchObject({
      kind: 'failed',
      code: 'identity_mismatch',
    });
    expect(s.signLinkAuthStatement).not.toHaveBeenCalled();
  });

  it('rejects an identity that belongs to another ride session', async () => {
    const signer = fakeSigner();
    signer.getIdentity.mockResolvedValue(identityFor(devA, OTHER_SESSION));
    const { outcome, signer: s } = await failedWith({ signer });
    expect(outcome).toMatchObject({
      kind: 'failed',
      code: 'identity_mismatch',
    });
    expect(s.signLinkAuthStatement).not.toHaveBeenCalled();
  });

  it('uses the ride session from the trusted context, never from the effect', async () => {
    const { runner, signer, ctxRef } = rig();
    ctxRef.current = context({ sessionId: OTHER_SESSION });
    const outcome = await runner.execute('c', signEffect('proof', 'c#1#proof'));
    expect(signer.getIdentity).toHaveBeenCalledWith(OTHER_SESSION); // asked about THAT session...
    expect(outcome).toMatchObject({
      kind: 'failed',
      code: 'identity_not_found',
    }); // ...which has no identity
    expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
  });

  it('drops the result when the ride session changes while signing', async () => {
    const { runner, events, signer, ctxRef } = rig();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const pending = runner.execute('c', signEffect('proof', 'c#1#proof'));
    await tick();
    ctxRef.current = context({ sessionId: OTHER_SESSION });
    gate.resolve(
      signText(signEffect('proof', 'c#1#proof').input, devA.privateKey),
    );
    expect(await pending).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'context_changed',
    });
    expect(events).toEqual([]);
  });

  it('drops the result when the ride ends (no context) while signing', async () => {
    const { runner, events, signer, ctxRef } = rig();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const pending = runner.execute('c', signEffect('confirm', 'c#1#confirm'));
    await tick();
    ctxRef.current = null;
    gate.resolve(new Uint8Array(64));
    expect(await pending).toMatchObject({
      kind: 'dropped',
      reason: 'context_changed',
    });
    expect(events).toEqual([]);
  });

  const badContexts: [string, () => LinkSignContext | null][] = [
    ['no context', () => null],
    [
      'a throwing context',
      () => {
        throw new Error(SECRET);
      },
    ],
    [
      'a non-canonical session id',
      () => context({ sessionId: SESSION.slice(0, -1) + 'B' }),
    ],
    [
      'a non-canonical node id',
      () => context({ nodeId: NODE_A.slice(0, -1) + 'p' }),
    ],
    [
      'a short public key',
      () => context({ publicKey: devA.publicKey.subarray(0, 64) }),
    ],
    [
      'a non-Uint8Array public key',
      () =>
        context({ publicKey: [...devA.publicKey] as unknown as Uint8Array }),
    ],
  ];
  it.each(badContexts)(
    'fails closed with %s, before any native call',
    async (_label, getContext) => {
      const { outcome, signer, events } = await failedWith({ getContext });
      expect(outcome).toMatchObject({
        kind: 'failed',
        code: 'context_unavailable',
        permanent: true,
      });
      expect(events).toHaveLength(1);
      expect(events[0].kind).toBe('signature_failed');
      expect(signer.getIdentity).not.toHaveBeenCalled();
      expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    },
  );

  it('never creates, releases or lists identities, whatever fails', async () => {
    const outcomesSeen: string[] = [];
    for (let i = 0; i < NATIVE_LINK_SIGNER_ERROR_CODES.length; i++) {
      const signer = fakeSigner();
      signer.getIdentity.mockRejectedValueOnce(
        new LinkSignerError(NATIVE_LINK_SIGNER_ERROR_CODES[i]),
      );
      const r = await failedWith({ signer });
      signer.getIdentity.mockResolvedValueOnce(identityFor(devA));
      signer.signLinkAuthStatement.mockRejectedValueOnce(
        new LinkSignerError(NATIVE_LINK_SIGNER_ERROR_CODES[i]),
      );
      await r.runner.execute('c', signEffect('confirm', 'c#2#confirm'));
      expectNoForbiddenCalls(signer);
      outcomesSeen.push(NATIVE_LINK_SIGNER_ERROR_CODES[i]);
    }
    expect(outcomesSeen).toHaveLength(NATIVE_LINK_SIGNER_ERROR_CODES.length);
  });

  it('does not sign for a request nobody is waiting for any more (checked after the identity lookup)', async () => {
    const lookup = deferred<LinkSignerIdentity | null>();
    const signer = fakeSigner();
    signer.getIdentity.mockImplementationOnce(() => lookup.promise);
    let outstanding = true;
    const { runner, events, outcomes } = rig({
      signer,
      isOutstanding: () => outstanding,
    });
    const pending = runner.execute('c', signEffect('proof', 'c#1#proof'));
    await tick();
    outstanding = false; // the attempt timed out while the identity was being looked up
    lookup.resolve(identityFor(devA));
    expect(await pending).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'stale',
    });
    expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(outcomes).toHaveLength(1);
  });
});

// =================================================================================================
// Canonical statement: only the authenticator's own text, only its own stage
// =================================================================================================

describe('canonical statement', () => {
  it("passes the authenticator's statement to the signer byte for byte", async () => {
    const { runner, signer } = rig();
    const a = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    const b = signEffect('proof', 'c#2#proof', { transcript: TRANSCRIPT_2 });
    await runner.execute('c', a);
    await runner.execute('c', b);
    expect(signer.signLinkAuthStatement.mock.calls.map(c => c[2])).toEqual([
      a.input,
      b.input,
    ]);
    expect(a.input).not.toBe(b.input);
  });

  it('never normalises a statement: a re-spaced one reaches native unchanged and native rejects it', async () => {
    const respaced = signEffect('proof', 'c#1#proof').input.replace(
      /","/g,
      '", "',
    );
    const signer = fakeSigner();
    signer.signLinkAuthStatement.mockRejectedValue(
      new LinkSignerError('statement_rejected'),
    );
    const { runner, outcomes } = rig({ signer });
    await runner.execute('c', {
      kind: 'sign',
      requestId: 'c#1#proof',
      stage: 'proof',
      input: respaced,
    });
    expect(signer.signLinkAuthStatement).toHaveBeenCalledWith(
      SESSION,
      'proof',
      respaced,
    );
    expect(outcomes[0]).toMatchObject({
      kind: 'failed',
      code: 'statement_rejected',
      permanent: true,
    });
  });

  const mismatches: [string, LinkSignEffect][] = [
    [
      'a statement signed for another node',
      signEffect('proof', 'c#1#proof', { signer: NODE_B, peer: NODE_A }),
    ],
    [
      'a CONFIRM statement requested as PROOF',
      { ...signEffect('confirm', 'c#1#proof'), stage: 'proof' },
    ],
    [
      'a PROOF statement requested as CONFIRM',
      { ...signEffect('proof', 'c#1#confirm'), stage: 'confirm' },
    ],
    [
      'text that is not JSON',
      {
        kind: 'sign',
        requestId: 'c#1#proof',
        stage: 'proof',
        input: 'sign this',
      },
    ],
    [
      'an array',
      { kind: 'sign', requestId: 'c#1#proof', stage: 'proof', input: '[]' },
    ],
    [
      'an extra field',
      {
        ...signEffect('proof', 'c#1#proof'),
        input: signEffect('proof', 'c#1#proof').input.replace('}', ',"x":1}'),
      },
    ],
    [
      'a missing field',
      {
        ...signEffect('proof', 'c#1#proof'),
        input: signEffect('proof', 'c#1#proof').input.replace(/,"v":1/, ''),
      },
    ],
    [
      'another protocol version',
      {
        ...signEffect('proof', 'c#1#proof'),
        input: signEffect('proof', 'c#1#proof').input.replace('"v":1', '"v":2'),
      },
    ],
    [
      'a node vouching for itself',
      {
        ...signEffect('proof', 'c#1#proof'),
        input: signEffect('proof', 'c#1#proof').input.replace(NODE_B, NODE_A),
      },
    ],
    [
      'a non-canonical peer',
      {
        ...signEffect('proof', 'c#1#proof'),
        input: signEffect('proof', 'c#1#proof').input.replace(NODE_B, 'x'),
      },
    ],
    [
      'a credential-style message',
      {
        kind: 'sign',
        requestId: 'c#1#proof',
        stage: 'proof',
        input: '{"domain":"rideaze.credential.v1"}',
      },
    ],
  ];
  it.each(mismatches)(
    'refuses %s without any native call',
    async (_label, effect) => {
      const { runner, events, signer, outcomes } = rig();
      await runner.execute('c', effect);
      expect(outcomes[0]).toMatchObject({
        kind: 'failed',
        code: 'statement_mismatch',
        permanent: true,
      });
      expect(events).toHaveLength(1);
      expect(events[0].kind).toBe('signature_failed');
      expect(signer.getIdentity).not.toHaveBeenCalled();
      expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    },
  );

  it.each(['hello', 'transcript', 'credential', '', 'PROOF', null, 7])(
    'refuses the unauthorised stage %p: the authenticator is told, nothing is signed',
    async stage => {
      const { runner, events, signer, outcomes } = rig();
      const effect = {
        ...signEffect('proof', 'c#1#proof'),
        stage,
      } as unknown as LinkAuthEffect;
      await runner.execute('c', effect);
      expect(outcomes[0]).toMatchObject({
        kind: 'failed',
        code: 'invalid_effect',
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'signature_failed',
        connectionId: 'c',
        requestId: 'c#1#proof',
      });
      expect(signer.getIdentity).not.toHaveBeenCalled();
      expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    },
  );

  it('drops (cannot answer) an effect without a usable request or connection id', async () => {
    const { runner, events, signer } = rig();
    for (const [connection, request] of [
      ['c', ''],
      ['c', 5],
      ['', 'r'],
      ['c', 'x'.repeat(129)],
    ] as [string, unknown][]) {
      const effect = {
        ...signEffect('proof', 'r'),
        requestId: request,
      } as unknown as LinkAuthEffect;
      expect(await runner.execute(connection, effect)).toMatchObject({
        kind: 'dropped',
        reason: 'invalid_effect',
      });
    }
    expect(events).toEqual([]);
    expect(signer.getIdentity).not.toHaveBeenCalled();
  });

  it('exposes no raw signing or key access', () => {
    const { runner } = rig();
    expect(Object.keys(runner).sort()).toEqual(
      [
        'closeConnection',
        'dispose',
        'execute',
        'executeAll',
        'pendingCount',
      ].sort(),
    );
  });
});

// =================================================================================================
// Concurrency, correlation and stale results
// =================================================================================================

describe('concurrency and stale results', () => {
  /** A signer whose signing results are completed by the test, per statement. */
  function manualSigner() {
    const signer = fakeSigner();
    const gates = new Map<string, Deferred<Uint8Array>>();
    signer.signLinkAuthStatement.mockImplementation(
      (_s: string, _stage: string, statement: string) => {
        const gate = deferred<Uint8Array>();
        gates.set(statement, gate);
        return gate.promise;
      },
    );
    const finish = (effect: LinkSignEffect, key = devA): Uint8Array => {
      const signature = signText(effect.input, key.privateKey);
      gates.get(effect.input)!.resolve(signature);
      return signature;
    };
    return { signer, gates, finish };
  }

  it('keeps two connections independent and delivers out-of-order results to their own connection', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const one = signEffect('proof', 'c1#1#proof', { transcript: TRANSCRIPT });
    const two = signEffect('proof', 'c2#1#proof', { transcript: TRANSCRIPT_2 });
    const p1 = runner.execute('c1', one);
    const p2 = runner.execute('c2', two);
    await tick();
    expect(runner.pendingCount()).toBe(2);
    finish(two); // the SECOND request completes first
    await p2;
    expect(events.map(e => [e.connectionId, e.requestId])).toEqual([
      ['c2', 'c2#1#proof'],
    ]);
    finish(one);
    await p1;
    expect(events.map(e => [e.connectionId, e.requestId])).toEqual([
      ['c2', 'c2#1#proof'],
      ['c1', 'c1#1#proof'],
    ]);
    const [first, second] = events as { signature: Uint8Array }[];
    expect(verifies(two, first.signature)).toBe(true); // each result belongs to its own statement...
    expect(verifies(one, first.signature)).toBe(false);
    expect(verifies(one, second.signature)).toBe(true);
    expect(verifies(two, second.signature)).toBe(false); // ...and not to the other connection's
    expect(runner.pendingCount()).toBe(0);
  });

  it('a failure on one connection does not affect another', async () => {
    const { signer, finish, gates } = manualSigner();
    const { runner, events } = rig({ signer });
    const ok = signEffect('proof', 'ok#1#proof', { transcript: TRANSCRIPT });
    const bad = signEffect('proof', 'bad#1#proof', {
      transcript: TRANSCRIPT_2,
    });
    const pOk = runner.execute('ok', ok);
    const pBad = runner.execute('bad', bad);
    await tick();
    gates.get(bad.input)!.reject(new LinkSignerError('signing_failed'));
    await pBad;
    finish(ok);
    await pOk;
    expect(events.map(e => [e.kind, e.connectionId])).toEqual([
      ['signature_failed', 'bad'],
      ['signature_ready', 'ok'],
    ]);
  });

  it('drops a result that completes after its connection was closed (and does not cancel the native call)', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events, outcomes } = rig({ signer });
    const effect = signEffect('proof', 'c#1#proof');
    const pending = runner.execute('c', effect);
    await tick();
    runner.closeConnection('c');
    expect(runner.pendingCount()).toBe(0);
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1); // already running: left alone
    finish(effect);
    expect(await pending).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'connection_closed',
    });
    expect(events).toEqual([]);
    expect(outcomes).toHaveLength(1);
  });

  it('a result for a closed connection never reaches a NEW connection that reuses the id', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const old = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    const fresh = signEffect('proof', 'c#1#proof', {
      transcript: TRANSCRIPT_2,
    }); // same ids, new connection
    const pOld = runner.execute('c', old);
    await tick();
    runner.closeConnection('c');
    const pNew = runner.execute('c', fresh);
    await tick();
    finish(old);
    expect(await pOld).toMatchObject({
      kind: 'dropped',
      reason: 'connection_closed',
    });
    expect(events).toEqual([]); // the old result did not land on the new connection
    finish(fresh);
    expect(await pNew).toEqual({ kind: 'delivered', stage: 'proof' });
    expect(events).toHaveLength(1);
    const delivered = (events[0] as { signature: Uint8Array }).signature;
    expect(verifies(fresh, delivered)).toBe(true);
    expect(verifies(old, delivered)).toBe(false); // it is the NEW connection's own signature
  });

  it('a newer request for the same stage supersedes the older one', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const first = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    const second = signEffect('proof', 'c#2#proof', {
      transcript: TRANSCRIPT_2,
    }); // attempt 2
    const p1 = runner.execute('c', first);
    await tick();
    const p2 = runner.execute('c', second);
    await tick();
    finish(first);
    expect(await p1).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'superseded',
    });
    expect(events).toEqual([]);
    finish(second);
    expect(await p2).toEqual({ kind: 'delivered', stage: 'proof' });
    expect(events.map(e => e.requestId)).toEqual(['c#2#proof']);
  });

  it('a PROOF and a CONFIRM of one connection are independent requests', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const proof = signEffect('proof', 'c#1#proof');
    const confirm = signEffect('confirm', 'c#1#confirm');
    const pp = runner.execute('c', proof);
    const pc = runner.execute('c', confirm);
    await tick();
    finish(confirm);
    finish(proof);
    await Promise.all([pp, pc]);
    expect(events.map(e => e.requestId).sort()).toEqual([
      'c#1#confirm',
      'c#1#proof',
    ]);
  });

  it('executes a duplicated effect once: no second native call, no second event', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const effect = signEffect('proof', 'c#1#proof');
    const first = runner.execute('c', effect);
    const duplicate = await runner.execute('c', effect);
    expect(duplicate).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'duplicate',
    });
    await tick();
    finish(effect);
    await first;
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
  });

  it('a replay of an already completed request is refused, not signed again', async () => {
    const { runner, events, signer } = rig();
    const effect = signEffect('confirm', 'c#1#confirm');
    expect(await runner.execute('c', effect)).toEqual({
      kind: 'delivered',
      stage: 'confirm',
    });
    expect(await runner.execute('c', effect)).toMatchObject({
      kind: 'dropped',
      reason: 'duplicate',
    });
    expect(events).toHaveLength(1);
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1);
  });

  it('drops a late completion after the authenticator gave up (isOutstanding is false)', async () => {
    const { signer, finish } = manualSigner();
    let outstanding = true;
    const { runner, events } = rig({
      signer,
      isOutstanding: () => outstanding,
    });
    const effect = signEffect('proof', 'c#1#proof');
    const pending = runner.execute('c', effect);
    await tick();
    outstanding = false; // the 5 s signer timeout fired in the authenticator
    finish(effect);
    expect(await pending).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'stale',
    });
    expect(events).toEqual([]);
  });

  it('a late FAILURE after the authenticator gave up is dropped too', async () => {
    const { signer, gates } = manualSigner();
    let outstanding = true;
    const { runner, events } = rig({
      signer,
      isOutstanding: () => outstanding,
    });
    const effect = signEffect('proof', 'c#1#proof');
    const pending = runner.execute('c', effect);
    await tick();
    outstanding = false;
    gates
      .get(effect.input)!
      .reject(new LinkSignerError('keystore_unavailable'));
    expect(await pending).toMatchObject({ kind: 'dropped', reason: 'stale' });
    expect(events).toEqual([]);
  });

  it('dispose drops every pending result and refuses new work', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({ signer });
    const effect = signEffect('proof', 'c#1#proof');
    const pending = runner.execute('c', effect);
    await tick();
    runner.dispose();
    expect(runner.pendingCount()).toBe(0);
    finish(effect);
    expect(await pending).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'disposed',
    });
    expect(await runner.execute('c', signEffect('proof', 'c#9#proof'))).toEqual(
      {
        kind: 'dropped',
        stage: null,
        reason: 'disposed',
      },
    );
    expect(events).toEqual([]);
  });

  it('is bounded per connection: a request beyond the limit fails fast as busy and never reaches native', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events, outcomes } = rig({
      signer,
      limits: { maxPendingPerConnection: 1 },
    });
    const proof = signEffect('proof', 'c#1#proof');
    const confirm = signEffect('confirm', 'c#1#confirm');
    const pending = runner.execute('c', proof);
    await tick();
    const refused = await runner.execute('c', confirm); // second pending request on the same connection
    expect(refused).toEqual({
      kind: 'failed',
      stage: 'confirm',
      code: 'busy',
      permanent: false,
    });
    expect(events.map(e => [e.kind, e.requestId])).toEqual([
      ['signature_failed', 'c#1#confirm'],
    ]);
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1); // only the proof reached native
    expect(runner.pendingCount()).toBe(1);
    finish(proof);
    expect(await pending).toEqual({ kind: 'delivered', stage: 'proof' });
    expect(outcomes.map(o => o.kind)).toEqual(['failed', 'delivered']);
  });

  it('the total bound applies across connections, and capacity returns when requests finish', async () => {
    const { signer, finish } = manualSigner();
    const { runner, events } = rig({
      signer,
      limits: { maxPending: 2, maxPendingPerConnection: 2 },
    });
    const mk = (n: number) =>
      signEffect('proof', `c${n}#1#proof`, { transcript: tr(`c${n}`) });
    const e1 = mk(1);
    const e2 = mk(2);
    const e3 = mk(3);
    const p1 = runner.execute('c1', e1);
    const p2 = runner.execute('c2', e2);
    await tick();
    const refused = await runner.execute('c3', e3);
    expect(refused).toEqual({
      kind: 'failed',
      stage: 'proof',
      code: 'busy',
      permanent: false,
    });
    expect(events.map(e => [e.kind, e.connectionId])).toEqual([
      ['signature_failed', 'c3'],
    ]);
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(2); // c3 never reached native
    finish(e1);
    await p1;
    const e3b = signEffect('proof', 'c3#2#proof', { transcript: tr('c3b') });
    const p3 = runner.execute('c3', e3b);
    await tick();
    finish(e3b);
    expect(await p3).toEqual({ kind: 'delivered', stage: 'proof' });
    finish(e2);
    await p2;
  });

  it('an orphaned request (the authenticator moved on) does not occupy capacity', async () => {
    const { signer, finish } = manualSigner();
    const alive = new Set<string>();
    const { runner } = rig({
      signer,
      limits: { maxPending: 1, maxPendingPerConnection: 1 },
      isOutstanding: (_c, r) => alive.has(r),
    });
    const stuck = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    alive.add('c#1#proof');
    const p1 = runner.execute('c', stuck);
    await tick();
    alive.delete('c#1#proof'); // the attempt failed; its native call never returns
    const next = signEffect('proof', 'c#2#proof', { transcript: TRANSCRIPT_2 });
    alive.add('c#2#proof');
    const p2 = runner.execute('c', next);
    await tick();
    finish(next);
    expect(await p2).toEqual({ kind: 'delivered', stage: 'proof' });
    finish(stuck);
    expect(await p1).toMatchObject({ kind: 'dropped' });
  });

  it('rejects out-of-range limits', () => {
    for (const limits of [
      { maxPending: 0 },
      { maxPending: 65 },
      { maxPendingPerConnection: 17 },
      { maxPending: 1.5 },
    ]) {
      expect(() => rig({ limits })).toThrow(RangeError);
    }
    expect(() =>
      createLinkSignEffectRunner({} as LinkSignEffectRunnerDeps),
    ).toThrow(TypeError);
  });
});

// =================================================================================================
// Error handling
// =================================================================================================

describe('error handling', () => {
  const transient = [
    'busy',
    'keystore_unavailable',
    'signing_failed',
    'native_error',
  ];
  const codes = [
    ...NATIVE_LINK_SIGNER_ERROR_CODES,
    'native_unavailable',
    'invalid_native_response',
    'native_error',
  ] as const;

  it.each(codes)(
    'a signing failure %s is preserved in the outcome and reaches the authenticator as signature_failed',
    async code => {
      const signer = fakeSigner();
      signer.signLinkAuthStatement.mockRejectedValue(new LinkSignerError(code));
      const { runner, events, outcomes } = rig({ signer });
      await runner.execute('c', signEffect('proof', 'c#1#proof'));
      expect(outcomes).toEqual([
        {
          kind: 'failed',
          stage: 'proof',
          code,
          permanent: !transient.includes(code),
        },
      ]);
      expect(events).toEqual([
        {
          kind: 'signature_failed',
          connectionId: 'c',
          requestId: 'c#1#proof',
          monoNow: MONO0,
          wallNow: WALL0,
        },
      ]);
      expect(Object.keys(events[0]).sort()).toEqual([
        'connectionId',
        'kind',
        'monoNow',
        'requestId',
        'wallNow',
      ]); // no code leaks into the event
      expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1); // never retried
      expectNoForbiddenCalls(signer);
    },
  );

  it.each(codes)(
    'an identity lookup failure %s is preserved and never retried',
    async code => {
      const signer = fakeSigner();
      signer.getIdentity.mockRejectedValue(new LinkSignerError(code));
      const { runner, outcomes } = rig({ signer });
      await runner.execute('c', signEffect('proof', 'c#1#proof'));
      expect(outcomes[0]).toMatchObject({ kind: 'failed', code });
      expect(signer.getIdentity).toHaveBeenCalledTimes(1);
      expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    },
  );

  it('classifies permanent and transient failures', () => {
    for (const code of [
      'identity_lost',
      'identity_not_found',
      'identity_mismatch',
      'native_unavailable',
      'statement_rejected',
      'invalid_native_response',
      'context_unavailable',
      'statement_mismatch',
    ] as const) {
      expect(isPermanentLinkSignFailure(code)).toBe(true);
    }
    for (const code of [
      'busy',
      'keystore_unavailable',
      'signing_failed',
      'native_error',
    ] as const) {
      expect(isPermanentLinkSignFailure(code)).toBe(false);
    }
  });

  it('a synchronous throw from the signer is contained as native_error', async () => {
    for (const method of ['getIdentity', 'signLinkAuthStatement'] as const) {
      const signer = fakeSigner();
      signer[method].mockImplementation(() => {
        throw new Error(SECRET);
      });
      const { runner, outcomes, events } = rig({ signer });
      await runner.execute('c', signEffect('proof', 'c#1#proof'));
      expect(outcomes[0]).toMatchObject({
        kind: 'failed',
        code: 'native_error',
      });
      expect(events[0].kind).toBe('signature_failed');
    }
  });

  it('an unknown rejection (message, code, getter) becomes native_error without leaking anything', async () => {
    const hostile = {
      get code(): never {
        throw new Error(SECRET);
      },
      message: SECRET,
    };
    for (const rejection of [
      new Error(SECRET),
      Object.assign(new Error(SECRET), { code: 'identity_lost' }),
      SECRET,
      hostile,
      null,
      undefined,
      42,
    ]) {
      const signer = fakeSigner();
      signer.signLinkAuthStatement.mockRejectedValue(rejection);
      const { runner, outcomes, events } = rig({ signer });
      await runner.execute('c', signEffect('proof', 'c#1#proof'));
      expect(outcomes[0]).toMatchObject({
        kind: 'failed',
        code: 'native_error',
        permanent: false,
      });
      const seen = JSON.stringify([outcomes, events]);
      expect(seen).not.toContain('secret-detail');
      expect(seen).not.toContain(SESSION);
      expect(seen).not.toContain(NODE_A);
    }
  });

  it('diagnostics contain no statement, session, node id, request id or signature', async () => {
    const { runner, outcomes } = rig();
    const effect = signEffect('proof', 'c#1#proof');
    await runner.execute('c', effect);
    const signature = Buffer.from(
      signText(effect.input, devA.privateKey),
    ).toString('base64url');
    const seen = JSON.stringify(outcomes);
    for (const fragment of [
      SESSION,
      NODE_A,
      NODE_B,
      TRANSCRIPT,
      'c#1#proof',
      signature,
      'domain',
    ]) {
      expect(seen).not.toContain(fragment);
    }
  });

  it('contains a throwing dispatcher, a throwing diagnostics hook and a throwing clock', async () => {
    const dispatch = jest.fn(() => {
      throw new Error(SECRET);
    });
    const a = rig({ dispatch });
    expect(
      await a.runner.execute('c', signEffect('proof', 'c#1#proof')),
    ).toEqual({
      kind: 'dropped',
      stage: 'proof',
      reason: 'dispatch_failed',
    });
    expect(dispatch).toHaveBeenCalledTimes(1); // never retried
    expect(a.runner.pendingCount()).toBe(0);

    const b = rig({
      onOutcome: () => {
        throw new Error(SECRET);
      },
    });
    expect(
      await b.runner.execute('c', signEffect('proof', 'c#1#proof')),
    ).toEqual({ kind: 'delivered', stage: 'proof' });
    expect(b.events).toHaveLength(1);

    const c = rig({
      clocks: () => {
        throw new Error(SECRET);
      },
    });
    expect(
      await c.runner.execute('c', signEffect('proof', 'c#1#proof')),
    ).toMatchObject({ kind: 'dropped', reason: 'dispatch_failed' });
    expect(c.events).toEqual([]);
  });

  it('a throwing isOutstanding predicate is treated as "not outstanding"', async () => {
    const { runner, events } = rig({
      isOutstanding: () => {
        throw new Error(SECRET);
      },
    });
    expect(
      await runner.execute('c', signEffect('proof', 'c#1#proof')),
    ).toMatchObject({ kind: 'dropped', reason: 'stale' });
    expect(events).toEqual([]);
  });

  it('settles exactly once per request, whatever the signer does afterwards', async () => {
    const signer = fakeSigner();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const { runner, events } = rig({ signer });
    const effect = signEffect('proof', 'c#1#proof');
    const pending = runner.execute('c', effect);
    await tick();
    gate.resolve(signText(effect.input, devA.privateKey));
    gate.reject(new LinkSignerError('busy')); // ignored: already settled
    await pending;
    await tick();
    expect(events).toHaveLength(1);
  });
});

// =================================================================================================
// Protocol: the runner wired to the REAL authenticator
// =================================================================================================

const UNBOUND: LocalChannelBinding = { kind: 'unavailable' };

/** A scripted honest remote device (devB). */
class Remote {
  readonly credential = credentialFor(devB);
  readonly nonce: string;
  constructor(label = 'remote-nonce') {
    this.nonce = encodeBase64Url(sha256(Buffer.from(label)).subarray(0, 16));
  }
  hello() {
    return buildLinkAuthHello({
      credential: this.credential,
      nonce: this.nonce,
      bindingKind: 'unavailable',
    });
  }
  transcript(local: AuthRig): string {
    const attempt = local.state.attempt as NonNullable<
      LinkAuthState['attempt']
    >;
    return linkAuthTranscript(
      {
        rideId: RIDE,
        sessionId: SESSION,
        binding: UNBOUND,
        local: {
          nodeId: local.credential.nodeId,
          nonce: attempt.localNonce,
          credential: local.credential,
        },
        peer: {
          nodeId: this.credential.nodeId,
          nonce: this.nonce,
          credential: this.credential,
        },
      },
      sha256,
    ).hash;
  }
  private sig(stage: 'proof' | 'confirm', local: AuthRig): string {
    return encodeBase64Url(
      signText(
        linkAuthSigningInput(stage, {
          signer: this.credential.nodeId,
          peer: local.credential.nodeId,
          transcript: this.transcript(local),
        }),
        devB.privateKey,
      ),
    );
  }
  proof(local: AuthRig) {
    return buildLinkAuthProof({
      nonce: this.nonce,
      peerNonce: (local.state.attempt as NonNullable<LinkAuthState['attempt']>)
        .localNonce,
      transcript: this.transcript(local),
      sig: this.sig('proof', local),
    });
  }
  confirm(local: AuthRig) {
    return buildLinkAuthConfirm({
      nonce: this.nonce,
      peerNonce: (local.state.attempt as NonNullable<LinkAuthState['attempt']>)
        .localNonce,
      transcript: this.transcript(local),
      sig: this.sig('confirm', local),
    });
  }
  get origin() {
    return { originId: this.credential.nodeId };
  }
}

class AuthRig {
  readonly credential = credentialFor(devA);
  readonly clock = { mono: MONO0, wall: WALL0 };
  readonly auth;
  state: LinkAuthState;
  readonly signer: LinkSigner & SignerMock;
  readonly runner;
  readonly signEffects: LinkSignEffect[] = [];
  readonly outcomes: LinkSignOutcome[] = [];
  readonly rejected: string[] = [];
  private readonly inflight: Promise<LinkSignOutcome>[] = [];

  constructor(
    readonly connectionId = 'conn-A',
    o: { signer?: LinkSigner & SignerMock; useOutstanding?: boolean } = {},
  ) {
    this.auth = createLinkAuthenticator({
      rideId: RIDE,
      sessionId: SESSION,
      local: { credential: this.credential, publicKey: devA.publicKey },
      credentialVerifier: trustedVerifier(),
      verifySignature: nodeVerifySignature,
      sha256,
      randomBytes: seededBytes(`rig:${connectionId}`),
      policy: { channelBinding: 'preferred' },
    });
    this.state = this.auth.initialState(connectionId);
    this.signer = o.signer ?? fakeSigner();
    this.runner = createLinkSignEffectRunner({
      signer: this.signer,
      getContext: () => ({
        sessionId: SESSION,
        nodeId: this.credential.nodeId,
        publicKey: devA.publicKey,
      }),
      dispatch: event => {
        this.apply(event);
      },
      clocks: () => ({ monoNow: this.clock.mono, wallNow: this.clock.wall }),
      onOutcome: outcome => {
        this.outcomes.push(outcome);
      },
      ...(o.useOutstanding === false
        ? {}
        : {
            isOutstanding: (connection: string, requestId: string) =>
              connection === this.connectionId &&
              isSignRequestOutstanding(this.state, requestId),
          }),
    });
  }

  clocks() {
    return { monoNow: this.clock.mono, wallNow: this.clock.wall };
  }
  get status() {
    return linkAuthStatus(this.state);
  }
  advance(ms: number) {
    this.clock.mono += ms;
    this.clock.wall += ms;
  }

  apply(
    event: LinkAuthEvent | Record<string, unknown>,
  ): readonly LinkAuthEffect[] {
    const result = this.auth.reduce(this.state, event as LinkAuthEvent);
    this.state = result.state;
    for (const effect of result.effects) {
      if (effect.kind === 'rejected') {
        this.rejected.push(effect.reason);
      }
      if (effect.kind === 'sign') {
        this.signEffects.push(effect);
        this.inflight.push(this.runner.execute(this.connectionId, effect));
      }
    }
    return result.effects;
  }

  async settle() {
    while (this.inflight.length > 0) {
      await Promise.all(this.inflight.splice(0));
    }
    await tick();
  }

  start() {
    return this.apply({
      kind: 'start',
      connectionId: this.connectionId,
      binding: UNBOUND,
      ...this.clocks(),
    });
  }
  recv(payload: unknown, origin: { originId: string }) {
    return this.apply({
      kind: 'received',
      connectionId: this.connectionId,
      envelope: { originId: origin.originId, hopCount: 0, rideId: RIDE },
      payload,
      ...this.clocks(),
    });
  }
  tickEvent() {
    return this.apply({
      kind: 'tick',
      connectionId: this.connectionId,
      ...this.clocks(),
    });
  }
}

describe('with the real link authenticator', () => {
  it('drives a full handshake to mutual authentication through the runner', async () => {
    const rig1 = new AuthRig();
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    expect(rig1.signEffects.map(e => e.stage)).toEqual(['proof']);
    rig1.recv(remote.proof(rig1), remote.origin);
    await rig1.settle();
    expect(rig1.signEffects.map(e => e.stage)).toEqual(['proof', 'confirm']);
    rig1.recv(remote.confirm(rig1), remote.origin);
    await rig1.settle();

    expect(rig1.status).toBe('mutual');
    expect(rig1.outcomes).toEqual([
      { kind: 'delivered', stage: 'proof' },
      { kind: 'delivered', stage: 'confirm' },
    ]);
    expect(rig1.rejected).toEqual([]);
    expect(rig1.runner.pendingCount()).toBe(0);
    expectNoForbiddenCalls(rig1.signer);
  });

  it('signs exactly the statement the authenticator emitted, which equals the independently built canonical one', async () => {
    const rig1 = new AuthRig();
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    rig1.recv(remote.proof(rig1), remote.origin);
    await rig1.settle();

    const transcript = (
      rig1.state.attempt as NonNullable<LinkAuthState['attempt']>
    ).transcript as string;
    const calls = rig1.signer.signLinkAuthStatement.mock.calls;
    expect(calls).toHaveLength(2);
    for (const [call, effect] of [
      [calls[0], rig1.signEffects[0]],
      [calls[1], rig1.signEffects[1]],
    ] as const) {
      expect(call[0]).toBe(SESSION);
      expect(call[1]).toBe(effect.stage);
      expect(call[2]).toBe(effect.input); // unchanged
      expect(call[2]).toBe(
        linkAuthSigningInput(effect.stage, {
          signer: NODE_A,
          peer: NODE_B,
          transcript,
        }), // independent reconstruction in the TEST
      );
    }
    expect(rig1.signEffects.map(e => e.stage)).toEqual(['proof', 'confirm']);
  });

  it("a late signature after the authenticator's own timeout is dropped by the runner", async () => {
    const signer = fakeSigner();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const rig1 = new AuthRig('conn-A', { signer });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await tick();
    expect(rig1.state.attempt?.localProof.state).toBe('signing');

    rig1.advance(5_000); // signerTimeoutMs
    rig1.tickEvent();
    expect(rig1.state.failure).toBe('signer_timeout');
    const failedState = rig1.state;

    gate.resolve(signText(rig1.signEffects[0].input, devA.privateKey));
    await rig1.settle();
    expect(rig1.outcomes).toEqual([
      { kind: 'dropped', stage: 'proof', reason: 'stale' },
    ]);
    expect(rig1.state).toBe(failedState); // nothing was dispatched
    expect(rig1.rejected).toEqual([]);
  });

  it('without a liveness predicate the reducer itself still rejects the stale result and changes nothing', async () => {
    const signer = fakeSigner();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const rig1 = new AuthRig('conn-A', { signer, useOutstanding: false });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await tick();
    rig1.advance(5_000);
    rig1.tickEvent();
    const failedState = rig1.state;
    expect(failedState.failure).toBe('signer_timeout');

    gate.resolve(signText(rig1.signEffects[0].input, devA.privateKey));
    await rig1.settle();
    expect(rig1.outcomes).toEqual([{ kind: 'delivered', stage: 'proof' }]); // the runner delivered it...
    expect(rig1.rejected).toEqual(['unknown_signature_request']); // ...and the reducer refused it
    expect(rig1.state).toBe(failedState);
  });

  it('a restarted attempt supersedes the old request: the old signature never reaches the new attempt', async () => {
    const signer = fakeSigner();
    const gates: Deferred<Uint8Array>[] = [];
    signer.signLinkAuthStatement.mockImplementation(() => {
      const gate = deferred<Uint8Array>();
      gates.push(gate);
      return gate.promise;
    });
    const rig1 = new AuthRig('conn-A', { signer });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await tick();
    const first = rig1.signEffects[0];
    rig1.apply({ kind: 'restart', connectionId: 'conn-A', ...rig1.clocks() });
    const remote2 = new Remote('remote-nonce-attempt-2'); // a peer must use a fresh nonce per attempt
    rig1.recv(remote2.hello(), remote2.origin);
    await tick();
    const second = rig1.signEffects[1];
    expect(second.requestId).not.toBe(first.requestId);

    gates[0].resolve(signText(first.input, devA.privateKey)); // the OLD request answers first
    await tick();
    expect(rig1.outcomes).toEqual([
      {
        kind: 'dropped',
        stage: 'proof',
        reason: expect.stringMatching(/superseded|stale/),
      },
    ]);
    expect(rig1.state.attempt?.localProof.state).toBe('signing'); // the new attempt is untouched

    gates[1].resolve(signText(second.input, devA.privateKey));
    await rig1.settle();
    expect(rig1.state.attempt?.localProof.state).toBe('sent');
    expect(rig1.rejected).toEqual([]);
  });

  it('a signature made with the wrong key is still rejected by the authenticator (the runner does not vouch for it)', async () => {
    const signer = fakeSigner(devC);
    signer.getIdentity.mockResolvedValue(identityFor(devA)); // identity check passes, but signing uses another key
    const rig1 = new AuthRig('conn-A', { signer });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    expect(rig1.outcomes).toEqual([{ kind: 'delivered', stage: 'proof' }]);
    expect(rig1.status).toBe('failed');
    expect(rig1.state.failure).toBe('signer_invalid_signature');
    expect(rig1.signEffects).toHaveLength(1);
  });

  it('a signer failure fails the attempt exactly as signature_failed always did', async () => {
    const signer = fakeSigner();
    signer.signLinkAuthStatement.mockRejectedValue(new LinkSignerError('busy'));
    const rig1 = new AuthRig('conn-A', { signer });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    expect(rig1.outcomes).toEqual([
      { kind: 'failed', stage: 'proof', code: 'busy', permanent: false },
    ]);
    expect(rig1.state.failure).toBe('signer_unavailable');
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(1); // no retry
  });

  it('a lost identity fails the attempt without signing and without creating a replacement', async () => {
    const signer = fakeSigner();
    signer.getIdentity.mockResolvedValue(null);
    const rig1 = new AuthRig('conn-A', { signer });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    expect(rig1.outcomes).toEqual([
      {
        kind: 'failed',
        stage: 'proof',
        code: 'identity_not_found',
        permanent: true,
      },
    ]);
    expect(rig1.state.failure).toBe('signer_unavailable');
    expect(signer.signLinkAuthStatement).not.toHaveBeenCalled();
    expectNoForbiddenCalls(signer);
  });

  it("two live connections handshake independently and never receive each other's signatures", async () => {
    const rigA = new AuthRig('conn-A');
    const rigB = new AuthRig('conn-B');
    const remote = new Remote();
    rigA.start();
    rigB.start();
    rigA.recv(remote.hello(), remote.origin);
    rigB.recv(remote.hello(), remote.origin);
    await Promise.all([rigA.settle(), rigB.settle()]);
    for (const r of [rigA, rigB]) {
      r.recv(remote.proof(r), remote.origin);
      await r.settle();
      r.recv(remote.confirm(r), remote.origin);
      await r.settle();
      expect(r.status).toBe('mutual');
      expect(r.rejected).toEqual([]);
    }
    expect(rigA.signEffects[0].requestId.startsWith('conn-A#')).toBe(true);
    expect(rigB.signEffects[0].requestId.startsWith('conn-B#')).toBe(true);
    expect(rigA.signEffects[0].input).not.toBe(rigB.signEffects[0].input); // different nonces, different transcripts
  });

  it('closing the connection while the PROOF is being signed drops it, and a re-created connection is not affected', async () => {
    const signer = fakeSigner();
    const gate = deferred<Uint8Array>();
    signer.signLinkAuthStatement.mockImplementationOnce(() => gate.promise);
    const rig1 = new AuthRig('conn-A', { signer, useOutstanding: false });
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await tick();
    rig1.apply({ kind: 'disconnected', connectionId: 'conn-A' });
    rig1.runner.closeConnection('conn-A');
    const closedState = rig1.state;
    gate.resolve(signText(rig1.signEffects[0].input, devA.privateKey));
    await rig1.settle();
    expect(rig1.outcomes).toEqual([
      { kind: 'dropped', stage: 'proof', reason: 'connection_closed' },
    ]);
    expect(rig1.state).toBe(closedState);
  });
});

describe('connection reuse and completed-request history (Task 2.5.5.1)', () => {
  it('a fresh connection reusing a closed connection id and request id is signed, not dropped as a duplicate', async () => {
    const { runner, events, signer } = rig();
    const old = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    expect(await runner.execute('c', old)).toEqual({
      kind: 'delivered',
      stage: 'proof',
    });
    runner.closeConnection('c');
    const fresh = signEffect('proof', 'c#1#proof', {
      transcript: TRANSCRIPT_2,
    });
    expect(await runner.execute('c', fresh)).toEqual({
      kind: 'delivered',
      stage: 'proof',
    });
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      kind: 'signature_ready',
      connectionId: 'c',
      requestId: 'c#1#proof',
    });
    expect(
      verifies(fresh, (events[1] as { signature: Uint8Array }).signature),
    ).toBe(true);
  });

  it('still refuses a duplicate within one live connection, and repeated closes are safe', async () => {
    const { runner, events } = rig();
    const effect = signEffect('proof', 'c#1#proof');
    await runner.execute('c', effect);
    expect(await runner.execute('c', effect)).toMatchObject({
      kind: 'dropped',
      reason: 'duplicate',
    });
    expect(events).toHaveLength(1);
    runner.closeConnection('c');
    runner.closeConnection('c');
    runner.closeConnection('never-seen');
    expect(runner.pendingCount()).toBe(0);
    expect(await runner.execute('c', effect)).toEqual({
      kind: 'delivered',
      stage: 'proof',
    });
  });

  it("closing connection A keeps connection B's completed history (including prefix-like ids)", async () => {
    const { runner, events } = rig();
    const effect = signEffect('proof', 'x#1#proof');
    await runner.execute('B', effect);
    await runner.execute('B2', effect);
    await runner.execute('A', effect);
    runner.closeConnection('A');
    expect(await runner.execute('B', effect)).toMatchObject({
      reason: 'duplicate',
    });
    expect(await runner.execute('B2', effect)).toMatchObject({
      reason: 'duplicate',
    });
    expect(await runner.execute('A', effect)).toEqual({
      kind: 'delivered',
      stage: 'proof',
    });
    expect(events).toHaveLength(4);
  });

  it('an old in-flight result that resolves after closure neither dispatches nor poisons the reused connection', async () => {
    const signer = fakeSigner();
    const gates = new Map<string, ReturnType<typeof deferred<Uint8Array>>>();
    signer.signLinkAuthStatement.mockImplementation(
      (_s: string, _stage: string, statement: string) => {
        const gate = deferred<Uint8Array>();
        gates.set(statement, gate);
        return gate.promise;
      },
    );
    const finish = (effect: LinkSignEffect) =>
      gates.get(effect.input)!.resolve(signText(effect.input, devA.privateKey));
    const { runner, events } = rig({ signer });
    const old = signEffect('proof', 'c#1#proof', { transcript: TRANSCRIPT });
    const fresh = signEffect('proof', 'c#1#proof', {
      transcript: TRANSCRIPT_2,
    });
    const pOld = runner.execute('c', old);
    await tick();
    runner.closeConnection('c');
    const pNew = runner.execute('c', fresh); // same ids, new connection, old still in flight
    await tick();
    finish(old); // the old result lands while the new request is live
    expect(await pOld).toMatchObject({
      kind: 'dropped',
      reason: 'connection_closed',
    });
    expect(events).toEqual([]);
    expect(runner.pendingCount()).toBe(1); // the new request is untouched
    finish(fresh);
    expect(await pNew).toEqual({ kind: 'delivered', stage: 'proof' });
    expect(events).toHaveLength(1);
    // the new connection's history is its own: its duplicate is refused, and nothing leaked in
    expect(await runner.execute('c', fresh)).toMatchObject({
      reason: 'duplicate',
    });
  });

  it('the completed-request memory stays bounded across connections that close', async () => {
    const { runner, signer } = rig();
    const effect = signEffect('proof', 'k#1#proof');
    for (let i = 0; i < 300; i++) {
      await runner.execute(`conn-${i}`, effect);
    }
    // oldest entries were evicted (bound 256), the newest are still remembered
    expect(await runner.execute('conn-299', effect)).toMatchObject({
      reason: 'duplicate',
    });
    expect(await runner.execute('conn-0', effect)).toEqual({
      kind: 'delivered',
      stage: 'proof',
    });
    expect(signer.signLinkAuthStatement).toHaveBeenCalledTimes(301);
  });

  it('with the real authenticator: a fresh authenticator reusing the connection id signs at once after the old one completed', async () => {
    const rig1 = new AuthRig();
    const remote = new Remote();
    rig1.start();
    rig1.recv(remote.hello(), remote.origin);
    await rig1.settle();
    expect(rig1.signEffects.map(e => e.requestId)).toEqual(['conn-A#1#proof']);
    expect(rig1.outcomes).toEqual([{ kind: 'delivered', stage: 'proof' }]);

    rig1.apply({ kind: 'disconnected', connectionId: 'conn-A' });
    rig1.runner.closeConnection('conn-A');

    // a brand new authenticator state for the same connection id: attempt numbering restarts
    rig1.state = rig1.auth.initialState('conn-A');
    const remote2 = new Remote('second-remote-nonce');
    rig1.start();
    rig1.recv(remote2.hello(), remote2.origin);
    await rig1.settle();
    expect(rig1.signEffects.map(e => e.requestId)).toEqual([
      'conn-A#1#proof',
      'conn-A#1#proof',
    ]);
    expect(rig1.outcomes).toEqual([
      { kind: 'delivered', stage: 'proof' },
      { kind: 'delivered', stage: 'proof' },
    ]);
    rig1.recv(remote2.proof(rig1), remote2.origin);
    await rig1.settle();
    rig1.recv(remote2.confirm(rig1), remote2.origin);
    await rig1.settle();
    expect(rig1.status).toBe('mutual'); // no timeout was needed
    expect(rig1.rejected).toEqual([]);
  });
});
