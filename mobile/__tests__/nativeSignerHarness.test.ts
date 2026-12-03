/**
 * Orchestration tests for the debug-only native signer harness.
 *
 * IMPORTANT: these run on the JVM-free Jest host against an IN-MEMORY fake of the native module
 * (real P-256 keys from node:crypto, the same statement template as LinkAuthStatement.kt, driven
 * through the REAL TypeScript adapter and verifier). They prove the harness logic, classification
 * and safeguards. They are NOT Android Keystore evidence: that needs the device run in
 * docs/android-native-signer-verification.md.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  createAndroidLinkSigner,
  type RideazeLinkSignerNative,
} from '../src/connectivity/linkSigner';
import { p256RuntimeCrypto } from '../src/connectivity/p256Crypto';
import { encodeBase64Url } from '../src/connectivity/protocol/base64url';
import {
  isCanonicalRideNodeId,
  isCanonicalRideSessionId,
} from '../src/connectivity/protocol/rideCredential';
import {
  asyncStorageHarnessStore,
  secureRandomBytes,
} from '../src/debug/createDeviceHarness';
import {
  BURST_SIGN_COUNT,
  HARNESS_BUNDLE_MARKER,
  HARNESS_STORAGE_KEY,
  RELEASE_CONFIRMATION,
  SEQUENTIAL_SIGN_COUNT,
  SIGNER_TIMEOUT_REFERENCE_MS,
  createNativeSignerHarness,
  formatResult,
  latencyStats,
  percentile,
  shortId,
  type DiagnosticResult,
  type HarnessStore,
  type NativeSignerHarness,
} from '../src/debug/nativeSignerHarness';

// ---- fakes ------------------------------------------------------------------------------------

const ID = '[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]';
const TEMPLATE = new RegExp(
  `^\\{"domain":"rideaze\\.link-auth\\.v1\\.(proof|confirm)","v":1,"signer":"(${ID})","peer":"(${ID})","transcript":"(${ID})"\\}$`,
);
const SECRET_MESSAGE = 'SECRET-NATIVE-MESSAGE-do-not-leak';

const nativeError = (code: string) =>
  Object.assign(new Error(SECRET_MESSAGE), { code });

interface StoredKey {
  readonly privateKey: crypto.KeyObject;
  readonly publicKey: Buffer;
  readonly nodeId: string;
  readonly createdAt: number;
}

/** An in-memory stand-in for RideazeLinkSignerModule with the same observable semantics. */
class FakeKeystore {
  readonly keys = new Map<string, StoredKey>();
  readonly calls = {
    ensure: [] as string[],
    get: [] as string[],
    sign: [] as { sessionId: string; stage: string; statement: string }[],
    list: 0,
    release: [] as { sessionId: string; expectedNodeId: string }[],
  };
  readonly signatures: string[] = [];
  readonly clock = { t: 0 };
  signCostMs = 12;
  /** Lets a test corrupt what is actually signed, to prove the verification is not vacuous. */
  signedTextFor: (statement: string) => string = statement => statement;
  signWithWrongKey = false;
  private tail: Promise<void> = Promise.resolve();

