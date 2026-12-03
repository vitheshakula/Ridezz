import type { RideMessage } from './protocol/rideMessage';
import { isRideMessageExpired } from './protocol/rideMessage';
import { parseRideMessage, serializeRideMessage } from './protocol/rideMessageCodec';

export const OUTBOX_DEFAULT_CAPACITY = 100;
export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;
export const OUTBOX_DEFAULT_BASE_DELAY_MS = 1_000;
export const OUTBOX_DEFAULT_MAX_DELAY_MS = 60_000;

const PRIORITY_ORDER = Object.freeze({ critical: 0, high: 1, normal: 2, low: 3 });

export interface PersistentOutboxStore {
  /** Implementations must provide encryption at rest; plaintext stores are test-only. */
  load(): Promise<string | null>;
  save(serialized: string): Promise<void>;
}

export interface PersistentOutboxRecord {
  readonly message: RideMessage;
  readonly destinationGatewayId?: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

interface StoredRecord {
  readonly wireMessage: string;
  readonly destinationGatewayId?: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

/**
 * One pending record as seen by a read-only snapshot. Deliberately NOT a `PersistentOutboxRecord`:
 * no message body, payload, signature or gateway is exposed, only what an ownership or retry
 * decision needs. The field names match the reconciliation module's `OutboxEntryView`, so entries
 * can be passed to it as they are. There is no session ID: stored records never had one.
 */
export interface PersistentOutboxSnapshotRecord {
  readonly messageId: string;
  readonly rideId: string;
  readonly originId: string;
  readonly expiresAt: number;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

/**
 * A complete, read-only enumeration of EVERY record the outbox holds: due now, waiting in retry
 * backoff, and expired but not yet removed. It is a different shape from `due()` on purpose, so it
 * cannot be mistaken for a due-only list.
 *
 * It is a point-in-time copy. Nothing about it is a lock: `revision` identifies the state it was
 * taken from, and the outbox may change immediately afterwards (compare `outbox.revision`). On its
 * own it does NOT prove that releasing an identity is safe.
 */
export interface PersistentOutboxSnapshot {
  readonly kind: 'complete_outbox_snapshot';
  /** `outbox.revision` when taken. Any later mutation makes the outbox's revision differ. */
  readonly revision: number;
  readonly records: readonly PersistentOutboxSnapshotRecord[];
  /** Held records whose stored message could not be decoded. Normally 0; never silently omitted:
   * `records.length + unreadable` is the outbox size at `revision`. */
  readonly unreadable: number;
}

/**
 * Selects records by their message's `originId`. Presence of this object is what makes a call
 * scoped: `{ originId: undefined }` or an empty or non-string value selects NOTHING (fail closed)
 * rather than falling back to an unscoped call. The origin is a local selector for records this
 * device authored, not proof of any peer's identity. Requires a ride ID.
 */
export interface OutboxOriginScope {
  readonly originId: string;
}

export type OutboxEnqueueResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: 'duplicate' | 'queue_full' | 'expired' | 'invalid' };

export type OutboxAttemptResult =
  | { readonly state: 'scheduled'; readonly nextAttemptAt: number; readonly attempts: number }
  | { readonly state: 'exhausted'; readonly attempts: number }
  | { readonly state: 'missing' | 'expired' };

export interface PersistentOutbox {
  initialize(now: number): Promise<{ readonly recovered: number; readonly corrupted: boolean }>;
  enqueue(
    message: RideMessage,
    destinationGatewayId: string | undefined,
    now: number,
  ): Promise<OutboxEnqueueResult>;
  /**
   * Records eligible for delivery at `now`. Optional `rideId` narrows to a ride. An `origin` scope
   * (which requires `rideId`) narrows further to records whose message origin equals
   * `origin.originId` exactly; a scope without a ride or with an unusable origin yields `[]`.
   * Unscoped behaviour is unchanged. Ordering, backoff and TTL rules are the same either way.
   */
  due(now: number, rideId?: string, origin?: OutboxOriginScope): readonly PersistentOutboxRecord[];
  /** Earliest `nextAttemptAt`, optionally for one ride and (scoped, as for `due`) one origin. */
  nextAttemptAt(rideId?: string, origin?: OutboxOriginScope): number | undefined;
  /** Complete read-only enumeration (see `PersistentOutboxSnapshot`). Mutates nothing. */
  snapshot(): PersistentOutboxSnapshot;
  /** Changes on every mutation of the held records; in memory only, never persisted. */
  readonly revision: number;
  originIdForRide(rideId: string): string | undefined;
  recordAttempt(messageId: string, now: number): Promise<OutboxAttemptResult>;
  acknowledge(messageId: string): Promise<boolean>;
  remove(messageId: string): Promise<boolean>;
  expire(now: number): Promise<readonly { readonly messageId: string; readonly expiresAt: number }[]>;
  readonly size: number;
}

function validStoredRecord(value: unknown, now: number): StoredRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.wireMessage !== 'string' ||
    !Number.isSafeInteger(record.attempts) ||
    (record.attempts as number) < 0 ||
    !Number.isSafeInteger(record.nextAttemptAt) ||
    (record.nextAttemptAt as number) < 0 ||
    (record.destinationGatewayId !== undefined &&
      (typeof record.destinationGatewayId !== 'string' || record.destinationGatewayId.length === 0))
  ) {
    return null;
  }
  // Parse at creation time to retain records that are valid but currently expired; expire() owns
  // removal and reports their IDs. Structural validation still uses the canonical codec.
  const parsed = JSON.parse(record.wireMessage) as { createdAt?: unknown };
  const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : now;
  if (!parseRideMessage(record.wireMessage, Math.max(0, createdAt))) {
    return null;
  }
  return {
    wireMessage: record.wireMessage,
    ...(record.destinationGatewayId !== undefined && {
      destinationGatewayId: record.destinationGatewayId,
    }),
    attempts: record.attempts as number,
    nextAttemptAt: record.nextAttemptAt as number,
  };
}

