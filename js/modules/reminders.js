// --- LOCAL-FIRST DUE DATE & CALENDAR REMINDERS ---
import { supabaseClient } from './config.js';
import { applyDashboardWidgetLayout, isWorkspaceFeatureVisible } from './ui.js';
import { escapeHtml } from './utils.js';

const ENABLED_KEY = 'duevinci_reminders_enabled';
const OFFSETS_KEY = 'duevinci_reminder_offsets';
const SCHEDULE_PREFIX = 'duevinci_reminder_schedule:';
const NOTIFIED_PREFIX = 'duevinci_reminders_notified:';
const DEFAULT_REMINDER_TIME = '09:00';
const DEFAULT_REMINDER_OFFSETS = [0, 1, 3];
export const VAPID_PUBLIC_KEY = 'BLNDAYOOEXmho4IDgYK7Xo03Xw2iQTm6XCrP3yIcJy1FrWVotNdwNFvKr1tjD3-wQLkAx7aVksi1f3FEsaURo_s';
let reminderTimer = null;
let activeReminderUserId = null;
let activeSchedule = null;
let onlineListener = null;

function accountKey(prefix, userId) {
    return `${prefix}${encodeURIComponent(userId)}`;
}

function validReminderTime(value) {
    const match = /^(\d{2}):(\d{2})(?::[0-5]\d(?:\.\d+)?)?$/.exec(String(value || ''));
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    return hours < 24 && minutes < 60 ? `${match[1]}:${match[2]}` : null;
}

export function isValidReminderTimezone(value) {
    if (typeof value !== 'string' || !value || value.length > 64) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
        return true;
    } catch {
        return false;
    }
}

export function getDeviceReminderTimezone() {
    const deviceTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidReminderTimezone(deviceTimezone) ? deviceTimezone : 'UTC';
}

function normalizeOffsets(values) {
    const candidates = Array.isArray(values) ? values : DEFAULT_REMINDER_OFFSETS;
    const offsets = [...new Set(candidates.map(Number).filter((value) => Number.isInteger(value) && value >= 0 && value <= 30))].sort((a, b) => a - b);
    return offsets.length ? offsets : [...DEFAULT_REMINDER_OFFSETS];
}

function normalizeSchedule(value = {}, fallbackTimezone = getDeviceReminderTimezone()) {
    const timezone = isValidReminderTimezone(value.timezone) ? value.timezone : fallbackTimezone;
    return {
        enabled: value.enabled === undefined ? true : Boolean(value.enabled),
        offsets: normalizeOffsets(value.offsets),
        time: validReminderTime(value.time) || DEFAULT_REMINDER_TIME,
        timezone: isValidReminderTimezone(timezone) ? timezone : 'UTC',
    };
}

function readAccountSchedule(userId) {
    if (!userId || typeof localStorage === 'undefined') return null;
    try {
        const value = JSON.parse(localStorage.getItem(accountKey(SCHEDULE_PREFIX, userId)) || 'null');
        if (value?.version !== 1 || !value.schedule || typeof value.pending !== 'boolean') return null;
        return { schedule: normalizeSchedule(value.schedule), pending: value.pending };
    } catch {
        return null;
    }
}

function writeAccountSchedule(userId, schedule, pending) {
    if (!userId || typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(accountKey(SCHEDULE_PREFIX, userId), JSON.stringify({ version: 1, schedule, pending: Boolean(pending) }));
    } catch { /* The profile remains the durable copy when browser storage is unavailable. */ }
}

function dateOrdinal(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').slice(0, 10));
    if (!match) return null;
    const [, year, month, day] = match;
    const ordinal = Math.floor(Date.UTC(Number(year), Number(month) - 1, Number(day)) / 86400000);
    return new Date(ordinal * 86400000).toISOString().slice(0, 10) === `${year}-${month}-${day}` ? ordinal : null;
}

export function dateKeyInTimezone(now = new Date(), timezone = getDeviceReminderTimezone()) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(now);
        const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
        return `${values.year}-${values.month}-${values.day}`;
    } catch {
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    }
}

