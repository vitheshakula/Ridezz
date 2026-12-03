import {
  createPersistentOutbox,
  type OutboxOriginScope,
  type PersistentOutbox,
  type PersistentOutboxSnapshotRecord,
  type PersistentOutboxStore,
} from '../src/connectivity/persistentOutbox';
import type { OutboxEntryView } from '../src/connectivity/rideIdentityReconciliation';
import { createRideMessage } from '../src/connectivity/protocol/rideMessage';

const NOW = 1_700_000_000_000;
const RIDE = '54321';
const OTHER_RIDE = '99999';
// Identity-derived origins of two different sessions that reused the same room code, plus a legacy
// random origin created before identities existed.
const NODE_S1 = 'node-session-1';
const NODE_S2 = 'node-session-2';
const LEGACY = 'legacy-random-origin';

function msg(
  id: string,
  originId: string,
  {
    rideId = RIDE,
    ttlMs = 30_000,
    priority = 'normal' as 'critical' | 'high' | 'normal' | 'low',
    now = NOW,
  } = {},
) {
  return createRideMessage({
    id,
    rideId,
    originId,
    type: 'sos',
    priority,
    payload: { secret: 'PAYLOAD-SECRET' },
    ttlMs,
    maxHops: 4,
    now,
  });
}

function memoryStore(): PersistentOutboxStore & { value: () => string | null } {
  let value: string | null = null;
  return {
    load: jest.fn(async () => value),
    save: jest.fn(async s => {
      value = s;
    }),
    value: () => value,
  };
}

async function fresh(store = memoryStore()): Promise<PersistentOutbox> {
  const outbox = createPersistentOutbox({ store, random: () => 0 });
  await outbox.initialize(NOW);
  return outbox;
}

const ids = (records: readonly { message: { id: string } }[]) =>
  records.map(r => r.message.id);
const scope = (originId: string): OutboxOriginScope => ({ originId });

