import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCanvasCoursePayload } from '../js/modules/canvas.js';

describe('Canvas course imports', () => {
    it('maps Canvas courses to the fields rendered by the current course UI', () => {
        const payload = buildCanvasCoursePayload(
            { id: 42, name: 'Discrete Mathematics', course_code: 'MATH 215' },
            'user-123',
            '2026-08-23T12:00:00.000Z'
        );

        expect(payload).toMatchObject({
            user_id: 'user-123',
            name: 'Discrete Mathematics',
            code: 'MATH 215',
            emoji: '📚',
            lms_source_id: '42',
            lms_provider: 'canvas',
            updated_at: '2026-08-23T12:00:00.000Z'
        });
        expect(payload.color).toMatch(/^#[0-9a-f]{6}$/i);
    });

    it('uses the Canvas course name when Canvas does not provide a course code', () => {
        const payload = buildCanvasCoursePayload({ id: 'abc', name: 'Writing Seminar' }, 'user-123');

        expect(payload.code).toBe('Writing Seminar');
    });
});

vi.mock('../supabase/functions/_shared/canvas.ts', () => ({}));
vi.mock('../supabase/functions/_shared/lms_change_alerts.ts', () => ({}));

describe('Canvas pagination', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('follows the next page for both active courses and assignments', async () => {
        const { activeCanvasCourses, canvasAssignments } = await import('../supabase/functions/_shared/canvas_scheduled_sync.ts');
        const fetch = vi.fn(async (url) => {
            const second = url.searchParams.has('page');
            const headers = second ? {} : { Link: '<' + url.pathname + '?page=2>; rel="next"' };
            return Response.json([{ id: second ? 2 : 1, name: second ? 'Second' : 'First' }], { headers });
        });
        vi.stubGlobal('fetch', fetch);
        const courses = await activeCanvasCourses('https://canvas.example.edu', 'test');
        const assignments = await canvasAssignments('https://canvas.example.edu', 'test', '1');
        expect(courses.map((course) => course.id)).toEqual([1, 2]);
        expect(assignments.map((assignment) => assignment.id)).toEqual([1, 2]);
        expect(fetch).toHaveBeenCalledTimes(4);
        expect(fetch.mock.calls[2][0].searchParams.get('include[]')).toBe('submission');
    });

    it('rejects a next page on another origin before sending a second request', async () => {
        const { activeCanvasCourses } = await import('../supabase/functions/_shared/canvas_scheduled_sync.ts');
        const fetch = vi.fn(async () => Response.json([], { headers: { Link: '<https://other.example.edu/api/v1/courses?page=2>; rel="next"' } }));
        vi.stubGlobal('fetch', fetch);
        await expect(activeCanvasCourses('https://canvas.example.edu', 'test')).rejects.toThrow('invalid coursework page link');
        expect(fetch).toHaveBeenCalledOnce();
    });
});