export function daysUntilReminder(dateValue, now = new Date(), timezone = getDeviceReminderTimezone()) {
    const targetOrdinal = dateOrdinal(dateValue);
    const todayOrdinal = dateOrdinal(dateKeyInTimezone(now, timezone));
    return targetOrdinal === null || todayOrdinal === null ? null : targetOrdinal - todayOrdinal;
}

export function isReminderTimeReached(time, timezone, now = new Date()) {
    const normalizedTime = validReminderTime(time);
    if (!normalizedTime || !isValidReminderTimezone(timezone)) return false;
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(now);
        const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
        const currentMinute = Number(values.hour) * 60 + Number(values.minute);
        const [hour, minute] = normalizedTime.split(':').map(Number);
        return currentMinute >= hour * 60 + minute;
    } catch {
        return false;
    }
}

export function getReminderPreferences(userId = activeReminderUserId || (typeof window !== 'undefined' ? window.currentUser?.id : null)) {
    if (userId && activeReminderUserId === userId && activeSchedule) return { ...activeSchedule, offsets: [...activeSchedule.offsets] };
    const cached = readAccountSchedule(userId);
    if (cached) return { ...cached.schedule, offsets: [...cached.schedule.offsets] };
    const rawOffsets = typeof localStorage === 'undefined' ? DEFAULT_REMINDER_OFFSETS.join(',') : (localStorage.getItem(OFFSETS_KEY) || DEFAULT_REMINDER_OFFSETS.join(','));
    return normalizeSchedule({
        enabled: typeof localStorage === 'undefined' ? true : localStorage.getItem(ENABLED_KEY) !== 'false',
        offsets: rawOffsets.split(',').map(Number),
    });
}

export function saveReminderPreferences({ enabled, offsets, time, timezone } = {}, userId = activeReminderUserId || (typeof window !== 'undefined' ? window.currentUser?.id : null)) {
    const current = getReminderPreferences(userId);
    const schedule = normalizeSchedule({
        enabled: enabled === undefined ? current.enabled : enabled,
        offsets: offsets === undefined ? current.offsets : offsets,
        time: time === undefined ? current.time : time,
        timezone: timezone === undefined ? current.timezone : timezone,
    });
    if (userId) {
        activeReminderUserId = userId;
        activeSchedule = schedule;
        writeAccountSchedule(userId, schedule, true);
    } else if (typeof localStorage !== 'undefined') {
        localStorage.setItem(ENABLED_KEY, String(schedule.enabled));
        localStorage.setItem(OFFSETS_KEY, schedule.offsets.join(','));
    }
    return { ...schedule, offsets: [...schedule.offsets] };
}

export function collectReminderItems(assignments = [], customEvents = [], courses = [], now = new Date(), timezone = getDeviceReminderTimezone()) {
    const courseNames = new Map(courses.map((course) => [course.id, course.name || course.code || 'Class']));
    const assignmentItems = assignments
        .filter((assignment) => !assignment.is_completed && assignment.due_date)
        .map((assignment) => ({
            id: `assignment:${assignment.id}`,
            kind: 'Assignment',
            title: assignment.title || 'Untitled coursework',
            detail: courseNames.get(assignment.course_id) || 'Coursework',
            date: String(assignment.due_date).slice(0, 10),
            daysUntil: daysUntilReminder(assignment.due_date, now, timezone),
        }));
    const eventItems = customEvents
        .filter((event) => event.event_date)
        .map((event) => ({
            id: `event:${event.id}`,
            kind: /study|focus|review/i.test(event.title || '') ? 'Study session' : 'Calendar event',
            title: event.title || 'Untitled event',
            detail: 'Calendar',
            date: String(event.event_date).slice(0, 10),
            daysUntil: daysUntilReminder(event.event_date, now, timezone),
        }));
    return [...assignmentItems, ...eventItems]
        .filter((item) => item.daysUntil !== null && item.daysUntil >= 0)
        .sort((a, b) => a.daysUntil - b.daysUntil || a.title.localeCompare(b.title));
}

function relativeDate(daysUntil) {
    if (daysUntil === 0) return 'Due today';
    if (daysUntil === 1) return 'Due tomorrow';
    return `Due in ${daysUntil} days`;
}