describe('complete read-only snapshot', () => {
  it('includes retry-backoff, due and expired-but-unremoved records; due() hides the first', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('due', NODE_S1), undefined, NOW);
    await outbox.enqueue(msg('backoff', NODE_S1), undefined, NOW);
    await outbox.enqueue(msg('short', NODE_S1, { ttlMs: 10 }), undefined, NOW);
    await outbox.recordAttempt('backoff', NOW); // now waiting until NOW + 1000
    const later = NOW + 500;
    expect(ids(outbox.due(later, RIDE))).toEqual(['due']); // due-only view hides 'backoff' and 'short'
    const snap = outbox.snapshot();
    expect(snap.kind).toBe('complete_outbox_snapshot');
    expect(snap.records.map(r => r.messageId).sort()).toEqual([
      'backoff',
      'due',
      'short',
    ]);
    expect(snap.unreadable).toBe(0);
    expect(snap.records.length + snap.unreadable).toBe(outbox.size);
  });

  it('carries ids, ride, origin, expiry and retry metadata, and no payload or body', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('m1', NODE_S1), 'gateway-1', NOW);
    await outbox.recordAttempt('m1', NOW);
    const [record] = outbox.snapshot().records;
    expect(record).toEqual({
      messageId: 'm1',
      rideId: RIDE,
      originId: NODE_S1,
      expiresAt: NOW + 30_000,
      attempts: 1,
      nextAttemptAt: NOW + 1_000,
    });
    expect(JSON.stringify(outbox.snapshot())).not.toContain('PAYLOAD-SECRET');
    expect(JSON.stringify(outbox.snapshot())).not.toContain('gateway-1');
  });

  it('is structurally usable as reconciliation entry views', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('m1', NODE_S1), undefined, NOW);
    const views: readonly OutboxEntryView[] = outbox.snapshot().records;
    expect(views).toHaveLength(1);
  });

  it('is a frozen copy: mutating it cannot change the outbox', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('m1', NODE_S1), undefined, NOW);
    const snap = outbox.snapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.records)).toBe(true);
    expect(Object.isFrozen(snap.records[0])).toBe(true);
    expect(() => {
      (snap.records as PersistentOutboxSnapshotRecord[]).push(snap.records[0]);
    }).toThrow();
    try {
      (snap.records[0] as { originId: string }).originId = NODE_S2;
    } catch {
      // Strict mode throws; sloppy mode ignores. Either way the value must not change.
    }
    expect(snap.records[0].originId).toBe(NODE_S1);
    expect(outbox.snapshot().records[0].originId).toBe(NODE_S1);
    // A later change does not rewrite an earlier snapshot.
    await outbox.remove('m1');
    expect(snap.records).toHaveLength(1);
    expect(outbox.snapshot().records).toHaveLength(0);
  });

  it('records returned by due() cannot corrupt stored state either', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('m1', NODE_S1), undefined, NOW);
    const [rec] = outbox.due(NOW);
    try {
      (rec.message as { originId: string }).originId = 'tampered';
    } catch {
      // A frozen message is also fine.
    }
    expect(outbox.snapshot().records[0].originId).toBe(NODE_S1);
    expect(outbox.due(NOW)[0].message.originId).toBe(NODE_S1);
  });

  it('mutates nothing: retry counters, schedule, serialized store and size are unchanged', async () => {
    const store = memoryStore();
    const outbox = await fresh(store);
    await outbox.enqueue(msg('m1', NODE_S1), undefined, NOW);
    await outbox.recordAttempt('m1', NOW);
    const saves = (store.save as jest.Mock).mock.calls.length;
    const stored = store.value();
    const before = {
      size: outbox.size,
      revision: outbox.revision,
      next: outbox.nextAttemptAt(RIDE),
    };
    outbox.snapshot();
    outbox.snapshot();
    outbox.due(NOW + 5_000, RIDE, scope(NODE_S1));
    outbox.nextAttemptAt(RIDE, scope(NODE_S1));
    expect({
      size: outbox.size,
      revision: outbox.revision,
      next: outbox.nextAttemptAt(RIDE),
    }).toEqual(before);
    expect(store.value()).toBe(stored);
    expect((store.save as jest.Mock).mock.calls.length).toBe(saves); // no write from reads
    expect(outbox.snapshot().records[0].attempts).toBe(1);
  });

  it('revision changes on every mutation so a stale snapshot is detectable', async () => {
    const outbox = await fresh();
    const seen = new Set<number>([outbox.revision]);
    const step = () => {
      expect(seen.has(outbox.revision)).toBe(false);
      seen.add(outbox.revision);
    };
    await outbox.enqueue(msg('m1', NODE_S1, { ttlMs: 5_000 }), undefined, NOW);
    step();
    const snap = outbox.snapshot();
    expect(snap.revision).toBe(outbox.revision);
    await outbox.recordAttempt('m1', NOW);
    step();
    await outbox.enqueue(msg('m2', NODE_S1), undefined, NOW);
    step();
    await outbox.acknowledge('m2');
    step();
    await outbox.expire(NOW + 5_000);
    step();
    expect(snap.revision).not.toBe(outbox.revision); // the earlier snapshot is provably stale
    // Non-mutations leave it alone.
    const stable = outbox.revision;
    await outbox.remove('missing');
    await outbox.recordAttempt('missing', NOW);
    await outbox.expire(NOW);
    expect(outbox.revision).toBe(stable);
  });

  it('requires initialization like every other read', () => {
    const outbox = createPersistentOutbox({ store: memoryStore() });
    expect(() => outbox.snapshot()).toThrow('initialized');
  });
});

