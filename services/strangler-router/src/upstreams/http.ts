import { config } from '../config';
import type { Failure } from '../types';

export interface RawResponse {
  status: number;
  json: any;
  latencyMs: number;
  failure?: Failure;
  notExecuted?: boolean;
}

const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** fetch wrapper that never throws: network faults come back as a classified failure. */
export const call = async (url: string, init: RequestInit = {}): Promise<RawResponse> => {
  const started = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(config.upstreamTimeoutMs) });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    const latencyMs = Math.round(performance.now() - started);
    if (res.status >= 500) {
      return { status: res.status, json, latencyMs, failure: 'server', notExecuted: res.status === 503 };
    }
    return { status: res.status, json, latencyMs };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const e = err as { name?: string; cause?: { code?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      return { status: 504, json: null, latencyMs, failure: 'timeout' };
    }
    const connect = CONNECT_CODES.has(e.cause?.code ?? '');
    return { status: 502, json: null, latencyMs, failure: connect ? 'connect' : 'server', notExecuted: connect };
  }
};
