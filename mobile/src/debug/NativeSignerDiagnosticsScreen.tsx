/**
 * Debug-only screen for the native link signer harness. It shows PASS / FAIL / NOT RUN per check
 * and sanitized detail only. It never starts anything by itself: every action is a button press,
 * and releasing the test identity needs two deliberate taps.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { createDeviceHarness } from './createDeviceHarness';
import {
  DIAGNOSTIC_ORDER,
  DIAGNOSTIC_TITLES,
  formatResult,
  HARNESS_BUNDLE_MARKER,
  RELEASE_CONFIRMATION,
  type DiagnosticId,
  type DiagnosticResult,
  type DiagnosticStatus,
  type NativeSignerHarness,
  type TestIdentityView,
} from './nativeSignerHarness';

// One harness per JS runtime: a force-stop and relaunch starts a new one (the restart check relies
// on that), while closing and reopening this screen keeps it.
let sharedHarness: NativeSignerHarness | null = null;
const harnessForThisLaunch = (): NativeSignerHarness => {
  if (sharedHarness === null) {
    sharedHarness = createDeviceHarness();
  }
  return sharedHarness;
};

const STATUS_COLOR: Record<DiagnosticStatus, string> = {
  PASS: '#1b8a3a',
  FAIL: '#c62828',
  NOT_RUN: '#6b6b6b',
};

const ACTIONS: readonly { id: DiagnosticId; label: string }[] = [
  { id: 'discovery', label: 'A. Discover bridge' },
  { id: 'identity', label: 'B. Create test identity' },
  { id: 'signing', label: 'C. Sign + verify' },
  { id: 'restart', label: 'D. Check after restart' },
  { id: 'errors', label: 'E. Error mapping' },
  { id: 'latency', label: 'G. Latency' },
];

export function NativeSignerDiagnosticsScreen({
  onClose,
}: {
  onClose: () => void;
}) {
  const harness = useMemo(harnessForThisLaunch, []);
  const [results, setResults] = useState<readonly DiagnosticResult[]>(() =>
    harness.results(),
  );
  const [identity, setIdentity] = useState<TestIdentityView | null>(null);
  const [running, setRunning] = useState<DiagnosticId | null>(null);
  const [armed, setArmed] = useState(false);
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    setResults(harness.results());
    setIdentity(await harness.testIdentity());
  }, [harness]);

  const run = useCallback(
    async (id: DiagnosticId, action: () => Promise<DiagnosticResult>) => {
      setRunning(id);
      try {
        // Sanitized text only (see formatResult); `adb logcat -s ReactNativeJS` captures it.
        console.log(`[SignerHarness]\n${formatResult(await action())}`);
      } finally {
        setRunning(null);
        await refresh();
      }
    },
    [refresh],
  );

  const actionFor = (id: DiagnosticId): (() => Promise<DiagnosticResult>) => {
    switch (id) {
      case 'discovery':
        return harness.discover;
      case 'identity':
        return harness.createTestIdentity;
      case 'signing':
        return harness.signAndVerify;
      case 'restart':
        return harness.verifyAfterRestart;
      case 'errors':
        return harness.checkErrorMapping;
      default:
        return harness.measureLatency;
    }
  };

  const onReleasePress = () => {
    if (!armed) {
      setArmed(true);
      armTimer.current = setTimeout(() => setArmed(false), 6000);
      return;
    }
    if (armTimer.current !== null) {
      clearTimeout(armTimer.current);
    }
    setArmed(false);
    run('release', () => harness.releaseTestIdentity(RELEASE_CONFIRMATION));
  };

  return (
    <View style={styles.root} accessibilityLabel={HARNESS_BUNDLE_MARKER}>
      <View style={styles.header}>
        <Text style={styles.title}>Native signer diagnostics</Text>
        <Pressable onPress={onClose} accessibilityRole="button">
          <Text style={styles.close}>Close</Text>
        </Pressable>
      </View>
      <Text style={styles.warning}>
        Debug build only. Uses disposable test identities; never joins a ride or
        touches real ride identities. Nothing is cleaned up automatically.
      </Text>
      <Text style={styles.identity}>
        Test identity:{' '}
        {identity ? `${identity.session} / ${identity.node}` : 'none'}
      </Text>
      <ScrollView contentContainerStyle={styles.body}>
        <View style={styles.buttons}>
          {ACTIONS.map(({ id, label }) => (
            <Pressable
              key={id}
              style={[styles.button, running !== null && styles.disabled]}
              disabled={running !== null}
              onPress={() => run(id, actionFor(id))}
              accessibilityRole="button"
            >
              <Text style={styles.buttonText}>
                {running === id ? 'Running…' : label}
              </Text>
            </Pressable>
          ))}
          <Pressable
            style={[
              styles.button,
              styles.danger,
              running !== null && styles.disabled,
            ]}
            disabled={running !== null}
            onPress={onReleasePress}
            accessibilityRole="button"
          >
            <Text style={styles.buttonText}>
              {armed
                ? 'TAP AGAIN to release the TEST identity'
                : 'F. Release test identity'}
            </Text>
          </Pressable>
        </View>
        {DIAGNOSTIC_ORDER.map(id => {
          const result = results.find(r => r.id === id);
          if (!result) {
            return null;
          }
          return (
            <View key={id} style={styles.card}>
              <Text style={styles.cardTitle}>{DIAGNOSTIC_TITLES[id]}</Text>
              <Text
                style={[styles.status, { color: STATUS_COLOR[result.status] }]}
              >
                {result.status.replace('_', ' ')} — {result.summary}
              </Text>
              {result.checks.map(check => (
                <Text key={check.name} style={styles.line}>
                  {check.ok === null ? '– ' : check.ok ? '✓ ' : '✗ '}
                  {check.name}
                  {check.note ? ` (${check.note})` : ''}
                </Text>
              ))}
              {result.metrics ? (
                <Text style={styles.line}>
                  One run on this device only; not representative of production
                  performance.
                </Text>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#ffffff', paddingTop: 40 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  title: { fontSize: 18, fontWeight: '700', color: '#111111' },
  close: { fontSize: 16, color: '#0b57d0' },
  warning: { margin: 16, marginBottom: 8, color: '#8a4b00', fontSize: 12 },
  identity: {
    marginHorizontal: 16,
    marginBottom: 8,
    color: '#333333',
    fontSize: 12,
  },
  body: { padding: 16, paddingTop: 0 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  button: {
    backgroundColor: '#0b57d0',
    borderRadius: 6,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  danger: { backgroundColor: '#8e1c1c' },
  disabled: { opacity: 0.5 },
  buttonText: { color: '#ffffff', fontSize: 13 },
  card: {
    borderWidth: 1,
    borderColor: '#d0d0d0',
    borderRadius: 6,
    padding: 10,
    marginBottom: 10,
  },
  cardTitle: { fontWeight: '700', color: '#111111' },
  status: { marginVertical: 4, fontWeight: '600' },
  line: { fontSize: 12, color: '#222222' },
});
