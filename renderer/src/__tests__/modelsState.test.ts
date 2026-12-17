import { describe, expect, it } from 'vitest';
import {
  beginModelsLoad,
  beginModelsRefresh,
  discoveredModels,
  failModels,
  isModelsUnavailable,
  modelsFetchedAt,
  receiveModels,
  settledModels,
  shouldFetchModels,
} from '../ai/modelsState';

describe('ModelsState transitions', () => {
  it('transitions initial load to ready, unavailable, or error without prior models', () => {
    expect(shouldFetchModels(undefined)).toBe(true);
    expect(discoveredModels(undefined)).toBeUndefined();
    expect(modelsFetchedAt(undefined)).toBeUndefined();
    expect(isModelsUnavailable(undefined)).toBe(false);

    const loading = beginModelsLoad();
    expect(loading).toEqual({ status: 'loading' });
    expect(shouldFetchModels(loading)).toBe(false);
    expect(discoveredModels(loading)).toBeUndefined();

    // Stores only the discovered prefix and remembers an empty confirmed list.
    const ready = receiveModels({
      models: [{ id: 'gpt-5' }, { id: 'manual-only' }],
      discoveredCount: 1,
      fetchedAt: '2026-01-02T03:04:00Z',
    });
    expect(ready).toEqual({ status: 'ready', models: [{ id: 'gpt-5' }], fetchedAt: '2026-01-02T03:04:00Z' });
    expect(shouldFetchModels(ready)).toBe(false);
    expect(discoveredModels(ready)).toEqual([{ id: 'gpt-5' }]);
    expect(modelsFetchedAt(ready)).toBe('2026-01-02T03:04:00Z');
    expect(isModelsUnavailable(ready)).toBe(false);

    const empty = receiveModels({ models: [{ id: 'manual' }], discoveredCount: 0 });
    expect(empty).toEqual({ status: 'ready', models: [] });
    expect(discoveredModels(empty)).toEqual([]);
    expect(shouldFetchModels(empty)).toBe(false);

    const unavailable = receiveModels({ models: [], discoveredCount: 0, unavailable: true });
    expect(unavailable).toEqual({ status: 'unavailable', models: [] });
    expect(shouldFetchModels(unavailable)).toBe(true);
    expect(isModelsUnavailable(unavailable)).toBe(true);
    expect(discoveredModels(unavailable)).toEqual([]);

    const initialError = failModels(loading, 'offline');
    expect(initialError).toEqual({ status: 'error', error: 'offline' });
    expect(shouldFetchModels(initialError)).toBe(true);
    expect(discoveredModels(initialError)).toBeUndefined();
    expect(modelsFetchedAt(initialError)).toBeUndefined();
  });

  it('preserves settled discovery across refreshing, nested refresh, and refresh errors', () => {
    const ready = receiveModels({
      models: [{ id: 'gpt-5' }],
      discoveredCount: 1,
      fetchedAt: '2026-01-02T03:04:00Z',
    });

    const refreshing = beginModelsRefresh(ready);
    expect(refreshing).toEqual({ status: 'refreshing', previous: ready });
    expect(shouldFetchModels(refreshing)).toBe(false);
    expect(discoveredModels(refreshing)).toEqual([{ id: 'gpt-5' }]);
    expect(modelsFetchedAt(refreshing)).toBe('2026-01-02T03:04:00Z');
    expect(settledModels(refreshing)).toBe(ready);

    // A second refresh supersedes without nesting refreshing inside refreshing.
    expect(beginModelsRefresh(refreshing)).toEqual({ status: 'refreshing', previous: ready });

    // A refresh error preserves the prior ready catalog and suppresses automatic ensureModels retries.
    const refreshError = failModels(refreshing, 'timeout');
    expect(refreshError).toEqual({ status: 'error', error: 'timeout', previous: ready });
    expect(discoveredModels(refreshError)).toEqual([{ id: 'gpt-5' }]);
    expect(modelsFetchedAt(refreshError)).toBe('2026-01-02T03:04:00Z');
    expect(isModelsUnavailable(refreshError)).toBe(false);
    expect(shouldFetchModels(refreshError)).toBe(false);

    // Refreshing again clears the error while keeping the prior settled catalog.
    const retryRefresh = beginModelsRefresh(refreshError);
    expect(retryRefresh).toEqual({ status: 'refreshing', previous: ready });

    // Settling replaces the old snapshot.
    const updated = receiveModels({ models: [{ id: 'gpt-6' }], discoveredCount: 1, fetchedAt: '2026-01-02T04:00:00Z' });
    expect(updated).toEqual({ status: 'ready', models: [{ id: 'gpt-6' }], fetchedAt: '2026-01-02T04:00:00Z' });
  });

  it('keeps retryability when refresh starts from empty, loading, unavailable, or initial error', () => {
    const fromEmpty = beginModelsRefresh(undefined);
    expect(fromEmpty).toEqual({ status: 'refreshing' });
    expect(discoveredModels(fromEmpty)).toBeUndefined();
    expect(failModels(fromEmpty, 'boom')).toEqual({ status: 'error', error: 'boom' });
    expect(shouldFetchModels(failModels(fromEmpty, 'boom'))).toBe(true);

    const fromLoading = beginModelsRefresh(beginModelsLoad());
    expect(fromLoading).toEqual({ status: 'refreshing' });

    const unavailable = receiveModels({ models: [], discoveredCount: 0, unavailable: true, fetchedAt: '2026-01-02T03:04:00Z' });
    const refreshingUnavailable = beginModelsRefresh(unavailable);
    expect(refreshingUnavailable).toEqual({ status: 'refreshing', previous: unavailable });
    expect(isModelsUnavailable(refreshingUnavailable)).toBe(true);
    expect(modelsFetchedAt(refreshingUnavailable)).toBe('2026-01-02T03:04:00Z');

    const failedUnavailable = failModels(refreshingUnavailable, 'still unreachable');
    expect(failedUnavailable).toEqual({ status: 'error', error: 'still unreachable', previous: unavailable });
    expect(isModelsUnavailable(failedUnavailable)).toBe(true);
    expect(shouldFetchModels(failedUnavailable)).toBe(true);
  });
});
