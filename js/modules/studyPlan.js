// --- AI STUDY SCHEDULE & WORKLOAD BALANCER MODULE ---
import { calculateDaysRemaining } from './academics.js';
import { isWorkspaceFeatureVisible } from './ui.js';
import { supabaseClient } from './config.js';
import { escapeHtml, escapeInlineJs, fireConfetti, getLocalDateKey, recordStudyActivity } from './utils.js';
import { getCourseDateBounds, isDateWithinCourseWindow, isWeeklyPacedCourse } from './courseDates.js';
import { getWeekStartDayIndex } from './weekPreferences.js';
import { getStudyCalibrationContext, getPersonalizedStudyEstimate, recordStudyPlanCompletionIfEntitled, removeStudyPlanCompletion } from './studyCalibration.js';

function inlineArg(value) {
    return escapeHtml(escapeInlineJs(value));
}

let cachedStudyPlan = [];
let cachedCoursesById = new Map();
const MANUAL_PLAN_MOVES_KEY = 'duevinci_manual_study_plan_moves';
const PLAN_MOVE_SYNC_INTERVAL_MS = 30_000;
let draggedStudyPlanTaskId = null;
let studyPlanMoveNotice = '';
let lastStudyPlanMove = null;
let planMoveSyncUserId = null;
let planMoveSyncTimer = null;
let planMoveSyncInFlight = null;

function getManualStudyMoves() {
    try {
        const stored = JSON.parse(localStorage.getItem(MANUAL_PLAN_MOVES_KEY) || '{}');
        if (!stored || typeof stored !== 'object') return {};
        return Object.fromEntries(Object.entries(stored).map(([taskId, move]) => [taskId,
            typeof move === 'string' ? { date: move, updatedAt: '' } : move,
        ]));
    } catch { return {}; }
}

function saveManualStudyMoves(moves) {
    try { localStorage.setItem(MANUAL_PLAN_MOVES_KEY, JSON.stringify(moves)); } catch { /* Optional local preference. */ }
}

function applyManualStudyMoves(days) {
    const moves = getManualStudyMoves();
    Object.entries(moves).forEach(([taskId, move]) => {
        const targetDate = move?.date;
        if (!targetDate) return;
        const source = days.find((day) => day.assignedTasks.some((entry) => entry.task.id === taskId));
        const target = days.find((day) => day.date === targetDate);
        const entry = source?.assignedTasks.find((item) => item.task.id === taskId);
        if (!source || !entry) return;

        // Once a pinned day has passed, let the normal overdue/current plan
        // surface unfinished work again instead of hiding it off-screen.
        if (!target && targetDate < days[0]?.date) return;

        // A saved manual date is the user's placement decision. Keep honoring
        // it if course dates or rest-day settings later change. When the date
        // is outside this render's horizon, hide the task instead of letting
        // the automatic scheduler silently place it somewhere else.
        source.assignedTasks = source.assignedTasks.filter((item) => item.task.id !== taskId);
        if (target) target.assignedTasks.push(entry);
    });
}

function activeManualMoveDate(moves, taskId) {
    return moves[taskId]?.date || '';
}

function currentPlanMoveUser() {
    return typeof window !== 'undefined' ? window.currentUser : null;
}

async function syncManualStudyPlanMoves(user = currentPlanMoveUser()) {
    if (!user?.id || (typeof navigator !== 'undefined' && navigator.onLine === false)) return false;
    if (planMoveSyncInFlight) return planMoveSyncInFlight;

    planMoveSyncInFlight = (async () => {
        const { data: remoteMoves, error } = await supabaseClient
            .from('study_plan_moves')
            .select('task_id, planned_for, updated_at')
            .eq('user_id', user.id);
        if (error) throw error;

        const localMoves = getManualStudyMoves();
        let remoteChangesApplied = false;
        (remoteMoves || []).forEach((row) => {
            const localMove = localMoves[row.task_id];
            const localTime = Date.parse(localMove?.updatedAt || '') || 0;
            const remoteTime = Date.parse(row.updated_at || '') || 0;
            if (!localMove || remoteTime > localTime) {
                localMoves[row.task_id] = { date: row.planned_for || null, updatedAt: row.updated_at || '' };
                remoteChangesApplied = true;
            }
        });

        const uploadRows = Object.entries(localMoves)
            .filter(([, move]) => move && move.date !== undefined)
            .map(([taskId, move]) => {
                const updatedAt = move.updatedAt || new Date().toISOString();
                move.updatedAt = updatedAt;
                return { user_id: user.id, task_id: taskId, planned_for: move.date || null, updated_at: updatedAt };
            });
        if (uploadRows.length > 0) {
            const { error: uploadError } = await supabaseClient.from('study_plan_moves').upsert(uploadRows);
            if (uploadError) throw uploadError;
        }
        saveManualStudyMoves(localMoves);
        return { synced: true, remoteChangesApplied };
    })();

    try {
        return await planMoveSyncInFlight;
    } finally {
        planMoveSyncInFlight = null;
    }
}

async function initializePlanMoveSync(user = currentPlanMoveUser()) {
    if (!user?.id || planMoveSyncUserId === user.id) return;
    planMoveSyncUserId = user.id;
    try {
        await syncManualStudyPlanMoves(user);
    } catch (error) {
        console.warn('Study-plan move sync deferred:', error.message || error);
    }
    if (planMoveSyncTimer) clearInterval(planMoveSyncTimer);
    planMoveSyncTimer = setInterval(() => {
        syncManualStudyPlanMoves(user).then((result) => {
            if (result?.remoteChangesApplied && typeof window !== 'undefined') window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
        }).catch((error) => console.warn('Study-plan move sync failed:', error.message || error));
    }, PLAN_MOVE_SYNC_INTERVAL_MS);
}

function saveAndSyncManualStudyMoves(moves) {
    saveManualStudyMoves(moves);
    syncManualStudyPlanMoves().catch((error) => console.warn('Study-plan move will sync when reconnected:', error.message || error));
}

function getStudyPlanBlock(taskId) {
    for (const day of cachedStudyPlan) {
        const block = day.allBlocks?.find((item) => item.taskId === taskId);
        if (block) return { block, day };
    }
    return null;
}

/** Checks whether a manual move preserves rest days, deadlines, and lesson order. */
export function getStudyPlanMoveError(taskId, targetDate) {
    const source = getStudyPlanBlock(taskId);
    const target = cachedStudyPlan.find((day) => day.date === targetDate);
    if (!source || !target) return 'That study block is no longer available. Refresh the plan and try again.';
    if (target.isRestDay) return 'Rest days are protected. Choose an active study day instead.';
    if (calculateDaysRemaining(source.block.dueDate, target.currentDate) < 0) return 'That assignment cannot be moved past its due date.';
    if (!isDateWithinCourseWindow(target.date, cachedCoursesById.get(source.block.courseId))) return 'Choose a date inside this class and term date range.';

    if (source.block.lessonNumber !== null) {
        const unitLessons = cachedStudyPlan.flatMap((day) => day.allBlocks
            .filter((block) => block.courseId === source.block.courseId
                && block.unitNumber === source.block.unitNumber
                && block.lessonNumber !== null)
            .map((block) => ({ block, date: day.date })));
        const hasEarlierLessonAfterTarget = unitLessons.some(({ block, date }) =>
            block.lessonNumber < source.block.lessonNumber && date > targetDate);
        const hasLaterLessonBeforeTarget = unitLessons.some(({ block, date }) =>
            block.lessonNumber > source.block.lessonNumber && date < targetDate);
        if (hasEarlierLessonAfterTarget || hasLaterLessonBeforeTarget) {
            return 'Keep lessons in order: move the earlier or later lesson first.';
        }
    }
    return '';
}

export function getStudyPlanMoveTargets(taskId) {
    const source = getStudyPlanBlock(taskId);
    if (!source) return [];
    return cachedStudyPlan
        .filter((day) => day.date !== source.day.date && !getStudyPlanMoveError(taskId, day.date))
        .map((day) => ({
            date: day.date,
            label: `${day.dayOfWeek}, ${day.displayDate}`,
            totalMinutes: day.totalMinutes,
            sessionCount: day.allBlocks.length,
        }));
}

function rerenderStudyPlanWithNotice(message) {
    studyPlanMoveNotice = message;
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        return window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
    return Promise.resolve();
}

export function startStudyPlanDrag(event, taskId) {
    draggedStudyPlanTaskId = taskId;
    if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', taskId);
    }
}