  private generate(): StoredKey {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const jwk = publicKey.export({ format: 'jwk' });
    const pub = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x as string, 'base64url'),
      Buffer.from(jwk.y as string, 'base64url'),
    ]);
    return {
      privateKey,
      publicKey: pub,
      nodeId: crypto.createHash('sha256').update(pub).digest('base64url'),
      createdAt: 1_700_000_000_000,
    };
  }

  private identity(sessionId: string, key: StoredKey, created: boolean) {
    return {
      sessionId,
      nodeId: key.nodeId,
      publicKey: key.publicKey.toString('base64url'),
      createdAt: key.createdAt,
      securityLevel: 'tee',
      created,
    };
  }

  /** Runs `work` on a serial queue, advancing the virtual clock like a single native thread. */
  private enqueue<T>(work: () => T): Promise<T> {
    const run = this.tail.then(() => {
      this.clock.t += this.signCostMs;
      return work();
    });
    const next = () => new Promise<void>(resolve => setImmediate(resolve));
    this.tail = run.then(next, next);
    return run;
  }

  /** Replaces the key under a session (a different node id), as a hostile or corrupt device might. */
  swap(sessionId: string): void {
    this.keys.set(sessionId, this.generate());
  }

  readonly native: RideazeLinkSignerNative = {
    ensureIdentity: async sessionId => {
      this.calls.ensure.push(sessionId as string);
      const existing = this.keys.get(sessionId as string);
      if (existing) {
        return this.identity(sessionId as string, existing, false);
      }
      const key = this.generate();
      this.keys.set(sessionId as string, key);
      return this.identity(sessionId as string, key, true);
    },
    getIdentity: async sessionId => {
      this.calls.get.push(sessionId as string);
      const key = this.keys.get(sessionId as string);
      return key ? this.identity(sessionId as string, key, false) : null;
    },
    signLinkAuthStatement: (sessionId, stage, statement) => {
      this.calls.sign.push({ sessionId, stage, statement });
      return this.enqueue(() => {
        const key = this.keys.get(sessionId);
        if (!key) {
          throw nativeError('identity_not_found');
        }
        const match = TEMPLATE.exec(statement);
        if (
          !match ||
          match[1] !== stage ||
          match[2] !== key.nodeId ||
          match[3] === match[2]
        ) {
          throw nativeError('statement_rejected');
        }
        const signer = this.signWithWrongKey
          ? this.generate().privateKey
          : key.privateKey;
        const signature = crypto
          .sign('sha256', Buffer.from(this.signedTextFor(statement), 'utf8'), {
            key: signer,
            dsaEncoding: 'ieee-p1363',
          })
          .toString('base64url');
        this.signatures.push(signature);
        return signature;
      });
    },
    listIdentities: async () => {
      this.calls.list += 1;
      return [...this.keys].map(([sessionId, key]) => ({
        sessionId,
        status: 'ok',
        nodeId: key.nodeId,
        createdAt: key.createdAt,
        securityLevel: 'tee',
      }));
    },
    releaseIdentity: async (sessionId, expectedNodeId) => {
      this.calls.release.push({ sessionId, expectedNodeId });
      const key = this.keys.get(sessionId);
      if (!key) {
        throw nativeError('identity_not_found');
      }
      if (key.nodeId !== expectedNodeId) {
        throw nativeError('identity_mismatch');
      }
      this.keys.delete(sessionId);
      return null;
    },
  };
}

function memoryStore(): HarnessStore & { raw: () => string | null } {
  let value: string | null = null;
  return {
    read: async () => value,
    write: async v => {
      value = v;
    },
    clear: async () => {
      value = null;
    },
    raw: () => value,
  };
}

/** Deterministic but distinct random bytes per seed; never constant across seeds. */
function seededRandom(seed: number): (length: number) => Uint8Array {
  let counter = 0;
  return length =>
    Uint8Array.from(
      crypto
        .createHash('sha512')
        .update(`seed-${seed}-call-${counter++}`)
        .digest()
        .subarray(0, length),
    );
}

interface Rig {
  readonly keystore: FakeKeystore;
  readonly store: ReturnType<typeof memoryStore>;
  readonly harness: NativeSignerHarness;
  /** A new app launch over the same Keystore and the same stored record. */
  relaunch(seed?: number): NativeSignerHarness;
}

function rig(
  options: {
    seed?: number;
    keystore?: FakeKeystore;
    native?: unknown;
    platform?: string;
  } = {},
): Rig {
  const keystore = options.keystore ?? new FakeKeystore();
  const store = memoryStore();
  const build = (seed: number): NativeSignerHarness =>
    createNativeSignerHarness({
      platform: options.platform ?? 'android',
      native: options.native === undefined ? keystore.native : options.native,
      signer: createAndroidLinkSigner(
        keystore.native,
        p256RuntimeCrypto,
        'android',
      ),
      crypto: p256RuntimeCrypto,
      randomBytes: seededRandom(seed),
      nowMs: () => keystore.clock.t,
      store,
    });
  return {
    keystore,
    store,
    harness: build(options.seed ?? 1),
    relaunch: (seed = 99) => build(seed),
  };
}

const dump = (...results: readonly DiagnosticResult[]) =>
  JSON.stringify(results);

// ---- helpers ----------------------------------------------------------------------------------

describe('statistics helpers', () => {
  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([7], 95)).toBe(7);
    const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(twenty, 50)).toBe(10);
    expect(percentile(twenty, 95)).toBe(19);
    expect(percentile(twenty, 100)).toBe(20);
  });

  it('latencyStats sorts, rounds and handles empty input', () => {
    expect(latencyStats([30, 10, 20.04])).toEqual({
      count: 3,
      p50Ms: 20,
      p95Ms: 30,
      maxMs: 30,
    });
    expect(latencyStats([])).toEqual({
      count: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
    });
  });

  it('shortId never reproduces a full identifier', () => {
    const id = encodeBase64Url(new Uint8Array(32).fill(7));
    expect(shortId(id)).toHaveLength(11);
    expect(shortId(id)).not.toBe(id);
    expect(shortId('short')).toBe('short');
  });
});

// ---- A ----------------------------------------------------------------------------------------

