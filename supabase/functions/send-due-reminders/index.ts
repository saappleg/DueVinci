import webpush from 'npm:web-push@3.6.7'
import { createAdminClient } from 'npm:@supabase/server@1.10.0/core'
import { constantTimeSecretMatches } from '../_shared/calendar_oauth.ts'

const PAGE_SIZE = 500
const MAX_PAGES = 100
const DEFAULT_OFFSETS = [0, 1, 3]
const REMINDER_GRACE_MINUTES = 5
const CLAIM_LEASE_MS = 3 * 60_000

type Row = Record<string, unknown>

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createWorkerAdminClient() {
  return createAdminClient()
}

async function fetchAllRows(loadPage: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Row[]> {
  const rows: Row[] = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE_SIZE
    const { data, error } = await loadPage(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    if (!Array.isArray(data)) throw new Error('A reminder query returned an invalid result.')
    const pageRows = data.filter(isRow)
    rows.push(...pageRows)
    if (pageRows.length < PAGE_SIZE) return rows
  }
  throw new Error('A reminder query exceeded its pagination limit.')
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function normalizeOffsets(value: unknown): number[] {
  if (!Array.isArray(value)) return [...DEFAULT_OFFSETS]
  const offsets = [...new Set(value.filter((offset): offset is number => (
    typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 && offset <= 30
  )))].sort((a, b) => a - b)
  return offsets.length ? offsets : [...DEFAULT_OFFSETS]
}

function dateOrdinal(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const date = value.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const ordinal = Math.floor(Date.parse(`${date}T00:00:00.000Z`) / 86_400_000)
  return Number.isFinite(ordinal) && new Date(ordinal * 86_400_000).toISOString().slice(0, 10) === date
    ? ordinal
    : null
}

function addCalendarDays(value: string, days: number): string | null {
  const ordinal = dateOrdinal(value)
  return ordinal === null ? null : new Date((ordinal + days) * 86_400_000).toISOString().slice(0, 10)
}

function localDateAndMinute(now: Date, timezone: string): { date: string; minute: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
    const date = `${values.year}-${values.month}-${values.day}`
    const hour = Number(values.hour)
    const minute = Number(values.minute)
    if (dateOrdinal(date) === null || !Number.isInteger(hour) || !Number.isInteger(minute)) return null
    return { date, minute: hour * 60 + minute }
  } catch {
    return null
  }
}

function reminderTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{2}):(\d{2})(?::[0-5]\d(?:\.\d+)?)?$/.exec(value)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  return hour < 24 && minute < 60 ? hour * 60 + minute : null
}

function reminderDateInWindow(now: Date, timezone: string, targetMinute: number): string | null {
  const local = localDateAndMinute(now, timezone)
  if (!local) return null
  const todayOrdinal = dateOrdinal(local.date)
  if (todayOrdinal === null) return null

  const currentWallMinute = todayOrdinal * 1440 + local.minute
  const scheduleDayOrdinal = local.minute >= targetMinute ? todayOrdinal : todayOrdinal - 1
  const scheduledWallMinute = scheduleDayOrdinal * 1440 + targetMinute
  const elapsedMinutes = currentWallMinute - scheduledWallMinute
  if (elapsedMinutes >= 0 && elapsedMinutes <= REMINDER_GRACE_MINUTES) {
    return new Date(scheduleDayOrdinal * 86_400_000).toISOString().slice(0, 10)
  }

  // A selected time can fall inside a daylight-saving jump. Allow the same
  // short retry window after the first valid local minute if a cron tick fails.
  for (let minutesAgo = 0; minutesAgo <= REMINDER_GRACE_MINUTES; minutesAgo += 1) {
    const gapEndTime = new Date(now.getTime() - minutesAgo * 60_000)
    const afterGap = localDateAndMinute(gapEndTime, timezone)
    const beforeGap = localDateAndMinute(new Date(gapEndTime.getTime() - 60_000), timezone)
    const afterOrdinal = afterGap ? dateOrdinal(afterGap.date) : null
    const beforeOrdinal = beforeGap ? dateOrdinal(beforeGap.date) : null
    if (!afterGap || !beforeGap || afterOrdinal === null || beforeOrdinal === null) continue

    const beforeWallMinute = beforeOrdinal * 1440 + beforeGap.minute
    const afterWallMinute = afterOrdinal * 1440 + afterGap.minute
    const targetWallMinute = afterOrdinal * 1440 + targetMinute
    if (afterWallMinute - beforeWallMinute > 1
      && targetWallMinute > beforeWallMinute
      && targetWallMinute < afterWallMinute) return afterGap.date
  }
  return null
}

function daysUntil(date: unknown, today: string): number | null {
  const dueOrdinal = dateOrdinal(date)
  const todayOrdinal = dateOrdinal(today)
  return dueOrdinal === null || todayOrdinal === null ? null : dueOrdinal - todayOrdinal
}

