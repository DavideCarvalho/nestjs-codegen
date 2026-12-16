export const VERSION = '0.10.0';

export { ApiHttpError } from './fetcher/errors.js';
export type {
  Fetcher,
  FetcherOptions,
  PayloadTransformer,
  RawResponse,
  ResponseType,
  SseOpts,
  Transport,
  TransportRequest,
  TransportResponse,
  UploadProgressHandler,
} from './fetcher/fetcher.js';
export { composeTransformers, consumeSse, createFetcher } from './fetcher/fetcher.js';
export { setGlobalHeaders } from './fetcher/global-headers.js';
export type { ArrayQueryFormat, BuildUrlOptions } from './fetcher/url-builder.js';
export { buildUrl } from './fetcher/url-builder.js';
export type { Jsonify } from './shared/jsonify.js';
export type { AxiosLike } from './transports/axios.js';
export { axiosTransport } from './transports/axios.js';