describe('origin-scoped due() and nextAttemptAt()', () => {
  async function multiOrigin() {
    const outbox = await fresh();
    await outbox.enqueue(msg('s1-a', NODE_S1), undefined, NOW);
    await outbox.enqueue(msg('s2-a', NODE_S2), undefined, NOW);
    await outbox.enqueue(msg('legacy-a', LEGACY), undefined, NOW);
    await outbox.enqueue(
      msg('other-ride', NODE_S1, { rideId: OTHER_RIDE }),
      undefined,
      NOW,
    );
    return outbox;
  }

  it('selects only the requested ride and origin', async () => {
    const outbox = await multiOrigin();
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S1)))).toEqual(['s1-a']);
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S2)))).toEqual(['s2-a']);
    expect(ids(outbox.due(NOW, RIDE, scope(LEGACY)))).toEqual(['legacy-a']);
    expect(ids(outbox.due(NOW, OTHER_RIDE, scope(NODE_S1)))).toEqual([
      'other-ride',
    ]);
    expect(ids(outbox.due(NOW, OTHER_RIDE, scope(NODE_S2)))).toEqual([]);
  });

  it("never includes a previous session's origin: a reused room code gives no cross-origin selection", async () => {
    const outbox = await multiOrigin();
    for (const rec of outbox.due(NOW, RIDE, scope(NODE_S2))) {
      expect(rec.message.originId).toBe(NODE_S2);
    }
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S2)))).not.toContain('s1-a');
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S2)))).not.toContain(
      'legacy-a',
    );
    // The unscoped call still sees everything for the ride (backward compatible).
    expect(ids(outbox.due(NOW, RIDE)).sort()).toEqual([
      'legacy-a',
      's1-a',
      's2-a',
    ]);
  });

  it('matches origin exactly: no prefix, case or whitespace tolerance', async () => {
    const outbox = await multiOrigin();
    for (const wrong of [
      'node-session',
      'NODE-SESSION-1',
      ' node-session-1',
      'node-session-1 ',
      'node-session-10',
    ]) {
      expect(outbox.due(NOW, RIDE, scope(wrong))).toEqual([]);
      expect(outbox.nextAttemptAt(RIDE, scope(wrong))).toBeUndefined();
    }
  });

  it('fails closed on an unusable scope instead of falling back to unscoped', async () => {
    const outbox = await multiOrigin();
    const bad: unknown[] = [
      { originId: undefined },
      { originId: '' },
      { originId: null },
      { originId: 7 },
      {},
      null,
    ];
    for (const origin of bad) {
      expect(outbox.due(NOW, RIDE, origin as never)).toEqual([]);
      expect(outbox.nextAttemptAt(RIDE, origin as never)).toBeUndefined();
    }
    // A scope without a ride selects nothing either.
    expect(outbox.due(NOW, undefined, scope(NODE_S1))).toEqual([]);
    expect(outbox.nextAttemptAt(undefined, scope(NODE_S1))).toBeUndefined();
  });

  it('preserves retry timing, TTL and ordering inside the scope', async () => {
    const outbox = await fresh();
    await outbox.enqueue(
      msg('low', NODE_S1, { priority: 'low' }),
      undefined,
      NOW,
    );
    await outbox.enqueue(
      msg('crit', NODE_S1, { priority: 'critical' }),
      undefined,
      NOW,
    );
    await outbox.enqueue(msg('retry', NODE_S1), undefined, NOW);
    await outbox.enqueue(
      msg('foreign', NODE_S2, { priority: 'critical' }),
      undefined,
      NOW,
    );
    await outbox.recordAttempt('retry', NOW); // backoff until NOW + 1000
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S1)))).toEqual(['crit', 'low']);
    expect(ids(outbox.due(NOW + 999, RIDE, scope(NODE_S1)))).toEqual([
      'crit',
      'low',
    ]);
    expect(ids(outbox.due(NOW + 1_000, RIDE, scope(NODE_S1)))).toEqual([
      'crit',
      'retry',
      'low',
    ]);
    // Scoped ordering is the unscoped ordering restricted to the origin.
    const unscoped = ids(outbox.due(NOW + 1_000, RIDE)).filter(
      id => id !== 'foreign',
    );
    expect(ids(outbox.due(NOW + 1_000, RIDE, scope(NODE_S1)))).toEqual(
      unscoped,
    );
    // TTL boundary is half-open at expiresAt.
    expect(ids(outbox.due(NOW + 29_999, RIDE, scope(NODE_S1)))).toHaveLength(3);
    expect(outbox.due(NOW + 30_000, RIDE, scope(NODE_S1))).toEqual([]);
  });

  it('nextAttemptAt is scoped, includes retry-waiting records and keeps unscoped behaviour', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('s1', NODE_S1), undefined, NOW);
    await outbox.recordAttempt('s1', NOW); // NOW + 1000
    await outbox.enqueue(msg('s2', NODE_S2), undefined, NOW + 10); // due at NOW + 10
    expect(outbox.nextAttemptAt(RIDE, scope(NODE_S1))).toBe(NOW + 1_000);
    expect(outbox.nextAttemptAt(RIDE, scope(NODE_S2))).toBe(NOW + 10);
    expect(outbox.nextAttemptAt(RIDE)).toBe(NOW + 10);
    expect(outbox.nextAttemptAt()).toBe(NOW + 10);
    expect(outbox.nextAttemptAt(OTHER_RIDE)).toBeUndefined();
    expect(outbox.nextAttemptAt(RIDE, scope('nobody'))).toBeUndefined();
  });

  it('existing callers are unaffected: unscoped due() and nextAttemptAt() behave as before', async () => {
    const outbox = await multiOrigin();
    expect(ids(outbox.due(NOW)).sort()).toEqual([
      'legacy-a',
      'other-ride',
      's1-a',
      's2-a',
    ]);
    expect(ids(outbox.due(NOW, OTHER_RIDE))).toEqual(['other-ride']);
    expect(outbox.due(NOW, OTHER_RIDE)[0]).toMatchObject({
      attempts: 0,
      nextAttemptAt: NOW,
    });
    expect(outbox.originIdForRide(RIDE)).toBe(NODE_S1); // G2 unchanged: first record's origin
  });
});