describe('A. bridge discovery', () => {
  it('passes when the module exposes all five methods', async () => {
    const result = await rig().harness.discover();
    expect(result.status).toBe('PASS');
    expect(result.checks.filter(c => c.name.startsWith('Method ')).length).toBe(
      5,
    );
  });

  it('reports exactly which methods are missing, without throwing', async () => {
    const partial = {
      ensureIdentity: () => undefined,
      getIdentity: () => undefined,
    };
    const result = await rig({ native: partial }).harness.discover();
    expect(result.status).toBe('FAIL');
    expect(result.checks.find(c => c.name === 'Missing methods')?.note).toBe(
      'signLinkAuthStatement, listIdentities, releaseIdentity',
    );
  });

  it.each([undefined, null, 'module'])(
    'fails safely when the module is %p',
    async native => {
      const rigged = rig({ native: native === undefined ? null : native });
      const result = await rigged.harness.discover();
      expect(result.status).toBe('FAIL');
    },
  );

  it('fails on a non-Android platform and survives a hostile getter', async () => {
    expect((await rig({ platform: 'ios' }).harness.discover()).status).toBe(
      'FAIL',
    );
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error(SECRET_MESSAGE);
        },
      },
    );
    const result = await rig({ native: hostile }).harness.discover();
    expect(result.status).toBe('FAIL');
    expect(dump(result)).not.toContain(SECRET_MESSAGE);
  });
});

// ---- B ----------------------------------------------------------------------------------------

describe('B. test identity creation and reuse', () => {
  it('creates once, reuses on the second call and records the test identity', async () => {
    const { harness, keystore, store } = rig();
    const result = await harness.createTestIdentity();
    expect(result.status).toBe('PASS');
    expect(keystore.calls.ensure).toHaveLength(2);
    expect(keystore.calls.ensure[0]).toBe(keystore.calls.ensure[1]);
    expect(keystore.keys.size).toBe(1);
    expect(
      result.checks.find(c => c.name === 'Native security level reported')
        ?.note,
    ).toBe('tee');
    const record = JSON.parse(store.raw() as string);
    expect(isCanonicalRideSessionId(record.sessionId)).toBe(true);
    expect(isCanonicalRideNodeId(record.nodeId)).toBe(true);
    expect(await harness.testIdentity()).toEqual({
      session: shortId(record.sessionId),
      node: shortId(record.nodeId),
    });
  });

  it('never uses a fixed session id: different randomness gives different sessions', async () => {
    const a = rig({ seed: 1 });
    const b = rig({ seed: 2 });
    await a.harness.createTestIdentity();
    await b.harness.createTestIdentity();
    const [sessionA] = a.keystore.calls.ensure;
    const [sessionB] = b.keystore.calls.ensure;
    expect(sessionA).not.toBe(sessionB);
    expect(isCanonicalRideSessionId(sessionA)).toBe(true);
  });

  it('skips a session id that already has an identity and never touches that identity', async () => {
    const first = rig({ seed: 5 });
    await first.harness.createTestIdentity(); // learn what seed 5 generates first
    const taken = first.keystore.calls.ensure[0];
    const second = rig({ seed: 5 });
    await second.keystore.native.ensureIdentity(taken); // a real identity already lives there
    const before = second.keystore.keys.get(taken);
    second.keystore.calls.ensure.length = 0;
    const result = await second.harness.createTestIdentity();
    expect(result.status).toBe('PASS');
    expect(second.keystore.calls.ensure).not.toContain(taken);
    expect(second.keystore.keys.get(taken)).toBe(before);
  });

  describe('only an identity the harness created is ever recorded (created === true)', () => {
    /** Native reports an identity already present although the pre-checks saw none (a race). */
    async function unownedIdentityRig() {
      const probe = rig({ seed: 5 });
      await probe.harness.createTestIdentity();
      const contested = probe.keystore.calls.ensure[0]; // the id seed 5 will pick first
      const r = rig({ seed: 5 });
      await r.keystore.native.ensureIdentity(contested); // someone else's identity lives there
      const original = r.keystore.keys.get(contested);
      // The pre-checks cannot see it: lookup says absent and the inventory is empty.
      r.keystore.native.getIdentity = async () => null;
      r.keystore.native.listIdentities = async () => [];
      r.keystore.calls.ensure.length = 0;
      return { ...r, contested, original };
    }

    it('fails safely, records nothing and leaves the existing identity untouched', async () => {
      const { harness, keystore, store, contested, original } =
        await unownedIdentityRig();
      const result = await harness.createTestIdentity();
      expect(result.status).toBe('FAIL');
      expect(
        result.checks.find(
          c => c.name === 'First ensureIdentity created the key',
        ),
      ).toEqual({
        name: 'First ensureIdentity created the key',
        ok: false,
        note: 'an identity already existed: not recorded, not owned',
      });
      expect(keystore.calls.ensure).toEqual([contested]); // exactly one call, no second ensure
      expect(store.raw()).toBeNull(); // no ownership claim
      expect(await harness.testIdentity()).toBeNull();
      expect(keystore.calls.release).toHaveLength(0);
      expect(keystore.keys.get(contested)).toBe(original);
      expect(dump(result)).not.toContain(contested);
    });

    it('cleanup afterwards cannot release the unowned identity', async () => {
      const { harness, keystore, contested, original } =
        await unownedIdentityRig();
      await harness.createTestIdentity();
      const release = await harness.releaseTestIdentity(RELEASE_CONFIRMATION);
      expect(release.status).toBe('NOT_RUN'); // no record: nothing to release
      expect(keystore.calls.release).toHaveLength(0);
      expect(keystore.keys.get(contested)).toBe(original);
      // Other actions have no record to act on either.
      expect((await harness.signAndVerify()).status).toBe('NOT_RUN');
      expect((await harness.verifyAfterRestart()).status).toBe('NOT_RUN');
      expect(keystore.calls.sign).toHaveLength(0);
    });

    it('does not overwrite an existing diagnostic record', async () => {
      const r = rig();
      await r.harness.createTestIdentity();
      const recorded = r.store.raw();
      r.keystore.native.getIdentity = async () => null;
      r.keystore.native.listIdentities = async () => [];
      const again = await r.harness.createTestIdentity();
      expect(again.status).toBe('NOT_RUN');
      expect(r.store.raw()).toBe(recorded);
    });

    it('the normal created-then-reused flow still records and passes', async () => {
      const { harness, keystore, store } = rig();
      expect((await harness.createTestIdentity()).status).toBe('PASS');
      expect(keystore.calls.ensure).toHaveLength(2);
      expect(store.raw()).not.toBeNull();
    });
  });

  it('refuses to create a second test identity while one is recorded', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const calls = keystore.calls.ensure.length;
    const again = await harness.createTestIdentity();
    expect(again.status).toBe('NOT_RUN');
    expect(keystore.calls.ensure).toHaveLength(calls);
  });
});