export async function requestReminderPermission() {
    if (typeof Notification === 'undefined') return { granted: false, message: 'Browser notifications are not available on this device.' };
    if (Notification.permission === 'granted') return { granted: true, message: 'Browser reminders are enabled.' };
    if (Notification.permission === 'denied') return { granted: false, message: 'Notifications are blocked in your browser settings.' };
    const permission = await Notification.requestPermission();
    return permission === 'granted'
        ? { granted: true, message: 'Browser reminders are enabled.' }
        : { granted: false, message: 'Notification permission was not granted.' };
}

function urlBase64ToUint8Array(value) {
    const padded = value.padEnd(value.length + (4 - value.length % 4) % 4, '=');
    const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function subscriptionUsesVapidKey(subscription, expectedKey) {
    const configuredKey = subscription.options?.applicationServerKey;
    if (!configuredKey) return false;
    const actualKey = new Uint8Array(configuredKey);
    return actualKey.length === expectedKey.length && actualKey.every((byte, index) => byte === expectedKey[index]);
}

export async function subscribeToPushNotifications(user = window.currentUser) {
    const permission = await requestReminderPermission();
    if (!permission.granted) return permission;
    if (!user?.id || !navigator.serviceWorker || !window.PushManager) return { granted: false, message: 'Push notifications are not supported by this browser.' };
    const registration = await navigator.serviceWorker.ready;
    const applicationServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !subscriptionUsesVapidKey(subscription, applicationServerKey)) {
        const previousEndpoint = subscription.endpoint;
        if (!await subscription.unsubscribe()) {
            return { granted: false, message: 'This device could not update its reminder subscription. Try again.' };
        }
        const { error: removalError } = await supabaseClient.from('push_subscriptions')
            .delete()
            .eq('user_id', user.id)
            .eq('endpoint', previousEndpoint);
        if (removalError) throw removalError;
        subscription = null;
    }
    subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    const json = subscription.toJSON();
    const { error } = await supabaseClient.from('push_subscriptions').upsert({
        user_id: user.id, endpoint: subscription.endpoint, p256dh: json.keys?.p256dh, auth: json.keys?.auth, updated_at: new Date().toISOString(),
    }, { onConflict: 'endpoint' });
    if (error) throw error;
    return { granted: true, message: 'Background reminders are enabled on this device.' };
}

async function loadReminderData() {
    const results = await Promise.all([
        supabaseClient.from('assignments').select('*'),
        supabaseClient.from('custom_events').select('*'),
        supabaseClient.from('courses').select('*'),
    ]);
    const failed = results.find((result) => result.error)?.error;
    if (failed) throw failed;
    const [{ data: assignments }, { data: customEvents }, { data: courses }] = results;
    return { assignments: assignments || [], customEvents: (customEvents || []).filter((event) => event.is_active !== false), courses: courses || [] };
}

