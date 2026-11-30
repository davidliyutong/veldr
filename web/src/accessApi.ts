// HTTP client for the Hub's authorization management endpoints (/api/access/*).
import type { DeviceClass, Level, ResourceKind } from './access';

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

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; message?: string };

async function request<T>(method: string, url: string, body?: unknown): Promise<ApiResult<T>> {
  try {
    const r = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      return {
        ok: false,
        error: typeof j.error === 'string' && j.error ? j.error : 'failed',
        message: typeof j.message === 'string' ? j.message : undefined,
      };
    }
    return { ok: true, data: j as T };
  } catch {
    return { ok: false, error: 'network' };
  }
}

export function fetchAccessSnapshot(): Promise<ApiResult<AccessAdminSnapshot>> {
  return request<AccessAdminSnapshot>('GET', '/api/access');
}

export function createAccessUser(input: {
  id: string;
  name?: string;
  defaultLevel?: Level | null;
  disabled?: boolean;
}): Promise<ApiResult<{ rev: number; user: AccessUser }>> {
  return request('POST', '/api/access/users', input);
}

export function updateAccessUser(
  uid: string,
  patch: { name?: string; defaultLevel?: Level | null; disabled?: boolean },
): Promise<ApiResult<{ rev: number; user: AccessUser }>> {
  return request('PATCH', `/api/access/users/${encodeURIComponent(uid)}`, patch);
}

export function deleteAccessUser(uid: string): Promise<ApiResult<{ rev: number; deleted: string }>> {
  return request('DELETE', `/api/access/users/${encodeURIComponent(uid)}`);
}

export function setAccessGrant(grant: AccessGrant): Promise<ApiResult<{ rev: number; grant: AccessGrant; grants: AccessGrant[] }>> {
  return request('PUT', '/api/access/grants', grant);
}

export function deleteAccessGrant(
  subject: string,
  tag: string,
): Promise<ApiResult<{ rev: number; deleted: { subject: string; tag: string }; grants: AccessGrant[] }>> {
  const q = new URLSearchParams({ subject, tag });
  return request('DELETE', `/api/access/grants?${q}`);
}

export function setResourceTags(
  kind: ResourceKind,
  resourceId: string,
  tags: readonly string[],
): Promise<ApiResult<{ rev: number; kind: ResourceKind; resourceId: string; tags: string[] }>> {
  return request('PUT', '/api/access/tags', { kind, resourceId, tags });
}

export function approvePairRequest(rid: string, user: string): Promise<ApiResult<{ rev: number; approved: ApprovedPairDevice }>> {
  return request('POST', `/api/access/pair-requests/${encodeURIComponent(rid)}/approve`, { user });
}

export function rejectPairRequest(rid: string): Promise<ApiResult<{ rev: number; rejected: string }>> {
  return request('DELETE', `/api/access/pair-requests/${encodeURIComponent(rid)}`);
}