describe('legacy and previous-session records are retained, never reassigned or deleted', () => {
  it('scoped reads and snapshots delete or rewrite nothing', async () => {
    const store = memoryStore();
    const outbox = await fresh(store);
    await outbox.enqueue(msg('legacy', LEGACY), undefined, NOW);
    await outbox.enqueue(msg('old-session', NODE_S1), undefined, NOW);
    const stored = store.value();
    outbox.due(NOW, RIDE, scope(NODE_S2));
    outbox.snapshot();
    expect(outbox.size).toBe(2);
    expect(store.value()).toBe(stored);
    expect(
      outbox
        .snapshot()
        .records.map(r => r.originId)
        .sort(),
    ).toEqual([LEGACY, NODE_S1].sort());
  });

  it('legacy records follow their own TTL: still pending until expire() removes them', async () => {
    const outbox = await fresh();
    await outbox.enqueue(
      msg('legacy', LEGACY, { ttlMs: 1_000 }),
      undefined,
      NOW,
    );
    expect(outbox.due(NOW + 500, RIDE, scope(NODE_S2))).toEqual([]);
    expect(outbox.snapshot().records).toHaveLength(1);
    expect(outbox.due(NOW + 1_500, RIDE, scope(LEGACY))).toEqual([]); // expired: not deliverable
    expect(outbox.snapshot().records).toHaveLength(1); // but not removed by reading
    expect(await outbox.expire(NOW + 1_500)).toEqual([
      { messageId: 'legacy', expiresAt: NOW + 1_000 },
    ]);
    expect(outbox.snapshot().records).toHaveLength(0);
  });
});

describe('acknowledgement and expiry semantics are unchanged', () => {
  it('a record stays pending (and visible) until acknowledged; old acknowledgements remove nothing else', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('a', NODE_S1), undefined, NOW);
    await outbox.enqueue(msg('b', NODE_S2), undefined, NOW);
    expect(
      outbox
        .snapshot()
        .records.map(r => r.messageId)
        .sort(),
    ).toEqual(['a', 'b']);
    expect(await outbox.acknowledge('a')).toBe(true);
    expect(await outbox.acknowledge('a')).toBe(false); // an old or duplicate ACK is a no-op
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S1)))).toEqual([]);
    expect(ids(outbox.due(NOW, RIDE, scope(NODE_S2)))).toEqual(['b']);
    expect(outbox.snapshot().records.map(r => r.messageId)).toEqual(['b']);
  });

  it('recordAttempt exhaustion and expiry still remove the record from snapshots', async () => {
    const outbox = createPersistentOutbox({
      store: memoryStore(),
      maxAttempts: 2,
      random: () => 0,
    });
    await outbox.initialize(NOW);
    await outbox.enqueue(msg('x', NODE_S1), undefined, NOW);
    await outbox.recordAttempt('x', NOW);
    expect(outbox.snapshot().records[0].attempts).toBe(1);
    expect((await outbox.recordAttempt('x', NOW + 1_000)).state).toBe(
      'exhausted',
    );
    expect(outbox.snapshot().records).toEqual([]);
  });
});

