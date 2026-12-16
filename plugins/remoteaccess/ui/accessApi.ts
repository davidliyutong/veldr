import type { PairingSnapshot, ApprovedPairDevice } from '@workspace/hub-contract/pairing';
export type { PairingSnapshot, ApprovedPairDevice, PendingPairRequest } from '@workspace/hub-contract/pairing';
import { answer, ApiError, ClientCode, codeText, jsonInit, request } from '@host/http';

/** An answer of the access endpoints: its data, or the code of its failure
 * (accessErrorText says it). */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** Where the access endpoints' failure codes have texts of their own. */
const ACCESS_ERRORS = 'access.error';

/** The text of an access endpoint's failure code. */
export const accessErrorText = (code: string): string => codeText(code, ACCESS_ERRORS);

/** The answer of a request to the hub as an ApiResult. */
export async function apiResult<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    return { ok: true, data: await answer<T>(await request(url, init)) };
  } catch (e) {
    return { ok: false, error: e instanceof ApiError ? e.code : ClientCode.Network };
  }
}

const call = <T>(method: string, url: string, body?: unknown): Promise<ApiResult<T>> => apiResult<T>(url, jsonInit(method, body));

const BASE = '/api/access';

export function fetchAccessSnapshot(signal?: AbortSignal): Promise<ApiResult<PairingSnapshot>> {
  return apiResult<PairingSnapshot>(BASE, { signal });
}

export function approvePairRequest(rid: string): Promise<ApiResult<{ rev: number; approved: ApprovedPairDevice }>> {
  return call('POST', `${BASE}/pair-requests/${encodeURIComponent(rid)}/approve`, {});
}

export function rejectPairRequest(rid: string): Promise<ApiResult<{ rev: number; rejected: string }>> {
  return call('DELETE', `${BASE}/pair-requests/${encodeURIComponent(rid)}`);
}
