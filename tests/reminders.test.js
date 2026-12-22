import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectReminderItems, daysUntilReminder, isReminderTimeReached, isValidReminderTimezone } from '../js/modules/reminders.js';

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

    it('compares date-only deadlines using the account time zone across midnight and DST', () => {
        expect(daysUntilReminder('2026-03-08', new Date('2026-03-08T04:30:00.000Z'), 'America/New_York')).toBe(1);
        expect(daysUntilReminder('2026-03-09', new Date('2026-03-09T03:30:00.000Z'), 'America/New_York')).toBe(1);
    });

    it('checks the selected delivery time against the account time zone', () => {
        expect(isReminderTimeReached('09:00', 'America/New_York', new Date('2026-06-01T12:59:00.000Z'))).toBe(false);
        expect(isReminderTimeReached('09:00', 'America/New_York', new Date('2026-06-01T13:00:00.000Z'))).toBe(true);
        expect(isReminderTimeReached('29:00', 'America/New_York', new Date('2026-06-01T13:00:00.000Z'))).toBe(false);
        expect(isValidReminderTimezone('America/New_York')).toBe(true);
        expect(isValidReminderTimezone('Not/A_Zone')).toBe(false);
    });
});

const push = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }));
const createClient = vi.hoisted(() => vi.fn());
vi.mock('npm:web-push@3.6.7', () => ({ default: push }));
vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({ createClient }));

