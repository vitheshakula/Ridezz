/**
 * Wires the native signer harness to THIS device: the real `RideazeLinkSigner` bridge through the
 * existing adapter, the repository's P-256 verifier, secure random bytes and AsyncStorage for the
 * single test-identity record. Debug-only (see index.js); nothing here touches a ride.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import { createDefaultLinkSigner } from '../connectivity/linkSigner';
import { p256RuntimeCrypto } from '../connectivity/p256Crypto';
import {
  HARNESS_STORAGE_KEY,
  createNativeSignerHarness,
  type HarnessStore,
  type NativeSignerHarness,
} from './nativeSignerHarness';

/** Secure bytes only: if the platform has no getRandomValues the harness refuses to run. */
export function secureRandomBytes(length: number): Uint8Array {
  const source = (globalThis as { crypto?: { getRandomValues?: unknown } })
    .crypto;
  if (!source || typeof source.getRandomValues !== 'function') {
    throw new Error('No secure random source');
  }
  const bytes = new Uint8Array(length);
  (source.getRandomValues as (array: Uint8Array) => Uint8Array).call(
    source,
    bytes,
  );
  return bytes;
}

export const asyncStorageHarnessStore: HarnessStore = Object.freeze({
  read: () => AsyncStorage.getItem(HARNESS_STORAGE_KEY),
  write: (value: string) => AsyncStorage.setItem(HARNESS_STORAGE_KEY, value),
  clear: () => AsyncStorage.removeItem(HARNESS_STORAGE_KEY),
});

export function createDeviceHarness(): NativeSignerHarness {
  return createNativeSignerHarness({
    platform: Platform.OS,
    native: NativeModules.RideazeLinkSigner,
    signer: createDefaultLinkSigner(p256RuntimeCrypto),
    crypto: p256RuntimeCrypto,
    randomBytes: secureRandomBytes,
    nowMs: () =>
      typeof performance !== 'undefined' ? performance.now() : Date.now(),
    store: asyncStorageHarnessStore,
  });
}