export async function renderReminderDashboard() {
    if (!isWorkspaceFeatureVisible('reminders')) {
        document.getElementById('remindersDashboardCard')?.remove();
        return;
    }
    if (typeof document === 'undefined') return;
    const host = document.getElementById('dashboardWidgets') || document.getElementById('dashboardGrid');
    if (!host) return;
    let card = document.getElementById('remindersDashboardCard');
    if (!card) {
        card = document.createElement('section');
        card.id = 'remindersDashboardCard';
        card.dataset.dashboardWidget = 'reminders';
        host.appendChild(card);
    }
    card.className = 'lg:col-span-2 bg-zinc-50 dark:bg-brand-800 p-6 rounded-2xl border border-zinc-200 dark:border-brand-700';
    const prefs = getReminderPreferences();
    const data = await loadReminderData();
    const items = collectReminderItems(data.assignments, data.customEvents, data.courses, new Date(), prefs.timezone).slice(0, 4);
    const nextAction = items[0]
        ? items[0].daysUntil <= 0 ? `Start with “${items[0].title}” today.` : `Next step: plan time for “${items[0].title}”.`
        : 'Nothing upcoming. Add a due date or calendar event to see it here.';
    card.innerHTML = `
        <div class="flex items-start justify-between gap-3 mb-4">
            <div><h3 class="text-md font-bold text-zinc-800 dark:text-zinc-200">Upcoming reminders</h3><p class="text-xs text-zinc-500 dark:text-zinc-400 mt-1">${prefs.enabled ? `Checked at ${escapeHtml(prefs.time)} in ${escapeHtml(prefs.timezone)}.` : 'Reminders are paused in Settings.'}</p></div>
            <button type="button" onclick="openSettingsModal(); switchSettingsTab('study')" class="text-xs font-bold text-indigo-600 dark:text-indigo-400 hover:underline">Manage</button>
        </div>
        <p class="mb-3 rounded-xl bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-700 dark:bg-indigo-950/30 dark:text-indigo-200">${escapeHtml(nextAction)}</p>
        ${items.length ? `<ul class="space-y-2">${items.map((item) => `<li class="flex items-center justify-between gap-3 rounded-xl bg-white dark:bg-brand-900 border border-zinc-200/70 dark:border-brand-700 px-3 py-2.5"><span class="min-w-0"><span class="block text-xs font-bold text-zinc-800 dark:text-white truncate">${escapeHtml(item.title)}</span><span class="block text-[11px] text-zinc-500 dark:text-zinc-400">${escapeHtml(item.kind)} · ${escapeHtml(item.detail)}</span></span><span class="shrink-0 text-[11px] font-bold ${item.daysUntil === 0 ? 'text-rose-500' : 'text-indigo-600 dark:text-indigo-400'}">${escapeHtml(relativeDate(item.daysUntil))}</span></li>`).join('')}</ul>` : ''}
    `;
    applyDashboardWidgetLayout();
}

export async function checkDueReminders() {
    const userId = typeof window !== 'undefined' ? window.currentUser?.id : activeReminderUserId;
    if (!userId || activeReminderUserId !== userId) return;
    const prefs = getReminderPreferences(userId);
    if (!prefs.enabled || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const now = new Date();
    if (!isReminderTimeReached(prefs.time, prefs.timezone, now)) return;
    const data = await loadReminderData();
    if (activeReminderUserId !== userId || window.currentUser?.id !== userId) return;
    const notifiedKey = accountKey(NOTIFIED_PREFIX, userId);
    const notified = getNotified(notifiedKey);
    const eligible = collectReminderItems(data.assignments, data.customEvents, data.courses, now, prefs.timezone).filter((item) => prefs.offsets.includes(item.daysUntil));
    eligible.forEach((item) => {
        const key = `${item.id}:${item.date}:${item.daysUntil}`;
        if (notified[key]) return;
        new Notification(`DueVinci: ${relativeDate(item.daysUntil)}`, { body: `${item.title} · ${item.detail}`, tag: key, icon: './assets/icons/icon-192x192.png' });
        notified[key] = Date.now();
    });
    // Keep one month of local notification markers.
    Object.keys(notified).forEach((key) => { if (Date.now() - notified[key] > 31 * 86400000) delete notified[key]; });
    saveNotified(notifiedKey, notified);
}

function getNotified(key) {
    try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; }
}

function saveNotified(key, entries) {
    try { localStorage.setItem(key, JSON.stringify(entries)); } catch { /* Notification history is optional. */ }
}

async function writeReminderSchedule(userId, schedule) {
    const { data, error } = await supabaseClient.from('profiles')
        .update({
            reminders_enabled: schedule.enabled,
            reminder_offsets: schedule.offsets,
            reminder_time: schedule.time,
            reminder_timezone: schedule.timezone,
        })
        .eq('user_id', userId)
        .select('reminders_enabled, reminder_offsets, reminder_time, reminder_timezone')
        .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('Your reminder settings could not be found. Reopen Settings and try again.');
    return normalizeSchedule({
        enabled: data.reminders_enabled,
        offsets: data.reminder_offsets,
        time: data.reminder_time,
        timezone: data.reminder_timezone,
    });
}

