import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectReminderItems } from '../js/modules/reminders.js';

describe('Due-date reminders', () => {
    const now = new Date(2026, 7, 24, 10, 0, 0);

    it('includes incomplete coursework and dated calendar events in date order', () => {
        const items = collectReminderItems(
            [
                { id: 'done', title: 'Finished work', due_date: '2026-08-24', is_completed: true, course_id: 'c1' },
                { id: 'essay', title: 'Essay draft', due_date: '2026-08-25', is_completed: false, course_id: 'c1' },
            ],
            [{ id: 'study', title: 'Study group', event_date: '2026-08-24' }],
            [{ id: 'c1', name: 'Writing' }],
            now
        );

        expect(items.map((item) => item.id)).toEqual(['event:study', 'assignment:essay']);
        expect(items[0]).toMatchObject({ kind: 'Study session', daysUntil: 0 });
        expect(items[1]).toMatchObject({ detail: 'Writing', daysUntil: 1 });
    });

    it('does not remind about past dates', () => {
        const items = collectReminderItems(
            [{ id: 'old', title: 'Old task', due_date: '2026-08-23', is_completed: false }],
            [], [], now
        );
        expect(items).toEqual([]);
    });
});

const push = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }));
const createClient = vi.hoisted(() => vi.fn());
vi.mock('npm:web-push@3.6.7', () => ({ default: push }));
vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({ createClient }));

describe('Reminder delivery claims', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('releases only the failed claim and lets the next run retry it once', async () => {
        let handle;
        vi.stubGlobal('Deno', { env: { get: () => 'test' }, serve: (handler) => { handle = handler; } });
        const today = new Date().toISOString().slice(0, 10);
        const rows = {
            profiles: [{ user_id: 'one', reminder_offsets: [0] }],
            push_subscriptions: [{ id: 'phone' }, { id: 'tablet' }],
            assignments: [{ id: 'essay', title: 'Essay', due_date: today }],
            courses: [],
        };
        const claimed = new Set();
        createClient.mockReturnValue({
            from(table) {
                const filters = {};
                return {
                    select() { return this; },
                    eq(key, value) { filters[key] = value; return this; },
                    insert({ subscription_id, reminder_key }) {
                        const key = subscription_id + reminder_key;
                        if (claimed.has(key)) return { error: { code: '23505' } };
                        claimed.add(key);
                        return { error: null };
                    },
                    delete() { this.removing = true; return this; },
                    then(resolve) {
                        if (this.removing && table === 'push_delivery_log') claimed.delete(filters.subscription_id + filters.reminder_key);
                        resolve({ data: rows[table], error: null });
                    },
                };
            },
        });
        await import('../supabase/functions/send-due-reminders/index.ts');
        push.sendNotification.mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue(undefined);
        const request = new Request('https://example.test', { headers: { 'x-reminder-cron-secret': 'test' } });
        const initial = await handle(request);
        expect(initial.status).toBe(503);
        expect(claimed).toEqual(new Set(['tabletessay:' + today + ':0']));
        const retry = await handle(request);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toMatchObject({ sent: 1, failed: 0 });
        expect(push.sendNotification).toHaveBeenCalledTimes(3);
    });
});
