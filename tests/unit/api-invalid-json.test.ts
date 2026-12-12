import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../frontend/src/lib/api.js';

describe('api JSON guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns parsed JSON for a valid response', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, text: async () => '{"items":[]}' }));
    await expect(api('GET', '/api/admin/users')).resolves.toEqual({ items: [] });
  });

  it('throws a clear error when a 200 body is not valid JSON', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, text: async () => '{bad' }));
    await expect(api('GET', '/api/admin/users')).rejects.toMatchObject<ApiError>({ status: 200, message: 'پاسخ نامعتبر از سرور' });
  });
});