export async function initializeReminderSettings(user = typeof window !== 'undefined' ? window.currentUser : null) {
    const userId = user?.id;
    if (!userId) return null;
    activeReminderUserId = userId;
    const cached = readAccountSchedule(userId);
    activeSchedule = cached?.schedule || normalizeSchedule();

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (cached?.pending) registerReminderOnlineListener();
        return activeSchedule;
    }

    try {
        if (cached?.pending) {
            const saved = await writeReminderSchedule(userId, cached.schedule);
            if (activeReminderUserId !== userId || window.currentUser?.id !== userId) return null;
            activeSchedule = saved;
            writeAccountSchedule(userId, saved, false);
            refreshReminderSettings();
            return saved;
        }

        const { data, error } = await supabaseClient.from('profiles')
            .select('reminders_enabled, reminder_offsets, reminder_time, reminder_timezone')
            .eq('user_id', userId)
            .maybeSingle();
        if (error) throw error;
        if (!data) throw new Error('Your reminder settings could not be found.');
        if (activeReminderUserId !== userId || window.currentUser?.id !== userId) return null;

        const schedule = normalizeSchedule({
            enabled: data.reminders_enabled,
            offsets: data.reminder_offsets,
            time: data.reminder_time || cached?.schedule.time,
            timezone: data.reminder_timezone || cached?.schedule.timezone,
        });
        activeSchedule = schedule;
        writeAccountSchedule(userId, schedule, false);
        if (!validReminderTime(data.reminder_time) || !isValidReminderTimezone(data.reminder_timezone)) {
            try {
                const saved = await writeReminderSchedule(userId, schedule);
                if (activeReminderUserId === userId && window.currentUser?.id === userId) {
                    activeSchedule = saved;
                    writeAccountSchedule(userId, saved, false);
                }
            } catch (saveError) {
                writeAccountSchedule(userId, schedule, true);
                console.warn('Reminder defaults will sync when the connection is available:', saveError.message || saveError);
            }
        }
        refreshReminderSettings();
        return activeSchedule;
    } catch (error) {
        registerReminderOnlineListener();
        console.warn('Reminder settings could not be refreshed:', error.message || error);
        refreshReminderSettings();
        return activeSchedule;
    }
}

function registerReminderOnlineListener() {
    if (onlineListener || typeof window === 'undefined') return;
    onlineListener = () => {
        const userId = activeReminderUserId;
        if (!userId || window.currentUser?.id !== userId) return;
        initializeReminderSettings(window.currentUser).then(() => {
            if (window.currentUser?.id === userId) startReminderService();
        }).catch((error) => console.warn('Reminder settings will retry after reconnect:', error.message || error));
    };
    window.addEventListener('online', onlineListener);
}

export function startReminderService() {
    if (reminderTimer) clearInterval(reminderTimer);
    if (!activeReminderUserId) return;
    renderReminderDashboard().catch(() => {});
    checkDueReminders().catch(() => {});
    reminderTimer = setInterval(() => checkDueReminders().catch(() => {}), 15 * 60 * 1000);
}

export function stopReminderService() {
    if (reminderTimer) clearInterval(reminderTimer);
    reminderTimer = null;
    if (onlineListener && typeof window !== 'undefined') window.removeEventListener('online', onlineListener);
    onlineListener = null;
    activeReminderUserId = null;
    activeSchedule = null;
}

export function refreshReminderSettings() {
    if (typeof document === 'undefined') return;
    const prefs = getReminderPreferences();
    const toggle = document.getElementById('remindersEnabled');
    const schedule = document.getElementById('reminderSchedule');
    const time = document.getElementById('reminderTime');
    const timezoneLabel = document.getElementById('reminderTimezoneLabel');
    if (toggle) toggle.checked = prefs.enabled;
    if (schedule) {
        schedule.querySelector('[data-current-reminder-schedule]')?.remove();
        const offsetsValue = prefs.offsets.join(',');
        if (![...schedule.options].some((option) => option.value === offsetsValue)) {
            const option = document.createElement('option');
            option.value = offsetsValue;
            option.dataset.currentReminderSchedule = 'true';
            option.textContent = `Current schedule: ${prefs.offsets.map((offset) => offset === 0 ? 'due date' : `${offset} day${offset === 1 ? '' : 's'} before`).join(', ')}`;
            schedule.insertBefore(option, schedule.firstChild);
        }
        schedule.value = offsetsValue;
    }
    if (time) time.value = prefs.time;
    if (timezoneLabel) {
        let timezoneName = '';
        try {
            timezoneName = new Intl.DateTimeFormat('en-US', { timeZone: prefs.timezone, timeZoneName: 'long' }).formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value || '';
        } catch { /* The stored value was already validated. */ }
        timezoneLabel.textContent = `Time zone: ${prefs.timezone}${timezoneName ? ` (${timezoneName})` : ''}. This stays with your account on other devices.`;
    }
}