// ---- C ----------------------------------------------------------------------------------------

describe('C. signing and TypeScript verification', () => {
  it('needs the test identity first', async () => {
    const { harness, keystore } = rig();
    expect((await harness.signAndVerify()).status).toBe('NOT_RUN');
    expect(keystore.calls.sign).toHaveLength(0);
  });

  it('signs canonical PROOF and CONFIRM statements the verifier accepts', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const result = await harness.signAndVerify();
    expect(result.status).toBe('PASS');
    expect(keystore.calls.sign.map(c => c.stage)).toEqual(['proof', 'confirm']);
    for (const call of keystore.calls.sign) {
      expect(TEMPLATE.test(call.statement)).toBe(true); // canonical, byte for byte
    }
    expect(new Set(keystore.calls.sign.map(c => c.sessionId)).size).toBe(1);
  });

  it('fails when the native side signs something other than the statement it was given', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.signedTextFor = statement => `${statement} `;
    expect((await harness.signAndVerify()).status).toBe('FAIL');
  });

  it('fails when the signature is by a different key', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.signWithWrongKey = true;
    expect((await harness.signAndVerify()).status).toBe('FAIL');
  });

  it('fails (without releasing anything) if the key under the session was replaced', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.swap(keystore.calls.ensure[0]);
    expect((await harness.signAndVerify()).status).toBe('FAIL');
    expect(keystore.calls.release).toHaveLength(0);
  });
});

// ---- D ----------------------------------------------------------------------------------------

describe('D. persistence after restart', () => {
  it('does not count a check in the same app launch', async () => {
    const { harness } = rig();
    await harness.createTestIdentity();
    const result = await harness.verifyAfterRestart();
    expect(result.status).toBe('NOT_RUN');
    expect(result.summary).toContain('force-stop');
  });

  it('needs a record', async () => {
    expect((await rig().harness.verifyAfterRestart()).status).toBe('NOT_RUN');
  });

  it('after a relaunch finds the same identity and signs again', async () => {
    const r = rig();
    await r.harness.createTestIdentity();
    const relaunched = r.relaunch();
    const result = await relaunched.verifyAfterRestart();
    expect(result.status).toBe('PASS');
    expect(r.keystore.keys.size).toBe(1);
    expect(r.keystore.calls.sign.map(c => c.stage)).toEqual([
      'proof',
      'confirm',
    ]);
  });

  it('fails if the key did not survive', async () => {
    const r = rig();
    await r.harness.createTestIdentity();
    r.keystore.keys.clear();
    expect((await r.relaunch().verifyAfterRestart()).status).toBe('FAIL');
  });

  it('fails if a different key now sits under the recorded session', async () => {
    const r = rig();
    await r.harness.createTestIdentity();
    r.keystore.swap(r.keystore.calls.ensure[0]);
    expect((await r.relaunch().verifyAfterRestart()).status).toBe('FAIL');
  });
});