export function allowStudyPlanDrop(event) {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

export async function dropStudyPlanBlock(event, targetDate) {
    event.preventDefault();
    event.stopPropagation();
    const taskId = event.dataTransfer?.getData('text/plain') || draggedStudyPlanTaskId;
    draggedStudyPlanTaskId = null;
    if (taskId) await moveStudyPlanBlock(taskId, targetDate);
}

export async function moveStudyPlanBlock(taskId, targetDate) {
    const error = getStudyPlanMoveError(taskId, targetDate);
    if (error) {
        await rerenderStudyPlanWithNotice(error);
        return false;
    }
    const source = getStudyPlanBlock(taskId);
    const moves = getManualStudyMoves();
    lastStudyPlanMove = {
        taskId,
        previousTarget: activeManualMoveDate(moves, taskId) || source.day.date,
        targetDate,
    };
    moves[taskId] = { date: source.day.date === targetDate ? null : targetDate, updatedAt: new Date().toISOString() };
    saveAndSyncManualStudyMoves(moves);
    await rerenderStudyPlanWithNotice('Study block moved. Refresh keeps your manual placements.');
    return true;
}

export async function moveStudyPlanBlockAndOpenDay(taskId, targetDate) {
    const moved = await moveStudyPlanBlock(taskId, targetDate);
    if (moved) await openStudyPlanDayModal(targetDate);
}

export async function undoStudyPlanMove() {
    if (!lastStudyPlanMove) {
        await rerenderStudyPlanWithNotice('There is no recent study-block move to undo.');
        return false;
    }
    const move = lastStudyPlanMove;
    const moves = getManualStudyMoves();
    const current = getStudyPlanBlock(move.taskId);
    if (!current) {
        lastStudyPlanMove = null;
        await rerenderStudyPlanWithNotice('That study block is no longer available. Refresh the plan and try again.');
        return false;
    }
    moves[move.taskId] = { date: move.previousTarget === current.day.date ? null : move.previousTarget, updatedAt: new Date().toISOString() };
    saveAndSyncManualStudyMoves(moves);
    lastStudyPlanMove = null;
    await rerenderStudyPlanWithNotice('Study-block move undone.');
    const modal = typeof document !== 'undefined' ? document.getElementById('studyPlanDayModal') : null;
    if (modal && !modal.classList.contains('hidden')) await openStudyPlanDayModal(move.previousTarget);
    return true;
}

export async function resetManualStudyPlanMoves() {
    const moves = getManualStudyMoves();
    Object.keys(moves).forEach((taskId) => {
        moves[taskId] = { date: null, updatedAt: new Date().toISOString() };
    });
    saveAndSyncManualStudyMoves(moves);
    lastStudyPlanMove = null;
    await rerenderStudyPlanWithNotice('Manual placements reset to the balanced plan.');
}

/**
 * Extracts unit number from an assignment or task object.
 * @param {Object} item Assignment/task object or title string
 * @returns {number} unit number (0 if none)
 */
export function getUnitNumber(item) {
    if (!item) return 0;
    if (typeof item === 'object') {
        if (item.unit_number !== undefined && item.unit_number !== null && item.unit_number !== '') {
            const parsed = parseInt(item.unit_number, 10);
            if (!isNaN(parsed) && parsed > 0) return parsed;
        }
    }
    const title = typeof item === 'string' ? item : (item.title || item.rawTitle || '');
    const match = title.match(/(?:unit|wk|week|module|mod)\s*([0-9]+)/i);
    if (match) return parseInt(match[1], 10) || 0;
    return 0;
}

/**
 * Extracts lesson number from an assignment or task object for proper sequential ordering (Lesson 1, 2, 3, 4...).
 * @param {Object} item Assignment/task object or title string
 * @returns {number} lesson number (999 if unspecified)
 */
export function getLessonNumber(item) {
    if (!item) return 999;
    if (typeof item === 'object') {
        if (item.lesson_number !== undefined && item.lesson_number !== null && item.lesson_number !== '') {
            const parsed = parseInt(item.lesson_number, 10);
            if (!isNaN(parsed) && parsed > 0) return parsed;
        }
    }
    const title = typeof item === 'string' ? item : (item.title || item.rawTitle || '');

    // Match explicit "Lesson 1", "Lesson 2", etc.
    const lessonMatch = title.match(/lesson\s*([0-9]+)/i);
    if (lessonMatch) return parseInt(lessonMatch[1], 10) || 0;

    // Match sub-items starting with ↳ and numbers, e.g., "↳ 1. Introduction" or "↳ 1 - Concept" or "↳ 1: Concept"
    const subNumMatch = title.match(/^↳\s*([0-9]+)[\.\:\-\s]/);
    if (subNumMatch) return parseInt(subNumMatch[1], 10) || 0;

    // Match "Part 1", "Step 1", "Sec 1", "Section 1", "L1", "#1"
    const partMatch = title.match(/(?:part|step|sec|section|l|#)\s*([0-9]+)/i);
    if (partMatch) return parseInt(partMatch[1], 10) || 0;

    // If it's a sub-item (↳) with any number in title
    if (title.startsWith('↳')) {
        const numMatch = title.replace(/[^0-9]/g, '');
        if (numMatch) return parseInt(numMatch, 10) || 999;
    }

    return 999;
}

/**
 * Retrieves the user's chosen rest days (days with no scheduled coursework).
 * @returns {Array<string>} Array of day-of-week strings (e.g. ['Sun', 'Sat'])
 */
export function getRestDays() {
    try {
        if (typeof localStorage !== 'undefined') {
            const stored = localStorage.getItem('duevinci_rest_days');
            if (stored) {
                const parsed = JSON.parse(stored);
                if (Array.isArray(parsed)) return parsed;
            }
        }
    } catch (e) {
        console.warn('Error reading rest days:', e);
    }
    return [];
}

/**
 * Updates the user's rest days preference.
 * @param {Array<string>} restDays Array of day names (e.g. ['Sun', 'Sat'])
 */
export function setRestDays(restDays = []) {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('duevinci_rest_days', JSON.stringify(restDays));
        }
    } catch (e) {
        console.warn('Error saving rest days:', e);
    }
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export function getNoStudyDates() {
    try {
        const stored = JSON.parse(localStorage.getItem('duevinci_no_study_dates') || '[]');
        const today = getLocalDateKey();
        if (!Array.isArray(stored)) return [];
        return [...new Set(stored.filter((value) => isValidStudyDateKey(value) && value >= today))].sort();
    } catch (error) {
        console.warn('Error reading protected study dates:', error);
        return [];
    }
}

export function setNoStudyDates(dates = []) {
    const today = getLocalDateKey();
    const validDates = [...new Set((Array.isArray(dates) ? dates : [])
        .filter((value) => isValidStudyDateKey(value) && value >= today))].sort();
    try { localStorage.setItem('duevinci_no_study_dates', JSON.stringify(validDates)); }
    catch (error) { console.warn('Error saving protected study dates:', error); }
    if (typeof window !== 'undefined') window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

function isValidStudyDateKey(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T12:00:00`);
    return !Number.isNaN(date.valueOf()) && getLocalDateKey(date) === value;
}

export function addNoStudyDateFromInput() {
    const input = document.getElementById('noStudyDateInput');
    const date = input?.value || '';
    if (!isValidStudyDateKey(date) || date < getLocalDateKey()) {
        input?.setCustomValidity('Choose today or a future date.');
        input?.reportValidity();
        input?.setCustomValidity('');
        return;
    }
    setNoStudyDates([...getNoStudyDates(), date]);
    if (input) input.value = '';
}

export function removeNoStudyDate(date) {
    setNoStudyDates(getNoStudyDates().filter((value) => value !== date));
}

/**
 * Toggles a day of the week as a rest day.
 * @param {string} dayName Day of week abbreviation (e.g. 'Sun', 'Sat')
 * @returns {Array<string>} Updated rest days array
 */
export function toggleRestDay(dayName) {
    const current = getRestDays();
    let updated;
    if (current.includes(dayName)) {
        updated = current.filter(d => d !== dayName);
    } else {
        updated = [...current, dayName];
    }
    setRestDays(updated);
    return updated;
}

export const DASHBOARD_PLAN_DAYS = 5;
const DEFAULT_DAILY_FOCUS_CAP = 120;

function estimatedMinutes(task, calibration = null) {
    const savedEstimate = Number(task.estimated_minutes);
    let localType = '';
    try { localType = JSON.parse(localStorage.getItem('duevinci_assignment_types') || '{}')[task.id] || ''; } catch { /* Use the synced assignment type below. */ }
    const type = localType || task.task_type || task.type || '';
    const base = Number.isInteger(savedEstimate) && savedEstimate >= 5 && savedEstimate <= 480
        ? savedEstimate
        : type === 'exam' || /exam|final|midterm|test/i.test(task.title || '') ? 50 : 25;
    const estimate = getPersonalizedStudyEstimate({ ...task, taskType: type }, base, calibration);
    const progress = task.is_completed
        ? 100
        : Math.max(0, Math.min(100, Number.isFinite(Number(task.progress_percent)) ? Number(task.progress_percent) : 0));
    if (progress >= 100) return 0;
    return progress > 0 ? Math.max(5, Math.ceil(estimate * (100 - progress) / 100)) : estimate;
}

function taskMovePriority(task) {
    const priority = task.priority || 'medium';
    return priority === 'low' ? 2 : priority === 'high' || priority === 'urgent' ? 0 : 1;
}

/**
 * Spreads independently allocated course work without moving an item past its
 * deadline or onto a rest day. Moving later is curriculum-safe: it cannot put
 * a later lesson before an earlier one already scheduled on the source day.
 */
export function rebalanceStudyPlanAssignments(days = [], cap = DEFAULT_DAILY_FOCUS_CAP, courses = [], calibration = null) {
    const coursesById = new Map(courses.map((course) => [course.id, course]));
    const minutesForDay = (day) => (day.assignedTasks || []).reduce((sum, entry) => sum + estimatedMinutes(entry.task, calibration), 0);
    const canMoveToDay = (entry, sourceIndex, targetIndex) => {
        const target = days[targetIndex];
        if (!target || target.isRestDay || sourceIndex === targetIndex) return false;
        if (calculateDaysRemaining(entry.task.due_date, target.currentDate) < 0) return false;
        if (!isDateWithinCourseWindow(target.date, coursesById.get(entry.task.course_id))) return false;

        // Preserve the sequence of explicitly numbered lessons when moving a
        // block to an earlier or lighter day.
        const lessonNumber = getLessonNumber(entry.task);
        if (lessonNumber === 999) return true;
        const unitNumber = getUnitNumber(entry.task);
        return !days.some((day, dayIndex) => (day.assignedTasks || []).some(({ task }) => {
            if (task.id === entry.task.id || task.course_id !== entry.task.course_id || getUnitNumber(task) !== unitNumber) return false;
            const otherLesson = getLessonNumber(task);
            if (otherLesson === 999) return false;
            return (otherLesson < lessonNumber && dayIndex > targetIndex)
                || (otherLesson > lessonNumber && dayIndex < targetIndex);
        }));
    };
    for (let sourceIndex = 0; sourceIndex < days.length; sourceIndex++) {
        let source = days[sourceIndex];
        while (minutesForDay(source) > cap) {
            const candidates = [...source.assignedTasks]
                .map((entry, index) => ({ entry, index }))
                .sort((a, b) => {
                    const deadlineA = calculateDaysRemaining(a.entry.task.due_date, source.currentDate);
                    const deadlineB = calculateDaysRemaining(b.entry.task.due_date, source.currentDate);
                    return deadlineB - deadlineA || taskMovePriority(b.entry.task) - taskMovePriority(a.entry.task) || b.index - a.index;
                });
            let moved = false;
            for (const candidate of candidates) {
                const duration = estimatedMinutes(candidate.entry.task, calibration);
                const targetIndex = days
                    .map((target, index) => ({ target, index }))
                    // Prefer the focus cap, but still reduce a sharp imbalance
                    // when fixed deadlines leave no perfectly capped option.
                    .filter(({ target, index }) => (minutesForDay(target) + duration <= cap
                        || minutesForDay(target) + duration < minutesForDay(source))
                        && canMoveToDay(candidate.entry, sourceIndex, index))
                    .sort((a, b) => minutesForDay(a.target) - minutesForDay(b.target)
                        || Math.abs(a.index - sourceIndex) - Math.abs(b.index - sourceIndex)
                        || a.index - b.index)[0]?.index;
                if (targetIndex !== undefined) {
                    source.assignedTasks.splice(candidate.index, 1);
                    days[targetIndex].assignedTasks.push(candidate.entry);
                    moved = true;
                }
                if (moved) break;
            }
            if (!moved) break; // Hard deadlines/rest days make the load unavoidable.
        }
    }
    return days;
}

function dateDifferenceInDays(from, to) {
    const fromDate = new Date(`${String(from).slice(0, 10)}T12:00:00`);
    const toDate = new Date(`${String(to).slice(0, 10)}T12:00:00`);
    if (Number.isNaN(fromDate.valueOf()) || Number.isNaN(toDate.valueOf())) return 0;
    return Math.round((toDate - fromDate) / 86_400_000);
}

function isWeeklyUnitHeader(assignment) {
    const title = String(assignment?.title || '').trim();
    if (title.startsWith('↳')) return false;
    const isHeader = /^(?:unit|week|wk|module|mod|chapter)\s*#?\d+\b/i.test(title);
    return isHeader && !/lesson|exam|final|midterm|test|review|assignment|lab|project|reading|quiz|essay/i.test(title);
}

function currentWeeklyUnit(course, assignments, baseDate) {
    const { startDate } = getCourseDateBounds(course);
    const today = getLocalDateKey(baseDate);
    const weekday = new Date(`${today}T12:00:00`).getDay();
    const weekStart = new Date(`${today}T12:00:00`);
    weekStart.setDate(weekStart.getDate() - ((weekday - getWeekStartDayIndex() + 7) % 7));
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);
    const weekStartKey = getLocalDateKey(weekStart);
    const weekEndKey = getLocalDateKey(weekEnd);

    if (startDate) {
        const calendarUnit = Math.max(1, Math.floor(Math.max(0, dateDifferenceInDays(startDate, today)) / 7) + 1);
        const overdueUnits = assignments
            .filter((assignment) => !assignment.is_completed && !isWeeklyUnitHeader(assignment)
                && getUnitNumber(assignment) > 0 && getUnitNumber(assignment) <= calendarUnit)
            .map(getUnitNumber)
            .sort((a, b) => a - b);
        return new Set([overdueUnits[0] || calendarUnit]);
    }

    const units = [...new Set(assignments.map(getUnitNumber).filter((unit) => unit > 0))].sort((a, b) => a - b);
    if (!units.length) return new Set();

    const datesByUnit = new Map();
    assignments.forEach((assignment) => {
        const unit = getUnitNumber(assignment);
        const dueDate = String(assignment.due_date || '').slice(0, 10);
        if (unit > 0 && dueDate) {
            const dates = datesByUnit.get(unit) || [];
            dates.push(dueDate);
            datesByUnit.set(unit, dates);
        }
    });
    const calendarUnits = units.filter((unit) => datesByUnit.get(unit)?.some((date) => date >= weekStartKey && date <= weekEndKey));
    const latestScheduledUnit = calendarUnits.length ? Math.max(...calendarUnits) : 0;
    const overdueUnits = assignments
        .filter((assignment) => !assignment.is_completed
            && !isWeeklyUnitHeader(assignment)
            && getUnitNumber(assignment) > 0
            && (!latestScheduledUnit || getUnitNumber(assignment) <= latestScheduledUnit)
            && String(assignment.due_date || '').slice(0, 10) < weekStartKey)
        .map(getUnitNumber)
        .sort((a, b) => a - b);
    if (overdueUnits.length) return new Set([overdueUnits[0]]);
    return new Set(calendarUnits);
}

function normalizeStudyPlanDate(startDate) {
    if (typeof startDate === 'string') {
        return new Date(`${startDate.split('T')[0]}T00:00:00`);
    }
    if (startDate instanceof Date) {
        return new Date(`${getLocalDateKey(startDate)}T00:00:00`);
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return today;
}

export function getCurrentStudyWeekAssignments(courses = [], assignments = [], referenceDate = new Date(), options = {}) {
    if (!Array.isArray(courses) || !Array.isArray(assignments)) return [];
    const baseDate = normalizeStudyPlanDate(referenceDate);
    const todayKey = getLocalDateKey(baseDate);
    const courseById = new Map(courses.map((course) => [course.id, course]));
    const assignmentsByCourse = new Map();
    assignments.forEach((assignment) => {
        if (!assignment.due_date) return;
        const grouped = assignmentsByCourse.get(assignment.course_id) || [];
        grouped.push(assignment);
        assignmentsByCourse.set(assignment.course_id, grouped);
    });
    const currentUnits = new Map();
    courses.filter(isWeeklyPacedCourse).forEach((course) => {
        currentUnits.set(course.id, currentWeeklyUnit(course, assignmentsByCourse.get(course.id) || [], baseDate));
    });

    return assignments.filter((assignment) => {
        if ((assignment.is_completed && options.includeCompleted !== true) || !assignment.due_date) return false;
        const course = courseById.get(assignment.course_id);
        if (!course) return true;
        if (course.is_completed) return false;
        const { startDate, endDate, isValid } = getCourseDateBounds(course);
        if (!isValid || (endDate && endDate < todayKey)) return false;
        if (!isWeeklyPacedCourse(course)) return true;
        if (startDate && startDate > todayKey) return false;
        const taskUnit = getUnitNumber(assignment);
        if (taskUnit > 0) return currentUnits.get(course.id)?.has(taskUnit) || false;

        const dueDate = String(assignment.due_date).slice(0, 10);
        const weekday = new Date(`${todayKey}T12:00:00`).getDay();
        const weekStart = new Date(`${todayKey}T12:00:00`);
        weekStart.setDate(weekStart.getDate() - ((weekday - getWeekStartDayIndex() + 7) % 7));
        const weekEnd = new Date(weekStart);
        weekEnd.setDate(weekEnd.getDate() + 6);
        return dueDate >= getLocalDateKey(weekStart) && dueDate <= getLocalDateKey(weekEnd);
    });
}

/**
 * Calculates a balanced daily study schedule across multiple enrolled courses.
 * Enforces proper unit-lesson organization, strict sequential order, deadline-driven pacing, and rest day exclusion.
 * @param {Array} courses List of course objects
 * @param {Array} assignments List of assignment objects
 * @param {Date} startDate Starting calculation date
 * @param {number} daysAhead Number of days to project forward (default 7)
 * @param {Array|null} customRestDays Optional rest days override (e.g. ['Sun', 'Sat'])
 * @returns {Array} List of daily study plan objects
 */
export function generateBalancedStudyPlan(courses = [], assignments = [], startDate = new Date(), daysAhead = 7, customRestDays = null, options = {}) {
    if (!courses || !assignments || !Array.isArray(courses) || !Array.isArray(assignments)) return [];

    const calibration = options?.calibration || null;
    const restDays = customRestDays !== null ? (Array.isArray(customRestDays) ? customRestDays : []) : getRestDays();
    const noStudyDates = new Set(getNoStudyDates());

    // Preserve the caller's local calendar date, then normalize to local midnight.
    const baseDate = normalizeStudyPlanDate(startDate);

    const courseById = new Map(courses.map((course) => [course.id, course]));
    const cachePlan = options?.cache !== false;
    if (cachePlan) cachedCoursesById = courseById;
    const todayKey = getLocalDateKey(baseDate);
    const pendingAssignments = getCurrentStudyWeekAssignments(courses, assignments, baseDate);
    if (pendingAssignments.length === 0) {
        const emptyPlan = [];
        emptyPlan.unplacedDueToRestDays = [];
        for (let dayOffset = 0; dayOffset < daysAhead; dayOffset++) {
            const currentDate = new Date(baseDate);
            currentDate.setDate(baseDate.getDate() + dayOffset);
            const dateStr = getLocalDateKey(currentDate);
            const dayOfWeek = currentDate.toLocaleDateString('en-US', { weekday: 'short' });
            const isProtectedDate = noStudyDates.has(dateStr);
            const isRestDay = isProtectedDate || restDays.includes(dayOfWeek) || restDays.includes(currentDate.getDay());
            emptyPlan.push({
                date: dateStr,
                currentDate,
                dayOffset,
                dayOfWeek,
                displayDate: currentDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                fullDate: currentDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
                isToday: dayOffset === 0,
                isRestDay,
                isProtectedDate,
                totalMinutes: 0,
                blocks: [],
                allBlocks: []
            });
        }
        if (cachePlan) cachedStudyPlan = emptyPlan;
        return emptyPlan;
    }

    // Initialize day buckets
    const days = [];
    const unplacedDueToRestDays = [];
    for (let dayOffset = 0; dayOffset < daysAhead; dayOffset++) {
        const currentDate = new Date(baseDate);
        currentDate.setDate(baseDate.getDate() + dayOffset);
        const dateStr = getLocalDateKey(currentDate);
        const dayOfWeek = currentDate.toLocaleDateString('en-US', { weekday: 'short' });
        const isProtectedDate = noStudyDates.has(dateStr);
        const isRestDay = isProtectedDate || restDays.includes(dayOfWeek) || restDays.includes(currentDate.getDay());
        days.push({
            date: dateStr,
            currentDate,
            dayOffset,
            dayOfWeek,
            displayDate: currentDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            fullDate: currentDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
            isToday: dayOffset === 0,
            isRestDay,
            isProtectedDate,
            totalMinutes: 0,
            assignedTasks: []
        });
    }

    // Helper to generate rich block
    function createStudyBlock(task, course, currentDate, customTitle = null, customMinutes = null, customRec = null) {
        let localTypes = {};
        let localPrios = {};
        try {
            if (typeof localStorage !== 'undefined') {
                localTypes = JSON.parse(localStorage.getItem('duevinci_assignment_types') || '{}');
                localPrios = JSON.parse(localStorage.getItem('duevinci_assignment_priorities') || '{}');
            }
        } catch (e) {}

        let taskType = localTypes[task.id] || task.task_type || task.type;
        if (!taskType) {
            if (/exam|final|midterm|test/i.test(task.title)) taskType = 'exam';
            else if (/review|recap|summary|synthesis/i.test(task.title)) taskType = 'review';
            else if (/lab|project|code/i.test(task.title)) taskType = 'lab';
            else if (/reading|chapter|book/i.test(task.title)) taskType = 'reading';
            else taskType = 'lesson';
        }

        const isExam = taskType === 'exam';
        const isReview = taskType === 'review';
        const baselineDurationMin = customMinutes !== null ? customMinutes : estimatedMinutes(task);
        const durationMin = customMinutes !== null ? customMinutes : estimatedMinutes(task, calibration);
        const daysLeft = calculateDaysRemaining(task.due_date, currentDate);

        let priority = localPrios[task.id] || task.priority || 'medium';
        if (priority === 'urgent') priority = 'high';
        if (priority === 'normal') priority = 'medium';

        let priorityBadgeText = '⚡ Normal';
        if (priority === 'high') priorityBadgeText = '🔥 Urgent';
        else if (priority === 'low') priorityBadgeText = '🌱 Low';

        let typeBadgeText = '📖 Lesson';
        if (taskType === 'exam') typeBadgeText = '🎯 Exam';
        else if (taskType === 'review') typeBadgeText = '📝 Review';
        else if (taskType === 'lab') typeBadgeText = '🔬 Lab';
        else if (taskType === 'reading') typeBadgeText = '📚 Reading';
        else if (taskType === 'assignment') typeBadgeText = '💻 Assign';

        const unitNum = getUnitNumber(task);
        const lessonNum = getLessonNumber(task);
        const hasExplicitLesson = lessonNum !== 999;
        const isSub = (task.title || '').startsWith('↳');

        let unitBadgeText = unitNum > 0 ? `Unit ${unitNum}` : '';
        let lessonBadgeText = hasExplicitLesson ? `Lesson ${lessonNum}` : '';

        let dueText = 'Due today';
        if (daysLeft < 0) dueText = `Overdue (${Math.abs(daysLeft)}d ago)`;
        else if (daysLeft === 1) dueText = 'Due tomorrow';
        else if (daysLeft > 1) dueText = `Due in ${daysLeft} days`;

        let recommendation = customRec;
        if (!recommendation) {
            if (isExam) {
                recommendation = 'Active recall with flashcards, practice exam problems, and formula review.';
            } else if (isReview) {
                recommendation = 'Unit synthesis & review: connect core concepts across lessons, complete active problem sets, and review study deck.';
            } else if (hasExplicitLesson && lessonNum === 1) {
                recommendation = `Foundational concepts for Unit ${unitNum || 1} • Lesson 1: Master core definitions, review syllabus objectives, and build foundational notes.`;
            } else if (hasExplicitLesson && lessonNum > 1 && lessonNum < 4) {
                recommendation = `Sequential mastery for Lesson ${lessonNum}: Connect to prior lesson topics, complete active practice problems, and reinforce core mechanisms.`;
            } else if (hasExplicitLesson && lessonNum >= 4) {
                recommendation = `Advanced unit synthesis for Lesson ${lessonNum}: Consolidate earlier lessons, complete problem sets, and review cumulative unit flashcards.`;
            } else if (/reading|chapter|read|textbook/i.test(task.title) || taskType === 'reading') {
                recommendation = 'Synthesize key definitions, generate summary bullet points, and review diagrams.';
            } else if (/lab|project|code|program/i.test(task.title) || taskType === 'lab') {
                recommendation = 'Work on core logic implementation, execute test cases, and document edge conditions.';
            } else {
                recommendation = 'Break task into active work sprints. Review core assignment rubrics.';
            }
        }

        const blockTitle = customTitle || task.title.replace('↳', '').trim();

        return {
            taskId: task.id,
            title: blockTitle,
            rawTitle: task.title,
            courseId: task.course_id,
            courseCode: course ? course.code : 'Course',
            courseName: course ? (course.name || course.code) : 'Course',
            courseEmoji: course ? (course.emoji || '📚') : '📚',
            courseColor: course ? course.color : '#4f46e5',
            unitNumber: unitNum,
            lessonNumber: hasExplicitLesson ? lessonNum : null,
            unitBadgeText,
            lessonBadgeText,
            isSubLesson: isSub,
            taskType,
            typeBadgeText,
            priority,
            priorityBadgeText,
            durationMinutes: durationMin,
            baselineDurationMinutes: baselineDurationMin,
            isExam,
            isReview,
            dueDate: task.due_date,
            daysUntilDue: daysLeft,
            dueText,
            recommendation,
            isCompleted: !!task.is_completed
        };
    }

    // Helper to sort tasks in strict pedagogical curriculum order
    function sortTasks(taskList, refDate, isDailyHeaderFirst = false) {
        return [...taskList].sort((a, b) => {
            const daysLeftA = calculateDaysRemaining(a.due_date, refDate);
            const daysLeftB = calculateDaysRemaining(b.due_date, refDate);

            // 1. Overdue tasks first
            const isOverdueA = daysLeftA < 0;
            const isOverdueB = daysLeftB < 0;
            if (isOverdueA && !isOverdueB) return -1;
            if (!isOverdueA && isOverdueB) return 1;

            // 2. Due date order
            const dateDiff = new Date(a.due_date) - new Date(b.due_date);
            if (dateDiff !== 0) return dateDiff;

            // 3. Unit number organization (Unit 1 before Unit 2)
            const unitA = getUnitNumber(a);
            const unitB = getUnitNumber(b);
            if (unitA !== unitB) return unitA - unitB;

            // 4. If same unit: Parent unit header first when displaying daily list,
            // but sub-lessons first when progressing through curriculum queue
            const isSubA = (a.title || '').startsWith('↳');
            const isSubB = (b.title || '').startsWith('↳');
            if (isDailyHeaderFirst) {
                if (!isSubA && isSubB) return -1;
                if (isSubA && !isSubB) return 1;
            } else {
                if (isSubA && !isSubB) return -1;
                if (!isSubA && isSubB) return 1;
            }

            // 5. Strict Lesson sequential order (Lesson 1 -> 2 -> 3 -> 4)
            const lessonA = getLessonNumber(a);
            const lessonB = getLessonNumber(b);
            if (lessonA !== lessonB) return lessonA - lessonB;

            return (a.title || '').localeCompare(b.title || '');
        });
    }

    // Group pending assignments by Course
    const courseMap = new Map();
    courses.forEach(c => courseMap.set(c.id, []));
    courseMap.set('orphaned', []);

    pendingAssignments.forEach(task => {
        const cId = courses.some(c => c.id === task.course_id) ? task.course_id : 'orphaned';
        courseMap.get(cId).push(task);
    });

    // Allocate lessons unit-by-unit and lesson-by-lesson, spaced across available study days leading to due dates
    courseMap.forEach((cTasks, courseId) => {
        if (cTasks.length === 0) return;
        const course = courseById.get(courseId);
        const bounds = course ? getCourseDateBounds(course) : { startDate: '', endDate: '', isValid: true };
        if (!bounds.isValid) return;
        const firstCourseDay = bounds.startDate ? Math.max(0, dateDifferenceInDays(todayKey, bounds.startDate)) : 0;
        const lastCourseDay = bounds.endDate ? dateDifferenceInDays(todayKey, bounds.endDate) : daysAhead - 1;
        if (firstCourseDay >= daysAhead || lastCourseDay < firstCourseDay) return;

        // Group tasks by unit number
        const unitGroups = new Map();
        cTasks.forEach(t => {
            const uNum = getUnitNumber(t);
            if (!unitGroups.has(uNum)) unitGroups.set(uNum, []);
            unitGroups.get(uNum).push(t);
        });

        // Sort unit keys sequentially: 0 (General/Intro), 1 (Unit 1), 2 (Unit 2), 3 (Unit 3)...
        // A hard deadline takes precedence over curriculum order. Units with the
        // same deadline retain their normal numerical sequence.
        const sortedUnitKeys = Array.from(unitGroups.keys()).sort((a, b) => {
            const deadlineA = Math.min(...unitGroups.get(a).map(t => calculateDaysRemaining(t.due_date, baseDate)));
            const deadlineB = Math.min(...unitGroups.get(b).map(t => calculateDaysRemaining(t.due_date, baseDate)));
            return deadlineA - deadlineB || a - b;
        });

        let currentDayPointer = firstCourseDay;

        sortedUnitKeys.forEach(uKey => {
            const unitTaskList = sortTasks(unitGroups.get(uKey), baseDate, false);
            if (unitTaskList.length === 0) return;

            // Find unit deadline (in days from baseDate)
            const deadlines = unitTaskList.map(t => calculateDaysRemaining(t.due_date, baseDate));
            const minDeadline = Math.min(...deadlines);

            // Work due today stays on its deadline, even when that date is a
            // rest day. Moving it to tomorrow would make the plan knowingly late.
            if (minDeadline <= 0) {
                unitTaskList.forEach(task => {
                    days[0].assignedTasks.push({ task });
                });
                currentDayPointer = Math.max(currentDayPointer, 1);
                return;
            }

            // Find target end day for this unit (capped at daysAhead - 1)
            const targetEndDay = Math.min(daysAhead - 1, lastCourseDay, minDeadline);

            // Collect active (non-rest) study days available for this unit
            let activeDayIndices = [];
            for (let d = currentDayPointer; d <= targetEndDay; d++) {
                if (!days[d].isRestDay) {
                    activeDayIndices.push(d);
                }
            }

            // Share the latest eligible day with an earlier unit when advancing
            // the pointer would miss this deadline or land on a rest day.
            if (!activeDayIndices.length) {
                for (let d = Math.min(currentDayPointer - 1, targetEndDay); d >= firstCourseDay; d--) {
                    if (!days[d].isRestDay) {
                        activeDayIndices.push(d);
                        break;
                    }
                }
            }

            // Protected dates and recurring rest days stay clear even when a
            // deadline leaves no eligible study day in the current window.
            if (activeDayIndices.length === 0) {
                unitTaskList.forEach((task) => unplacedDueToRestDays.push({ task }));
                return;
            }

            // Distribute unit tasks evenly across active days available
            const tasksPerActiveDay = Math.max(1, Math.ceil(unitTaskList.length / activeDayIndices.length));
            let activeIdx = 0;
            let countOnCurrentDay = 0;
            let lastDayAssigned = activeDayIndices[0];

            unitTaskList.forEach(task => {
                const daySlot = activeDayIndices[activeIdx];
                days[daySlot].assignedTasks.push({ task });
                lastDayAssigned = daySlot;
                countOnCurrentDay++;

                if (countOnCurrentDay >= tasksPerActiveDay && activeIdx < activeDayIndices.length - 1) {
                    activeIdx++;
                    countOnCurrentDay = 0;
                }
            });

            // Advance pointer to the day after this unit completes
            currentDayPointer = Math.min(daysAhead - 1, lastDayAssigned + 1);
        });
    });

    // A course-by-course allocation can otherwise stack every course's first
    // lesson on day zero. Rebalance only when there is later, non-rest time
    // before the item's own deadline.
    rebalanceStudyPlanAssignments(days, DEFAULT_DAILY_FOCUS_CAP, courses, calibration);
    applyManualStudyMoves(days);

    // Build rich daily blocks from assigned tasks
    days.forEach(day => {
        // Collect assigned tasks for this day (and ensure overdue tasks are surfaced on Day 0)
        const combinedTasks = [...day.assignedTasks];
        if (day.isToday && !day.isRestDay) {
            pendingAssignments.forEach(task => {
                const daysLeft = calculateDaysRemaining(task.due_date, day.currentDate);
                if (daysLeft < 0) {
                    if (!combinedTasks.some(ct => ct.task.id === task.id)) {
                        combinedTasks.push({ task });
                    }
                }
            });
        }

        // Deduplicate assigned tasks by task id + custom title
        const seen = new Set();
        const uniqueTaskData = [];
        combinedTasks.forEach(td => {
            const key = `${td.task.id}_${td.customTitle || td.task.title}`;
            if (!seen.has(key)) {
                seen.add(key);
                uniqueTaskData.push(td);
            }
        });

        // Sort unique tasks for this day strictly by curriculum order (Parent header first for day display)
        const sortedDayTasks = sortTasks(uniqueTaskData.map(td => td.task), day.currentDate, true);

        let totalMins = 0;
        const blocks = [];

        sortedDayTasks.forEach(task => {
            const td = uniqueTaskData.find(u => u.task.id === task.id) || { task };
            const course = courses.find(c => c.id === task.course_id);
            const block = createStudyBlock(task, course, day.currentDate, td.customTitle, td.customMinutes, td.customRec);
            blocks.push(block);
            totalMins += block.durationMinutes;
        });

        day.allBlocks = blocks;
        day.blocks = blocks.slice(0, 3);
        day.totalMinutes = totalMins;
    });

    days.unplacedDueToRestDays = unplacedDueToRestDays;
    if (cachePlan) cachedStudyPlan = days;
    return days;
}

/**
 * Ensures the modal container DOM element exists.
 */
export function ensureStudyPlanDayModalExists() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('studyPlanDayModal')) return;

    const modal = document.createElement('div');
    modal.id = 'studyPlanDayModal';
    modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/75 backdrop-blur-sm hidden p-4 overflow-y-auto';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.onclick = (e) => {
        if (e.target === modal) closeStudyPlanDayModal();
    };
    document.body.appendChild(modal);

    // Close on Escape key
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
            closeStudyPlanDayModal();
        }
    });
}

/**
 * Opens the full-day study plan popup modal.
 * @param {string} dateStr YYYY-MM-DD date string
 */
export async function openStudyPlanDayModal(dateStr) {
    if (typeof document === 'undefined') return;
    ensureStudyPlanDayModalExists();

    const modal = document.getElementById('studyPlanDayModal');
    if (!modal) return;

    let day = cachedStudyPlan.find(d => d.date === dateStr);

    if (!day) {
        // Recalculate if not found in cache
        let courses = [];
        let assignments = [];
        try {
            if (supabaseClient) {
                const { data: c } = await supabaseClient.from('courses').select('*');
                const { data: a } = await supabaseClient.from('assignments').select('*');
                if (c && c.length > 0) courses = c;
                if (a && a.length > 0) assignments = a;
            }
        } catch (e) {}

        if (courses.length === 0 && typeof window !== 'undefined' && Array.isArray(window.localCourses)) {
            courses = window.localCourses;
        }
        if (assignments.length === 0 && courses.length > 0) {
            courses.forEach(c => {
                if (Array.isArray(c.assignments)) {
                    c.assignments.forEach(a => assignments.push({ ...a, course_id: a.course_id || c.id }));
                }
            });
        }

        if (courses.length > 0) {
            const calibration = await getStudyCalibrationContext();
            const plan = generateBalancedStudyPlan(courses, assignments, new Date(), 7, null, { calibration });
            day = plan.find(d => d.date === dateStr) || plan[0];
        }
    }

    if (!day) return;

    // Intensity calculation
    let intensityLabel = day.isProtectedDate ? 'Protected No-Study Date' : (day.isRestDay ? 'Rest & Recovery Day' : 'Open Study Day');
    let intensityBg = 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    let intensityIcon = day.isProtectedDate ? '🛡️' : (day.isRestDay ? '🌴' : '📚');

    if (day.totalMinutes > 90) {
        intensityLabel = 'Heavy Study Load';
        intensityBg = 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/30';
        intensityIcon = '🚨';
    } else if (day.totalMinutes > 45) {
        intensityLabel = 'Moderate Focus Day';
        intensityBg = 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/30';
        intensityIcon = '🔥';
    } else if (day.totalMinutes > 0) {
        intensityLabel = 'Light Study Session';
        intensityBg = 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/30';
        intensityIcon = '⚡';
    }

    const uniqueCourses = new Set(day.allBlocks.map(b => b.courseCode)).size;
    const examCount = day.allBlocks.filter(b => b.isExam).length;

    let tasksHtml = '';
    if (day.allBlocks.length === 0) {
        if (day.isProtectedDate) {
            tasksHtml = `
                <div class="py-10 px-6 text-center space-y-3 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-2xl border border-dashed border-emerald-300 dark:border-emerald-800/40">
                    <span class="text-4xl inline-block">🛡️</span>
                    <h4 class="text-base font-black text-emerald-800 dark:text-emerald-300">Protected no-study date</h4>
                    <p class="text-xs text-zinc-600 dark:text-zinc-300 max-w-md mx-auto leading-relaxed">The planner will keep coursework off this date.</p>
                </div>
            `;
        } else if (day.isRestDay) {
            tasksHtml = `
                <div class="py-10 px-6 text-center space-y-3 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-2xl border border-dashed border-emerald-300 dark:border-emerald-800/40">
                    <span class="text-4xl inline-block">🌴</span>
                    <h4 class="text-base font-black text-emerald-800 dark:text-emerald-300">Scheduled Rest & Recovery Day</h4>
                    <p class="text-xs text-zinc-600 dark:text-zinc-300 max-w-md mx-auto leading-relaxed">
                        No coursework is scheduled for today. Enjoy your break to recharge, or jump into light flashcard review when ready!
                    </p>
                </div>
            `;
        } else {
            tasksHtml = `
                <div class="py-10 px-6 text-center space-y-3 bg-zinc-50 dark:bg-brand-900 rounded-2xl border border-dashed border-zinc-300 dark:border-brand-700">
                    <span class="text-4xl inline-block">🎉</span>
                    <h4 class="text-base font-black text-zinc-900 dark:text-white">No Urgent Deadlines Scheduled</h4>
                    <p class="text-xs text-zinc-600 dark:text-zinc-300 max-w-md mx-auto leading-relaxed">
                        You have no pressing assignments due within this window. Enjoy some well-deserved rest, or use this time for self-paced reading and light flashcard review!
                    </p>
                </div>
            `;
        }
    } else {
        tasksHtml = day.allBlocks.map((block, idx) => {
            const durationMinutes = Math.max(1, Math.min(180, Number(block.durationMinutes) || 25));
            const moveTargets = getStudyPlanMoveTargets(block.taskId);
            const moveTargetsHtml = moveTargets.length
                ? moveTargets.map((target) => `
                    <button type="button" onclick="moveStudyPlanBlockAndOpenDay('${inlineArg(block.taskId)}', '${inlineArg(target.date)}')" class="text-left p-2.5 rounded-xl bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-700 hover:border-indigo-500 hover:bg-indigo-50 dark:hover:bg-brand-700 transition">
                        <span class="block text-[11px] font-extrabold text-zinc-800 dark:text-zinc-200">${escapeHtml(target.label)}</span>
                        <span class="block text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">${target.totalMinutes}m planned · ${target.sessionCount} session${target.sessionCount === 1 ? '' : 's'}</span>
                    </button>
                `).join('')
                : '<p class="text-[11px] text-zinc-500 dark:text-zinc-400">No other eligible day is available before this due date.</p>';
            return `
            <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-2xl border border-zinc-200 dark:border-brand-700 space-y-3 transition hover:border-indigo-400 dark:hover:border-indigo-500">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="text-2xl shrink-0 p-2 bg-white dark:bg-brand-800 rounded-xl shadow-xs border border-zinc-200 dark:border-brand-700">${escapeHtml(block.courseEmoji)}</span>
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5 flex-wrap">
                                <span class="font-bold text-xs px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-brand-800 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-brand-700">${escapeHtml(block.courseCode)}</span>
                                ${block.unitBadgeText ? `<span class="font-bold text-[11px] px-2 py-0.5 rounded-md bg-zinc-200/70 dark:bg-brand-700 text-zinc-700 dark:text-zinc-300 border border-zinc-300 dark:border-brand-600">${escapeHtml(block.unitBadgeText)}</span>` : ''}
                                <span class="font-bold text-[11px] px-2 py-0.5 rounded-md ${block.isExam ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30' : (block.isReview ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30' : 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/30')}">${escapeHtml(block.typeBadgeText || '📖 Lesson')}</span>
                                ${block.priority === 'high' ? '<span class="font-bold text-[11px] px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/30">🔥 Urgent</span>' : (block.priority === 'low' ? '<span class="font-bold text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">🌱 Low</span>' : '<span class="font-bold text-[11px] px-2 py-0.5 rounded-md bg-zinc-200/60 dark:bg-brand-700 text-zinc-600 dark:text-zinc-400 border border-zinc-300 dark:border-brand-600">⚡ Normal</span>')}
                                <span class="text-[11px] font-bold ${block.daysUntilDue <= 1 ? 'text-rose-500 font-extrabold' : 'text-zinc-500 dark:text-zinc-400'}">• ${escapeHtml(block.dueText)}</span>
                            </div>
                            <h4 class="font-black text-sm text-zinc-900 dark:text-white truncate mt-1">${escapeHtml(block.title)}</h4>
                        </div>
                    </div>
                    <div class="flex items-center gap-2 shrink-0">
                        <span class="px-2.5 py-1 rounded-lg text-xs font-black flex items-center gap-1.5 ${block.isExam ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30' : (block.isReview ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30' : 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30')}">
                            ⏱️ ${block.durationMinutes}m ${block.isExam ? 'Exam Prep' : (block.isReview ? 'Review Block' : 'Focus Block')}
                        </span>
                    </div>
                </div>

                <!-- AI Study Strategy Tip -->
                <div class="p-3 bg-white dark:bg-brand-800 rounded-xl border border-zinc-200/80 dark:border-brand-700 flex items-start gap-2.5 text-xs text-zinc-700 dark:text-zinc-300">
                    <span class="text-sm shrink-0">💡</span>
                    <div class="leading-relaxed">
                        <strong class="font-extrabold text-zinc-900 dark:text-white">Recommended Strategy:</strong> ${escapeHtml(block.recommendation)}
                    </div>
                </div>

                <!-- Interactive Actions -->
                <div class="flex flex-wrap items-center gap-2 pt-1 text-xs">
                    <button type="button" onclick="startStudyPlanTimer(${durationMinutes}, '${inlineArg(block.title)}', '${inlineArg(block.taskId)}', '${inlineArg(block.courseId)}', '${inlineArg(block.taskType)}', ${Number(block.baselineDurationMinutes) || durationMinutes})" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition shadow-xs">
                        <svg width="14" height="14" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                        Start ${durationMinutes}m Timer
                    </button>
                    <button type="button" onclick="toggleStudyPlanAssignment('${inlineArg(block.taskId)}', ${block.isCompleted}, '${inlineArg(block.courseId)}', '${inlineArg(dateStr)}')" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-zinc-200 hover:bg-zinc-300 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-800 dark:text-zinc-200 font-bold rounded-xl transition">
                        <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>
                        Mark Done
                    </button>
                </div>
                <details class="rounded-xl border border-zinc-200 dark:border-brand-700 bg-white/70 dark:bg-brand-800/70">
                    <summary class="cursor-pointer select-none px-3 py-2.5 text-xs font-bold text-indigo-600 dark:text-indigo-400">⇄ Move to another day</summary>
                    <div class="px-3 pb-3 space-y-2">
                        <p class="text-[11px] text-zinc-500 dark:text-zinc-400">Choose an eligible day. Its current workload is shown before you move this ${durationMinutes}m block.</p>
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">${moveTargetsHtml}</div>
                    </div>
                </details>
            </div>
        `;
        }).join('');
    }

    modal.innerHTML = `
        <div class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-700 w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] animate-in fade-in zoom-in-95 duration-200 text-zinc-800 dark:text-zinc-200">
            <!-- Modal Header -->
            <div class="shrink-0 p-6 pb-4 border-b border-zinc-200 dark:border-brand-700 bg-zinc-50/80 dark:bg-brand-900 flex items-start justify-between gap-4">
                <div class="space-y-1.5">
                    <div class="flex items-center gap-2 flex-wrap">
                        <span class="text-xl">🗓️</span>
                        <h3 class="font-black text-xl text-zinc-900 dark:text-white">${day.fullDate || `${day.dayOfWeek}, ${day.displayDate}`}</h3>
                        ${day.isToday ? '<span class="text-[10px] bg-indigo-600 text-white font-black px-2 py-0.5 rounded-full uppercase tracking-wider shadow-xs">Today</span>' : ''}
                        ${day.isProtectedDate ? '<span class="text-[10px] bg-emerald-700 text-white font-black px-2 py-0.5 rounded-full uppercase tracking-wider shadow-xs">🛡️ Protected</span>' : (day.isRestDay ? '<span class="text-[10px] bg-emerald-500 text-white font-black px-2 py-0.5 rounded-full uppercase tracking-wider shadow-xs">🌴 Rest Day</span>' : '')}
                    </div>
                    <div class="flex items-center gap-2 flex-wrap text-xs">
                        <span class="px-2.5 py-0.5 rounded-full border font-bold ${intensityBg}">
                            ${intensityIcon} ${intensityLabel}
                        </span>
                        <span class="text-zinc-600 dark:text-zinc-400 font-medium">
                            • ${day.totalMinutes} minutes total projected study time
                        </span>
                    </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    ${lastStudyPlanMove ? '<button type="button" onclick="undoStudyPlanMove()" class="px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 dark:bg-brand-700 dark:hover:bg-brand-600 text-indigo-700 dark:text-indigo-300 font-bold text-xs transition">Undo</button>' : ''}
                    <button type="button" onclick="closeStudyPlanDayModal()" class="w-9 h-9 rounded-xl bg-zinc-200/80 hover:bg-zinc-300 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-700 dark:text-zinc-200 flex items-center justify-center font-bold text-sm transition">✕</button>
                </div>
            </div>

            <!-- Rest Day Toggle Bar -->
            <div class="shrink-0 px-6 py-2.5 bg-zinc-100/70 dark:bg-brand-900/80 border-b border-zinc-200 dark:border-brand-700 flex items-center justify-between text-xs">
                <span class="text-zinc-600 dark:text-zinc-400 font-medium">
                    ${day.isProtectedDate ? '🛡️ This is a <strong>protected no-study date</strong>; the planner will not assign coursework here.' : (day.isRestDay ? '🌴 This day is marked as a <strong>Rest Day</strong> (no study blocks assigned).' : '📚 This day is an active <strong>Study Day</strong>.')}
                </span>
                <button type="button" onclick="${day.isProtectedDate ? `removeNoStudyDate('${day.date}'); openStudyPlanDayModal('${day.date}')` : `toggleRestDay('${day.dayOfWeek}'); openStudyPlanDayModal('${day.date}')`}" class="px-3 py-1 bg-white dark:bg-brand-800 hover:bg-zinc-200 dark:hover:bg-brand-700 font-bold rounded-lg border border-zinc-300 dark:border-brand-600 text-zinc-700 dark:text-zinc-300 transition text-[11px]">
                    ${day.isProtectedDate ? 'Remove protected date' : (day.isRestDay ? '✏️ Make Study Day' : '🌴 Set as Rest Day')}
                </button>
            </div>

            <!-- Summary Stats Bar -->
            <div class="shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 bg-zinc-100/60 dark:bg-brand-900 border-b border-zinc-200 dark:border-brand-700 text-xs">
                <div class="p-3 bg-white dark:bg-brand-800 rounded-xl border border-zinc-200/80 dark:border-brand-700 shadow-xs">
                    <div class="text-zinc-500 dark:text-zinc-400 font-bold text-[10px] uppercase tracking-wider">Planned Time</div>
                    <div class="text-base font-black text-indigo-600 dark:text-indigo-400 mt-0.5">${day.totalMinutes} mins</div>
                </div>
                <div class="p-3 bg-white dark:bg-brand-800 rounded-xl border border-zinc-200/80 dark:border-brand-700 shadow-xs">
                    <div class="text-zinc-500 dark:text-zinc-400 font-bold text-[10px] uppercase tracking-wider">Subjects</div>
                    <div class="text-base font-black text-zinc-900 dark:text-white mt-0.5">${uniqueCourses} Courses</div>
                </div>
                <div class="p-3 bg-white dark:bg-brand-800 rounded-xl border border-zinc-200/80 dark:border-brand-700 shadow-xs">
                    <div class="text-zinc-500 dark:text-zinc-400 font-bold text-[10px] uppercase tracking-wider">Study Blocks</div>
                    <div class="text-base font-black text-zinc-900 dark:text-white mt-0.5">${day.allBlocks.length} Tasks</div>
                </div>
                <div class="p-3 bg-white dark:bg-brand-800 rounded-xl border border-zinc-200/80 dark:border-brand-700 shadow-xs">
                    <div class="text-zinc-500 dark:text-zinc-400 font-bold text-[10px] uppercase tracking-wider">Exams Pending</div>
                    <div class="text-base font-black ${examCount > 0 ? 'text-rose-500' : 'text-zinc-900 dark:text-white'} mt-0.5">${examCount} Tests</div>
                </div>
            </div>

            <!-- Modal Body (Scrollable Task List) -->
            <div class="min-h-0 flex-1 p-6 space-y-4 overflow-y-auto bg-white dark:bg-brand-800">
                <div class="flex justify-between items-center pb-1">
                    <h4 class="text-xs font-black uppercase tracking-wider text-zinc-500 dark:text-zinc-400">All Scheduled Blocks (${day.allBlocks.length})</h4>
                    <span class="text-[11px] text-zinc-400 font-medium">Sequential Unit & Lesson Order</span>
                </div>
                <div class="space-y-3">
                    ${tasksHtml}
                </div>

                <!-- AI Workload Balancer Advice Callout -->
                <div class="p-4 bg-indigo-50/80 dark:bg-brand-900 rounded-2xl border border-indigo-200/80 dark:border-brand-700 flex items-start gap-3 text-xs text-zinc-800 dark:text-zinc-200 mt-4">
                    <span class="text-lg shrink-0">🧠</span>
                    <div class="leading-relaxed">
                        <strong class="font-extrabold text-indigo-700 dark:text-indigo-400">Workload Balancer Pro-Tip:</strong> Distributing assignments across active study days while preserving scheduled rest days helps prevent cognitive fatigue and boosts retention.
                    </div>
                </div>
            </div>

            <!-- Modal Footer -->
            <div class="shrink-0 p-4 px-6 bg-zinc-50 dark:bg-brand-900 border-t border-zinc-200 dark:border-brand-700 flex items-center justify-between gap-3">
                <span class="text-xs text-zinc-500 dark:text-zinc-400 font-medium">Click any timer to jump straight into deep work.</span>
                <button type="button" onclick="closeStudyPlanDayModal()" class="px-5 py-2.5 bg-zinc-900 hover:bg-zinc-800 dark:bg-brand-700 dark:hover:bg-brand-600 text-white font-bold rounded-xl text-xs transition shadow-sm">
                    Close Plan
                </button>
            </div>
        </div>
    `;

    modal.classList.remove('hidden');
}

/**
 * Closes the study plan day modal popup.
 */
export function closeStudyPlanDayModal() {
    if (typeof document === 'undefined') return;
    const modal = document.getElementById('studyPlanDayModal');
    if (modal) modal.classList.add('hidden');
}

function getPlanSnapshot(plan = []) {
    return new Map(plan.flatMap((day) => (day.allBlocks || []).map((block) => [block.taskId, {
        date: day.date,
        title: block.title,
    }])));
}

export function getStudyPlanInfeasibilityWarning(plan = []) {
    const count = plan?.unplacedDueToRestDays?.length || 0;
    if (count === 0) return '';
    return `${count} future coursework item${count === 1 ? '' : 's'} could not be scheduled because all available days in the current plan, course, and deadline windows are marked as rest days or protected. Review rest days, protected dates, and class or term date windows.`;
}

function getActiveManualMoveCount() {
    return Object.values(getManualStudyMoves()).filter((move) => move?.date).length;
}

function ensureStudyPlanUpdateModalExists() {
    if (typeof document === 'undefined' || document.getElementById('studyPlanUpdateModal')) return;
    const modal = document.createElement('div');
    modal.id = 'studyPlanUpdateModal';
    modal.className = 'fixed inset-0 z-[60] hidden items-center justify-center bg-zinc-900/70 p-4 backdrop-blur-sm';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.onclick = (event) => {
        if (event.target === modal) closeStudyPlanUpdateModal();
    };
    document.body.appendChild(modal);
}

export function closeStudyPlanUpdateModal() {
    const modal = document.getElementById('studyPlanUpdateModal');
    modal?.classList.add('hidden');
    modal?.classList.remove('flex');
}

function showStudyPlanUpdateModal({ moved, totalBlocks, activeDays, manualMoves, infeasibilityWarning }) {
    if (typeof document === 'undefined') return;
    ensureStudyPlanUpdateModalExists();
    const modal = document.getElementById('studyPlanUpdateModal');
    if (!modal) return;
    const movedHtml = moved.length
        ? `<ul class="mt-4 max-h-40 space-y-2 overflow-y-auto text-left">${moved.slice(0, 5).map(({ title, from, to }) => `<li class="rounded-xl bg-zinc-50 px-3 py-2 text-xs text-zinc-700 dark:bg-brand-900 dark:text-zinc-200"><strong>${escapeHtml(title)}</strong><span class="text-zinc-500 dark:text-zinc-400"> moved from ${escapeHtml(from)} to ${escapeHtml(to)}.</span></li>`).join('')}${moved.length > 5 ? `<li class="text-xs text-zinc-500">Plus ${moved.length - 5} more adjusted session${moved.length - 5 === 1 ? '' : 's'}.</li>` : ''}</ul>`
        : '<p class="mt-3 text-sm leading-relaxed text-zinc-500 dark:text-zinc-300">Everything is already in its best available slot. The plan still reflects your latest coursework, deadlines, and rest days.</p>';
    const hasInfeasibility = Boolean(infeasibilityWarning);
    const heading = hasInfeasibility
        ? 'Some coursework could not be scheduled'
        : (moved.length ? 'Your week was rebalanced' : 'Your plan is up to date');
    const statusHtml = hasInfeasibility
        ? `<p role="alert" class="mt-3 text-left text-sm leading-relaxed text-amber-800 dark:text-amber-200">${escapeHtml(infeasibilityWarning)}</p>`
        : movedHtml;
    const otherMovesHtml = hasInfeasibility && moved.length ? movedHtml : '';
    modal.innerHTML = `<section class="w-full max-w-md rounded-3xl border border-zinc-200 bg-white p-6 text-center shadow-2xl dark:border-brand-600 dark:bg-brand-800"><div class="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl ${hasInfeasibility ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200' : 'bg-indigo-100 dark:bg-indigo-500/20'} text-2xl">${hasInfeasibility ? '!' : (moved.length ? '✨' : '✓')}</div><h2 class="mt-4 text-xl font-extrabold text-zinc-900 dark:text-white">${heading}</h2><p class="mt-2 text-sm text-zinc-600 dark:text-zinc-300">${totalBlocks} study session${totalBlocks === 1 ? '' : 's'} across ${activeDays} active day${activeDays === 1 ? '' : 's'}.</p>${statusHtml}${otherMovesHtml}${manualMoves ? `<p class="mt-4 text-xs text-indigo-600 dark:text-indigo-300">Your ${manualMoves} manual placement${manualMoves === 1 ? '' : 's'} ${manualMoves === 1 ? 'was' : 'were'} kept.</p>` : ''}<button type="button" onclick="closeStudyPlanUpdateModal()" class="mt-6 w-full rounded-xl bg-indigo-600 px-4 py-3 text-sm font-bold text-white transition hover:bg-indigo-700">Got it</button></section>`;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

/** Rebuilds the study plan and confirms the result, rather than silently redrawing it. */
export async function refreshStudyPlan() {
    const previous = getPlanSnapshot(cachedStudyPlan);
    const plan = await renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    const current = getPlanSnapshot(plan || cachedStudyPlan);
    const moved = [...current.entries()]
        .filter(([taskId, next]) => previous.has(taskId) && previous.get(taskId).date !== next.date)
        .map(([taskId, next]) => ({ title: next.title, from: previous.get(taskId).date, to: next.date }));
    const totalBlocks = [...current.values()].length;
    const activeDays = (plan || cachedStudyPlan).filter((day) => !day.isRestDay && day.totalMinutes > 0).length;
    const infeasibilityWarning = getStudyPlanInfeasibilityWarning(plan || cachedStudyPlan);
    const message = infeasibilityWarning
        ? `Plan refreshed: ${infeasibilityWarning}${moved.length ? ` ${moved.length} other session${moved.length === 1 ? '' : 's'} rebalanced.` : ''}`
        : moved.length
            ? `Plan refreshed: ${moved.length} session${moved.length === 1 ? '' : 's'} rebalanced across your available study days.`
            : `Plan refreshed: ${totalBlocks} session${totalBlocks === 1 ? '' : 's'} are already balanced around deadlines and rest days.`;
    const notice = document.getElementById('studyPlanNotice');
    if (notice) {
        notice.textContent = message;
        notice.className = infeasibilityWarning
            ? 'text-[11px] text-amber-800 dark:text-amber-300 font-semibold'
            : 'text-[11px] text-indigo-600 dark:text-indigo-400 font-semibold';
    }
    showStudyPlanUpdateModal({ moved, totalBlocks, activeDays, manualMoves: getActiveManualMoveCount(), infeasibilityWarning });
    return plan;
}

/**
 * Starts a timer session directly from a study block.
 * @param {number} durationMinutes Duration in minutes
 * @param {string} taskTitle Title of task being studied
 */
export function startStudyPlanTimer(durationMinutes = 25, taskTitle = '', taskId = null, courseId = null, taskType = '', baselineDurationMinutes = null) {
    if (typeof window !== 'undefined') {
        if (typeof window.setTimerDuration === 'function') {
            window.setTimerDuration(durationMinutes, true);
        } else {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('focusMinutes', durationMinutes);
                localStorage.setItem('timeLeft', durationMinutes * 60);
                localStorage.setItem('timerIsWorking', 'true');
            }
            if (typeof window.resetTimer === 'function') window.resetTimer();
        }
        window.setStudyFocusContext?.({ taskId, courseId, taskType, estimatedMinutes: baselineDurationMinutes || durationMinutes });
        if (!window.timerRunning && typeof window.toggleTimer === 'function') {
            window.toggleTimer();
        }
    }
    closeStudyPlanDayModal();
}

/**
 * Helper to mark an assignment completed from within the study plan popup.
 */
export async function toggleStudyPlanAssignment(assignId, currentState, courseId, dateStr) {
    if (!supabaseClient) return;
    const newState = !currentState;
    const updates = { is_completed: newState, progress_percent: newState ? 100 : 0 };
    const { data: updated, error } = await supabaseClient.from('assignments')
        .update(updates)
        .eq('id', assignId)
        .select('id')
        .maybeSingle();
    if (error || !updated) {
        console.error('Could not update study-plan coursework:', error);
        return;
    }
    const block = cachedStudyPlan.flatMap((day) => day.allBlocks || []).find((entry) => String(entry.taskId) === String(assignId));
    if (newState && block) {
        recordStudyActivity();
        await recordStudyPlanCompletionIfEntitled({
            taskId: assignId,
            courseId: block.courseId || courseId,
            taskType: block.taskType,
            title: block.rawTitle || block.title,
            estimatedMinutes: block.baselineDurationMinutes,
        });
    } else if (!newState) {
        removeStudyPlanCompletion(assignId);
    } else {
        recordStudyActivity();
        await recordStudyPlanCompletionIfEntitled({ taskId: assignId, courseId });
    }
    if (newState) fireConfetti();

    // Refresh dashboard widget and re-open modal with refreshed data
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        await window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
    if (newState && typeof window !== 'undefined') {
        await window.renderAcademicsDashboardWidget?.('dashboardGrid');
        await window.renderTodayWorkspace?.();
        await window.renderWeeklyReview?.();
        await window.loadDashboardStats?.();
    }
    if (dateStr) {
        await openStudyPlanDayModal(dateStr);
    }
}

/**
 * Renders the Smart Study Plan widget into a dashboard container.
 */
export async function renderStudyPlanDashboardWidget(containerId = 'studyPlanWidgetContainer') {
    if (!isWorkspaceFeatureVisible('study_plan')) {
        document.getElementById(containerId)?.replaceChildren();
        return [];
    }
    if (typeof document === 'undefined') return;
    const container = document.getElementById(containerId);
    if (!container) return;

    ensureStudyPlanDayModalExists();
    await initializePlanMoveSync();

    let courses = [];
    let assignments = [];

    try {
        if (supabaseClient) {
            const coursesRes = await supabaseClient.from('courses').select('*');
            if (coursesRes.data && coursesRes.data.length > 0) courses = coursesRes.data;

            const assignRes = await supabaseClient.from('assignments').select('*');
            if (assignRes.data && assignRes.data.length > 0) assignments = assignRes.data;
        }
    } catch (e) {
        console.warn('Supabase fetch failed in study plan:', e);
    }

    // Fallback to localCourses or cached memory
    if (courses.length === 0 && typeof window !== 'undefined' && Array.isArray(window.localCourses) && window.localCourses.length > 0) {
        courses = window.localCourses;
    }

    if (assignments.length === 0 && courses.length > 0) {
        courses.forEach(c => {
            if (Array.isArray(c.assignments)) {
                c.assignments.forEach(a => assignments.push({ ...a, course_id: a.course_id || c.id }));
            }
        });
    }

    const restDays = getRestDays();

    if (courses.length === 0) {
        container.innerHTML = `
            <div class="bg-white dark:bg-brand-800 p-6 rounded-2xl border border-zinc-200 dark:border-brand-700 shadow-sm space-y-4">
                <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 pb-3 border-b border-zinc-200 dark:border-brand-700">
                    <div class="flex items-center gap-3">
                        <div class="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-brand-700 text-indigo-600 dark:text-indigo-400 flex items-center justify-center text-xl">🗓️</div>
                        <div>
                            <h3 class="text-sm font-extrabold text-zinc-900 dark:text-white">Smart Study Plan & Workload Balancer</h3>
                            <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">Balanced study blocks lead up to deadlines. Weekly-paced classes show the week you are working through now.</p>
                        </div>
                    </div>
                </div>
                <div class="py-8 px-4 text-center space-y-3 bg-zinc-50 dark:bg-brand-900/50 rounded-xl border border-dashed border-zinc-300 dark:border-brand-700">
                    <span class="text-3xl">📚</span>
                    <h4 class="font-bold text-sm text-zinc-800 dark:text-zinc-200">No Enrolled Courses Yet</h4>
                    <p class="text-xs text-zinc-500 dark:text-zinc-400 max-w-sm mx-auto">Add your classes and parse your syllabus to automatically balance your weekly study schedule.</p>
                    <a href="courses/index.html" data-app-nav class="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold transition shadow-sm">
                        + Add Courses
                    </a>
                </div>
            </div>
        `;
        return [];
    }

    const calibration = await getStudyCalibrationContext();
    const plan = generateBalancedStudyPlan(courses, assignments, new Date(), DASHBOARD_PLAN_DAYS, null, { calibration });
    const infeasibilityWarning = getStudyPlanInfeasibilityWarning(plan);

    let daysHtml = '';
    plan.forEach(day => {
        let blocksHtml = '';
        if (day.blocks.length === 0) {
            if (day.isProtectedDate) {
                blocksHtml = `<p class="text-[11px] text-emerald-700 dark:text-emerald-300 font-bold py-1">🛡️ Protected no-study date</p>`;
            } else if (day.isRestDay) {
                blocksHtml = `<p class="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold py-1">🌴 Rest & Recovery Day</p>`;
            } else {
                blocksHtml = `<p class="text-[11px] text-zinc-400 italic py-1">No urgent study blocks. Light review day! 🎉</p>`;
            }
        } else {
            day.blocks.forEach(b => {
                blocksHtml += `
                    <div draggable="true" ondragstart="startStudyPlanDrag(event, '${inlineArg(b.taskId)}')" onclick="event.stopPropagation()" class="flex items-center justify-between p-2 bg-white dark:bg-brand-900 rounded-lg border border-zinc-200 dark:border-brand-700 text-xs cursor-grab active:cursor-grabbing" title="Drag to another eligible study day">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="text-sm shrink-0">${escapeHtml(b.courseEmoji)}</span>
                            <div class="truncate flex items-center gap-1">
                                <span class="font-bold text-zinc-800 dark:text-zinc-200 shrink-0">${escapeHtml(b.courseCode)}</span>
                                ${b.unitBadgeText ? `<span class="text-[9px] font-bold px-1.5 py-0.2 rounded bg-zinc-100 dark:bg-brand-800 text-zinc-600 dark:text-zinc-400 border border-zinc-200 dark:border-brand-700 shrink-0">${escapeHtml(b.unitBadgeText)}</span>` : ''}
                                ${b.lessonBadgeText ? `<span class="text-[9px] font-bold px-1.5 py-0.2 rounded bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/20 shrink-0">${escapeHtml(b.lessonBadgeText)}</span>` : ''}
                                <span class="text-zinc-500 dark:text-zinc-400 font-medium truncate ml-0.5">${escapeHtml(b.title)}</span>
                            </div>
                        </div>
                        <span class="px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${b.isExam ? 'bg-rose-500/10 text-rose-500 font-extrabold animate-pulse' : 'bg-indigo-500/10 text-indigo-500'}">
                            ${b.durationMinutes}m ${b.isExam ? '🔥' : '⏱️'}
                        </span>
                    </div>
                `;
            });
            if (day.allBlocks.length > day.blocks.length) {
                blocksHtml += `
                    <div class="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 text-center pt-0.5">
                        +${day.allBlocks.length - day.blocks.length} more study session${day.allBlocks.length - day.blocks.length > 1 ? 's' : ''}
                    </div>
                `;
            }
        }

        daysHtml += `
            <div onclick="openStudyPlanDayModal('${day.date}')" ondragover="allowStudyPlanDrop(event)" ondrop="dropStudyPlanBlock(event, '${day.date}')" class="group cursor-pointer p-3.5 rounded-2xl border transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5 ${day.isRestDay ? 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-300/70 dark:border-emerald-800/40' : (day.isToday ? 'bg-indigo-50/50 dark:bg-brand-800 border-indigo-500/80 shadow-xs ring-1 ring-indigo-500/20' : 'bg-zinc-50/80 dark:bg-brand-800 border-zinc-200 dark:border-brand-700 hover:border-indigo-400 dark:hover:border-indigo-500')} space-y-2.5">
                <div class="flex justify-between items-center text-xs">
                    <span class="font-extrabold flex items-center gap-1.5 ${day.isRestDay ? 'text-emerald-700 dark:text-emerald-300' : (day.isToday ? 'text-indigo-600 dark:text-indigo-400' : 'text-zinc-700 dark:text-zinc-300')}">
                        ${day.dayOfWeek}, ${day.displayDate}
                        ${day.isToday ? '<span class="text-[9px] bg-indigo-500 text-white px-1.5 py-0.5 rounded font-black tracking-wider uppercase">TODAY</span>' : ''}
                        ${day.isProtectedDate ? '<span class="text-[9px] bg-emerald-700 text-white px-1.5 py-0.5 rounded font-bold tracking-wider">PROTECTED</span>' : (day.isRestDay ? '<span class="text-[9px] bg-emerald-500 text-white px-1.5 py-0.5 rounded font-bold tracking-wider">REST</span>' : '')}
                    </span>
                    <span class="text-[11px] text-zinc-400 font-mono font-medium">${day.totalMinutes}m planned</span>
                </div>
                <div class="space-y-1.5">${blocksHtml}</div>
                <div class="pt-1 border-t border-zinc-200/50 dark:border-brand-700/50 flex items-center justify-between text-[11px]">
                    <span class="text-zinc-400 font-medium">${day.allBlocks.length} session${day.allBlocks.length === 1 ? '' : 's'}</span>
                    <span class="text-indigo-600 dark:text-indigo-400 font-bold group-hover:underline flex items-center gap-1">
                        View Plan <span class="group-hover:translate-x-0.5 transition-transform">&rarr;</span>
                    </span>
                </div>
            </div>
        `;
    });

    const dayPillsHtml = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => {
        const isRest = restDays.includes(d);
        return `<button type="button" onclick="toggleRestDay('${d}')" class="px-2 py-0.5 rounded-lg text-[11px] font-bold transition ${isRest ? 'bg-emerald-500 text-white shadow-xs' : 'bg-zinc-100 dark:bg-brand-700 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-600'}" title="Toggle ${d} as Rest Day">${d}${isRest ? ' 🌴' : ''}</button>`;
    }).join('');
    const noStudyDates = getNoStudyDates();
    const noStudyDatesHtml = noStudyDates.length
        ? noStudyDates.map((date) => `<button type="button" onclick="removeNoStudyDate('${inlineArg(date)}')" class="rounded-full bg-emerald-100 px-2.5 py-1 text-[10px] font-bold text-emerald-800 hover:bg-emerald-200 dark:bg-emerald-900/50 dark:text-emerald-200" title="Remove protected date ${date}">🛡️ ${date} ×</button>`).join('')
        : '<span class="text-[10px] text-zinc-500 dark:text-zinc-400">No protected dates</span>';

    container.innerHTML = `
        <div class="bg-white dark:bg-brand-800 p-6 rounded-2xl border border-zinc-200 dark:border-brand-700 shadow-sm space-y-4">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-200 dark:border-brand-700">
                <div class="flex items-center gap-3">
                    <div class="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-brand-700 text-indigo-600 dark:text-indigo-400 flex items-center justify-center text-xl">🗓️</div>
                    <div>
                        <h3 class="text-sm font-extrabold text-zinc-900 dark:text-white">Smart Study Plan & Workload Balancer</h3>
                        <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">Balanced study blocks lead up to deadlines. Weekly-paced classes show the week you are working through now.</p>
                        ${calibration ? '<p class="mt-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">Pro estimates adjust using your completed focus sessions and study-plan tasks.</p>' : ''}
                    </div>
                </div>
                <div class="flex items-center gap-2 flex-wrap">
                    <div class="flex items-center gap-1 bg-zinc-50 dark:bg-brand-900 p-1 rounded-xl border border-zinc-200 dark:border-brand-700">
                        <span class="text-[11px] font-bold text-zinc-500 dark:text-zinc-400 px-1.5">Rest:</span>
                        ${dayPillsHtml}
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5">
                        <label for="noStudyDateInput" class="sr-only">Protect a no-study date</label>
                        <input id="noStudyDateInput" type="date" min="${getLocalDateKey()}" aria-label="Protect a no-study date" class="rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-[11px] text-zinc-700 dark:border-brand-600 dark:bg-brand-900 dark:text-zinc-200">
                        <button type="button" onclick="addNoStudyDateFromInput()" class="rounded-lg border border-emerald-300 px-2.5 py-1.5 text-[10px] font-bold text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/40">Protect date</button>
                    </div>
                    ${lastStudyPlanMove ? '<button type="button" onclick="undoStudyPlanMove()" class="text-xs text-indigo-600 dark:text-indigo-400 font-bold hover:underline px-2 py-1">Undo move</button>' : ''}
                    <button type="button" onclick="resetManualStudyPlanMoves()" class="text-xs text-zinc-500 dark:text-zinc-400 font-bold hover:underline px-2 py-1">Reset moves</button>
                    <button type="button" onclick="refreshStudyPlan()" class="text-xs text-indigo-600 dark:text-indigo-400 font-bold hover:underline px-2 py-1">↺ Refresh plan</button>
                </div>
            </div>
            <p id="studyPlanNotice" aria-live="polite" class="text-[11px] ${infeasibilityWarning ? 'text-amber-800 dark:text-amber-300 font-semibold' : (studyPlanMoveNotice ? 'text-indigo-600 dark:text-indigo-400 font-semibold' : 'text-zinc-500 dark:text-zinc-400')}">${infeasibilityWarning || studyPlanMoveNotice || 'Drag on desktop, or open a day and use “Move to another day” on mobile. Lesson order stays protected.'}</p>
            <div class="flex flex-wrap items-center gap-1.5" aria-label="Protected no-study dates">${noStudyDatesHtml}</div>
            <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
                ${daysHtml}
            </div>
        </div>
    `;
    return plan;
}

// Bind to window / global
const _studyScope = typeof window !== 'undefined' ? window : globalThis;
_studyScope.getUnitNumber = getUnitNumber;
_studyScope.getLessonNumber = getLessonNumber;
_studyScope.getRestDays = getRestDays;
_studyScope.setRestDays = setRestDays;
_studyScope.toggleRestDay = toggleRestDay;
_studyScope.getNoStudyDates = getNoStudyDates;
_studyScope.setNoStudyDates = setNoStudyDates;
_studyScope.addNoStudyDateFromInput = addNoStudyDateFromInput;
_studyScope.removeNoStudyDate = removeNoStudyDate;
_studyScope.generateBalancedStudyPlan = generateBalancedStudyPlan;
_studyScope.renderStudyPlanDashboardWidget = renderStudyPlanDashboardWidget;
_studyScope.refreshStudyPlan = refreshStudyPlan;
_studyScope.ensureStudyPlanDayModalExists = ensureStudyPlanDayModalExists;
_studyScope.openStudyPlanDayModal = openStudyPlanDayModal;
_studyScope.closeStudyPlanDayModal = closeStudyPlanDayModal;
_studyScope.closeStudyPlanUpdateModal = closeStudyPlanUpdateModal;
_studyScope.startStudyPlanTimer = startStudyPlanTimer;
_studyScope.toggleStudyPlanAssignment = toggleStudyPlanAssignment;
_studyScope.startStudyPlanDrag = startStudyPlanDrag;
_studyScope.allowStudyPlanDrop = allowStudyPlanDrop;
_studyScope.dropStudyPlanBlock = dropStudyPlanBlock;
_studyScope.moveStudyPlanBlock = moveStudyPlanBlock;
_studyScope.moveStudyPlanBlockAndOpenDay = moveStudyPlanBlockAndOpenDay;
_studyScope.undoStudyPlanMove = undoStudyPlanMove;
_studyScope.resetManualStudyPlanMoves = resetManualStudyPlanMoves;

