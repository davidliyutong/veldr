export {
  type MetadataOptions,
  type Reference,
  publicMetadata,
  referenceUrl,
  type FetchLike,
  STATUS_URLS,
  isLoopbackHost,
  readBoundedResponse,
  strictUrlRefusal,
} from '../shared/lib/http.ts';
export { credentialedRequest } from '../shared/lib/credentialed-http.ts';
export { isPrivateNetworkHost } from '../shared/lib/ip.ts';
export { createOutboundFetch } from '../shared/lib/outbound.ts';
export { readBoundedText, receiveResponse, responseText } from '../shared/lib/response-body.ts';
export { downloadURLRefusal, redactURLs, shownURL } from '../shared/lib/urls.ts';
