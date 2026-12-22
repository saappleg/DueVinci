import { describe, expect, it, vi } from 'vitest';
import { deleteSmokePlannerCourse, request } from '../scripts/release-smoke-http.mjs';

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

    it('confirms planner cleanup from the deleted course representation', async () => {
        const requestImpl = vi.fn().mockResolvedValue({ body: '[{"id":"course-123"}]' });
        const headers = { Authorization: 'Bearer smoke-token' };

        await expect(deleteSmokePlannerCourse('https://supabase.example/', 'course-123', headers, requestImpl))
            .resolves.toBe(true);
        expect(requestImpl).toHaveBeenCalledWith(
            'https://supabase.example/rest/v1/courses?id=eq.course-123',
            { method: 'DELETE', headers: { ...headers, Prefer: 'return=representation' } },
        );
    });

    it('fails cleanup when the delete response omits the smoke course', async () => {
        const requestImpl = vi.fn().mockResolvedValue({ body: '[]' });

        await expect(deleteSmokePlannerCourse('https://supabase.example', 'course-123', {}, requestImpl))
            .rejects.toThrow('did not confirm deletion');
    });
});