// ---- E ----------------------------------------------------------------------------------------

describe('E. error mapping', () => {
  it('passes every expected code with the test identity present, and keeps it', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const result = await harness.checkErrorMapping();
    expect(result.status).toBe('PASS'); // every mandatory case ran and matched
    expect(result.checks.filter(c => c.ok === false)).toEqual([]);
    // The one coverage gap is informational: listed honestly, never counted as run or skipped.
    const optional = result.checks.filter(c => c.informational === true);
    expect(optional).toEqual([
      {
        name: 'Native-level invalid_argument',
        ok: null,
        informational: true,
        note: 'not exercised: unreachable through the adapter, which validates first',
      },
    ]);
    expect(result.summary).toBe('8 of 8 checks passed; 1 informational');
    expect(formatResult(result)).toContain(
      'INFO Native-level invalid_argument',
    );
    expect(
      result.checks.filter(c => c.ok === true).length,
    ).toBeGreaterThanOrEqual(8);
    expect(keystore.keys.size).toBe(1); // the refused release removed nothing
    expect(dump(result)).not.toContain(SECRET_MESSAGE);
    // The only release the harness attempted outside F carried a WRONG node id.
    const nodeId = [...keystore.keys.values()][0].nodeId;
    for (const call of keystore.calls.release) {
      expect(call.expectedNodeId).not.toBe(nodeId);
    }
  });

  it('without a test identity still runs the independent cases and says what was skipped', async () => {
    const { harness, keystore } = rig();
    const result = await harness.checkErrorMapping();
    // Mandatory identity cases could not run, so this must not read as PASS.
    expect(result.status).toBe('NOT_RUN');
    expect(result.summary).toBe(
      '3 checks passed, 5 could not run; 1 informational',
    );
    expect(result.checks.filter(c => c.ok === null).length).toBeGreaterThan(0);
    expect(result.checks.filter(c => c.ok === false)).toEqual([]);
    expect(keystore.keys.size).toBe(0); // probing an unknown session created nothing
    expect(keystore.calls.release).toHaveLength(0);
  });

  it('fails when the native side accepts a malformed statement', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const original = keystore.native.signLinkAuthStatement;
    keystore.native.signLinkAuthStatement = (s, stage, statement) =>
      statement.startsWith(' ')
        ? Promise.resolve('A'.repeat(86))
        : original(s, stage, statement);
    expect((await harness.checkErrorMapping()).status).toBe('FAIL');
  });

  it('a real mandatory failure still FAILs, and the informational note does not hide it', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const original = keystore.native.signLinkAuthStatement;
    keystore.native.signLinkAuthStatement = (s, stage, statement) =>
      statement.startsWith(' ')
        ? Promise.resolve('A'.repeat(86))
        : original(s, stage, statement);
    const result = await harness.checkErrorMapping();
    expect(result.status).toBe('FAIL');
    expect(result.summary).toContain('failed');
    expect(result.summary).toContain('1 informational');
    expect(
      result.checks.some(c => c.informational === true && c.ok === null),
    ).toBe(true);
  });

  it('informational notes are sanitized like every other check', async () => {
    const { harness } = rig();
    await harness.createTestIdentity();
    const text = formatResult(await harness.checkErrorMapping());
    expect(text).toContain('INFO Native-level invalid_argument (not exercised');
    expect(text).not.toContain(SECRET_MESSAGE);
  });

  it('fails when a refused release actually removed the identity', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.native.releaseIdentity = async sessionId => {
      keystore.keys.delete(sessionId);
      throw nativeError('identity_mismatch');
    };
    const result = await harness.checkErrorMapping();
    expect(result.status).toBe('FAIL');
  });
});

// ---- G ----------------------------------------------------------------------------------------

describe('G. signing latency', () => {
  it('reports p50, p95 and max for sequential and queued bursts, all verified', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    const result = await harness.measureLatency();
    expect(result.status).toBe('PASS');
    expect(keystore.calls.sign).toHaveLength(
      SEQUENTIAL_SIGN_COUNT + BURST_SIGN_COUNT,
    );
    expect(result.metrics?.timeoutMs).toBe(SIGNER_TIMEOUT_REFERENCE_MS);
    expect(result.metrics?.sequential).toEqual({
      count: 30,
      p50Ms: 12,
      p95Ms: 12,
      maxMs: 12,
    });
    // Ten calls queued behind one another complete at 12, 24, ... 120 ms: queueing is visible.
    expect(result.metrics?.burst).toEqual({
      count: 10,
      p50Ms: 60,
      p95Ms: 120,
      maxMs: 120,
    });
  });

  it('fails when signing is slower than the signer timeout', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.signCostMs = SIGNER_TIMEOUT_REFERENCE_MS + 1;
    const result = await harness.measureLatency();
    expect(result.status).toBe('FAIL');
    expect(result.checks.filter(c => c.ok === false).length).toBeGreaterThan(0);
  });

  it('fails if any signature does not verify, and needs the test identity', async () => {
    const empty = rig();
    expect((await empty.harness.measureLatency()).status).toBe('NOT_RUN');
    const bad = rig();
    await bad.harness.createTestIdentity();
    bad.keystore.signWithWrongKey = true;
    expect((await bad.harness.measureLatency()).status).toBe('FAIL');
  });

  it('keeps the signer timeout reference in step with the authenticator default', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../src/connectivity/linkAuthenticator.ts'),
      'utf8',
    );
    expect(SIGNER_TIMEOUT_REFERENCE_MS).toBe(5000);
    expect(source).toContain('signerTimeoutMs: 5_000,');
  });
});

