import { ProviderError, type ProviderContext } from './types.js';

/** A JSON request/response round trip with a hard timeout and one normalised error type. */
export interface JsonRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface JsonResponse {
  status: number;
  data: any;
}

/**
 * Performs one provider API call.
 *
 * The token never appears in a thrown message: errors carry the provider's own text plus the
 * HTTP status, so a caught ProviderError can be logged and returned to the admin safely.
 */
export async function callJson(ctx: ProviderContext, req: JsonRequest): Promise<JsonResponse> {
  let res: Response;
  try {
    res = await ctx.fetchImpl(req.url, {
      method: req.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
        'user-agent': 'Arshia-Panel-CDN',
        ...req.headers
      },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: AbortSignal.timeout(ctx.timeoutMs)
    });
  } catch (e) {
    const err = e as Error & { name?: string; cause?: { code?: string } };
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new ProviderError('پاسخ سرویس‌دهنده در زمان مقرر نرسید', 0, 'timeout', `${ctx.timeoutMs}ms`);
    }
    throw new ProviderError('اتصال به API سرویس‌دهنده برقرار نشد', 0, 'network', err.cause?.code ?? err.message);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

/** Maps an HTTP status to the stable code the UI branches on. */
export function statusCode(status: number): ProviderError['code'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  return 'provider';
}

/** Turns a failed response into a ProviderError, preferring the provider's own message. */
export function fail(status: number, message: string, detail?: string): never {
  throw new ProviderError(message, status, statusCode(status), detail);
}