export function createPersistentOutbox({
  store,
  capacity = OUTBOX_DEFAULT_CAPACITY,
  maxAttempts = OUTBOX_DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = OUTBOX_DEFAULT_BASE_DELAY_MS,
  maxDelayMs = OUTBOX_DEFAULT_MAX_DELAY_MS,
  random = Math.random,
}: {
  readonly store: PersistentOutboxStore;
  readonly capacity?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
}): PersistentOutbox {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new RangeError('Outbox capacity must be a positive integer');
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError('Outbox maxAttempts must be a positive integer');
  }
  if (
    !Number.isSafeInteger(baseDelayMs) ||
    baseDelayMs <= 0 ||
    !Number.isSafeInteger(maxDelayMs) ||
    maxDelayMs < baseDelayMs
  ) {
    throw new RangeError('Outbox retry delays are invalid');
  }

  const records = new Map<string, StoredRecord>();
  let initialized = false;
  let revision = 0;

  /** The ride and origin match for a scoped call; unusable scopes match nothing (null). */
  const scopeMatcher = (
    rideId: string | undefined,
    origin: OutboxOriginScope | undefined,
  ): ((message: RideMessage) => boolean) | null => {
    if (origin === undefined) {
      return rideId === undefined ? () => true : message => message.rideId === rideId;
    }
    const originId = typeof origin === 'object' && origin !== null ? origin.originId : undefined;
    if (typeof rideId !== 'string' || typeof originId !== 'string' || originId === '') {
      return null;
    }
    return message => message.rideId === rideId && message.originId === originId;
  };

  const persist = async (): Promise<void> => {
    await store.save(JSON.stringify([...records.values()]));
  };

  const decode = (record: StoredRecord): PersistentOutboxRecord | null => {
    const raw = JSON.parse(record.wireMessage) as { createdAt?: unknown };
    const at = typeof raw.createdAt === 'number' ? raw.createdAt : 0;
    const message = parseRideMessage(record.wireMessage, at);
    return message ? Object.freeze({ message, destinationGatewayId: record.destinationGatewayId, attempts: record.attempts, nextAttemptAt: record.nextAttemptAt }) : null;
  };

  const requireInitialized = (): void => {
    if (!initialized) {
      throw new Error('Persistent outbox must be initialized before use');
    }
  };

  return {
    async initialize(now): Promise<{ recovered: number; corrupted: boolean }> {
      records.clear();
      revision += 1;
      let corrupted = false;
      try {
        const serialized = await store.load();
        if (serialized !== null) {
          const parsed = JSON.parse(serialized) as unknown;
          if (!Array.isArray(parsed)) {
            corrupted = true;
          } else {
            for (const candidate of parsed) {
              const record = validStoredRecord(candidate, now);
              if (!record) {
                corrupted = true;
                continue;
              }
              const decoded = decode(record);
              if (!decoded || records.has(decoded.message.id) || records.size >= capacity) {
                corrupted = true;
                continue;
              }
              records.set(decoded.message.id, record);
            }
          }
        }
      } catch {
        corrupted = true;
      }
      initialized = true;
      revision += 1;
      if (corrupted) {
        await persist();
      }
      return { recovered: records.size, corrupted };
    },

    async enqueue(message, destinationGatewayId, now): Promise<OutboxEnqueueResult> {
      requireInitialized();
      if (records.has(message.id)) {
        return { accepted: false, reason: 'duplicate' };
      }
      if (records.size >= capacity) {
        return { accepted: false, reason: 'queue_full' };
      }
      if (isRideMessageExpired(message, now)) {
        return { accepted: false, reason: 'expired' };
      }
      let wireMessage: string;
      try {
        wireMessage = serializeRideMessage(message);
      } catch {
        return { accepted: false, reason: 'invalid' };
      }
      records.set(message.id, { wireMessage, destinationGatewayId, attempts: 0, nextAttemptAt: now });
      revision += 1;
      await persist();
      return { accepted: true };
    },

    due(now, rideId, origin): readonly PersistentOutboxRecord[] {
      requireInitialized();
      const due: PersistentOutboxRecord[] = [];
      const matches = scopeMatcher(rideId, origin);
      if (matches === null) {
        return Object.freeze(due);
      }
      for (const record of records.values()) {
        const decoded = decode(record);
        if (
          decoded &&
          matches(decoded.message) &&
          !isRideMessageExpired(decoded.message, now) &&
          record.nextAttemptAt <= now
        ) {
          due.push(decoded);
        }
      }
      due.sort((a, b) =>
        PRIORITY_ORDER[a.message.priority] - PRIORITY_ORDER[b.message.priority] ||
        a.nextAttemptAt - b.nextAttemptAt ||
        a.message.createdAt - b.message.createdAt ||
        a.message.id.localeCompare(b.message.id),
      );
      return Object.freeze(due);
    },

    nextAttemptAt(rideId, origin): number | undefined {
      requireInitialized();
      let next: number | undefined;
      const matches = scopeMatcher(rideId, origin);
      if (matches === null) {
        return undefined;
      }
      for (const record of records.values()) {
        if (rideId !== undefined || origin !== undefined) {
          const decoded = decode(record);
          if (!decoded || !matches(decoded.message)) {
            continue;
          }
        }
        next = next === undefined ? record.nextAttemptAt : Math.min(next, record.nextAttemptAt);
      }
      return next;
    },

    snapshot(): PersistentOutboxSnapshot {
      requireInitialized();
      const entries: PersistentOutboxSnapshotRecord[] = [];
      let unreadable = 0;
      for (const record of records.values()) {
        const decoded = decode(record);
        if (!decoded) {
          unreadable += 1;
          continue;
        }
        entries.push(
          Object.freeze({
            messageId: decoded.message.id,
            rideId: decoded.message.rideId,
            originId: decoded.message.originId,
            expiresAt: decoded.message.expiresAt,
            attempts: record.attempts,
            nextAttemptAt: record.nextAttemptAt,
          }),
        );
      }
      return Object.freeze({
        kind: 'complete_outbox_snapshot',
        revision,
        records: Object.freeze(entries),
        unreadable,
      });
    },

    originIdForRide(rideId): string | undefined {
      requireInitialized();
      for (const record of records.values()) {
        const decoded = decode(record);
        if (decoded?.message.rideId === rideId) {
          return decoded.message.originId;
        }
      }
      return undefined;
    },

    async recordAttempt(messageId, now): Promise<OutboxAttemptResult> {
      requireInitialized();
      const record = records.get(messageId);
      if (!record) {
        return { state: 'missing' };
      }
      revision += 1;
      const decoded = decode(record);
      if (!decoded || isRideMessageExpired(decoded.message, now)) {
        records.delete(messageId);
        await persist();
        return { state: 'expired' };
      }
      const attempts = record.attempts + 1;
      if (attempts >= maxAttempts) {
        records.delete(messageId);
        await persist();
        return { state: 'exhausted', attempts };
      }
      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
      const jitter = Math.floor(exponential * 0.2 * Math.max(0, Math.min(1, random())));
      const nextAttemptAt = now + exponential + jitter;
      records.set(messageId, { ...record, attempts, nextAttemptAt });
      await persist();
      return { state: 'scheduled', attempts, nextAttemptAt };
    },

    async acknowledge(messageId): Promise<boolean> {
      return this.remove(messageId);
    },

    async remove(messageId): Promise<boolean> {
      requireInitialized();
      const removed = records.delete(messageId);
      if (removed) {
        revision += 1;
        await persist();
      }
      return removed;
    },

    async expire(now): Promise<readonly { readonly messageId: string; readonly expiresAt: number }[]> {
      requireInitialized();
      const expired: { messageId: string; expiresAt: number }[] = [];
      for (const [messageId, record] of records) {
        const decoded = decode(record);
        if (!decoded || isRideMessageExpired(decoded.message, now)) {
          records.delete(messageId);
          expired.push({ messageId, expiresAt: decoded?.message.expiresAt ?? now });
        }
      }
      if (expired.length > 0) {
        revision += 1;
        await persist();
      }
      return Object.freeze(expired);
    },

    get size(): number {
      return records.size;
    },

    get revision(): number {
      return revision;
    },
  };
}