function dueLabel(days: number): string {
  if (days === -1) return 'Due yesterday'
  if (days < -1) return 'Past due'
  if (days === 0) return 'Due today'
  if (days === 1) return 'Due tomorrow'
  return `Due in ${days} days`
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Use POST for scheduled reminders.' }, 405)
  const cronSecret = Deno.env.get('REMINDER_CRON_SECRET') || ''
  const suppliedSecret = req.headers.get('x-reminder-cron-secret') || ''
  if (!await constantTimeSecretMatches(suppliedSecret, cronSecret)) return json({ error: 'Unauthorized' }, 401)

  const url = Deno.env.get('SUPABASE_URL')
  const vapidSubject = Deno.env.get('VAPID_SUBJECT')
  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY')
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY')
  if (!url || !vapidSubject || !vapidPublicKey || !vapidPrivateKey) {
    return json({ error: 'Reminder delivery is not configured.' }, 503)
  }

  let admin: ReturnType<typeof createWorkerAdminClient>
  try {
    admin = createWorkerAdminClient()
  } catch {
    return json({ error: 'Reminder delivery is not configured.' }, 503)
  }
  async function sendForSubscription(
    subscription: Row,
    reminderKey: string,
    notificationTag: string,
    title: string,
    body: string,
  ): Promise<'sent' | 'skipped' | 'failed'> {
    const subscriptionId = stringValue(subscription.id)
    const endpoint = stringValue(subscription.endpoint)
    const p256dh = stringValue(subscription.p256dh)
    const auth = stringValue(subscription.auth)
    if (!subscriptionId || !endpoint || !p256dh || !auth) return 'failed'

    const leaseExpiresAt = new Date(Date.now() + CLAIM_LEASE_MS).toISOString()
    const { error: claimError } = await admin.from('push_delivery_log').insert({
      subscription_id: subscriptionId,
      reminder_key: reminderKey,
      claim_expires_at: leaseExpiresAt,
    })
    if (claimError) {
      if (claimError.code !== '23505') return 'failed'
      const { data, error: readError } = await admin.from('push_delivery_log')
        .select('claim_expires_at')
        .eq('subscription_id', subscriptionId)
        .eq('reminder_key', reminderKey)
        .limit(1)
      if (readError) return 'failed'
      const existing = Array.isArray(data) ? data.find(isRow) : undefined
      const existingExpiry = stringValue(existing?.claim_expires_at)
      if (!existingExpiry || !Number.isFinite(Date.parse(existingExpiry)) || Date.parse(existingExpiry) > Date.now()) return 'skipped'

      const { data: reclaimed, error: reclaimError } = await admin.from('push_delivery_log')
        .update({ claim_expires_at: leaseExpiresAt })
        .eq('subscription_id', subscriptionId)
        .eq('reminder_key', reminderKey)
        .eq('claim_expires_at', existingExpiry)
        .select('subscription_id')
      if (reclaimError) return 'failed'
      if (!Array.isArray(reclaimed) || reclaimed.length === 0) return 'skipped'
    }

    const releaseClaim = async () => {
      const { error } = await admin.from('push_delivery_log').delete()
        .eq('subscription_id', subscriptionId)
        .eq('reminder_key', reminderKey)
        .eq('claim_expires_at', leaseExpiresAt)
      if (error) console.warn('Could not release a failed reminder delivery claim.')
      return error
    }

    try {
      await webpush.sendNotification(
        { endpoint, keys: { p256dh, auth } },
        JSON.stringify({ title, body, tag: notificationTag }),
        { TTL: 86_400 },
      )
      const { data, error: completeError } = await admin.from('push_delivery_log')
        .update({ claim_expires_at: null })
        .eq('subscription_id', subscriptionId)
        .eq('reminder_key', reminderKey)
        .eq('claim_expires_at', leaseExpiresAt)
        .select('subscription_id')
      if (completeError || !Array.isArray(data) || data.length === 0) {
        console.warn('Could not complete a reminder delivery claim.')
        return 'failed'
      }
      return 'sent'
    } catch (error) {
      const status = isRow(error) && typeof error.statusCode === 'number' ? error.statusCode : 0
      if (status === 404 || status === 410) {
        const { error: removalError } = await admin.from('push_subscriptions').delete().eq('id', subscriptionId)
        if (removalError) {
          console.warn('Could not remove an expired reminder subscription.')
          await releaseClaim()
        }
        return removalError ? 'failed' : 'skipped'
      }
      await releaseClaim()
      return 'failed'
    }
  }

  try {
    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey)
  } catch {
    return json({ error: 'Reminder delivery is not configured.' }, 503)
  }

  const now = new Date()
  let sent = 0
  let failed = 0
  let skipped = 0

  try {
    const profiles = await fetchAllRows((from, to) => admin.from('profiles')
      .select('user_id, reminders_enabled, reminder_offsets, reminder_time, reminder_timezone')
      .eq('reminders_enabled', true)
      .order('user_id', { ascending: true })
      .range(from, to))

    for (const profile of profiles) {
      const userId = stringValue(profile.user_id)
      const timezone = stringValue(profile.reminder_timezone)
      const targetMinute = reminderTime(profile.reminder_time)
      if (!userId || !timezone || targetMinute === null) continue
      const deliveryTime = localDateAndMinute(now, timezone)
      if (!deliveryTime) continue
      const reminderDate = reminderDateInWindow(now, timezone, targetMinute)
      if (!reminderDate) continue
      const offsets = normalizeOffsets(profile.reminder_offsets)
      const lastDueDate = addCalendarDays(reminderDate, Math.max(...offsets))
      if (!lastDueDate) continue

      try {
        const subscriptions = await fetchAllRows((from, to) => admin.from('push_subscriptions')
          .select('id, endpoint, p256dh, auth')
          .eq('user_id', userId)
          .order('id', { ascending: true })
          .range(from, to))
        if (!subscriptions.length) continue

        const [assignments, events] = await Promise.all([
          fetchAllRows((from, to) => admin.from('assignments')
            .select('id, title, due_date, course_id')
            .eq('user_id', userId)
            .eq('is_completed', false)
            .gte('due_date', reminderDate)
            .lte('due_date', lastDueDate)
            .order('id', { ascending: true })
            .range(from, to)),
          fetchAllRows((from, to) => admin.from('custom_events')
            .select('id, title, event_date, is_active')
            .eq('user_id', userId)
            .gte('event_date', reminderDate)
            .lte('event_date', lastDueDate)
            .order('id', { ascending: true })
            .range(from, to)),
        ])
        if (!assignments.length && !events.length) continue

        const courseIds = [...new Set(assignments.map((assignment) => stringValue(assignment.course_id)).filter(Boolean))]
        const courses = courseIds.length ? await fetchAllRows((from, to) => admin.from('courses')
            .select('id, name, code')
            .eq('user_id', userId)
            .in('id', courseIds)
            .order('id', { ascending: true })
            .range(from, to)) : []

        const courseNames = new Map(courses.map((course) => [
          stringValue(course.id),
          stringValue(course.name) || stringValue(course.code) || 'Coursework',
        ]))
        const reminders: Array<{ key: string; tag: string; label: string; title: string; detail: string }> = []

        for (const assignment of assignments) {
          const date = stringValue(assignment.due_date).slice(0, 10)
          const days = daysUntil(date, reminderDate)
          const deliveryDays = daysUntil(date, deliveryTime.date)
          const id = stringValue(assignment.id)
          if (!id || days === null || days < 0 || !offsets.includes(days)) continue
          reminders.push({
            key: `${id}:${date}:${days}`,
            tag: `assignment:${id}:${date}:${days}`,
            label: dueLabel(deliveryDays ?? days),
            title: stringValue(assignment.title, 'Untitled coursework'),
            detail: courseNames.get(stringValue(assignment.course_id)) || 'Coursework',
          })
        }

        for (const event of events) {
          if (event.is_active === false) continue
          const date = stringValue(event.event_date).slice(0, 10)
          const days = daysUntil(date, reminderDate)
          const deliveryDays = daysUntil(date, deliveryTime.date)
          const id = stringValue(event.id)
          if (!id || days === null || days < 0 || !offsets.includes(days)) continue
          reminders.push({
            key: `event:${id}:${date}:${days}`,
            tag: `event:${id}:${date}:${days}`,
            label: dueLabel(deliveryDays ?? days),
            title: stringValue(event.title, 'Untitled event'),
            detail: 'Calendar',
          })
        }

        for (const reminder of reminders) {
          for (const subscription of subscriptions) {
            const result = await sendForSubscription(
              subscription,
              reminder.key,
              reminder.tag,
              `DueVinci: ${reminder.label}`,
              `${reminder.title} · ${reminder.detail}`,
            )
            if (result === 'sent') sent += 1
            else if (result === 'failed') failed += 1
            else skipped += 1
          }
        }
      } catch (error) {
        failed += 1
        console.error('Reminder delivery could not complete for an account:', error instanceof Error ? error.message : 'unknown error')
      }
    }
  } catch (error) {
    console.error('Reminder delivery could not load account schedules:', error instanceof Error ? error.message : 'unknown error')
    return json({ error: 'Reminder delivery could not complete.' }, 503)
  }

  return json({ sent, failed, skipped, date: now.toISOString().slice(0, 10) }, failed ? 503 : 200)
})
