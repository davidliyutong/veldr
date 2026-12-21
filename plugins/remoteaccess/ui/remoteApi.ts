import type {
  DeviceClass,
  PairCodeView,
  PairCodesSnapshot,
  IssuedPairCode,
  ApprovedCode,
  ClosedCode,
} from '@workspace/hub-contract/pairing';
export {
  PairCodeState,
  isLiveCode,
  codeDeadline,
  formatPairingCode,
  type PairCodeView,
  type PairCodesSnapshot,
  type IssuedPairCode,
} from '@workspace/hub-contract/pairing';
import { apiResult, type ApiResult } from './accessApi';
import { jsonInit } from '@host/http';
import type {
  CloudPairingWindow,
  CloudLoginPending,
  RemoteStatus,
  StartCloudPairResult,
  CloudPairStatusResult,
  ConfirmCloudPairResult,
} from '@workspace/hub-contract/remote';
export {
  RemoteKey as RemoteSetting,
  SSH_SETTINGS,
  CloudPairState,
  type SshSetting,
  type CloudLoginPending,
  type CloudPairingWindow,
  type RemoteStatus,
  type StartCloudPairResult,
  type CloudPairStatusResult,
  type ConfirmCloudPairResult,
} from '@workspace/hub-contract/remote';

/** The address the WSS switch suggests when it is turned on: every interface. */
export const DEFAULT_WSS_LISTEN = '0.0.0.0:8443';

/** The failure codes of the pairing code routes the page says more about. */
export const PairCodeError = {
  NotPublished: 'remote_not_published',
} as const;

const PAIR_CODES = '/api/access/pair-codes';
const codeUrl = (cid: string) => `${PAIR_CODES}/${encodeURIComponent(cid)}`;
const REMOTE_CLOUD = '/api/remote/cloud';
const cloudPairUrl = (sid: string) => `${REMOTE_CLOUD}/pair/${encodeURIComponent(sid)}`;

export function fetchRemoteStatus(signal?: AbortSignal): Promise<ApiResult<RemoteStatus>> {
  return apiResult('/api/remote', { signal });
}

export function startCloudLogin(): Promise<ApiResult<CloudLoginPending>> {
  return apiResult(`${REMOTE_CLOUD}/login`, jsonInit('POST'));
}

export function cancelCloudLogin(): Promise<ApiResult<{ ok: boolean }>> {
  return apiResult(`${REMOTE_CLOUD}/login`, jsonInit('DELETE'));
}

export function logoutCloud(): Promise<ApiResult<{ ok: boolean }>> {
  return apiResult(`${REMOTE_CLOUD}/logout`, jsonInit('POST'));
}

const cloudWindowUrl = (id: string) => REMOTE_CLOUD + '/window/' + encodeURIComponent(id);

export function openCloudWindow() {
  return apiResult<CloudPairingWindow>(REMOTE_CLOUD + '/window', jsonInit('POST'));
}

export function readCloudWindow(id: string, signal: AbortSignal) {
  return apiResult<CloudPairingWindow>(cloudWindowUrl(id), { signal });
}

export function decideCloudWindow(id: string, sessionId: string, devicePubkey: string, approve: boolean) {
  return apiResult<{ ok: true }>(cloudWindowUrl(id), jsonInit('POST', { sessionId, devicePubkey, approve }));
}

export function closeCloudWindow(id: string) {
  return apiResult<{ ok: true }>(cloudWindowUrl(id), jsonInit('DELETE'));
}

export function startCloudPair(deviceClass: DeviceClass): Promise<ApiResult<StartCloudPairResult>> {
  return apiResult(`${REMOTE_CLOUD}/pair`, jsonInit('POST', { deviceClass }));
}

export function fetchCloudPair(sid: string, signal?: AbortSignal): Promise<ApiResult<CloudPairStatusResult>> {
  return apiResult(cloudPairUrl(sid), { signal });
}

export function confirmCloudPair(
  sid: string,
  body: { deviceClass: DeviceClass; expectedDevicePubkey: string },
): Promise<ApiResult<ConfirmCloudPairResult>> {
  return apiResult(`${cloudPairUrl(sid)}/confirm`, jsonInit('POST', body));
}

export function fetchPairCodes(signal?: AbortSignal): Promise<ApiResult<PairCodesSnapshot>> {
  return apiResult(PAIR_CODES, { signal });
}

export function issuePairCode(deviceClass: DeviceClass): Promise<ApiResult<IssuedPairCode>> {
  return apiResult(PAIR_CODES, jsonInit('POST', { deviceClass }));
}

export function fetchPairCode(cid: string, signal?: AbortSignal): Promise<ApiResult<{ rev: number; code: PairCodeView }>> {
  return apiResult(codeUrl(cid), { signal });
}

export function approvePairCode(cid: string): Promise<ApiResult<{ rev: number; code: ApprovedCode }>> {
  return apiResult(`${codeUrl(cid)}/approve`, jsonInit('POST'));
}

/** Cancels a code no device claimed, or rejects the device that claimed it. */
export function cancelPairCode(cid: string): Promise<ApiResult<{ rev: number; code: ClosedCode }>> {
  return apiResult(codeUrl(cid), jsonInit('DELETE'));
}