// ---- F ----------------------------------------------------------------------------------------

describe('F. explicit test-identity release', () => {
  it('does nothing without the exact confirmation', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    for (const wrong of [
      '',
      'yes',
      'release_test_identity',
      undefined as unknown as string,
    ]) {
      expect((await harness.releaseTestIdentity(wrong)).status).toBe('NOT_RUN');
    }
    expect(keystore.calls.release).toHaveLength(0);
    expect(keystore.keys.size).toBe(1);
  });

  it('does nothing without a record, even when other identities exist', async () => {
    const { harness, keystore } = rig();
    await keystore.native.ensureIdentity(
      encodeBase64Url(new Uint8Array(16).fill(3)),
    );
    expect(
      (await harness.releaseTestIdentity(RELEASE_CONFIRMATION)).status,
    ).toBe('NOT_RUN');
    expect(keystore.calls.release).toHaveLength(0);
    expect(keystore.keys.size).toBe(1);
  });

  it('releases exactly the recorded test identity, re-verified, and leaves others alone', async () => {
    const { harness, keystore, store } = rig();
    const liveSession = encodeBase64Url(new Uint8Array(16).fill(9)); // stands in for a real ride identity
    await keystore.native.ensureIdentity(liveSession);
    await harness.createTestIdentity();
    const record = JSON.parse(store.raw() as string);
    const result = await harness.releaseTestIdentity(RELEASE_CONFIRMATION);
    expect(result.status).toBe('PASS');
    expect(keystore.calls.release).toEqual([
      { sessionId: record.sessionId, expectedNodeId: record.nodeId },
    ]);
    expect(keystore.keys.has(record.sessionId)).toBe(false);
    expect(keystore.keys.has(liveSession)).toBe(true); // the other identity is untouched
    expect(store.raw()).toBeNull();
  });

  it('cannot be pointed at another identity: the method takes only the confirmation', () => {
    expect(rig().harness.releaseTestIdentity.length).toBe(1);
  });

  it('refuses to release if the identity under the session is no longer the recorded one', async () => {
    const { harness, keystore, store } = rig();
    await harness.createTestIdentity();
    keystore.swap(keystore.calls.ensure[0]);
    const result = await harness.releaseTestIdentity(RELEASE_CONFIRMATION);
    expect(result.status).toBe('FAIL');
    expect(keystore.calls.release).toHaveLength(0);
    expect(store.raw()).not.toBeNull();
  });

  it('refuses to release if the inventory disagrees', async () => {
    const { harness, keystore } = rig();
    await harness.createTestIdentity();
    keystore.native.listIdentities = async () => [];
    const result = await harness.releaseTestIdentity(RELEASE_CONFIRMATION);
    expect(result.status).toBe('FAIL');
    expect(keystore.calls.release).toHaveLength(0);
  });

  it('clears a stale record when the identity is already gone, without a release call', async () => {
    const { harness, keystore, store } = rig();
    await harness.createTestIdentity();
    keystore.keys.clear();
    const result = await harness.releaseTestIdentity(RELEASE_CONFIRMATION);
    expect(result.status).toBe('NOT_RUN');
    expect(keystore.calls.release).toHaveLength(0);
    expect(store.raw()).toBeNull();
  });

  it('fails and keeps the record if the key is still there after the release', async () => {
    const { harness, keystore, store } = rig();
    await harness.createTestIdentity();
    keystore.native.releaseIdentity = async () => null; // claims success, removes nothing
    expect(
      (await harness.releaseTestIdentity(RELEASE_CONFIRMATION)).status,
    ).toBe('FAIL');
    expect(store.raw()).not.toBeNull();
  });

  it('never releases as a side effect of any other action', async () => {
    const r = rig();
    await r.harness.discover();
    await r.harness.createTestIdentity();
    await r.harness.signAndVerify();
    await r.harness.verifyAfterRestart();
    await r.relaunch().verifyAfterRestart();
    await r.harness.measureLatency();
    const nodeId = [...r.keystore.keys.values()][0].nodeId;
    expect(
      r.keystore.calls.release.every(c => c.expectedNodeId !== nodeId),
    ).toBe(true);
    expect(r.keystore.keys.size).toBe(1);
  });
});

