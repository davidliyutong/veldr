// HTTP client for the Hub's authorization management endpoints (/api/access/*).
import type { DeviceClass, Level, ResourceKind } from './access';
import { answer, ApiError, ClientCode, codeText, jsonInit, request } from './lib/api';

export interface AccessUser {
  id: string;
  name: string;
  defaultLevel: Level | null;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AccessGrant {
  subject: string;
  tag: string;
  level: Level;
}

export interface ResourceTag {
  kind: ResourceKind;
  resourceId: string;
  tag: string;
  createdAt: number;
}

export interface PendingPairRequest {
  id: string;
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  remote?: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovedPairDevice {
  requestId: string;
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  userId: string;
  approvedAt: number;
}

export interface AccessAdminSnapshot {
  rev: number;
  readOnly: boolean;
  users: AccessUser[];
  grants: AccessGrant[];
  resourceTags: ResourceTag[];
  pendingPairRequests: PendingPairRequest[];
  limits: {
    maxPendingPairRequests: number;
    pairRequestTtlMs: number;
  };
}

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

/** The hub's routes of authorization management. */
const BASE = '/api/access';

export function fetchAccessSnapshot(): Promise<ApiResult<AccessAdminSnapshot>> {
  return call<AccessAdminSnapshot>('GET', BASE);
}

export function createAccessUser(input: {
  id: string;
  name?: string;
  defaultLevel?: Level | null;
  disabled?: boolean;
}): Promise<ApiResult<{ rev: number; user: AccessUser }>> {
  return call('POST', `${BASE}/users`, input);
}

export function updateAccessUser(
  uid: string,
  patch: { name?: string; defaultLevel?: Level | null; disabled?: boolean },
): Promise<ApiResult<{ rev: number; user: AccessUser }>> {
  return call('PATCH', `${BASE}/users/${encodeURIComponent(uid)}`, patch);
}

export function deleteAccessUser(uid: string): Promise<ApiResult<{ rev: number; deleted: string }>> {
  return call('DELETE', `${BASE}/users/${encodeURIComponent(uid)}`);
}

export function setAccessGrant(grant: AccessGrant): Promise<ApiResult<{ rev: number; grant: AccessGrant; grants: AccessGrant[] }>> {
  return call('PUT', `${BASE}/grants`, grant);
}

export function deleteAccessGrant(
  subject: string,
  tag: string,
): Promise<ApiResult<{ rev: number; deleted: { subject: string; tag: string }; grants: AccessGrant[] }>> {
  const q = new URLSearchParams({ subject, tag });
  return call('DELETE', `${BASE}/grants?${q}`);
}

export function setResourceTags(
  kind: ResourceKind,
  resourceId: string,
  tags: readonly string[],
): Promise<ApiResult<{ rev: number; kind: ResourceKind; resourceId: string; tags: string[] }>> {
  return call('PUT', `${BASE}/tags`, { kind, resourceId, tags });
}

export function deleteResourceTags(
  kind: ResourceKind,
  resourceId: string,
  tag?: string,
): Promise<ApiResult<{ rev: number; deleted: { kind: ResourceKind; resourceId: string; tag?: string } }>> {
  const q = new URLSearchParams({ kind, resourceId, ...(tag ? { tag } : {}) });
  return call('DELETE', `${BASE}/tags?${q}`);
}

export function approvePairRequest(rid: string, user: string): Promise<ApiResult<{ rev: number; approved: ApprovedPairDevice }>> {
  return call('POST', `${BASE}/pair-requests/${encodeURIComponent(rid)}/approve`, { user });
}

export function rejectPairRequest(rid: string): Promise<ApiResult<{ rev: number; rejected: string }>> {
  return call('DELETE', `${BASE}/pair-requests/${encodeURIComponent(rid)}`);
}
