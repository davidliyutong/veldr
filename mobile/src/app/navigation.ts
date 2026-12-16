// @state mobile-navigation | Page and pairing generation | hub switch or replacement | start a fresh history branch | retire earlier destinations without deleting pairing data | Current user navigation
// @state-input mobile-sessions | A different pairing retires earlier browser history destinations
// The app's navigation on the store's stack (state/mobileStore.ts `nav`):
// entering and leaving places, through the browser's history while the app
// shows (useNavHistory), on the store alone before (a test that renders no
// app).
import { activeNamespace } from '../state/pairing.ts';
import { useEffect } from 'react';
import { useMobileStore } from '../state/mobileStore.ts';
import { HOME_STACK, NavHistory, popTo, pushEntry, type NavEntry } from './nav.ts';
import { samePairing } from '../storage/index.ts';
import { stopSelecting, useSelectMode } from './selectMode.ts';

let bound: NavHistory | null = null;

const store = () => useMobileStore.getState();

/** Enters entry (a history entry of its own). */
export function navigate(entry: NavEntry): void {
  if (bound) bound.push(entry);
  else store().setNav(pushEntry(store().nav, entry));
}

/** Leaves the place on top, as the back gesture does. */
export function navigateBack(): void {
  if (bound) bound.back();
  else store().setNav(popTo(store().nav, store().nav.length - 2));
}

/** Leaves every place down to the home list. */
export function navigateHome(): void {
  if (bound) bound.backTo(0);
  else store().setNav(HOME_STACK);
}

/** The address the app is shown at, a deep link's query read and dropped:
 * a reload does not open it again. */
function plainUrl(): string | undefined {
  if (typeof window === 'undefined' || !window.location?.search) return undefined;
  return window.location.pathname + window.location.hash;
}

/** Keeps the store's stack in step with the browser's history while the
 * app is mounted (the places already entered become history entries, else
 * those the history's entry holds: a reload's); switching Hubs goes back to
 * the home list. */
export function useNavHistory(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return;
    const h = new NavHistory({
      history: window.history,
      target: window,
      get: () => store().nav,
      set: (stack) => store().setNav(stack),
      onSelectExit: () => {
        if (useSelectMode.getState().list !== null) stopSelecting();
      },
    });
    h.start(store().nav, plainUrl());
    bound = h;
    let selectList = useSelectMode.getState().list;
    if (selectList) h.pushSelect(selectList);
    const offSelect = useSelectMode.subscribe((s) => {
      if (s.list === selectList) return;
      selectList = s.list;
      if (selectList) h.pushSelect(selectList);
      else h.popSelect();
    });
    let hub = store().activeHubId;
    let owner = activeNamespace(store());
    const off = useMobileStore.subscribe((s) => {
      const next = activeNamespace(s);
      const replaced = owner && (!next || !samePairing(owner, next));
      owner = next;
      if (s.activeHubId === hub && !replaced) return;
      const was = hub;
      hub = s.activeHubId;
      // Another Hub's places are not this one's.
      if (was !== null) h.changeHub();
    });
    return () => {
      offSelect();
      off();
      h.stop();
      if (bound === h) bound = null;
    };
  }, []);
}