// ---- cross-cutting ----------------------------------------------------------------------------

describe('classification, serialisation and sanitisation', () => {
  it('reports NOT_RUN for everything before anything is run', () => {
    const results = rig().harness.results();
    expect(results.map(r => r.status)).toEqual(Array(7).fill('NOT_RUN'));
  });

  it('turns an unexpected failure into a sanitized FAIL instead of throwing', async () => {
    const { harness, keystore } = rig();
    keystore.native.ensureIdentity = async () => {
      throw new Error(SECRET_MESSAGE);
    };
    keystore.native.getIdentity = async () => {
      throw new Error(SECRET_MESSAGE);
    };
    const result = await harness.createTestIdentity();
    expect(result.status).toBe('FAIL');
    expect(dump(result)).not.toContain(SECRET_MESSAGE);
  });

  it('rejects an overlapping action instead of interleaving identity operations', async () => {
    const { harness, keystore } = rig();
    const [first, second] = await Promise.all([
      harness.createTestIdentity(),
      harness.createTestIdentity(),
    ]);
    expect([first.status, second.status].sort()).toEqual(['NOT_RUN', 'PASS']);
    expect(keystore.keys.size).toBe(1);
  });

  it('never puts keys, signatures, statements, or full identifiers in any result', async () => {
    const r = rig();
    await r.harness.discover();
    await r.harness.createTestIdentity();
    await r.harness.signAndVerify();
    await r.harness.checkErrorMapping();
    await r.harness.measureLatency();
    await r.relaunch().verifyAfterRestart();
    const everything = dump(...r.harness.results());
    const [session] = r.keystore.calls.ensure;
    const key = [...r.keystore.keys.values()][0];
    const secrets = [
      session,
      key.nodeId,
      key.publicKey.toString('base64url'),
      SECRET_MESSAGE,
      ...r.keystore.signatures,
      ...r.keystore.calls.sign.map(c => c.statement),
    ];
    for (const secret of secrets) {
      expect(everything).not.toContain(secret);
    }
  });

  it('persists only the minimal test record', async () => {
    const { harness, store } = rig();
    await harness.createTestIdentity();
    expect(Object.keys(JSON.parse(store.raw() as string)).sort()).toEqual([
      'createdAtMs',
      'launchId',
      'nodeId',
      'sessionId',
      'v',
    ]);
  });

  it('ignores a corrupt or hostile stored record', async () => {
    const { harness, store, keystore } = rig();
    for (const bad of [
      'not json',
      '{}',
      '{"v":1,"sessionId":"x","nodeId":"y"}',
      'null',
    ]) {
      await store.write(bad);
      expect((await harness.signAndVerify()).status).toBe('NOT_RUN');
      expect(
        (await harness.releaseTestIdentity(RELEASE_CONFIRMATION)).status,
      ).toBe('NOT_RUN');
    }
    expect(keystore.calls.release).toHaveLength(0);
  });
});

describe('formatResult', () => {
  it('renders statuses and sanitized notes only', async () => {
    const r = rig();
    await r.harness.createTestIdentity();
    const text = formatResult(await r.harness.signAndVerify());
    expect(text).toMatch(/^\[PASS\] C\. PROOF/);
    expect(text).toContain('PASS PROOF signed natively');
    const [session] = r.keystore.calls.ensure;
    for (const secret of [session, ...r.keystore.signatures]) {
      expect(text).not.toContain(secret);
    }
    const skipped = formatResult(await rig().harness.checkErrorMapping());
    expect(skipped).toContain('SKIP Malformed statement');
  });
});

describe('device wiring helpers', () => {
  it('secureRandomBytes refuses to run without a secure source and never falls back', () => {
    const g = globalThis as { crypto?: unknown };
    const saved = g.crypto;
    try {
      g.crypto = undefined;
      expect(() => secureRandomBytes(16)).toThrow('No secure random source');
      g.crypto = {};
      expect(() => secureRandomBytes(16)).toThrow('No secure random source');
      g.crypto = {
        getRandomValues(array: Uint8Array) {
          array.fill(0xab);
          return array;
        },
      };
      expect(Array.from(secureRandomBytes(4))).toEqual([
        0xab, 0xab, 0xab, 0xab,
      ]);
    } finally {
      g.crypto = saved;
    }
  });

  it('stores the record under one namespaced key and can clear it', async () => {
    await asyncStorageHarnessStore.write('x');
    expect(await asyncStorageHarnessStore.read()).toBe('x');
    await asyncStorageHarnessStore.clear();
    expect(await asyncStorageHarnessStore.read()).toBeNull();
    expect(HARNESS_STORAGE_KEY).toBe('rideaze.debug.nativeSignerHarness.v1');
  });
});

