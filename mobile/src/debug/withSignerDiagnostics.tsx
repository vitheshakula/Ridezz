/**
 * Wraps the root component of a DEBUG build with the native signer diagnostics: a React Native dev
 * menu item opens the screen in a modal over the app. index.js loads this module only under
 * `__DEV__`, which Metro replaces with `false` for release bundles and then drops the dead branch,
 * so a release bundle contains none of it (see the Windows guide for how to verify that).
 */

import React, { useEffect, useState } from 'react';
import { DevSettings, Modal } from 'react-native';
import { NativeSignerDiagnosticsScreen } from './NativeSignerDiagnosticsScreen';

let openDiagnostics: (() => void) | null = null;
let menuRegistered = false;

function registerMenuItem(): void {
  if (!__DEV__ || menuRegistered) {
    return;
  }
  menuRegistered = true;
  DevSettings.addMenuItem('Rideaze: native signer diagnostics', () =>
    openDiagnostics?.(),
  );
}

export function withSignerDiagnostics<P extends object>(
  Wrapped: React.ComponentType<P>,
): React.ComponentType<P> {
  function WithSignerDiagnostics(props: P) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
      registerMenuItem();
      openDiagnostics = () => setOpen(true);
      return () => {
        openDiagnostics = null;
      };
    }, []);
    return (
      <>
        <Wrapped {...props} />
        {__DEV__ && open ? (
          <Modal
            visible
            animationType="slide"
            onRequestClose={() => setOpen(false)}
          >
            <NativeSignerDiagnosticsScreen onClose={() => setOpen(false)} />
          </Modal>
        ) : null}
      </>
    );
  }
  return WithSignerDiagnostics;
}
