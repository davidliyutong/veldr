// Discriminated model catalog state for one provider (or provider + machine):
// loading -> ready | unavailable | error, with explicit refresh preserving the
// last settled discovery result across refreshing and refresh errors.

import type { providers as Contract } from '../core/builtinContracts';

export interface ModelsLoading {
  readonly status: 'loading';
}

export interface ModelsReady {
  readonly status: 'ready';
  readonly models: readonly Contract.ModelInfo[];
  readonly fetchedAt?: string;
}

export interface ModelsUnavailable {
  readonly status: 'unavailable';
  readonly models: readonly Contract.ModelInfo[];
  readonly fetchedAt?: string;
}

export type SettledModelsState = ModelsReady | ModelsUnavailable;

export interface ModelsRefreshing {
  readonly status: 'refreshing';
  readonly previous?: SettledModelsState;
}

export interface ModelsError {
  readonly status: 'error';
  readonly error: string;
  readonly previous?: SettledModelsState;
}

export type ModelsState = ModelsLoading | ModelsReady | ModelsUnavailable | ModelsRefreshing | ModelsError;

const LOADING: ModelsLoading = Object.freeze({ status: 'loading' });

/** The last settled discovery result, whether current or carried across a refresh or error. */
export function settledModels(state: ModelsState | undefined): SettledModelsState | undefined {
  if (!state) return undefined;
  switch (state.status) {
    case 'ready':
    case 'unavailable':
      return state;
    case 'refreshing':
    case 'error':
      return state.previous;
    case 'loading':
      return undefined;
  }
}

/** Discovered models from the last settled read (even when empty), or undefined before any read settled. */
export function discoveredModels(state: ModelsState | undefined): readonly Contract.ModelInfo[] | undefined {
  return settledModels(state)?.models;
}

/** Timestamp of the last settled discovery read, if any. */
export function modelsFetchedAt(state: ModelsState | undefined): string | undefined {
  return settledModels(state)?.fetchedAt;
}

/** Whether the last settled discovery could not reach the host. */
export function isModelsUnavailable(state: ModelsState | undefined): boolean {
  return settledModels(state)?.status === 'unavailable';
}

/** Whether ensureModels should start a read on demand: absent, unavailable, or failed without a confirmed list. */
export function shouldFetchModels(state: ModelsState | undefined): boolean {
  if (!state) return true;
  switch (state.status) {
    case 'loading':
    case 'refreshing':
    case 'ready':
      return false;
    case 'unavailable':
      return true;
    case 'error':
      return state.previous?.status !== 'ready';
  }
}

/** Starts an initial (non-refresh) discovery read. */
export function beginModelsLoad(): ModelsLoading {
  return LOADING;
}

/** Starts an explicit refresh, keeping any prior settled discovery and clearing any prior error. */
export function beginModelsRefresh(previous: ModelsState | undefined): ModelsRefreshing {
  const settled = settledModels(previous);
  return settled ? { status: 'refreshing', previous: settled } : { status: 'refreshing' };
}

/** Commits a hub discovery reply, storing only the discovered prefix. */
export function receiveModels(response: Contract.ProviderModelsResponse): SettledModelsState {
  const models = response.models.slice(0, response.discoveredCount);
  const fetchedAt = response.fetchedAt;
  if (response.unavailable) {
    return fetchedAt ? { status: 'unavailable', models, fetchedAt } : { status: 'unavailable', models };
  }
  return fetchedAt ? { status: 'ready', models, fetchedAt } : { status: 'ready', models };
}

/** Records a read or refresh failure, keeping any settled discovery carried by the in-flight state. */
export function failModels(current: ModelsState | undefined, error: string): ModelsError {
  const settled = settledModels(current);
  return settled ? { status: 'error', error, previous: settled } : { status: 'error', error };
}