// ---- isolation and release exclusion (static) -------------------------------------------------

describe('isolation from production flows and release builds', () => {
  const root = path.join(__dirname, '..');
  const debugDir = path.join(root, 'src/debug');
  const debugFiles = fs.readdirSync(debugDir).filter(f => /\.tsx?$/.test(f));
  const read = (file: string) =>
    fs.readFileSync(path.join(debugDir, file), 'utf8');

  /** Code only: prose in comments may legitimately say what the harness does NOT touch. */
  const code = (file: string) =>
    read(file)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  const ALLOWED_IMPORTS = new Set([
    'react',
    'react-native',
    '@react-native-async-storage/async-storage',
    '../connectivity/linkSigner',
    '../connectivity/p256Crypto',
    '../connectivity/protocol/base64url',
    '../connectivity/protocol/linkAuth',
    '../connectivity/protocol/rideCredential',
    './createDeviceHarness',
    './nativeSignerHarness',
    './NativeSignerDiagnosticsScreen',
  ]);

  it('imports only the signer adapter, protocol helpers, crypto and React Native', () => {
    for (const file of debugFiles) {
      const specifiers = [
        ...read(file).matchAll(/from '([^']+)'|require\('([^']+)'\)/g),
      ].map(m => m[1] ?? m[2]);
      for (const specifier of specifiers) {
        expect({
          file,
          specifier,
          allowed: ALLOWED_IMPORTS.has(specifier),
        }).toEqual({
          file,
          specifier,
          allowed: true,
        });
      }
    }
  });

  it('references no ride, backend, outbox, credential-issuing or live-routing code', () => {
    const forbidden = [
      /rideConnectivity/i,
      /persistentOutbox/i,
      /secureOutbox/i,
      /rideIdentityReconciliation/,
      /reliableDeliveryEngine/,
      /services\//,
      /AuthContext/,
      /axios/,
      /livekit/i,
      /\bfetch\(/,
      /API_URL/,
      /rideId/,
      /createRideCredentialVerifier/,
      /NearbyMesh/,
    ];
    for (const file of debugFiles) {
      for (const pattern of forbidden) {
        expect({
          file,
          pattern: String(pattern),
          hit: pattern.test(code(file)),
        }).toEqual({
          file,
          pattern: String(pattern),
          hit: false,
        });
      }
    }
  });

  it('calls releaseIdentity only inside the harness, never from the screen, wrapper or wiring', () => {
    for (const file of debugFiles) {
      const hits = (read(file).match(/\.releaseIdentity\(/g) ?? []).length;
      expect({ file, hasCall: hits > 0 }).toEqual({
        file,
        hasCall: file === 'nativeSignerHarness.ts',
      });
    }
  });

  it('the screen and wiring start nothing on their own (no effect, no automatic run)', () => {
    expect(read('NativeSignerDiagnosticsScreen.tsx')).not.toMatch(
      /useEffect|useLayoutEffect/,
    );
    expect(read('createDeviceHarness.ts')).not.toMatch(
      /\.(discover|createTestIdentity|releaseTestIdentity)\(/,
    );
  });

  it('index.js loads the harness only inside an __DEV__ branch, never statically', () => {
    const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    expect(index.match(/src\/debug/g)).toHaveLength(1);
    expect(index).toMatch(
      /__DEV__\s*\?\s*require\('\.\/src\/debug\/withSignerDiagnostics'\)/,
    );
    expect(index).not.toMatch(/import[^;]*debug/);
  });

  it('no production module imports the debug directory, and App.tsx is not involved', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full !== debugDir) {
            walk(full);
          }
        } else if (
          /\.(ts|tsx|js)$/.test(entry.name) &&
          /\/debug\//.test(
            fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
          )
        ) {
          offenders.push(full);
        }
      }
    };
    walk(path.join(root, 'src'));
    expect(offenders).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'App.tsx'), 'utf8')).not.toMatch(
      /debug|SignerDiagnostics/,
    );
  });

  it('the wrapper renders the modal only when __DEV__ and registers the menu item only when __DEV__', () => {
    const wrapper = read('withSignerDiagnostics.tsx');
    expect(wrapper).toMatch(/if \(!__DEV__ \|\| menuRegistered\)/);
    expect(wrapper).toMatch(/__DEV__ && open/);
  });

  it('keeps a bundle marker that the release-exclusion check can search for', () => {
    expect(HARNESS_BUNDLE_MARKER).toBe(
      'rideaze-native-signer-harness-marker-v1',
    );
    expect(read('NativeSignerDiagnosticsScreen.tsx')).toContain(
      'HARNESS_BUNDLE_MARKER',
    );
  });
});