describe('Reminder delivery claims', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        push.sendNotification.mockReset();
        createClient.mockReset();
    });

    async function startReminderServer({ now, profiles, subscriptions = [], assignments = [], events = [], courses = [], initialClaims = new Map() }) {
        let handle;
        const claims = new Map(initialClaims);
        vi.useFakeTimers();
        vi.setSystemTime(now);
        vi.stubGlobal('Deno', {
            env: { get: (name) => ({
                REMINDER_CRON_SECRET: 'test',
                SUPABASE_URL: 'https://example.test',
                SUPABASE_SERVICE_ROLE_KEY: 'service-role',
                VAPID_SUBJECT: 'mailto:test@example.test',
                VAPID_PUBLIC_KEY: 'public',
                VAPID_PRIVATE_KEY: 'private',
            })[name] || null },
            serve: (handler) => { handle = handler; },
        });
        createClient.mockReturnValue({
            from(table) {
                const filters = {};
                let operation = 'select';
                let payload = null;
                let page = null;
                const query = {
                    select() { return this; },
                    eq(key, value) { filters[key] = value; return this; },
                    gte() { return this; },
                    lte() { return this; },
                    in() { return this; },
                    order() { return this; },
                    range(from, to) { page = [from, to]; return this; },
                    limit() { return this; },
                    insert(value) { operation = 'insert'; payload = value; return this; },
                    update(value) { operation = 'update'; payload = value; return this; },
                    delete() { operation = 'delete'; return this; },
                    then(resolve) {
                        const claimKey = `${filters.subscription_id}|${filters.reminder_key}`;
                        if (table === 'push_delivery_log') {
                            if (operation === 'insert') {
                                const insertedKey = `${payload.subscription_id}|${payload.reminder_key}`;
                                if (claims.has(insertedKey)) return resolve({ error: { code: '23505' } });
                                claims.set(insertedKey, payload.claim_expires_at);
                                return resolve({ error: null });
                            }
                            if (operation === 'update') {
                                const currentExpiry = claims.get(claimKey);
                                if (!claims.has(claimKey) || ('claim_expires_at' in filters && currentExpiry !== filters.claim_expires_at)) {
                                    return resolve({ data: [], error: null });
                                }
                                claims.set(claimKey, payload.claim_expires_at);
                                return resolve({ data: [{ subscription_id: filters.subscription_id }], error: null });
                            }
                            if (operation === 'delete') {
                                if (claims.has(claimKey) && (!('claim_expires_at' in filters) || claims.get(claimKey) === filters.claim_expires_at)) claims.delete(claimKey);
                                return resolve({ data: null, error: null });
                            }
                            return resolve({ data: claims.has(claimKey) ? [{ claim_expires_at: claims.get(claimKey) }] : [], error: null });
                        }
                        const data = table === 'push_subscriptions' && operation === 'delete' ? [] : ({ profiles, push_subscriptions: subscriptions, assignments, custom_events: events, courses }[table] || []);
                        const [from, to] = page || [0, data.length - 1];
                        return resolve({ data: data.slice(from, to + 1), error: null });
                    },
                };
                return query;
            },
        });
        vi.resetModules();
        await import('../supabase/functions/send-due-reminders/index.ts');
        return { handle, claims };
    }

    it('releases only the failed claim and lets the next run retry it once', async () => {
        const now = new Date('2026-03-05T09:00:00.000Z');
        const today = now.toISOString().slice(0, 10);
        const { handle, claims } = await startReminderServer({
            now,
            profiles: [{ user_id: 'one', reminders_enabled: true, reminder_offsets: [0], reminder_time: '09:00', reminder_timezone: 'UTC' }],
            subscriptions: [
                { id: 'phone', endpoint: 'https://push.example/phone', p256dh: 'key', auth: 'auth' },
                { id: 'tablet', endpoint: 'https://push.example/tablet', p256dh: 'key', auth: 'auth' },
            ],
            assignments: [{ id: 'essay', title: 'Essay', due_date: today }],
        });
        push.sendNotification.mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue(undefined);
        const request = new Request('https://example.test', { method: 'POST', headers: { 'x-reminder-cron-secret': 'test' } });
        const initial = await handle(request);
        expect(initial.status).toBe(503);
        expect(new Set(claims.keys())).toEqual(new Set([`tablet|essay:${today}:0`]));
        const retry = await handle(request);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toMatchObject({ sent: 1, failed: 0, skipped: 1 });
        expect(push.sendNotification).toHaveBeenCalledTimes(3);
        expect(push.sendNotification).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(`"tag":"assignment:essay:${today}:0"`), expect.anything());
    });

    it('does not send tomorrow\'s reminder at midnight after a 23:59 schedule', async () => {
        const { handle } = await startReminderServer({
            now: new Date('2026-03-05T00:00:00.000Z'),
            profiles: [{ user_id: 'one', reminders_enabled: true, reminder_offsets: [1], reminder_time: '23:59', reminder_timezone: 'UTC' }],
            subscriptions: [{ id: 'phone', endpoint: 'https://push.example/phone', p256dh: 'key', auth: 'auth' }],
            assignments: [{ id: 'essay', title: 'Essay', due_date: '2026-03-06' }],
        });

        const response = await handle(new Request('https://example.test', { method: 'POST', headers: { 'x-reminder-cron-secret': 'test' } }));

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ sent: 0, failed: 0, skipped: 0 });
        expect(push.sendNotification).not.toHaveBeenCalled();
    });

    it('delivers a reminder at the first valid local minute after a spring-forward gap', async () => {
        const { handle } = await startReminderServer({
            now: new Date('2026-03-08T07:00:00.000Z'),
            profiles: [{ user_id: 'one', reminders_enabled: true, reminder_offsets: [0], reminder_time: '02:30', reminder_timezone: 'America/New_York' }],
            subscriptions: [{ id: 'phone', endpoint: 'https://push.example/phone', p256dh: 'key', auth: 'auth' }],
            assignments: [{ id: 'essay', title: 'Essay', due_date: '2026-03-08' }],
        });
        push.sendNotification.mockResolvedValue(undefined);

        const response = await handle(new Request('https://example.test', { method: 'POST', headers: { 'x-reminder-cron-secret': 'test' } }));

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ sent: 1, failed: 0, skipped: 0 });
        expect(push.sendNotification).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"tag":"assignment:essay:2026-03-08:0"'), expect.anything());
    });

    it('reclaims an expired delivery lease without changing the legacy delivery key', async () => {
        const today = '2026-03-05';
        const { handle, claims } = await startReminderServer({
            now: new Date(`${today}T09:04:00.000Z`),
            profiles: [{ user_id: 'one', reminders_enabled: true, reminder_offsets: [0], reminder_time: '09:00', reminder_timezone: 'UTC' }],
            subscriptions: [{ id: 'phone', endpoint: 'https://push.example/phone', p256dh: 'key', auth: 'auth' }],
            assignments: [{ id: 'essay', title: 'Essay', due_date: today }],
            initialClaims: new Map([[`phone|essay:${today}:0`, `${today}T09:00:00.000Z`]]),
        });
        push.sendNotification.mockResolvedValue(undefined);

        const response = await handle(new Request('https://example.test', { method: 'POST', headers: { 'x-reminder-cron-secret': 'test' } }));

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ sent: 1, failed: 0, skipped: 0 });
        expect(claims.get(`phone|essay:${today}:0`)).toBeNull();
        expect(push.sendNotification).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"tag":"assignment:essay:2026-03-05:0"'), expect.anything());
    });

    it('accepts only POST requests with the scheduled caller secret', async () => {
        const { handle } = await startReminderServer({ now: new Date('2026-03-05T09:00:00.000Z'), profiles: [] });

        const getResponse = await handle(new Request('https://example.test'));
        const unauthorized = await handle(new Request('https://example.test', { method: 'POST', headers: { 'x-reminder-cron-secret': 'wrong' } }));

        expect(getResponse.status).toBe(405);
        expect(unauthorized.status).toBe(401);
    });
});