export async function saveReminderSettingsFromUI() {
    const userId = typeof window !== 'undefined' ? window.currentUser?.id : null;
    if (!userId) return;
    const enabled = document.getElementById('remindersEnabled')?.checked !== false;
    const offsets = String(document.getElementById('reminderSchedule')?.value || DEFAULT_REMINDER_OFFSETS.join(',')).split(',').map(Number);
    const time = document.getElementById('reminderTime')?.value;
    const message = document.getElementById('reminderSettingsMsg');
    if (!validReminderTime(time)) {
        if (message) {
            message.textContent = 'Choose a valid reminder time.';
            message.classList.remove('hidden');
        }
        return;
    }
    const schedule = saveReminderPreferences({ enabled, offsets, time }, userId);
    if (navigator.onLine !== false) {
        try {
            const saved = await writeReminderSchedule(userId, schedule);
            if (activeReminderUserId !== userId || window.currentUser?.id !== userId) return;
            activeSchedule = saved;
            writeAccountSchedule(userId, saved, false);
            if (message) message.textContent = saved.enabled
                ? `Saved. Reminders use ${saved.time} in ${saved.timezone}.`
                : 'Saved. Reminders are paused.';
        } catch (error) {
            writeAccountSchedule(userId, schedule, true);
            registerReminderOnlineListener();
            if (message) message.textContent = `Saved on this device. It will sync when you reconnect. ${error.message || ''}`.trim();
        }
    } else if (message) {
        message.textContent = 'Saved on this device. It will sync when you reconnect.';
        registerReminderOnlineListener();
    }
    if (message) message.classList.remove('hidden');
    refreshReminderSettings();
    renderReminderDashboard().catch(() => {});
    startReminderService();
}

export async function useDeviceTimezoneForReminders() {
    const userId = typeof window !== 'undefined' ? window.currentUser?.id : null;
    if (!userId) return;
    const schedule = saveReminderPreferences({ timezone: getDeviceReminderTimezone() }, userId);
    refreshReminderSettings();
    const message = document.getElementById('reminderSettingsMsg');
    if (navigator.onLine !== false) {
        try {
            const saved = await writeReminderSchedule(userId, schedule);
            if (activeReminderUserId !== userId || window.currentUser?.id !== userId) return;
            activeSchedule = saved;
            writeAccountSchedule(userId, saved, false);
            if (message) message.textContent = `Time zone updated to ${saved.timezone}.`;
        } catch (error) {
            writeAccountSchedule(userId, schedule, true);
            registerReminderOnlineListener();
            if (message) message.textContent = `Time zone saved on this device and will sync when you reconnect. ${error.message || ''}`.trim();
        }
    } else if (message) {
        message.textContent = 'Time zone saved on this device and will sync when you reconnect.';
        registerReminderOnlineListener();
    }
    if (message) message.classList.remove('hidden');
}

if (typeof window !== 'undefined') {
    window.requestReminderPermission = async () => {
        let result;
        try { result = await subscribeToPushNotifications(window.currentUser); } catch (error) { result = { granted: false, message: error?.message || 'Could not enable background reminders.' }; }
        const message = document.getElementById('reminderSettingsMsg');
        if (message) { message.textContent = result.message; message.classList.remove('hidden'); }
    };
    window.saveReminderSettingsFromUI = saveReminderSettingsFromUI;
    window.useDeviceTimezoneForReminders = useDeviceTimezoneForReminders;
}