describe('persistence format and restart', () => {
  it('the serialized store format is unchanged and carries no snapshot or revision data', async () => {
    const store = memoryStore();
    const outbox = await fresh(store);
    await outbox.enqueue(msg('m1', NODE_S1), 'gateway-1', NOW);
    await outbox.recordAttempt('m1', NOW);
    outbox.snapshot();
    const parsed = JSON.parse(store.value() as string) as Record<
      string,
      unknown
    >[];
    expect(parsed).toHaveLength(1);
    expect(Object.keys(parsed[0]).sort()).toEqual([
      'attempts',
      'destinationGatewayId',
      'nextAttemptAt',
      'wireMessage',
    ]);
    expect(store.value()).not.toContain('revision');
    expect(store.value()).not.toContain('complete_outbox_snapshot');
  });

  it('after restart the snapshot and scoped selection are restored identically', async () => {
    const store = memoryStore();
    const first = await fresh(store);
    await first.enqueue(msg('s1', NODE_S1), undefined, NOW);
    await first.enqueue(msg('s2', NODE_S2), undefined, NOW);
    await first.enqueue(msg('legacy', LEGACY), undefined, NOW);
    await first.recordAttempt('s1', NOW);
    const second = createPersistentOutbox({ store, random: () => 0 });
    await second.initialize(NOW + 1);
    expect(second.snapshot().records).toEqual(first.snapshot().records);
    expect(
      second.snapshot().records.find(r => r.messageId === 's1'),
    ).toMatchObject({ attempts: 1, nextAttemptAt: NOW + 1_000 });
    expect(ids(second.due(NOW + 1, RIDE, scope(NODE_S2)))).toEqual(['s2']);
    expect(second.due(NOW + 1, RIDE, scope(NODE_S1))).toEqual([]); // still backing off after restart
    expect(ids(second.due(NOW + 1_000, RIDE, scope(NODE_S1)))).toEqual(['s1']);
    expect(second.revision).not.toBe(first.revision); // revision is per instance, not persisted
  });
});

describe('boundary conditions', () => {
  it('an empty outbox gives an empty complete snapshot', async () => {
    const outbox = await fresh();
    expect(outbox.snapshot()).toMatchObject({
      kind: 'complete_outbox_snapshot',
      records: [],
      unreadable: 0,
    });
    expect(outbox.due(NOW, RIDE, scope(NODE_S1))).toEqual([]);
    expect(outbox.nextAttemptAt(RIDE, scope(NODE_S1))).toBeUndefined();
  });

  it('a full-capacity outbox is enumerated completely', async () => {
    const outbox = createPersistentOutbox({
      store: memoryStore(),
      capacity: 3,
    });
    await outbox.initialize(NOW);
    for (const i of [1, 2, 3]) {
      await outbox.enqueue(
        msg(`m${i}`, i % 2 ? NODE_S1 : NODE_S2),
        undefined,
        NOW,
      );
    }
    expect(await outbox.enqueue(msg('m4', NODE_S1), undefined, NOW)).toEqual({
      accepted: false,
      reason: 'queue_full',
    });
    expect(outbox.snapshot().records).toHaveLength(3);
  });

  it('the expiry boundary: due until expiresAt - 1, snapshot until removed', async () => {
    const outbox = await fresh();
    await outbox.enqueue(msg('m', NODE_S1, { ttlMs: 100 }), undefined, NOW);
    expect(outbox.due(NOW + 99, RIDE, scope(NODE_S1))).toHaveLength(1);
    expect(outbox.due(NOW + 100, RIDE, scope(NODE_S1))).toHaveLength(0);
    expect(outbox.snapshot().records[0].expiresAt).toBe(NOW + 100);
  });
});
