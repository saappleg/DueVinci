import { describe, expect, it, vi } from 'vitest';
import { request } from '../scripts/release-smoke-http.mjs';

const response = (status, body) => new Response(body, { status });

describe('release smoke HTTP requests', () => {
    it('retries only the transient future-issued JWT error', async () => {
        const fetchImpl = vi.fn()
            .mockResolvedValueOnce(response(401, '{"code":"PGRST303","message":"JWT issued at future"}'))
            .mockResolvedValueOnce(response(200, '[{"id":"course"}]'));
        const pause = vi.fn().mockResolvedValue(undefined);

        await expect(request('https://supabase.example/rest/v1/courses', { method: 'POST' }, fetchImpl, pause))
            .resolves.toMatchObject({ body: '[{"id":"course"}]' });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(pause).toHaveBeenCalledWith(1000);
    });

    it('does not retry other authentication failures', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(response(401, '{"message":"Invalid JWT"}'));

        await expect(request('https://supabase.example/rest/v1/courses', {}, fetchImpl, vi.fn()))
            .rejects.toThrow('returned 401');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('stops after three future-issued JWT responses', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(response(401, '{"code":"PGRST303","message":"JWT issued at future"}'));

        await expect(request('https://supabase.example/rest/v1/courses', {}, fetchImpl, vi.fn().mockResolvedValue(undefined)))
            .rejects.toThrow('JWT issued at future');
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });
});
