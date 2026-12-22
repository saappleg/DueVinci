// --- COURSES, UNITS, ASSIGNMENTS & SYLLABUS AI PARSER MODULE ---
import { supabaseClient } from './config.js';
import { currentUser } from './auth.js';
import { applyDashboardWidgetLayout, isWorkspaceFeatureVisible } from './ui.js';
import { smartParseDate, parseInputDate, fireConfetti, recordStudyActivity, getCurrentPageName, escapeHtml, escapeInlineJs, getSafeExternalUrl, getLocalDateKey } from './utils.js';
import { getUnitNumber, getLessonNumber, getCurrentStudyWeekAssignments } from './studyPlan.js';
import { deleteDeckMastery } from './flashcards.js';
import { getArchivedTermNames, getCourseDateBounds, getTermDateRange, saveTermDateRange, isDateWithinCourseWindow, clampDateToCourseWindow } from './courseDates.js';
import { buildTermRolloverCoursePayload, suggestNextTermName } from './termRollover.js';
import { syncPreferencesNow } from './preferences.js';
import { recordStudyPlanCompletionIfEntitled, removeStudyPlanCompletion } from './studyCalibration.js';

export let localCourses = [];
export let customTerms = (typeof localStorage !== 'undefined' && JSON.parse(localStorage.getItem('duevinci_terms'))) || ['Fall 2026', 'Spring 2027'];
export let hideUnassignedFolder = typeof localStorage !== 'undefined' && localStorage.getItem('hideUnassigned') === 'true';
let showArchivedTerms = typeof localStorage !== 'undefined' && localStorage.getItem('duevinci_show_archived_terms') === 'true';
let courseSearchQuery = '';
let selectedCourseIds = new Set();
let courseProgressAssignments = [];
export let currentAssignmentPage = 1;
export let activeTermModalName = '';
let lastQuickAddTrigger = null;
let lastTermModalTrigger = null;
let lastCourseModalTrigger = null;

function isWeeklyCourse(course) {
    return course?.pacing_type === 'weekly' || course?.lms_provider === 'browser_wgu' || course?.lms_provider === 'browser_maestro';
}

function inlineArg(value) {
    // Event attributes have both a JavaScript string context and an HTML
    // attribute context. Apply both encodings before interpolation.
    return escapeHtml(escapeInlineJs(value));
}

export function getAssignmentProgress(assignment = {}) {
    if (assignment.is_completed) return 100;
    const progress = Number(assignment.progress_percent);
    return Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0;
}

export function extractAssignmentChecklistSteps(instructions, maxSteps = 20) {
    if (typeof instructions !== 'string' || !instructions.trim()) return [];
    const limit = Number.isInteger(maxSteps) && maxSteps > 0 ? Math.min(maxSteps, 100) : 20;

    const candidates = instructions
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .flatMap((line) => line
            .replace(/^\s*(?:instructions?\s*:\s*)/i, '')
            .replace(/^\s*(?:[-*•]|\d+[.)]|[A-Za-z][.)])\s+/, '')
            .split(/(?<=[.!?])\s+(?=[A-Z0-9])|;\s+/))
        .map((step) => step.trim().replace(/^[\s•*-]+|[\s•*-]+$/g, ''))
        .filter(Boolean);

    const seen = new Set();
    const steps = [];
    for (const candidate of candidates) {
        const key = candidate.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        steps.push(candidate);
        if (steps.length >= limit) break;
    }
    return steps;
}

export function normalizeAssignmentChecklistProposalLines(proposals, maxSteps = 20) {
    if (typeof proposals !== 'string') return [];
    const limit = Number.isInteger(maxSteps) && maxSteps > 0 ? Math.min(maxSteps, 100) : 20;
    const seen = new Set();
    const steps = [];
    for (const line of proposals.replace(/\r\n?/g, '\n').split('\n')) {
        const title = line.trim().replace(/^\s*(?:[-*•]|\d+[.)]|[A-Za-z][.)])\s+/, '').trim();
        const key = title.toLocaleLowerCase();
        if (!title || seen.has(key)) continue;
        seen.add(key);
        steps.push(title);
        if (steps.length >= limit) break;
    }
    return steps;
}

export function getNewAssignmentChecklistSteps(proposals, parentAssignment, existingAssignments = []) {
    const parentId = String(parentAssignment?.id ?? '');
    const parentUnit = parentAssignment?.unit_number;
    const parentDate = String(parentAssignment?.due_date || '').slice(0, 10);
    const existingTitles = new Set((Array.isArray(existingAssignments) ? existingAssignments : [])
        .filter((assignment) => {
            if (String(assignment?.parent_assignment_id ?? '') === parentId && parentId) return true;
            if (assignment?.parent_assignment_id || !String(assignment?.title || '').trim().startsWith('↳')) return false;
            if (parentUnit !== null && parentUnit !== undefined) {
                if (assignment.unit_number !== null && assignment.unit_number !== undefined) {
                    return String(assignment.unit_number) === String(parentUnit);
                }
                return Boolean(parentDate && String(assignment.due_date || '').slice(0, 10) === parentDate);
            }
            if (parentDate) return String(assignment.due_date || '').slice(0, 10) === parentDate;
            return true;
        })
        .map((assignment) => String(assignment.title || '').replace(/^\s*↳\s*/, '').trim().toLocaleLowerCase())
        .filter(Boolean));
    return normalizeAssignmentChecklistProposalLines(proposals)
        .filter((step) => !existingTitles.has(step.toLocaleLowerCase()));
}

export function normalizeSyllabusReviewUnits(units = [], baseDate = new Date()) {
    if (!Array.isArray(units)) return [];
    return units.map((unit, index) => {
        const rawNumber = Number.parseInt(unit?.num, 10);
        const number = Number.isInteger(rawNumber) && rawNumber > 0 ? rawNumber : index + 1;
        const lessons = Array.isArray(unit?.lessons) ? unit.lessons : [];
        let fallbackDate = new Date(baseDate);
        fallbackDate.setDate(fallbackDate.getDate() + ((index + 1) * 7));
        const dateStr = smartParseDate(String(unit?.dateStr || unit?.startDateStr || '')) || getLocalDateKey(fallbackDate);
        const endDateStr = smartParseDate(String(unit?.endDateStr || ''));
        const spreadLessonDates = spreadDatesAcrossRange(dateStr, endDateStr, lessons.length);
        return {
            num: number,
            title: String(unit?.title || unit?.name || 'Untitled unit').trim(),
            dateStr,
            endDateStr,
            lessons: lessons.map((lesson, lessonIndex) => {
                const lessonTitle = typeof lesson === 'string' ? lesson : String(lesson?.title || lesson?.name || '');
                const explicitDate = typeof lesson === 'object' && lesson
                    ? smartParseDate(String(lesson.dateStr || lesson.dueDate || ''))
                    : null;
                return {
                    title: lessonTitle.trim(),
                    dateStr: explicitDate || spreadLessonDates[lessonIndex] || dateStr,
                    autoDate: !explicitDate
                };
            }).filter((lesson) => lesson.title)
        };
    }).filter((unit) => unit.title).sort((a, b) => a.dateStr.localeCompare(b.dateStr));
}

export async function importReviewedCourseworkUnits(reviewedUnits, course, courseId, {
    userId = currentUser?.id,
    adjustedDateCount = { count: 0 },
    formatUnitTitle = (unit, index) => `Unit ${unit.num || index + 1}: ${unit.title}`,
    insertAssignments = (rows, returnRows = false) => {
        const query = supabaseClient.from('assignments').insert(rows);
        return returnRows ? query.select() : query;
    }
} = {}) {
    const result = {
        unitsInserted: 0,
        lessonsInserted: 0,
        failedUnits: 0,
        failedLessons: 0,
        skippedLessons: 0,
        errors: []
    };

    const rows = Array.isArray(reviewedUnits) ? reviewedUnits : [];
    for (let index = 0; index < rows.length; index++) {
        const unit = rows[index];
        const unitNumber = unit.num || index + 1;
        const unitTitle = String(formatUnitTitle(unit, index) || '').trim();
        const targetDate = constrainImportedCourseDate(unit.dateStr, course, adjustedDateCount);
        const endDate = constrainImportedCourseDate(unit.endDateStr, course, adjustedDateCount);
        let unitResponse;
        try {
            unitResponse = await insertAssignments([{
                course_id: courseId,
                user_id: userId,
                title: unitTitle,
                unit_number: unitNumber,
                due_date: endDate || targetDate
            }], true);
        } catch (error) {
            unitResponse = { error };
        }

        if (unitResponse?.error || !unitResponse?.data?.[0]) {
            result.failedUnits++;
            result.skippedLessons += Array.isArray(unit.lessons) ? unit.lessons.length : 0;
            result.errors.push(`Unit "${unitTitle}": ${unitResponse?.error?.message || 'The saved unit row was not returned.'}`);
            continue;
        }
        result.unitsInserted++;

        const lessons = Array.isArray(unit.lessons) ? unit.lessons : [];
        const lessonDates = spreadDatesAcrossRange(targetDate, endDate, lessons.length);
        let lessonNumber = 1;
        for (let lessonIndex = 0; lessonIndex < lessons.length; lessonIndex++) {
            const lesson = lessons[lessonIndex];
            const lessonTitle = String(lesson?.title || '').trim();
            const formattedTitle = lessonTitle.toLowerCase().startsWith('lesson')
                ? lessonTitle
                : `Lesson ${lessonNumber}: ${lessonTitle}`;
            const lessonDate = lesson?.dateStr
                ? constrainImportedCourseDate(lesson.dateStr, course, adjustedDateCount)
                : (lessonDates[lessonIndex] || targetDate);
            let lessonResponse;
            try {
                lessonResponse = await insertAssignments([{
                    course_id: courseId,
                    user_id: userId,
                    title: `↳ ${formattedTitle}`,
                    unit_number: unitNumber,
                    due_date: lessonDate
                }]);
            } catch (error) {
                lessonResponse = { error };
            }
            if (lessonResponse?.error) {
                result.failedLessons++;
                result.errors.push(`Lesson "${formattedTitle}": ${lessonResponse.error.message || 'The lesson row could not be saved.'}`);
            } else {
                result.lessonsInserted++;
            }
            lessonNumber++;
        }
    }
    return result;
}

export function formatCourseworkImportStatus(result = {}) {
    const unitsInserted = Math.max(0, Number(result.unitsInserted) || 0);
    const lessonsInserted = Math.max(0, Number(result.lessonsInserted) || 0);
    const failedUnits = Math.max(0, Number(result.failedUnits) || 0);
    const failedLessons = Math.max(0, Number(result.failedLessons) || 0);
    const skippedLessons = Math.max(0, Number(result.skippedLessons) || 0);
    const hasFailures = failedUnits > 0 || failedLessons > 0;
    const savedCount = unitsInserted + lessonsInserted;
    const countLabel = (count, singular) => `${count} ${singular}${count === 1 ? '' : 's'}`;
    if (!hasFailures) {
        return {
            tone: 'success',
            message: savedCount
                ? `Imported ${countLabel(unitsInserted, 'unit')} and ${countLabel(lessonsInserted, 'lesson')}.`
                : 'No coursework rows were selected.'
        };
    }
    const outcome = savedCount ? 'Partially imported.' : 'Coursework import failed.';
    const skipped = skippedLessons ? ` ${countLabel(skippedLessons, 'lesson')} skipped because its unit could not be saved.` : '';
    const reasons = (Array.isArray(result.errors) ? result.errors : []).slice(0, 2).join(' ');
    return {
        tone: savedCount ? 'warning' : 'error',
        message: `${outcome} ${countLabel(unitsInserted, 'unit')} and ${countLabel(lessonsInserted, 'lesson')} saved; ${countLabel(failedUnits, 'unit')} and ${countLabel(failedLessons, 'lesson')} failed.${skipped}${reasons ? ` ${reasons}` : ''}`
    };
}

export function buildWeeklyRecurrenceDates(startDate, repeatUntil, maxOccurrences = 53) {
    const toTimestamp = (value) => {
        const dateKey = String(value || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
        const timestamp = Date.parse(`${dateKey}T00:00:00Z`);
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === dateKey
            ? timestamp
            : null;
    };
    const start = toTimestamp(startDate);
    const end = toTimestamp(repeatUntil);
    if (start === null || end === null) return { dates: [], error: 'Choose a valid due date and repeat-through date.' };
    if (end - start < 7 * 24 * 60 * 60 * 1000) {
        return { dates: [], error: 'Choose a repeat-through date at least one week after the first due date.' };
    }

    const dates = [];
    for (let timestamp = start; timestamp <= end; timestamp += 7 * 24 * 60 * 60 * 1000) {
        dates.push(new Date(timestamp).toISOString().slice(0, 10));
        if (dates.length > maxOccurrences) {
            return { dates: [], error: `Weekly repeats are limited to ${maxOccurrences} occurrences at a time.` };
        }
    }
    return { dates, error: null };
}

export function renderAssignmentCompletionControl(assignment, courseId = null) {
    const assignmentId = inlineArg(assignment?.id ?? '');
    const assignmentTitle = escapeHtml(assignment?.title || 'Coursework item');
    const isCompleted = Boolean(assignment?.is_completed);
    const courseIdArg = courseId == null ? 'null' : `'${inlineArg(courseId)}'`;
    const stateClasses = isCompleted
        ? 'border-indigo-500 bg-indigo-500 text-white'
        : 'border-zinc-300 text-transparent hover:border-indigo-500 hover:bg-indigo-50 hover:text-indigo-500 dark:border-brand-600 dark:hover:bg-brand-700';

    return `<button type="button" aria-label="Complete ${assignmentTitle}" aria-pressed="${isCompleted}" onclick="toggleAssignment('${assignmentId}', ${isCompleted}, ${courseIdArg})" class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-900"><span aria-hidden="true" class="flex h-5 w-5 items-center justify-center rounded border transition ${stateClasses}"><svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></span></button>`;
}

export function renderAssignmentGradeabilityControl(assignment = {}) {
    const assignmentId = escapeHtml(assignment?.id ?? '');
    const assignmentTitle = escapeHtml(assignment?.title || 'Coursework item');
    const isGradeable = assignment?.is_gradeable === true;

    return `
        <div data-gradeability-control class="flex min-h-11 flex-wrap items-center gap-2 border-t border-zinc-200/60 pt-2 dark:border-brand-700/60">
            <label class="inline-flex min-h-11 cursor-pointer items-center gap-2 pr-2 text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                <input type="checkbox" data-assignment-gradeable data-assignment-id="${assignmentId}" data-saved-gradeable="${isGradeable ? 'true' : 'false'}" aria-label="Include in Grades: ${assignmentTitle}" ${isGradeable ? 'checked' : ''} onchange="toggleAssignmentGradeable(this.dataset.assignmentId, this.checked, this)" class="h-4 w-4 shrink-0 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500">
                <span>Include in Grades</span>
            </label>
            <span data-gradeability-status role="status" aria-live="polite" class="text-[11px] text-zinc-500 dark:text-zinc-400"></span>
        </div>`;
}

function setAssignmentGradeabilityStatus(input, message, isError = false) {
    const status = input?.closest('[data-gradeability-control]')?.querySelector('[data-gradeability-status]');
    if (!status) return;
    status.textContent = message;
    status.className = isError
        ? 'text-[11px] text-rose-700 dark:text-rose-300'
        : 'text-[11px] text-zinc-500 dark:text-zinc-400';
    status.setAttribute('role', isError ? 'alert' : 'status');
    status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
}

function safeCourseColor(value) {
    const color = String(value || '');
    return /^#[\da-f]{6}$/i.test(color) ? color : '#4f46e5';
}

export function getCoursePacingProfile(course = {}) {
    if (course.lms_provider === 'browser_wgu' || String(course.pacing_source || '').startsWith('wgu_')) return 'wgu';
    if (course.lms_provider === 'browser_maestro' || course.pacing_source === 'maestro_page') return 'maestro';
    if (course.pacing_type === 'weekly') return 'weekly';
    return 'manual';
}

export function getCoursePacingUpdates(course = {}, profile = 'manual') {
    if (profile === 'wgu') {
        return { pacing_type: 'weekly', lms_provider: 'browser_wgu', pacing_source: 'settings' };
    }
    if (profile === 'maestro') {
        return { pacing_type: 'weekly', lms_provider: 'browser_maestro', pacing_source: 'settings' };
    }
    if (profile === 'weekly') {
        return {
            pacing_type: 'weekly',
            lms_provider: course.lms_provider || null,
            pacing_source: course.pacing_source || 'settings'
        };
    }

    const provider = ['browser_wgu', 'browser_maestro'].includes(course.lms_provider)
        ? null
        : (course.lms_provider || null);
    return { pacing_type: 'manual', lms_provider: provider, pacing_source: null };
}

// Browser imports keep the source's week/lesson prefix so they remain
// recognizable when the pacing columns are not available on an older deploy.
// Treat those rows as lesson children for ordering and completion behavior.
function isWeeklyImportedItem(item) {
    const title = String(item?.title || '');
    return /^\s*(?:week|wk|unit)\s*\d+\s*(?:·|•|:|-|↳)\s*(?:lesson\s*\d+|review|exam)\b/i.test(title)
        || (['browser_wgu', 'browser_maestro'].includes(item?.lms_provider)
            && /\b(?:lesson\s*\d+|review|exam)\b/i.test(title));
}

function isCourseProgressItem(item) {
    const title = String(item?.title || '').trim();
    if (!title) return false;
    if (title.startsWith('↳')) return true;
    const isUnitHeader = /^(?:unit|week|wk|module|mod|chapter)\s*#?\d+\b/i.test(title);
    return !isUnitHeader || /lesson|exam|final|midterm|test|review|assignment|lab|project|reading|quiz|essay/i.test(title);
}

export function isDashboardUpNextItem(item) {
    const title = String(item?.title || '').trim();
    if (!title) return false;

    if (/^(?:unit|week|wk|module|mod|chapter)\s*[:—–-]?\s*$/i.test(title)) return false;
    const isStructuralHeading = /^(?:unit|week|wk|module|mod|chapter)\s*#?\d+\b/i.test(title);
    if (!isStructuralHeading || isCourseProgressItem(item)) return true;

    // Numbered headings are also used as assignment titles. Preserve them when
    // the row carries an explicit coursework category, including discussions
    // that do not contain one of the older lesson-oriented title keywords.
    return item.is_gradeable === true || /check[\s-]?in/i.test(title)
        || Boolean(String(item?.task_type || item?.type || '').trim());
}

const DASHBOARD_COURSEWORK_TYPE_LABELS = Object.freeze({
    lesson: 'Lesson',
    review: 'Review',
    exam: 'Exam',
    assignment: 'Assignment',
    reading: 'Reading',
    lab: 'Lab',
});

export function getDashboardCourseworkTypeLabel(assignment = {}) {
    const type = String(assignment?.task_type || assignment?.type || '').trim().toLowerCase();
    if (!type) return 'Coursework';
    return DASHBOARD_COURSEWORK_TYPE_LABELS[type]
        || type.replace(/[_-]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

export function formatDashboardDueDate(value) {
    const dateKey = String(value ?? '').slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
    if (!match) return String(value ?? '');
    const [, year, month, day] = match;
    const parsedDate = new Date(`${dateKey}T00:00:00.000Z`);
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dateKey) return String(value ?? '');

    let format = 'YYYY-MM-DD';
    try {
        if (typeof localStorage !== 'undefined') {
            const savedFormat = localStorage.getItem('duevinci_date_format');
            if (['YYYY-MM-DD', 'MM-DD-YYYY', 'DD-MM-YYYY'].includes(savedFormat)) format = savedFormat;
        }
    } catch {
        // Keep the stable ISO date when storage is unavailable.
    }

    if (format === 'MM-DD-YYYY') return `${month}-${day}-${year}`;
    if (format === 'DD-MM-YYYY') return `${day}-${month}-${year}`;
    return `${year}-${month}-${day}`;
}

export function getDashboardUpNextAssignments(courses = [], assignments = [], referenceDate = new Date(), priorityFilter = 'all') {
    const upcoming = getCurrentStudyWeekAssignments(courses, assignments, referenceDate)
        .filter(isDashboardUpNextItem);
    const filtered = priorityFilter === 'all'
        ? upcoming
        : upcoming.filter((assignment) => (assignment.priority || 'medium') === priorityFilter);
    return filtered.sort((a, b) => {
        const dateA = String(a?.due_date || '').slice(0, 10);
        const dateB = String(b?.due_date || '').slice(0, 10);
        return dateA.localeCompare(dateB) || compareCourseworkOrder(a, b, courses);
    });
}

function isCurriculumChild(item, course) {
    return String(item?.title || '').trim().startsWith('↳')
        || (isWeeklyCourse(course) && isWeeklyImportedItem(item));
}

function getCourseworkLessonNumber(item, course) {
    const lessonNumber = getLessonNumber(item);
    if (lessonNumber !== 999) return lessonNumber;

    // WGU/Maestro review and exam rows often carry only a week prefix. Keep
    // that source sequence ahead of numbered lessons in the same week.
    if (isWeeklyCourse(course) && isWeeklyImportedItem(item)) return getUnitNumber(item);
    return 999;
}

/**
 * Sorts coursework by the sequence a student should complete it in.
 * Database result order is intentionally not used as a tie-breaker because
 * Supabase does not guarantee row order without an explicit sort.
 */
export function compareCourseworkOrder(a, b, courses = []) {
    const courseA = courses.find((course) => course.id === a?.course_id);
    const courseB = courses.find((course) => course.id === b?.course_id);
    if (String(a?.parent_assignment_id || '') === String(b?.id || '') && b?.id != null) return 1;
    if (String(b?.parent_assignment_id || '') === String(a?.id || '') && a?.id != null) return -1;
    const unitDiff = getUnitNumber(a) - getUnitNumber(b);
    if (unitDiff !== 0) return unitDiff;

    const childA = isCurriculumChild(a, courseA);
    const childB = isCurriculumChild(b, courseB);
    if (childA !== childB) return childA ? 1 : -1;

    const lessonDiff = getCourseworkLessonNumber(a, courseA) - getCourseworkLessonNumber(b, courseB);
    if (lessonDiff !== 0) return lessonDiff;

    const priorityOrder = { high: 0, urgent: 0, medium: 1, normal: 1, low: 2 };
    const priorityDiff = (priorityOrder[a?.priority || 'medium'] ?? 1)
        - (priorityOrder[b?.priority || 'medium'] ?? 1);
    if (priorityDiff !== 0) return priorityDiff;

    const titleDiff = String(a?.title || '').localeCompare(String(b?.title || ''), undefined, {
        numeric: true,
        sensitivity: 'base'
    });
    if (titleDiff !== 0) return titleDiff;

    const dueDateDiff = String(a?.due_date || '').localeCompare(String(b?.due_date || ''));
    if (dueDateDiff !== 0) return dueDateDiff;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function buildRescheduleUpdates(assignments = [], weekdays = [], courses = []) {
    if (!Array.isArray(assignments) || !Array.isArray(weekdays) || weekdays.length === 0) return [];

    const orderedAssignments = [...assignments].sort((a, b) => compareCourseworkOrder(a, b, courses));
    const total = orderedAssignments.length;
    return orderedAssignments.map((assignment, index) => {
        const slotIdx = Math.min(Math.floor((index / total) * weekdays.length), weekdays.length - 1);
        return { id: assignment.id, due_date: weekdays[slotIdx] };
    });
}

function courseWindowLabel(course) {
    if (!course?.start_date && !course?.end_date) return '';
    const format = (value) => {
        if (!value) return 'Open';
        const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
        return Number.isNaN(date.valueOf()) ? String(value).slice(0, 10) : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
    };
    return `${format(course.start_date)} – ${format(course.end_date)}`;
}

function dateRangeLabel(range = {}) {
    if (!range.start_date && !range.end_date) return '';
    const format = (value) => {
        if (!value) return 'Open';
        const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
        return Number.isNaN(date.valueOf()) ? String(value).slice(0, 10) : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
    };
    return `${format(range.start_date)} – ${format(range.end_date)}`;
}

function applyCourseDateBoundsToInput(input, course) {
    if (!input) return;
    if (!course) {
        input.removeAttribute('min');
        input.removeAttribute('max');
        if (!input.value) input.value = getLocalDateKey();
        return;
    }
    const { startDate, endDate, isValid } = getCourseDateBounds(course);
    input.min = isValid ? startDate : '';
    input.max = isValid ? endDate : '';
    if (!input.value || !isDateWithinCourseWindow(input.value, course)) {
        input.value = isValid ? clampDateToCourseWindow(getLocalDateKey(), course) : getLocalDateKey();
    }
}

export function updateAssignmentRecurrenceControls() {
    if (typeof document === 'undefined') return;
    const recurrenceInput = document.getElementById('assignRecurrence');
    const repeatUntilInput = document.getElementById('assignRepeatUntil');
    const repeatUntilLabel = document.getElementById('assignRepeatUntilLabel');
    const dueDateInput = document.getElementById('assignDate');
    if (!recurrenceInput || !repeatUntilInput) return;

    const isWeekly = recurrenceInput.value === 'weekly';
    repeatUntilInput.disabled = !isWeekly;
    repeatUntilInput.required = isWeekly;
    repeatUntilLabel?.classList.toggle('hidden', !isWeekly);
    repeatUntilInput.min = dueDateInput?.value || '';

    const courseId = document.getElementById('editCourseId')?.value;
    const course = localCourses.find((item) => item.id === courseId);
    const bounds = course ? getCourseDateBounds(course) : null;
    repeatUntilInput.max = bounds?.isValid && bounds.endDate ? bounds.endDate : '';
}

function isCourseHiddenByArchive(course, archivedTerms = getArchivedTermNames(customTerms)) {
    return !showArchivedTerms && Boolean(course?.term && archivedTerms.has(course.term.trim()));
}

function renderTermOptions(course) {
    const archivedTerms = getArchivedTermNames(customTerms);
    const currentTerm = course?.term?.trim() || '';
    const terms = customTerms.filter((term) => showArchivedTerms || !archivedTerms.has(term) || term === currentTerm);
    return `<option value="">Unassigned</option>${terms.map((term) => {
        const isArchived = archivedTerms.has(term);
        const label = `${term}${isArchived ? ' (Archived)' : ''}`;
        return `<option value="${escapeHtml(term)}" ${currentTerm === term ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('')}`;
}

function constrainImportedCourseDate(value, course, adjustmentCounter) {
    if (!value || !course) return value;
    const bounded = clampDateToCourseWindow(value, course);
    if (bounded !== value) adjustmentCounter.count += 1;
    return bounded;
}

async function countAssignmentsOutsideCourseWindows(courses = []) {
    const coursesById = new Map(courses.filter(Boolean).map((course) => [course.id, course]));
    if (!coursesById.size) return 0;
    try {
        const { data, error } = await supabaseClient.from('assignments')
            .select('course_id, due_date')
            .in('course_id', [...coursesById.keys()]);
        if (error) return null;
        return (data || []).filter((assignment) => !isDateWithinCourseWindow(assignment.due_date, coursesById.get(assignment.course_id))).length;
    } catch {
        return null;
    }
}

async function getSyllabusParserError(error) {
    try {
        const body = await error?.context?.clone?.().json();
        if (body?.error) return body.error;
    } catch { /* Fall back to the SDK message. */ }
    return error?.message || 'Error contacting the Syllabus AI.';
}
/**
 * Given a start date, an optional end date, and a count of items (lessons),
 * returns an array of ISO date strings (YYYY-MM-DD) spread evenly across the range.
 * If endDate is null/undefined, all items get startDate.
 * Skips weekends so lessons land on school-day-friendly slots (Mon-Fri).
 */
function spreadDatesAcrossRange(startDateStr, endDateStr, count) {
    if (!count || count < 1) return [];
    const start = new Date(startDateStr + 'T12:00:00');
    if (!endDateStr || endDateStr === startDateStr) {
        return Array(count).fill(startDateStr);
    }
    const end = new Date(endDateStr + 'T12:00:00');
    if (end <= start || count === 1) {
        // Spread evenly but still use both endpoints as boundaries
        const dates = [];
        for (let i = 0; i < count; i++) {
            dates.push(startDateStr);
        }
        return dates;
    }

    // Build list of weekdays in the range
    const weekdays = [];
    const cursor = new Date(start);
    while (cursor <= end) {
        const dow = cursor.getDay();
        if (dow !== 0 && dow !== 6) { // skip Sat/Sun
            weekdays.push(getLocalDateKey(cursor));
        }
        cursor.setDate(cursor.getDate() + 1);
    }

    if (weekdays.length === 0) {
        // Fallback: just use start/end
        weekdays.push(startDateStr, endDateStr);
    }

    // Distribute count items evenly across available weekdays
    const result = [];
    for (let i = 0; i < count; i++) {
        const idx = Math.round((i / (count - 1 || 1)) * (weekdays.length - 1));
        result.push(weekdays[Math.min(idx, weekdays.length - 1)]);
    }
    return result;
}


function confirmSyllabusImport(parsedData, metadataOnly) {
    const description = String(parsedData?.description || 'No description extracted.').slice(0, 250);
    const objectives = String(parsedData?.objectives || 'No objectives extracted.').slice(0, 250);
    const units = Array.isArray(parsedData?.units) ? parsedData.units : [];
    const unitPreview = units.slice(0, 8).map((unit, index) => `• Unit ${unit.num || index + 1}: ${unit.title || 'Untitled'}`).join('\n');
    const remainder = units.length > 8 ? `\n• +${units.length - 8} more` : '';
    const action = metadataOnly ? 'save this course metadata' : 'save this metadata and add these coursework units';
    return window.confirm(`Review AI import before continuing:\n\nDescription: ${description}\n\nObjectives: ${objectives}${metadataOnly ? '' : `\n\nUnits to add:\n${unitPreview || 'No units found.'}${remainder}`}\n\nContinue to ${action}?`);
}

function buildSyllabusReviewDialog(units, course) {
    const dialog = document.createElement('dialog');
    dialog.id = 'syllabusReviewDialog';
    dialog.setAttribute('aria-labelledby', 'syllabusReviewTitle');
    dialog.className = 'w-[min(96vw,56rem)] max-h-[90vh] rounded-xl border border-zinc-300 bg-white p-0 text-zinc-900 shadow-2xl backdrop:bg-black/60 dark:border-brand-600 dark:bg-brand-800 dark:text-zinc-100';
    const bounds = getCourseDateBounds(course || {});
    const minDate = bounds.isValid ? bounds.startDate : '';
    const maxDate = bounds.isValid ? bounds.endDate : '';
    const groups = units.map((unit, unitIndex) => `
        <fieldset class="space-y-3 rounded-lg border border-zinc-200 p-3 dark:border-brand-600" data-unit-index="${unitIndex}">
            <legend class="px-1 text-xs font-bold">${unitIndex + 1}. ${escapeHtml(unit.title)}</legend>
            <label class="flex min-h-11 items-center gap-2 text-xs font-semibold"><input type="checkbox" data-field="unit-selected" checked class="h-4 w-4 accent-indigo-600"> Include unit</label>
            <div class="grid gap-2 sm:grid-cols-2">
                <label class="flex flex-col gap-1 text-[11px] font-semibold">Unit title<input data-field="unit-title" maxlength="500" required value="${escapeHtml(unit.title)}" class="h-11 rounded border border-zinc-300 bg-white px-2.5 text-sm dark:border-brand-600 dark:bg-brand-900"></label>
                <label class="flex flex-col gap-1 text-[11px] font-semibold">Unit number<input data-field="unit-number" type="number" min="1" max="9999" value="${unit.num}" class="h-11 rounded border border-zinc-300 bg-white px-2.5 text-sm dark:border-brand-600 dark:bg-brand-900"></label>
                <label class="flex flex-col gap-1 text-[11px] font-semibold">Start date<input data-field="unit-start" type="date" required value="${escapeHtml(unit.dateStr || '')}" min="${escapeHtml(minDate)}" max="${escapeHtml(maxDate)}" class="h-11 rounded border border-zinc-300 bg-white px-2.5 font-mono text-sm dark:border-brand-600 dark:bg-brand-900"></label>
                <label class="flex flex-col gap-1 text-[11px] font-semibold">End date<input data-field="unit-end" type="date" value="${escapeHtml(unit.endDateStr || '')}" min="${escapeHtml(minDate)}" max="${escapeHtml(maxDate)}" class="h-11 rounded border border-zinc-300 bg-white px-2.5 font-mono text-sm dark:border-brand-600 dark:bg-brand-900"></label>
            </div>
            ${unit.lessons.length ? `<div class="space-y-2 border-t border-zinc-200 pt-3 dark:border-brand-600"><p class="text-[11px] font-bold text-zinc-600 dark:text-zinc-300">Lesson rows</p>${unit.lessons.map((lesson, lessonIndex) => `
                <div class="grid gap-2 rounded-md bg-zinc-50 p-2 dark:bg-brand-900 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center" data-lesson-index="${lessonIndex}">
                    <label class="flex min-h-11 items-center gap-2 text-[11px] font-semibold"><input type="checkbox" data-field="lesson-selected" checked class="h-4 w-4 accent-indigo-600"> Include</label>
                    <label class="flex min-w-0 flex-col gap-1 text-[11px] font-semibold">Lesson title<input data-field="lesson-title" maxlength="500" required value="${escapeHtml(lesson.title)}" class="h-11 w-full rounded border border-zinc-300 bg-white px-2.5 text-sm dark:border-brand-600 dark:bg-brand-800"></label>
                    <label class="flex flex-col gap-1 text-[11px] font-semibold">Due date<input data-field="lesson-date" data-auto-date="${lesson.autoDate}" type="date" value="${escapeHtml(lesson.dateStr || '')}" min="${escapeHtml(minDate)}" max="${escapeHtml(maxDate)}" class="h-11 rounded border border-zinc-300 bg-white px-2.5 font-mono text-sm dark:border-brand-600 dark:bg-brand-800"></label>
                </div>`).join('')}</div>` : '<p class="text-[11px] text-zinc-500 dark:text-zinc-400">No lesson rows were extracted.</p>'}
        </fieldset>`).join('');

    dialog.innerHTML = `
        <section class="flex max-h-[90vh] flex-col">
            <header class="border-b border-zinc-200 p-4 dark:border-brand-600">
                <h2 id="syllabusReviewTitle" class="text-base font-bold">Review extracted coursework for ${escapeHtml(course?.code || course?.name || 'this class')}</h2>
                <p class="mt-1 text-xs text-zinc-600 dark:text-zinc-300">Edit titles and dates, or clear Include to skip a row. Nothing is saved until you import the selected rows.</p>
            </header>
            <div class="min-h-0 space-y-3 overflow-y-auto p-4">${groups || '<p class="text-sm text-zinc-500">No coursework rows were extracted.</p>'}</div>
            <p id="syllabusReviewError" tabindex="-1" class="hidden px-4 text-xs font-semibold text-red-600 dark:text-red-400" role="alert"></p>
            <footer class="flex flex-col-reverse gap-2 border-t border-zinc-200 p-4 dark:border-brand-600 sm:flex-row sm:justify-end">
                <button type="button" data-action="cancel" class="min-h-11 rounded-lg border border-zinc-300 px-4 text-sm font-semibold hover:bg-zinc-100 dark:border-brand-600 dark:hover:bg-brand-700">Cancel import</button>
                <button type="button" data-action="import" class="min-h-11 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-500">Import selected rows</button>
            </footer>
        </section>`;
    document.body.appendChild(dialog);
    return dialog;
}

export function reviewSyllabusUnits(units, course) {
    const reviewUnits = normalizeSyllabusReviewUnits(units);
    if (!reviewUnits.length) return Promise.resolve([]);
    if (typeof document === 'undefined' || typeof window === 'undefined') return Promise.resolve(null);

    const dialog = buildSyllabusReviewDialog(reviewUnits, course);
    const errorEl = dialog.querySelector('#syllabusReviewError');
    const close = (result) => {
        dialog.returnValue = result;
        dialog.close(result);
    };
    const readReviewedRows = () => {
        const reviewed = [];
        for (const group of dialog.querySelectorAll('[data-unit-index]')) {
            const includeUnit = group.querySelector('[data-field="unit-selected"]');
            if (!includeUnit.checked) continue;
            const title = group.querySelector('[data-field="unit-title"]').value.trim();
            if (!title) return { error: 'Add a title to each selected unit row.' };
            const unitNumberValue = group.querySelector('[data-field="unit-number"]').value;
            const unitNumber = unitNumberValue ? Number.parseInt(unitNumberValue, 10) : Number(group.dataset.unitIndex) + 1;
            const startDate = group.querySelector('[data-field="unit-start"]').value || null;
            const endDate = group.querySelector('[data-field="unit-end"]').value || null;
            if (!startDate) return { error: 'Choose a start date for each selected unit row.' };
            if (startDate && endDate && endDate < startDate) return { error: 'A unit end date must be on or after its start date.' };
            const lessonRows = [];
            for (const row of group.querySelectorAll('[data-lesson-index]')) {
                if (!row.querySelector('[data-field="lesson-selected"]').checked) continue;
                const lessonTitle = row.querySelector('[data-field="lesson-title"]').value.trim();
                if (!lessonTitle) return { error: 'Add a title to each selected lesson row.' };
                lessonRows.push({
                    title: lessonTitle,
                    dateStr: row.querySelector('[data-field="lesson-date"]').value || null
                });
            }
            reviewed.push({
                num: Number.isInteger(unitNumber) && unitNumber > 0 ? unitNumber : Number(group.dataset.unitIndex) + 1,
                title,
                dateStr: startDate,
                endDateStr: endDate,
                lessons: lessonRows
            });
        }
        return { rows: reviewed };
    };

    for (const group of dialog.querySelectorAll('[data-unit-index]')) {
        const unitCheckbox = group.querySelector('[data-field="unit-selected"]');
        const unitTitle = group.querySelector('[data-field="unit-title"]');
        const unitStart = group.querySelector('[data-field="unit-start"]');
        const lessonRows = [...group.querySelectorAll('[data-lesson-index]')];
        const syncUnitSelection = () => {
            unitTitle.required = unitCheckbox.checked;
            unitStart.required = unitCheckbox.checked;
            for (const row of lessonRows) {
                const selected = row.querySelector('[data-field="lesson-selected"]');
                const title = row.querySelector('[data-field="lesson-title"]');
                selected.disabled = !unitCheckbox.checked;
                title.required = unitCheckbox.checked && selected.checked;
            }
        };
        unitCheckbox.addEventListener('change', syncUnitSelection);
        unitTitle.addEventListener('input', () => { unitTitle.setCustomValidity(''); });
        for (const row of lessonRows) {
            const selected = row.querySelector('[data-field="lesson-selected"]');
            const title = row.querySelector('[data-field="lesson-title"]');
            selected.addEventListener('change', () => { title.required = unitCheckbox.checked && selected.checked; });
            title.addEventListener('input', () => { title.setCustomValidity(''); });
        }
        syncUnitSelection();
    }

    for (const group of dialog.querySelectorAll('[data-unit-index]')) {
        const startInput = group.querySelector('[data-field="unit-start"]');
        const endInput = group.querySelector('[data-field="unit-end"]');
        const updateSuggestedLessonDates = () => {
            endInput.min = startInput.value || minDate;
            const lessonRows = [...group.querySelectorAll('[data-lesson-index]')];
            const suggestedDates = spreadDatesAcrossRange(startInput.value, endInput.value, lessonRows.length);
            lessonRows.forEach((row, index) => {
                const dateInput = row.querySelector('[data-field="lesson-date"]');
                if (dateInput.dataset.autoDate === 'true') dateInput.value = suggestedDates[index] || startInput.value;
            });
        };
        startInput.addEventListener('change', updateSuggestedLessonDates);
        endInput.addEventListener('change', updateSuggestedLessonDates);
        for (const dateInput of group.querySelectorAll('[data-field="lesson-date"]')) {
            dateInput.addEventListener('change', () => { dateInput.dataset.autoDate = 'false'; });
        }
    }

    return new Promise((resolve) => {
        const onClose = () => {
            dialog.removeEventListener('close', onClose);
            const result = dialog.returnValue === 'import' ? readReviewedRows() : null;
            dialog.remove();
            resolve(result?.rows ?? (result?.error ? { error: result.error } : null));
        };
        dialog.addEventListener('close', onClose);
        dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => close('cancel'));
        dialog.querySelector('[data-action="import"]').addEventListener('click', () => {
            const result = readReviewedRows();
            if (result.error) {
                errorEl.textContent = result.error;
                errorEl.classList.remove('hidden');
                errorEl.focus();
                return;
            }
            close('import');
        });
        dialog.querySelectorAll('input').forEach((input) => input.addEventListener('input', () => errorEl.classList.add('hidden')));
        dialog.addEventListener('cancel', (event) => {
            event.preventDefault();
            close('cancel');
        });
        dialog.showModal();
        dialog.querySelector('[data-field="unit-selected"]')?.focus();
    });
}

async function getPlannerUser() {
    if (currentUser) return currentUser;
    const { data } = await supabaseClient.auth.getSession();
    return data?.session?.user || null;
}

export async function loadDashboardStats() {
    if (typeof document === 'undefined') return;
    document.getElementById('upNextWidget')?.classList.toggle('hidden', !isWorkspaceFeatureVisible('up_next'));
    document.getElementById('goalsWidget')?.classList.toggle('hidden', !isWorkspaceFeatureVisible('goals'));
    const { data: courses } = await supabaseClient.from('courses').select('*');
    const { data: assignments } = await supabaseClient.from('assignments').select('*');
    if (!courses || !assignments) return;

    // Keep the course cache hydrated on the dashboard too. Quick Add is
    // available here, even when the user has never opened the Courses page.
    localCourses = courses;
    if (typeof window !== 'undefined') window.localCourses = localCourses;

    assignments.sort((a, b) => compareCourseworkOrder(a, b, courses));

    const upNextListEl = document.getElementById('upNextList');
    if (upNextListEl) {
        upNextListEl.className = "max-h-[320px] overflow-y-auto space-y-2 pr-1";
        upNextListEl.innerHTML = '';
        const currentFilter = window.activePriorityFilter || 'all';

        const upcoming = getDashboardUpNextAssignments(courses, assignments, new Date(), currentFilter);

        if (upcoming.length === 0) {
            upNextListEl.innerHTML = '<p class="text-sm text-zinc-500 dark:text-zinc-400 py-3 text-center">No matching upcoming coursework. You\'re all caught up! 🎉</p>';
        } else {
            upcoming.forEach(assign => {
                const course = courses.find(c => c.id === assign.course_id);
                if (!course) return;
                const formattedDate = formatDashboardDueDate(assign.due_date);
                const unitBadge = assign.unit_number ? `<span class="text-xs bg-indigo-500/10 text-indigo-500 px-1.5 py-0.5 rounded font-bold mr-1">${isWeeklyCourse(course) ? 'Wk' : 'Unit'} ${assign.unit_number}</span>` : '';
                const categoryLabel = getDashboardCourseworkTypeLabel(assign);
                const priority = assign.priority || 'medium';
                let priorityBadge = '';
                if (priority === 'high') {
                    priorityBadge = `<span class="text-[10px] bg-rose-500/10 text-rose-500 border border-rose-500/20 px-1.5 py-0.5 rounded font-bold">🔥 Urgent</span>`;
                } else if (priority === 'low') {
                    priorityBadge = `<span class="text-[10px] bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 px-1.5 py-0.5 rounded font-bold">🌱 Low</span>`;
                }

                upNextListEl.innerHTML += `
                    <div class="flex items-center justify-between p-3 bg-white dark:bg-brand-900 rounded-lg border border-zinc-200 dark:border-brand-700 hover:border-indigo-500/40 transition">
                        <div class="flex items-center gap-3 min-w-0">
                            ${renderAssignmentCompletionControl(assign)}
                            <div class="truncate">
                                <p class="text-sm font-bold text-zinc-800 dark:text-zinc-200 truncate">${escapeHtml(course.emoji)} ${unitBadge}${escapeHtml(assign.title)}</p>
                                <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">${escapeHtml(course.code)} • ${escapeHtml(categoryLabel)} • Target: ${escapeHtml(formattedDate)}</p>
                            </div>
                        </div>
                        <div class="shrink-0 ml-2">
                            ${priorityBadge}
                        </div>
                    </div>`;
            });
        }
    }

    const goalsListEl = document.getElementById('goalsList');
    if (goalsListEl) {
        goalsListEl.innerHTML = '';
        courses.forEach(course => {
            const cAssign = assignments.filter(a => a.course_id === course.id && (a.title.includes('↳') || /lesson|exam|final|midterm|test|review/i.test(a.title)));
            const complete = cAssign.filter(a => a.is_completed).length;
            let pct = course.is_completed ? 100 : (cAssign.length ? Math.round((complete/cAssign.length)*100) : 0);

            const runnerPos = Math.min(Math.max(pct, 0), 94);
            const isWinner = pct === 100;
            const courseColor = safeCourseColor(course.color);

            goalsListEl.innerHTML += `
                <div class="space-y-1.5">
                    <div class="flex justify-between text-sm items-center">
                        <span class="font-bold text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5">
                            <span>${escapeHtml(course.emoji || '📚')}</span> ${escapeHtml(course.code)}
                        </span>
                        <span class="font-extrabold text-xs flex items-center gap-1" style="color: ${courseColor}">
                            ${isWinner ? '<span class="animate-bounce">🏆</span>' : ''} ${pct}%
                        </span>
                    </div>
                    <div class="relative w-full bg-zinc-200 dark:bg-brand-700 rounded-full h-3.5 overflow-visible my-1 flex items-center">
                        <div class="h-3.5 rounded-full transition-all duration-700 shadow-sm" style="width: ${pct}%; background-color: ${courseColor}"></div>
                        <div onclick="celebrateRunner(this, ${pct})" class="absolute top-1/2 -translate-y-1/2 transition-all duration-700 cursor-pointer select-none text-sm hover:scale-135 drop-shadow-sm z-10" style="left: calc(${runnerPos}% - 7px);" title="${isWinner ? 'Goal completed! Winner! 🏆 (Click to celebrate)' : 'Keep pushing! 🏃‍♂️ (Click me!)'}">
                            ${isWinner ? '🥇' : '🏃‍♂️'}
                        </div>
                        <div class="absolute right-0.5 top-1/2 -translate-y-1/2 text-xs select-none pointer-events-none opacity-85">
                            🏁
                        </div>
                    </div>
                </div>`;
        });
    }

    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
    if (typeof window !== 'undefined' && typeof window.renderAcademicsDashboardWidget === 'function') {
        window.renderAcademicsDashboardWidget('dashboardGrid');
    }
    applyDashboardWidgetLayout();
}

export function celebrateRunner(el, pct) {
    fireConfetti();
    if (el) {
        el.style.transform = 'translateY(-50%) rotate(360deg) scale(1.4)';
        setTimeout(() => {
            el.style.transform = 'translateY(-50%)';
        }, 500);
    }
}

export async function submitCourseForm(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const emojiInput = document.getElementById('courseEmoji');
    const codeInput = document.getElementById('courseCode');
    const colorInput = document.getElementById('courseColor');
    const submitButton = form?.querySelector('button[type="submit"]');
    const message = document.getElementById('courseFormMessage');

    const emoji = emojiInput?.value.trim();
    const code = codeInput?.value.trim();
    const color = colorInput?.value;

    if (!emoji || !code || !color) return;

    const user = await getPlannerUser();
    if (!user) {
        if (message) message.textContent = 'Please sign in before adding a class.';
        return;
    }

    if (submitButton) submitButton.disabled = true;
    if (message) message.textContent = 'Adding class…';

    try {
        const { error } = await supabaseClient.from('courses').insert([{
            user_id: user.id,
            emoji,
            code,
            color
        }]);

        if (error) throw error;

        form.reset();
        if (colorInput) colorInput.value = '#4f46e5';
        if (message) message.textContent = 'Class added.';
        codeInput?.focus();
        await loadCoursesPage();
    } catch (error) {
        console.error('Error adding course:', error);
        if (message) message.textContent = `Could not add class: ${error.message || 'Please try again.'}`;
    } finally {
        if (submitButton) submitButton.disabled = false;
    }
}

export async function submitEditCourseForm(event) {
    if (event) event.preventDefault();

    const courseId = document.getElementById('editCourseId')?.value;
    const emoji = document.getElementById('editCourseEmoji')?.value.trim();
    const code = document.getElementById('editCourseCode')?.value.trim();
    const color = document.getElementById('editCourseColor')?.value;
    const profile = document.getElementById('editCoursePacingType')?.value || 'manual';
    const term = document.getElementById('editCourseTerm')?.value || null;
    const startDate = document.getElementById('editCourseStartDate')?.value || null;
    const endDate = document.getElementById('editCourseEndDate')?.value || null;
    const submitButton = event?.currentTarget?.querySelector('button[type="submit"]');
    const message = document.getElementById('courseSettingsMessage');
    const course = localCourses.find((item) => item.id === courseId);
    const showMessage = (text, tone = 'error') => {
        if (!message) return;
        message.textContent = text;
        const color = tone === 'success' ? 'text-green-500' : tone === 'warning' ? 'text-amber-600 dark:text-amber-400' : 'text-red-500';
        message.className = `text-xs text-center mt-2 ${color}`;
        message.classList.remove('hidden');
    };

    if (!courseId || !emoji || !code || !color || !course) {
        showMessage('Please complete the course settings first.');
        return;
    }
    if (startDate && endDate && startDate > endDate) {
        showMessage('The class end date must be on or after the start date.');
        return;
    }
    const effectiveWindow = getCourseDateBounds({ ...course, term, start_date: startDate, end_date: endDate });
    if (!effectiveWindow.isValid) {
        showMessage('The class and term date ranges do not overlap. Adjust one of the ranges to continue.');
        return;
    }

    let user;
    try {
        user = await getPlannerUser();
    } catch (error) {
        showMessage(`Could not verify your account: ${error.message || 'Please try again.'}`);
        return;
    }
    if (!user) {
        showMessage('Please sign in before updating this course.');
        return;
    }

    if (submitButton) submitButton.disabled = true;
    showMessage('Saving course settings…', 'success');

    const updates = {
        emoji,
        code,
        color,
        term,
        start_date: startDate,
        end_date: endDate,
        ...getCoursePacingUpdates(course, profile)
    };

    try {
        const { error } = await supabaseClient.from('courses').update(updates).eq('id', courseId);
        if (error) throw error;

        Object.assign(course, updates);
        const outsideWindowCount = await countAssignmentsOutsideCourseWindows([course]);
        openCourseModal(courseId);
        const refreshedMessage = document.getElementById('courseSettingsMessage');
        if (refreshedMessage) {
            refreshedMessage.textContent = outsideWindowCount
                ? `Course settings saved. ${outsideWindowCount} existing due date${outsideWindowCount === 1 ? ' falls' : 's fall'} outside this window; adjust them in Coursework.`
                : 'Course settings saved.';
            refreshedMessage.className = `text-xs text-center mt-2 ${outsideWindowCount ? 'text-amber-600 dark:text-amber-400' : 'text-green-500'}`;
            refreshedMessage.classList.remove('hidden');
        }
        loadCoursesPage();
        window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
        window.loadDashboardStats?.();
    } catch (error) {
        console.error('Error updating course settings:', error);
        showMessage(`Could not save settings: ${error.message || 'Please try again.'}`);
    } finally {
        if (submitButton) submitButton.disabled = false;
    }
}

export function initCourseForm() {
    const form = document.getElementById('courseForm');
    if (!form || form.dataset.bound === 'true') return;

    form.addEventListener('submit', submitCourseForm);
    form.dataset.bound = 'true';

    const editForm = document.getElementById('editCourseForm');
    if (editForm && editForm.dataset.bound !== 'true') {
        editForm.addEventListener('submit', submitEditCourseForm);
        editForm.dataset.bound = 'true';
    }
}

export async function loadCoursesPage() {
    const [{ data: courses }, { data: assignments }] = await Promise.all([
        supabaseClient.from('courses').select('*').order('created_at', { ascending: false }),
        supabaseClient.from('assignments').select('id, course_id, parent_assignment_id, progress_percent, title, due_date, is_completed, unit_number, task_type, estimated_minutes'),
    ]);
    localCourses = courses || [];
    courseProgressAssignments = assignments || [];
    const existingCourseIds = new Set(localCourses.map((course) => course.id));
    selectedCourseIds = new Set([...selectedCourseIds].filter((courseId) => existingCourseIds.has(courseId)));
    if (typeof window !== 'undefined') window.localCourses = localCourses;

    localCourses.forEach(c => {
        if (c.term && !customTerms.includes(c.term.trim())) {
            customTerms.push(c.term.trim());
        }
    });
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));

    renderTermFolders();
    renderAlphabeticals();
}

export function renderTermFolders() {
    if (typeof document === 'undefined') return;
    const foldersGrid = document.getElementById('termFoldersGrid');
    if (!foldersGrid) return;
    const archivedToggle = document.getElementById('showArchivedTermsToggle');
    if (archivedToggle) archivedToggle.checked = showArchivedTerms;

    const archivedTerms = getArchivedTermNames(customTerms);
    const query = courseSearchQuery.trim().toLocaleLowerCase();
    const visibleTerms = customTerms.filter((term) => showArchivedTerms || !archivedTerms.has(term) || Boolean(query));
    const hideCompleted = typeof localStorage !== 'undefined' && localStorage.getItem('duevinci_hide_completed_courses') === 'true';
    const visibleCourses = localCourses.filter((course) => !(hideCompleted && course.is_completed));
    const termsMap = {};
    visibleTerms.forEach(t => { if (!query || t.toLocaleLowerCase().includes(query)) termsMap[t] = []; });

    if (!hideUnassignedFolder) {
        if ((!query || 'unassigned'.includes(query)) && !termsMap['Unassigned']) termsMap['Unassigned'] = [];
    }

    visibleCourses.forEach(c => {
        const t = (c.term && c.term.trim() !== '') ? c.term.trim() : 'Unassigned';
        if (archivedTerms.has(t) && !showArchivedTerms && !query) return;
        if (t === 'Unassigned' && hideUnassignedFolder) return;
        const termMatches = !query || t.toLocaleLowerCase().includes(query);
        const courseMatches = !query || `${c.code || ''} ${c.name || ''} ${t}`.toLocaleLowerCase().includes(query);
        if (!termMatches && !courseMatches) return;
        if (!termsMap[t]) termsMap[t] = [];
        termsMap[t].push(c);
    });

    foldersGrid.innerHTML = '';
    const termNames = Object.keys(termsMap).sort();

    termNames.forEach(termName => {
        const termCourses = termsMap[termName];
        const termArg = inlineArg(termName);
        const termRange = getTermDateRange(termName);
        const rangeLabel = dateRangeLabel(termRange);
        const isArchived = archivedTerms.has(termName);
        foldersGrid.innerHTML += `
            <div role="button" tabindex="0" onclick="openTermModal('${termArg}')" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openTermModal('${termArg}'); }"
                 ondragover="allowDrop(event)" 
                 ondrop="handleDropToTerm(event, '${termArg}')"
                 class="cursor-pointer group bg-white dark:bg-brand-800 p-5 rounded-xl border-2 border-dashed border-zinc-300 dark:border-brand-600 hover:border-indigo-500 dark:hover:border-indigo-400 transition shadow-sm flex flex-col justify-between min-h-[130px]">
                <div class="flex items-center justify-between">
                    <div class="flex items-center gap-2.5">
                        <span class="text-2xl">📁</span>
                        <h4 class="font-bold text-zinc-800 dark:text-zinc-200 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition">${escapeHtml(termName)}</h4>
                    </div>
                    <span class="text-xs bg-zinc-100 dark:bg-brand-700 text-zinc-600 dark:text-zinc-300 px-2 py-0.5 rounded-full font-bold">${termCourses.length} class${termCourses.length === 1 ? '' : 'es'}</span>
                </div>
                ${isArchived ? '<span class="mt-2 inline-flex w-fit rounded-full bg-zinc-200 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-zinc-600 dark:bg-brand-700 dark:text-zinc-300">Archived</span>' : ''}
                ${rangeLabel ? `<p class="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">${escapeHtml(rangeLabel)}</p>` : ''}
                <div class="mt-3 flex flex-wrap gap-1.5">
                    ${termCourses.slice(0, 4).map(c => { const color = safeCourseColor(c.color); return `<span class="text-[11px] px-2 py-0.5 rounded font-medium" style="background-color: ${color}20; color: ${color}; border: 1px solid ${color}40;">${escapeHtml(c.code)}</span>`; }).join('')}
                    ${termCourses.length > 4 ? `<span class="text-[11px] text-zinc-400 px-1">+${termCourses.length - 4} more</span>` : ''}
                </div>
                <p class="text-[11px] text-zinc-400 mt-2 text-right">Click to open &bull; Assign classes from the list</p>
            </div>`;
    });
}

export function toggleArchivedTerms(visible) {
    showArchivedTerms = Boolean(visible);
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_show_archived_terms', String(showArchivedTerms));
    renderTermFolders();
    renderAlphabeticals();
}

export function filterCourses(query = '') {
    courseSearchQuery = String(query || '');
    renderTermFolders();
    renderAlphabeticals();
}

function getVisibleCourses() {
    const hideCompleted = typeof localStorage !== 'undefined' && localStorage.getItem('duevinci_hide_completed_courses') === 'true';
    const archivedTerms = getArchivedTermNames(customTerms);
    const query = courseSearchQuery.trim().toLocaleLowerCase();
    return localCourses.filter((course) => {
        if (hideCompleted && course.is_completed) return false;
        if (isCourseHiddenByArchive(course, archivedTerms) && !query) return false;
        if (!query) return true;
        const term = course.term?.trim() || 'Unassigned';
        return `${course.code || ''} ${course.name || ''} ${term}`.toLocaleLowerCase().includes(query);
    });
}

function renderCourseListTools(visibleCourses) {
    const toolsEl = document.getElementById('courseListTools');
    if (!toolsEl) return;
    const visibleIds = visibleCourses.map((course) => course.id);
    const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedCourseIds.has(id));
    const terms = [...customTerms].sort((a, b) => a.localeCompare(b));
    toolsEl.innerHTML = `
        <div class="flex flex-col gap-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900 sm:flex-row sm:items-center sm:justify-between">
            <div class="flex flex-wrap items-center gap-3">
                <label class="flex items-center gap-2 text-xs font-semibold text-zinc-600 dark:text-zinc-300"><input type="checkbox" aria-label="Select visible classes" onchange="selectVisibleCourses(this.checked)" ${allVisibleSelected ? 'checked' : ''} class="h-4 w-4 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500"> Select visible</label>
                <span aria-live="polite" class="text-xs text-zinc-500 dark:text-zinc-400">${selectedCourseIds.size} selected</span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <select id="bulkCourseTermSelect" aria-label="Move selected classes to a term" class="min-w-40 rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs text-zinc-700 dark:border-brand-600 dark:bg-brand-800 dark:text-zinc-200">
                    <option value="">Move selected to…</option>
                    <option value="__unassigned">Unassigned</option>
                    ${terms.map((term) => `<option value="${escapeHtml(term)}">${escapeHtml(term)}${getArchivedTermNames(customTerms).has(term) ? ' (Archived)' : ''}</option>`).join('')}
                </select>
                <button type="button" onclick="moveSelectedCoursesToTerm()" ${selectedCourseIds.size ? '' : 'disabled'} class="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40">Move classes</button>
                <button type="button" onclick="clearSelectedCourses()" ${selectedCourseIds.size ? '' : 'disabled'} class="rounded-lg border border-zinc-300 px-3 py-2 text-xs font-bold text-zinc-600 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40 dark:border-brand-600 dark:text-zinc-300 dark:hover:bg-brand-800">Clear</button>
            </div>
        </div>`;
}

function refreshCourseSelectionUi() {
    renderCourseListTools(getVisibleCourses());
    document.querySelectorAll('#alphabeticalCourseList [data-course-selection]').forEach((checkbox) => {
        checkbox.checked = selectedCourseIds.has(checkbox.dataset.courseSelection);
    });
}

export function selectVisibleCourses(selected) {
    getVisibleCourses().forEach((course) => {
        if (selected) selectedCourseIds.add(course.id);
        else selectedCourseIds.delete(course.id);
    });
    refreshCourseSelectionUi();
}

export function toggleCourseSelection(courseId, selected) {
    if (selected) selectedCourseIds.add(courseId);
    else selectedCourseIds.delete(courseId);
    refreshCourseSelectionUi();
}

export function clearSelectedCourses() {
    selectedCourseIds.clear();
    refreshCourseSelectionUi();
}

export async function moveSelectedCoursesToTerm() {
    const target = document.getElementById('bulkCourseTermSelect')?.value || '';
    if (!target || selectedCourseIds.size === 0) return;
    const selected = localCourses.filter((course) => selectedCourseIds.has(course.id));
    const newTerm = target === '__unassigned' ? null : target;
    const invalidCourses = selected.filter((course) => !getCourseDateBounds({ ...course, term: newTerm }).isValid);
    if (invalidCourses.length) {
        alert(`These classes do not overlap the selected term dates: ${invalidCourses.map((course) => course.code).join(', ')}. Adjust their dates before moving them.`);
        return;
    }
    if (newTerm && !customTerms.includes(newTerm)) {
        customTerms.push(newTerm);
        localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
    }
    const { error } = await supabaseClient.from('courses').update({ term: newTerm }).in('id', selected.map((course) => course.id));
    if (error) {
        alert(`Could not move the selected classes: ${error.message || 'Please try again.'}`);
        return;
    }
    selected.forEach((course) => { course.term = newTerm; });
    selectedCourseIds.clear();
    renderTermFolders();
    renderAlphabeticals();
    window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

export function renderAlphabeticals() {
    if (typeof document === 'undefined') return;
    const listEl = document.getElementById('alphabeticalCourseList');
    if (!listEl) return;

    listEl.innerHTML = '';
    if (localCourses.length === 0) {
        listEl.innerHTML = '<div class="p-4 text-sm text-zinc-500 text-center">No classes added yet.</div>';
        return;
    }

    const sortedCourses = getVisibleCourses().sort((a, b) => a.code.localeCompare(b.code));
    renderCourseListTools(sortedCourses);
    if (sortedCourses.length === 0) {
        listEl.innerHTML = `<div class="p-4 text-sm text-zinc-500 text-center">${courseSearchQuery.trim() ? 'No classes or terms match your search.' : 'No current classes to show. Use “Show archived” above to reveal past terms, or turn off “Hide completed classes” in Settings.'}</div>`;
        return;
    }

    sortedCourses.forEach(course => {
        const emoji = course.emoji || '📚';
        const termBadge = course.term ? `<span class="text-xs bg-indigo-500/10 text-indigo-500 px-2 py-0.5 rounded font-bold">${escapeHtml(course.term)}</span>` : `<span class="text-xs bg-zinc-200 dark:bg-brand-700 text-zinc-500 px-2 py-0.5 rounded">Unassigned</span>`;
        const courseArg = inlineArg(course.id);
        const courseColor = safeCourseColor(course.color);
        const opacity = course.is_completed ? 'opacity-50' : '';
        const checkIcon = course.is_completed ? `<span class="text-indigo-500 text-xs font-bold bg-indigo-100 dark:bg-indigo-900/30 px-2 py-1 rounded">✔ Completed</span>` : '';
        const termOptions = renderTermOptions(course);

        const windowLabel = courseWindowLabel(course);
        const pacingBadge = isWeeklyCourse(course) ? '<span class="text-[10px] bg-emerald-500/10 text-emerald-600 px-2 py-0.5 rounded font-bold">Weekly pacing</span>' : '';
        const windowBadge = windowLabel ? `<span class="text-[10px] text-zinc-500 dark:text-zinc-400">${escapeHtml(windowLabel)}</span>` : '';
        const allCourseAssignments = courseProgressAssignments.filter((assignment) => assignment.course_id === course.id);
        const progressTasks = isWeeklyCourse(course)
            ? (() => {
                const currentWeekIds = new Set(getCurrentStudyWeekAssignments([course], allCourseAssignments, new Date(), { includeCompleted: true }).map((assignment) => assignment.id));
                return allCourseAssignments.filter((assignment) => currentWeekIds.has(assignment.id) && isCourseProgressItem(assignment));
            })()
            : allCourseAssignments.filter(isCourseProgressItem);
        const completedTasks = course.is_completed ? progressTasks.length : progressTasks.filter((assignment) => assignment.is_completed).length;
        const progressPercent = course.is_completed ? 100 : (progressTasks.length
            ? Math.round(progressTasks.reduce((sum, assignment) => sum + getAssignmentProgress(assignment), 0) / progressTasks.length)
            : 0);
        const progressLabel = isWeeklyCourse(course) ? 'Week in progress' : 'Coursework';
        const progressHtml = progressTasks.length ? `<div role="progressbar" aria-label="${escapeHtml(course.code)} ${progressLabel.toLowerCase()} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progressPercent}" class="mt-2 min-w-32 flex-1">
            <div class="mb-1 flex justify-between gap-2 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400"><span>${progressLabel}</span><span>${completedTasks}/${progressTasks.length} complete · ${progressPercent}% progress</span></div>
            <div class="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-brand-700"><div class="h-full rounded-full transition-all" style="width:${progressPercent}%;background-color:${courseColor}"></div></div>
        </div>` : '';
        listEl.innerHTML += `
            <div role="group" class="p-4 hover:bg-zinc-50 dark:hover:bg-brand-700/50 transition flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${opacity}">
                <div class="flex items-center gap-3 min-w-0 flex-1">
                    <input type="checkbox" data-course-selection="${escapeHtml(course.id)}" aria-label="Select ${escapeHtml(course.code)}" ${selectedCourseIds.has(course.id) ? 'checked' : ''} onchange="toggleCourseSelection('${courseArg}', this.checked)" onclick="event.stopPropagation()" class="h-4 w-4 shrink-0 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500">
                    <div role="button" tabindex="0" onclick="openCourseModal('${courseArg}')" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openCourseModal('${courseArg}'); }" class="cursor-pointer flex items-center gap-4 min-w-0 flex-1">
                    <div class="w-10 h-10 rounded-lg flex items-center justify-center text-xl shrink-0" style="background-color: ${courseColor}20; color: ${courseColor}; border: 1px solid ${courseColor}40;">${escapeHtml(emoji)}</div>
                    <div>
                        <div class="flex items-center gap-2">
                            <h4 class="font-bold text-zinc-800 dark:text-zinc-200">${escapeHtml(course.code)}</h4>
                            ${termBadge}
                        </div>
                        <div class="flex flex-wrap items-center gap-2 mt-0.5">${pacingBadge}${windowBadge}</div>
                        <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">Choose a term here &bull; Click to open coursework</p>
                        ${progressHtml}
                    </div>
                </div>
                </div>
                <div class="flex flex-row flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
                    ${checkIcon}
                    <label class="flex items-center gap-1.5 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400" onclick="event.stopPropagation()">Term
                        <select aria-label="Move ${escapeHtml(course.code)} to term" onchange="updateCourseTerm('${courseArg}', this.value, event)" onclick="event.stopPropagation()" onkeydown="event.stopPropagation()" class="max-w-36 rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-xs text-zinc-700 dark:border-brand-600 dark:bg-brand-900 dark:text-zinc-200">
                            ${termOptions}
                        </select>
                    </label>
                </div>
            </div>`;
    });
}

export function handleDragStart(e, courseId) {
    e.dataTransfer.setData('text/plain', courseId);
}

export function allowDrop(e) {
    e.preventDefault();
}

export async function handleDropToTerm(e, termName) {
    e.preventDefault();
    const courseId = e.dataTransfer.getData('text/plain');
    if (!courseId) return;

    const newTerm = termName === 'Unassigned' ? null : termName;
    const course = localCourses.find(c => c.id === courseId);
    if (course && !getCourseDateBounds({ ...course, term: newTerm }).isValid) {
        alert('This class date range does not overlap the selected term. Adjust its dates first.');
        return;
    }
    if (newTerm && !customTerms.includes(newTerm)) {
        customTerms.push(newTerm);
        localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
    }

    if (termName === 'Unassigned') {
        hideUnassignedFolder = false;
        localStorage.removeItem('hideUnassigned');
    }

    const { error } = await supabaseClient.from('courses').update({ term: newTerm }).eq('id', courseId);
    if (error) {
        alert(`Could not move this class: ${error.message || 'Please try again.'}`);
        return;
    }
    if (course) course.term = newTerm;

    renderTermFolders();
    renderAlphabeticals();
}

export async function updateCourseTerm(courseId, termName, event) {
    event?.stopPropagation?.();
    const course = localCourses.find((item) => item.id === courseId);
    if (!course) return;
    const newTerm = termName || null;
    if (!getCourseDateBounds({ ...course, term: newTerm }).isValid) {
        alert('This class date range does not overlap the selected term. Adjust its dates first.');
        renderAlphabeticals();
        return;
    }
    if (newTerm && !customTerms.includes(newTerm)) {
        customTerms.push(newTerm);
        localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
    }
    const { error } = await supabaseClient.from('courses').update({ term: newTerm }).eq('id', courseId);
    if (error) {
        alert(`Could not move this class: ${error.message || 'Please try again.'}`);
        renderAlphabeticals();
        return;
    }
    course.term = newTerm;
    renderTermFolders();
    renderAlphabeticals();
    window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

export function updateQuickAddDateBounds(courseId) {
    const course = localCourses.find((item) => item.id === courseId);
    applyCourseDateBoundsToInput(document.getElementById('quickAddDueDate'), course);
}

export function createNewTermFolder() {
    const input = document.getElementById('newTermInput');
    const termVal = input ? input.value.trim() : '';
    if (!termVal) return;

    if (customTerms.includes(termVal)) {
        alert('That term already exists. Open its folder to edit the date range.');
        return;
    }

    const startDate = document.getElementById('newTermStartDate')?.value || '';
    const endDate = document.getElementById('newTermEndDate')?.value || '';
    if (startDate && endDate && startDate > endDate) {
        const endInput = document.getElementById('newTermEndDate');
        if (endInput) {
            endInput.setCustomValidity('The term end date must be on or after the start date.');
            endInput.reportValidity();
            endInput.setCustomValidity('');
        }
        return;
    }

    customTerms.push(termVal);
    localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
    saveTermDateRange(termVal, startDate, endDate);
    input.value = '';
    const startInput = document.getElementById('newTermStartDate');
    const endInput = document.getElementById('newTermEndDate');
    if (startInput) startInput.value = '';
    if (endInput) endInput.value = '';
    renderTermFolders();
    renderAlphabeticals();
}

export function showTermRolloverForm() {
    if (!activeTermModalName || activeTermModalName === 'Unassigned') return;
    const panel = document.getElementById('termRolloverPanel');
    const nameInput = document.getElementById('rolloverTermNameInput');
    if (!panel || !nameInput) return;
    nameInput.value = suggestNextTermName(activeTermModalName, customTerms);
    panel.classList.remove('hidden');
    document.getElementById('rolloverTermMessage')?.classList.add('hidden');
    nameInput.focus();
}

export async function rolloverTermToNextTerm() {
    const targetName = document.getElementById('rolloverTermNameInput')?.value.trim() || '';
    const startDate = document.getElementById('rolloverTermStartDate')?.value || '';
    const endDate = document.getElementById('rolloverTermEndDate')?.value || '';
    const button = document.getElementById('rolloverTermSubmit');
    const message = document.getElementById('rolloverTermMessage');
    const showMessage = (text, tone = 'error') => {
        if (!message) return;
        message.textContent = text;
        message.className = `mt-2 text-xs ${tone === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`;
        message.classList.remove('hidden');
    };
    if (!activeTermModalName || activeTermModalName === 'Unassigned') {
        showMessage('Open a named term before rolling it over.');
        return;
    }
    if (!targetName || targetName.length > 80) {
        showMessage('Enter a term name with 80 characters or fewer.');
        return;
    }
    if (customTerms.some((term) => term.trim().toLocaleLowerCase() === targetName.toLocaleLowerCase())) {
        showMessage('That term already exists. Choose a different name.');
        return;
    }
    if (startDate && endDate && startDate > endDate) {
        showMessage('The term end date must be on or after the start date.');
        return;
    }
    const user = await getPlannerUser();
    if (!user) {
        showMessage('Please sign in before rolling over a term.');
        return;
    }
    const sourceCourses = localCourses.filter((course) => String(course.term || '').trim() === activeTermModalName);
    let payload;
    try {
        payload = buildTermRolloverCoursePayload(sourceCourses, user.id, targetName);
    } catch (error) {
        showMessage(error.message || 'Could not prepare this term rollover.');
        return;
    }
    if (button) button.disabled = true;
    showMessage(payload.length ? 'Copying classes…' : 'Creating the new term…', 'success');
    let createdCourses = [];
    try {
        if (payload.length) {
            const { data, error } = await supabaseClient.from('courses').upsert(payload, {
                onConflict: 'user_id,term,rollover_source_course_id',
                ignoreDuplicates: true,
            }).select('*');
            if (error) throw error;
            createdCourses = data || [];
        }
    } catch (error) {
        showMessage(error.message || 'Could not create the new term. The previous term remains unchanged.');
        if (button) button.disabled = false;
        return;
    }

    try {
        customTerms.push(targetName);
        localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
        saveTermDateRange(targetName, startDate, endDate);
        await syncPreferencesNow();
    } catch (error) {
        console.warn('The new term was created, but its preferences could not be saved:', error?.message || error);
    }
    try {
        await loadCoursesPage();
    } catch (error) {
        localCourses = [...localCourses, ...createdCourses.filter((course) => !localCourses.some((item) => String(item.id) === String(course.id)))];
        console.warn('The new term was created, but the classes list could not refresh:', error?.message || error);
    }
    if (button) button.disabled = false;
    openTermModal(targetName);
    const termMessage = document.getElementById('termDatesMessage');
    if (termMessage) {
        const alreadyCopied = Math.max(0, payload.length - createdCourses.length);
        const existingCopyText = alreadyCopied ? `; ${alreadyCopied} existing ${alreadyCopied === 1 ? 'copy' : 'copies'} kept` : '';
        termMessage.textContent = `New term ready. ${createdCourses.length} class${createdCourses.length === 1 ? '' : 'es'} copied${existingCopyText}.`;
        termMessage.className = 'mt-2 text-[11px] text-emerald-600 dark:text-emerald-400';
        termMessage.classList.remove('hidden');
    }
}

export function ensureTermModalExists() {
    let modal = document.getElementById('termModal');
    if (!modal && typeof document !== 'undefined') {
        const div = document.createElement('div');
        div.id = 'termModal';
        div.className = 'fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/60 backdrop-blur-sm hidden';
        div.setAttribute('aria-hidden', 'true');
        div.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="termModalTitle" class="bg-white dark:bg-brand-800 rounded-2xl border border-zinc-200 dark:border-brand-700 w-full max-w-lg p-6 shadow-xl max-h-[85vh] flex flex-col">
                <div class="flex items-center justify-between pb-4 border-b border-zinc-200 dark:border-brand-700">
                    <div class="flex items-center gap-2">
                        <span class="text-2xl">📁</span>
                        <h3 id="termModalTitle" class="text-lg font-bold text-zinc-800 dark:text-zinc-200"></h3>
                    </div>
                    <button type="button" aria-label="Close term folder" onclick="closeTermModal()" class="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 text-xl font-bold">✕</button>
                </div>
                <div id="termDateEditor" class="mt-4 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900">
                    <h4 class="text-xs font-bold text-zinc-700 dark:text-zinc-200">Term date range</h4>
                    <div class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                        <label class="text-[11px] font-semibold text-zinc-500">Starts<input type="date" id="termStartDateInput" class="mt-1 w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-800 dark:text-white"></label>
                        <label class="text-[11px] font-semibold text-zinc-500">Ends<input type="date" id="termEndDateInput" class="mt-1 w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-800 dark:text-white"></label>
                        <button type="button" onclick="saveCurrentTermDateRange()" class="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">Save dates</button>
                    </div>
                    <p id="termDatesMessage" role="status" aria-live="polite" class="mt-2 hidden text-[11px]"></p>
                </div>
                <div id="termRolloverPanel" class="hidden mt-4 rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900/60 dark:bg-indigo-950/20">
                    <h4 class="text-xs font-bold text-zinc-900 dark:text-white">Start a new term from these classes</h4>
                    <p class="mt-1 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">Copies class names, colors, and pacing settings into a new term. The old term, assignments, grades, and notes stay unchanged; new classes start with no coursework.</p>
                    <div class="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3 sm:items-end">
                        <label class="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300 sm:col-span-1">New term<input id="rolloverTermNameInput" maxlength="80" class="mt-1 w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-800 dark:text-white"></label>
                        <label class="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Starts<input type="date" id="rolloverTermStartDate" class="mt-1 w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-800 dark:text-white"></label>
                        <label class="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Ends<input type="date" id="rolloverTermEndDate" class="mt-1 w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-800 dark:text-white"></label>
                    </div>
                    <p id="rolloverTermMessage" role="status" aria-live="polite" class="hidden mt-2 text-xs"></p>
                    <div class="mt-3 flex justify-end gap-2"><button type="button" onclick="document.getElementById('termRolloverPanel').classList.add('hidden')" class="rounded-lg bg-white px-3 py-2 text-xs font-bold text-zinc-700 dark:bg-brand-700 dark:text-white">Cancel</button><button type="button" id="rolloverTermSubmit" onclick="rolloverTermToNextTerm()" class="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">Create new term</button></div>
                </div>
                <div id="termModalCourseList" class="py-4 space-y-3 overflow-y-auto flex-1"></div>
                <div class="pt-4 border-t border-zinc-200 dark:border-brand-700 flex justify-between items-center">
                    <div class="flex flex-wrap items-center gap-3">
                        <button type="button" id="termRolloverButton" onclick="showTermRolloverForm()" class="hidden text-xs font-bold text-indigo-600 hover:text-indigo-800 dark:text-indigo-400">Start a new term</button>
                        <button type="button" id="restoreTermButton" onclick="restoreCurrentTermFolder()" class="hidden text-xs text-indigo-600 hover:text-indigo-800 dark:text-indigo-400 font-bold transition">Restore term</button>
                        <button type="button" onclick="deleteCurrentTermFolder()" class="text-xs text-red-500 hover:text-red-700 font-bold transition">Delete Term Folder</button>
                    </div>
                    <button type="button" onclick="closeTermModal()" class="px-4 py-2 bg-zinc-200 dark:bg-brand-700 hover:bg-zinc-300 dark:hover:bg-brand-600 text-zinc-700 dark:text-zinc-200 font-bold rounded-lg text-sm transition">Close</button>
                </div>
            </div>`;
        document.body.appendChild(div);
        div.addEventListener('click', (event) => {
            if (event.target === div) closeTermModal();
        });
        div.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeTermModal();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...div.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
                .filter((element) => !element.disabled && element.offsetParent !== null);
            if (!focusable.length) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
    }
}

export function openTermModal(termName) {
    ensureTermModalExists();
    if (document.getElementById('termModal')?.classList.contains('hidden')) lastTermModalTrigger = document.activeElement;
    activeTermModalName = termName;
    const titleEl = document.getElementById('termModalTitle');
    if (titleEl) titleEl.innerText = `Classes in ${termName}`;
    const range = getTermDateRange(termName);
    const dateEditor = document.getElementById('termDateEditor');
    if (dateEditor) dateEditor.classList.toggle('hidden', termName === 'Unassigned');
    document.getElementById('termRolloverPanel')?.classList.add('hidden');
    document.getElementById('termRolloverButton')?.classList.toggle('hidden', termName === 'Unassigned');
    const rolloverStart = document.getElementById('rolloverTermStartDate');
    const rolloverEnd = document.getElementById('rolloverTermEndDate');
    if (rolloverStart) rolloverStart.value = '';
    if (rolloverEnd) rolloverEnd.value = '';
    const restoreButton = document.getElementById('restoreTermButton');
    if (restoreButton) restoreButton.classList.toggle('hidden', !getArchivedTermNames(customTerms).has(termName));
    const termStartInput = document.getElementById('termStartDateInput');
    const termEndInput = document.getElementById('termEndDateInput');
    if (termStartInput) termStartInput.value = range.start_date;
    if (termEndInput) termEndInput.value = range.end_date;
    document.getElementById('termDatesMessage')?.classList.add('hidden');

    const listEl = document.getElementById('termModalCourseList');
    if (!listEl) return;

    const hideCompleted = typeof localStorage !== 'undefined' && localStorage.getItem('duevinci_hide_completed_courses') === 'true';
    const termCourses = localCourses.filter(c => {
        const t = c.term ? c.term.trim() : 'Unassigned';
        return t === termName && !(hideCompleted && c.is_completed);
    });

    listEl.innerHTML = '';
    if (termCourses.length === 0) {
        const completedHidden = hideCompleted && localCourses.some((course) => {
            const courseTerm = course.term ? course.term.trim() : 'Unassigned';
            return courseTerm === termName && course.is_completed;
        });
        listEl.innerHTML = completedHidden
            ? '<p class="text-sm text-zinc-500 text-center py-6">Only completed classes are in this term. Turn off “Hide completed classes” in Settings to show them.</p>'
            : '<p class="text-sm text-zinc-500 text-center py-6">No classes in this term yet. Choose this term from a class row to assign one.</p>';
    } else {
        termCourses.forEach(course => {
            const emoji = course.emoji || '📚';
            const courseArg = inlineArg(course.id);
            const courseColor = safeCourseColor(course.color);
            listEl.innerHTML += `
                <button type="button" onclick="closeTermModal(); openCourseModal('${courseArg}')" class="w-full cursor-pointer p-3 text-left bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 hover:border-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 transition flex items-center justify-between">
                    <div class="flex items-center gap-3">
                        <div class="w-9 h-9 rounded-lg flex items-center justify-center text-lg shrink-0" style="background-color: ${courseColor}20; color: ${courseColor}; border: 1px solid ${courseColor}40;">${escapeHtml(emoji)}</div>
                        <div>
                            <h4 class="font-bold text-sm text-zinc-800 dark:text-zinc-200">${escapeHtml(course.code)}</h4>
                            <p class="text-xs text-zinc-500">Click to view coursework &rarr;</p>
                        </div>
                    </div>
                </button>`;
        });
    }

    const modal = document.getElementById('termModal');
    modal?.classList.remove('hidden');
    modal?.setAttribute('aria-hidden', 'false');
    modal?.querySelector('button')?.focus();
}

export async function saveCurrentTermDateRange() {
    if (!activeTermModalName || activeTermModalName === 'Unassigned') return;
    const startDate = document.getElementById('termStartDateInput')?.value || '';
    const endDate = document.getElementById('termEndDateInput')?.value || '';
    const message = document.getElementById('termDatesMessage');
    if (startDate && endDate && startDate > endDate) {
        if (message) {
            message.textContent = 'The end date must be on or after the start date.';
            message.className = 'mt-2 text-[11px] text-red-500';
            message.classList.remove('hidden');
        }
        return;
    }
    saveTermDateRange(activeTermModalName, startDate, endDate);
    const termCourses = localCourses.filter((course) => course.term?.trim() === activeTermModalName);
    const conflictingCourses = termCourses.filter((course) => !getCourseDateBounds(course).isValid);
    const outsideWindowCount = await countAssignmentsOutsideCourseWindows(termCourses);
    const activeStateMessage = endDate
        ? 'This term will be archived after its end date.'
        : 'This term has no end date and will stay current.';
    if (message) {
        message.textContent = conflictingCourses.length
            ? `Dates saved, but ${conflictingCourses.length} class date range${conflictingCourses.length === 1 ? ' does' : 's do'} not overlap this term. Those classes need adjusted dates before scheduling.`
            : outsideWindowCount
                ? `Term dates saved. ${outsideWindowCount} existing due date${outsideWindowCount === 1 ? ' falls' : 's fall'} outside the new window; adjust them in Coursework. ${activeStateMessage}`
                : `Term dates saved. ${activeStateMessage}`;
        message.className = `mt-2 text-[11px] ${conflictingCourses.length || outsideWindowCount ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`;
        message.classList.remove('hidden');
    }
    renderTermFolders();
    renderAlphabeticals();
    window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
    window.loadDashboardStats?.();
}

export function restoreCurrentTermFolder() {
    if (!activeTermModalName || activeTermModalName === 'Unassigned') return;
    const range = getTermDateRange(activeTermModalName);
    saveTermDateRange(activeTermModalName, range.start_date, '');
    const endInput = document.getElementById('termEndDateInput');
    if (endInput) endInput.value = '';
    const restoreButton = document.getElementById('restoreTermButton');
    restoreButton?.classList.add('hidden');
    const message = document.getElementById('termDatesMessage');
    if (message) {
        message.textContent = 'Term restored. Its end date is open; set a new end date whenever you are ready.';
        message.className = 'mt-2 text-[11px] text-emerald-600 dark:text-emerald-400';
        message.classList.remove('hidden');
    }
    renderTermFolders();
    renderAlphabeticals();
    window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

export function closeTermModal() {
    const modal = document.getElementById('termModal');
    if (modal) {
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
    }
    if (lastTermModalTrigger?.focus) lastTermModalTrigger.focus();
    lastTermModalTrigger = null;
}

export async function deleteCurrentTermFolder() {
    if (activeTermModalName === 'Unassigned') {
        if (confirm('Delete Unassigned folder and all unassigned classes inside it?')) {
            const termCourses = localCourses.filter(c => !c.term || c.term.trim() === '' || c.term.trim() === 'Unassigned');
            for (let c of termCourses) {
                await deleteDeckMastery(c.id);
                await supabaseClient.from('courses').delete().eq('id', c.id);
            }
            localCourses = localCourses.filter(c => c.term && c.term.trim() !== '' && c.term.trim() !== 'Unassigned');
            hideUnassignedFolder = true;
            localStorage.setItem('hideUnassigned', 'true');
            closeTermModal();
            renderTermFolders();
            renderAlphabeticals();
        }
        return;
    }

    if (confirm(`Delete term folder "${activeTermModalName}"? Classes inside will be moved to Unassigned.`)) {
        hideUnassignedFolder = false;
        localStorage.removeItem('hideUnassigned');

        const termCourses = localCourses.filter(c => c.term && c.term.trim() === activeTermModalName);
        for (let c of termCourses) {
            await supabaseClient.from('courses').update({ term: null }).eq('id', c.id);
            c.term = null;
        }

        customTerms = customTerms.filter(t => t !== activeTermModalName);
        localStorage.setItem('duevinci_terms', JSON.stringify(customTerms));
        saveTermDateRange(activeTermModalName, '', '');

        closeTermModal();
        renderTermFolders();
        renderAlphabeticals();
    }
}

export function openCourseModal(courseId) {
    const course = localCourses.find(c => c.id === courseId);
    if (!course) return;

    const completionBadge = course.is_completed ? `<span class="ml-2 text-xs bg-green-500/10 text-green-500 border border-green-500/30 px-2 py-0.5 rounded-full font-bold">Completed</span>` : '';
    document.getElementById('modalCourseTitle').innerHTML = `<span>${escapeHtml(course.emoji || '📚')}</span> ${escapeHtml(course.code)} ${completionBadge}`;

    document.getElementById('editCourseId').value = course.id;
    const assignmentForm = document.getElementById('addAssignmentForm');
    if (assignmentForm && assignmentForm.dataset.courseId !== String(course.id)) {
        assignmentForm.dataset.courseId = String(course.id);
        const recurrenceInput = document.getElementById('assignRecurrence');
        const repeatUntilInput = document.getElementById('assignRepeatUntil');
        if (recurrenceInput) recurrenceInput.value = 'none';
        if (repeatUntilInput) repeatUntilInput.value = '';
    }
    document.getElementById('editCourseEmoji').value = course.emoji || '📚';
    document.getElementById('editCourseCode').value = course.code;
    document.getElementById('editCourseColor').value = course.color;
    const pacingInput = document.getElementById('editCoursePacingType');
    if (pacingInput) pacingInput.value = getCoursePacingProfile(course);
    const termInput = document.getElementById('editCourseTerm');
    if (termInput) {
        const termNames = [...new Set([...customTerms, ...(course.term ? [course.term.trim()] : [])])];
        termInput.innerHTML = renderTermOptions({ ...course, term: termNames.includes(course.term?.trim()) ? course.term : '' });
        termInput.value = course.term?.trim() || '';
    }
    const startDateInput = document.getElementById('editCourseStartDate');
    const endDateInput = document.getElementById('editCourseEndDate');
    if (startDateInput) startDateInput.value = String(course.start_date || '').slice(0, 10);
    if (endDateInput) endDateInput.value = String(course.end_date || '').slice(0, 10);
    applyCourseDateBoundsToInput(document.getElementById('assignDate'), course);
    updateAssignmentRecurrenceControls();

    const descInput = document.getElementById('editCourseDescription');
    if (descInput) descInput.value = course.description || '';
    const objInput = document.getElementById('editCourseObjectives');
    if (objInput) objInput.value = course.objectives || '';

    const metaBox = document.getElementById('courseMetadataBox');
    if (metaBox) {
        let metaHtml = '';
        if (isWeeklyCourse(course) || course.start_date || course.end_date) {
            const pacingLabel = isWeeklyCourse(course) ? 'Weekly pacing' : 'Course window';
            const sourceLabel = course.pacing_source === 'wgu_term_page' ? 'Matched from the WGU term page' : course.pacing_source === 'wgu_pacing_guide' ? 'Imported from a WGU pacing guide' : course.pacing_source === 'maestro_page' ? 'Imported from a Maestro weekly course' : 'Source dates';
            metaHtml += `<div class="mb-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-900/50 dark:bg-emerald-950/20"><div class="flex items-center justify-between gap-2"><strong class="text-xs text-emerald-700 dark:text-emerald-300">${pacingLabel}</strong><span class="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">${escapeHtml(sourceLabel)}</span></div><p class="mt-1 text-xs text-emerald-800 dark:text-emerald-200">${escapeHtml(courseWindowLabel(course) || 'No course window captured')}</p><p class="mt-1 text-[11px] text-emerald-700/80 dark:text-emerald-300/80">Each Week number is used as the workload group for this course.</p></div>`;
        }
        if (course.description) metaHtml += `<p class="text-xs text-zinc-600 dark:text-zinc-400 mb-1.5"><strong>Description:</strong> ${escapeHtml(course.description)}</p>`;
        if (course.objectives) metaHtml += `<p class="text-xs text-zinc-600 dark:text-zinc-400"><strong>${isWeeklyCourse(course) ? 'Competencies' : 'Objectives'}:</strong> ${escapeHtml(course.objectives)}</p>`;
        metaBox.innerHTML = metaHtml ? `<div class="mt-3 bg-zinc-100 dark:bg-brand-900 p-3 rounded-lg border border-zinc-200 dark:border-brand-700">${metaHtml}</div>` : '<div class="mt-3 bg-zinc-100 dark:bg-brand-900 p-3 rounded-lg border border-zinc-200 dark:border-brand-700 text-xs text-zinc-500">No course description or objectives provided yet. Upload a syllabus or edit below.</div>';
    }

    const assignmentHeading = document.getElementById('coursework-heading');
    if (assignmentHeading) assignmentHeading.textContent = isWeeklyCourse(course) ? 'Weekly pacing & coursework' : 'Weekly Units & Lessons';
    const unitInput = document.getElementById('assignUnit');
    if (unitInput) {
        unitInput.placeholder = isWeeklyCourse(course) ? 'Week #' : 'Unit #';
        unitInput.title = isWeeklyCourse(course) ? 'Week Number' : 'Unit Number';
    }
    const addButtonLabel = document.querySelector('#addAssignmentForm button span');
    if (addButtonLabel) addButtonLabel.textContent = isWeeklyCourse(course) ? '+ Add Week / Coursework' : '+ Add Lesson / Coursework';

    const btn = document.getElementById('markCourseCompleteBtn');
    if (btn) {
        btn.onclick = () => toggleCourseComplete(course.id, course.is_completed);
        if (course.is_completed) {
            btn.innerText = "↺ Mark as Incomplete";
            btn.className = "text-xs bg-amber-500/10 text-amber-500 border border-amber-500/30 hover:bg-amber-500/20 px-3 py-1.5 rounded font-bold transition";
        } else {
            btn.innerText = "✔ Mark Course Complete";
            btn.className = "text-xs bg-green-500/10 text-green-500 border border-green-500/30 hover:bg-green-500/20 px-3 py-1.5 rounded font-bold transition";
        }
    }

    document.getElementById('pdfStatusMsg')?.classList.add('hidden');
    const settingsMessage = document.getElementById('courseSettingsMessage');
    if (settingsMessage) {
        settingsMessage.textContent = '';
        settingsMessage.classList.add('hidden');
    }
    const syllabusFileInput = document.getElementById('syllabusFile');
    if (syllabusFileInput) syllabusFileInput.value = '';

    switchCourseTab('overview');
    renderStaticCoursePanels(course);

    const modal = document.getElementById('courseModal');
    if (modal) {
        if (modal.classList.contains('hidden')) lastCourseModalTrigger = document.activeElement;
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
        if (modal.dataset.a11yBound !== 'true') {
            modal.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    closeCourseModal();
                    return;
                }
                if (event.key !== 'Tab') return;
                const focusable = [...modal.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
                    .filter((element) => !element.disabled && element.offsetParent !== null);
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            });
            modal.dataset.a11yBound = 'true';
        }
        const focusCloseButton = () => modal.querySelector('button[aria-label="Close Course Settings"]')?.focus();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusCloseButton);
        else focusCloseButton();
    }
    currentAssignmentPage = 1;
    loadAssignments(course.id, currentAssignmentPage);
}

export function closeCourseModal() {
    const m = document.getElementById('courseModal');
    if (m) {
        m.classList.add('hidden');
        m.setAttribute('aria-hidden', 'true');
    }
    if (lastCourseModalTrigger && typeof lastCourseModalTrigger.focus === 'function') lastCourseModalTrigger.focus();
    lastCourseModalTrigger = null;
}

export function switchCourseTab(tabName) {
    ['overview', 'resources', 'scratchpad', 'studyquiz'].forEach(t => {
        const panel = document.getElementById(`panel-${t}`);
        const btn = document.getElementById(`tabBtn-${t}`);
        if (panel) {
            panel.classList.toggle('hidden', t !== tabName);
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', `tabBtn-${t}`);
        }
        if (btn) {
            btn.setAttribute('aria-selected', t === tabName ? 'true' : 'false');
            btn.className = t === tabName 
                ? 'text-xs font-bold pb-3 border-b-2 border-indigo-500 text-indigo-500 transition' 
                : 'text-xs font-bold pb-3 border-b-2 border-transparent text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition';
        }
    });
}

export function renderStaticCoursePanels(course) {
    let links = course.resources || [];
    const courseArg = inlineArg(course.id);
    const courseIdAttr = escapeHtml(course.id);
    const resPanel = document.getElementById('panel-resources');
    if (resPanel) {
        resPanel.innerHTML = `
            <h3 class="text-sm font-bold text-zinc-800 dark:text-zinc-300">🔗 Resource & Note Links</h3>
            <div id="linksList_${courseIdAttr}" class="space-y-2 mt-2">
                ${links.map((l, idx) => {
                    const safeUrl = getSafeExternalUrl(l.url);
                    return `
                    <div class="flex items-center justify-between p-2.5 bg-zinc-50 dark:bg-brand-900 rounded-lg border border-zinc-200 dark:border-brand-700 text-xs">
                        ${safeUrl ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="font-bold text-indigo-500 hover:underline truncate">${escapeHtml(l.title)}</a>` : `<span class="text-zinc-500 truncate">${escapeHtml(l.title)} <em>(invalid link)</em></span>`}
                        <button onclick="removeResourceLink('${courseArg}', ${idx})" class="text-zinc-400 hover:text-red-500 font-bold px-2">✕</button>
                    </div>
                `;
                }).join('')}
            </div>
            <div class="flex gap-2 mt-4 pt-4 border-t border-zinc-200 dark:border-brand-700">
                <label for="resTitle_${courseIdAttr}" class="sr-only">Resource title</label>
                <input type="text" id="resTitle_${courseIdAttr}" placeholder="Resource Title" class="w-1/3 text-xs px-3 py-2 rounded border dark:bg-brand-900 dark:border-brand-600 focus:outline-none focus:border-indigo-500">
                <label for="resUrl_${courseIdAttr}" class="sr-only">Resource URL</label>
                <input type="url" id="resUrl_${courseIdAttr}" placeholder="https://..." class="flex-1 text-xs px-3 py-2 rounded border dark:bg-brand-900 dark:border-brand-600 focus:outline-none focus:border-indigo-500">
                <button onclick="addResourceLink('${courseArg}')" class="bg-indigo-600 hover:bg-indigo-500 text-white px-4 py-2 rounded text-xs font-bold transition">+ Add Link</button>
            </div>
        `;
    }

    const scratchPanel = document.getElementById('panel-scratchpad');
    if (scratchPanel) {
        scratchPanel.innerHTML = `
            <div class="flex items-center justify-between mb-2">
                <h3 class="text-sm font-bold text-zinc-800 dark:text-zinc-300">📝 Course Scratchpad & Study Notes</h3>
                <div class="flex gap-2">
                    <button type="button" onclick="downloadCourseNotesAsMarkdown('${courseArg}')" title="Download as .md file" class="px-2.5 py-1 bg-zinc-200 hover:bg-zinc-300 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-800 dark:text-zinc-200 rounded text-xs font-bold transition">
                        📥 Download .md
                    </button>
                    <button type="button" onclick="switchCourseTab('studyquiz'); generateStudyDeck('${courseArg}')" class="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded text-xs font-bold transition shadow-sm">
                        ⚡ Generate Test from Notes
                    </button>
                </div>
            </div>
            <p class="text-[11px] text-zinc-500 dark:text-zinc-400 mb-2">Supports Markdown headings, bullet points, code blocks, and math formulas like <code>$E = mc^2$</code> or <code>$$\\Delta x$$</code>.</p>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                    <div class="text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-1">Editor</div>
                    <textarea id="scratchpadTextarea_${escapeHtml(course.id)}" oninput="saveCourseScratchpad('${inlineArg(course.id)}', this.value); updateScratchpadPreview('${inlineArg(course.id)}', this.value)" rows="10" placeholder="Type lecture notes, definitions (e.g. Term: definition), or formulas ($E=mc^2$)..." class="w-full text-xs p-3 rounded-lg border border-zinc-200 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus:outline-none focus:border-indigo-500 leading-relaxed font-mono">${escapeHtml(course.scratchpad || '')}</textarea>
                </div>
                <div>
                    <div class="text-[11px] font-bold text-zinc-400 uppercase tracking-wider mb-1">Live Markdown & Math Preview</div>
                    <div id="scratchpadPreview_${courseIdAttr}" class="w-full h-[180px] sm:h-[190px] overflow-y-auto text-xs p-3 rounded-lg border border-zinc-200 dark:border-brand-700 bg-zinc-50 dark:bg-brand-900 text-zinc-800 dark:text-zinc-200 leading-relaxed">
                        ${window.renderMarkdownToHtml ? window.renderMarkdownToHtml(course.scratchpad || '*No notes yet. Type on the left to see live formatted math & markdown preview.*') : (course.scratchpad || 'No notes yet.')}
                    </div>
                </div>
            </div>
        `;
    }
}

export async function addCourseResourceLink(courseId) {
    const titleInput = document.getElementById(`resTitle_${courseId}`);
    const urlInput = document.getElementById(`resUrl_${courseId}`);
    const title = titleInput ? titleInput.value.trim() : '';
    const url = urlInput ? urlInput.value.trim() : '';
    const safeUrl = getSafeExternalUrl(url);
    if (!title || !safeUrl) {
        alert('Please enter a valid http:// or https:// resource link.');
        return;
    }

    const course = localCourses.find(c => c.id === courseId);
    if (!course) return;

    let links = course.resources || [];
    links.push({ title, url: safeUrl });
    course.resources = links;

    await supabaseClient.from('courses').update({ resources: links }).eq('id', courseId);
    renderStaticCoursePanels(course);
}

export async function removeCourseResourceLink(courseId, idx) {
    const course = localCourses.find(c => c.id === courseId);
    if (!course) return;

    let links = course.resources || [];
    links.splice(idx, 1);
    course.resources = links;

    await supabaseClient.from('courses').update({ resources: links }).eq('id', courseId);
    renderStaticCoursePanels(course);
}

export async function saveCourseScratchpad(courseId, val) {
    const course = localCourses.find(c => c.id === courseId);
    if (course) course.scratchpad = val;
    await supabaseClient.from('courses').update({ scratchpad: val }).eq('id', courseId);
}

export function updateScratchpadPreview(courseId, val) {
    const previewEl = document.getElementById(`scratchpadPreview_${courseId}`);
    if (previewEl && window.renderMarkdownToHtml) {
        previewEl.innerHTML = renderMarkdownToHtml(val || '*No notes yet.*');
    }
}

export async function parseSyllabusPDF() {
    const fileInput = document.getElementById('syllabusFile');
    const statusMsg = document.getElementById('pdfStatusMsg');
    const courseId = document.getElementById('editCourseId').value;
    const course = localCourses.find((item) => item.id === courseId);
    const adjustedDateCount = { count: 0 };

    if (!fileInput.files || fileInput.files.length === 0) {
        statusMsg.textContent = "Please select a PDF file first.";
        statusMsg.className = "text-xs text-center mt-2 text-red-500";
        statusMsg.classList.remove('hidden');
        return;
    }

    const file = fileInput.files[0];
    statusMsg.textContent = "AI is extracting description & objectives securely...";
    statusMsg.className = "text-xs text-center mt-2 text-indigo-500";
    statusMsg.classList.remove('hidden');

    try {
        const arrayBuffer = await file.arrayBuffer();
        const loadingTask = window.pdfjsLib.getDocument({ data: arrayBuffer });
        const pdf = await loadingTask.promise;
        let fullText = "";

        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const textContent = await page.getTextContent();
            fullText += textContent.items.map(item => item.str).join(" ") + " ";
        }

        const metadataOnlyEl = document.getElementById('syllabusMetadataOnly') || document.getElementById('metadataOnly');
        const isMetadataOnly = metadataOnlyEl ? metadataOnlyEl.checked : false;
        const apiCallType = isMetadataOnly ? 'syllabus_metadata' : 'syllabus';

        const { data: responseData, error: functionError } = await supabaseClient.functions.invoke('gemini-parser', {
            body: { type: apiCallType, text: fullText }
        });

        if (functionError) throw new Error(await getSyllabusParserError(functionError));

        const rawResponse = responseData.result;
        const cleanJson = rawResponse.replace(/```json/g, '').replace(/```/g, '').trim();
        const parsedData = JSON.parse(cleanJson);
        if (!confirmSyllabusImport(parsedData, isMetadataOnly)) {
            statusMsg.textContent = 'Import canceled. Review your syllabus and try again when ready.';
            statusMsg.className = 'text-xs text-center mt-2 text-zinc-500';
            return;
        }

        let reviewedUnits = [];
        if (!isMetadataOnly) {
            if (!course || !getCourseDateBounds(course).isValid) {
                statusMsg.textContent = 'Fix the class and term date ranges before importing coursework.';
                statusMsg.className = 'text-xs text-center mt-2 text-red-500';
                return;
            }
            reviewedUnits = await reviewSyllabusUnits(parsedData.units || [], course);
            if (reviewedUnits === null) {
                statusMsg.textContent = 'Import canceled. No course data was changed.';
                statusMsg.className = 'text-xs text-center mt-2 text-zinc-500';
                return;
            }
        }

        let updates = {};
        if (parsedData.description) updates.description = parsedData.description;
        if (parsedData.objectives) updates.objectives = parsedData.objectives;

        if (Object.keys(updates).length > 0) {
            const { error: updateError } = await supabaseClient.from('courses').update(updates).eq('id', courseId);
            if (updateError) throw new Error(`Could not save course metadata: ${updateError.message || 'Please try again.'}`);
            const cachedCourse = localCourses.find(c => c.id === courseId);
            if (cachedCourse) {
                if (parsedData.description) cachedCourse.description = parsedData.description;
                if (parsedData.objectives) cachedCourse.objectives = parsedData.objectives;
            }
        }

        if (isMetadataOnly) {
            statusMsg.textContent = "Successfully imported course description & objectives!";
            statusMsg.className = "text-xs text-center mt-2 text-green-500";
            openCourseModal(courseId);
            loadCoursesPage();
            return;
        }

        const importResult = await importReviewedCourseworkUnits(reviewedUnits, course, courseId, {
            userId: currentUser?.id,
            adjustedDateCount,
            formatUnitTitle: (unit, index) => `Unit ${unit.num || index + 1}: ${unit.title}`
        });
        const importStatus = formatCourseworkImportStatus(importResult);
        const metadataPrefix = Object.keys(updates).length ? 'Course metadata saved. ' : '';
        statusMsg.textContent = `${metadataPrefix}${importStatus.message}${adjustedDateCount.count ? ` ${adjustedDateCount.count} imported due date${adjustedDateCount.count === 1 ? ' was' : 's were'} adjusted to fit the class and term dates.` : ''}`;
        statusMsg.className = `text-xs text-center mt-2 ${importStatus.tone === 'error' ? 'text-red-500' : importStatus.tone === 'warning' ? 'text-amber-600 dark:text-amber-300' : 'text-green-500'}`;
        openCourseModal(courseId);
        loadCoursesPage();
        loadAssignments(courseId, 1);

    } catch (err) {
        console.error(err);
        statusMsg.textContent = err?.message || "Error parsing file or contacting Edge Function.";
        statusMsg.className = "text-xs text-center mt-2 text-red-500";
    }
}

export async function parseLessonsImage(inputElement) {
    const statusMsg = document.getElementById('pdfStatusMsg');
    const courseId = document.getElementById('editCourseId').value;
    const course = localCourses.find((item) => item.id === courseId);
    const adjustedDateCount = { count: 0 };
    if (!inputElement.files || inputElement.files.length === 0) return;

    if (!course || !getCourseDateBounds(course).isValid) {
        statusMsg.textContent = 'Fix the class and term date ranges before importing coursework.';
        statusMsg.className = 'text-xs text-center mt-2 text-red-500';
        statusMsg.classList.remove('hidden');
        return;
    }

    const file = inputElement.files[0];
    statusMsg.textContent = "AI is securely reading lessons and dates...";
    statusMsg.className = "text-xs text-center mt-2 text-emerald-500";
    statusMsg.classList.remove('hidden');

    const reader = new FileReader();
    reader.readAsDataURL(file);

    reader.onloadend = async () => {
        const base64Image = reader.result.split(',')[1];
        const mimeType = file.type;

        try {
            const { data: responseData, error: functionError } = await supabaseClient.functions.invoke('gemini-parser', {
                body: { type: 'screenshot', imageBase64: base64Image, mimeType: mimeType }
            });

            if (functionError) throw new Error(await getSyllabusParserError(functionError));

            const rawResponse = responseData.result;
            const cleanJson = rawResponse.replace(/```json/g, '').replace(/```/g, '').trim();
            const parsedData = JSON.parse(cleanJson);
            if (!confirmSyllabusImport(parsedData, false)) {
                statusMsg.textContent = 'Import canceled. Review the extracted rows and try again when ready.';
                statusMsg.className = 'text-xs text-center mt-2 text-zinc-500';
                return;
            }

            const imageUnits = (Array.isArray(parsedData.units) ? parsedData.units : []).map((unit, index) => ({
                ...unit,
                title: unit?.title || unit?.name || `Week ${unit?.num || index + 1}`
            }));
            const reviewedUnits = await reviewSyllabusUnits(imageUnits, course);
            if (reviewedUnits === null) {
                statusMsg.textContent = 'Import canceled. No coursework was added.';
                statusMsg.className = 'text-xs text-center mt-2 text-zinc-500';
                return;
            }

            const importResult = await importReviewedCourseworkUnits(reviewedUnits, course, courseId, {
                userId: currentUser?.id,
                adjustedDateCount,
                formatUnitTitle: (unit) => unit.title || `Week ${unit.num}`
            });
            const importStatus = formatCourseworkImportStatus(importResult);
            statusMsg.textContent = `${importStatus.message}${adjustedDateCount.count ? ` ${adjustedDateCount.count} imported due date${adjustedDateCount.count === 1 ? ' was' : 's were'} adjusted to fit the class and term dates.` : ''}`;
            statusMsg.className = `text-xs text-center mt-2 ${importStatus.tone === 'error' ? 'text-red-500' : importStatus.tone === 'warning' ? 'text-amber-600 dark:text-amber-300' : 'text-green-500'}`;
            loadAssignments(courseId, 1);

        } catch (err) {
            console.error(err);
            statusMsg.textContent = err?.message || "Error scanning image with Edge Function.";
            statusMsg.className = "text-xs text-center mt-2 text-red-500";
        }
    };
}

/**
 * Reschedules all incomplete past-due (or all incomplete) assignments for a course
 * to spread evenly across the current week (today → Friday), preserving
 * curriculum order. Unit and lesson numbers are the source of truth; priority
 * only breaks ties between otherwise equivalent items.
 */
export async function rescheduleOverdueToThisWeek(courseId) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStr = getLocalDateKey(today);

    // Build Mon–Fri range for THIS week (starting today if weekday, else next Mon)
    const dow = today.getDay(); // 0=Sun, 6=Sat
    const weekStart = new Date(today);
    if (dow === 0) weekStart.setDate(today.getDate() + 1);       // Sunday → next Mon
    else if (dow === 6) weekStart.setDate(today.getDate() + 2);  // Saturday → next Mon

    const weekdays = [];
    const cursor = new Date(weekStart);
    while (weekdays.length < 5) {
        const d = cursor.getDay();
        if (d !== 0 && d !== 6) weekdays.push(getLocalDateKey(cursor));
        cursor.setDate(cursor.getDate() + 1);
    }

    // Fetch all incomplete, non-completed assignments for this course
    const { data: assignments, error } = await supabaseClient
        .from('assignments')
        .select('*')
        .eq('course_id', courseId)
        .eq('is_completed', false);

    if (error || !assignments || assignments.length === 0) {
        alert('No incomplete lessons found to reschedule.');
        return;
    }

    // Filter to overdue + due-this-week (exclude future items that aren't overdue)
    const overdue = assignments.filter(a => {
        if (!a.due_date) return true;
        return a.due_date.split('T')[0] <= todayStr;
    });

    if (overdue.length === 0) {
        alert('No overdue lessons found — everything looks on track! 🎉');
        return;
    }

    const course = localCourses.find((item) => item.id === courseId);
    const allowedWeekdays = course ? weekdays.filter((date) => isDateWithinCourseWindow(date, course)) : weekdays;
    if (allowedWeekdays.length === 0) {
        alert('There are no available weekdays inside this class and term date range. Update the dates before rescheduling.');
        return;
    }
    // Distribute across the week slots in curriculum order.
    const updates = buildRescheduleUpdates(overdue, allowedWeekdays, course ? [course] : []);
    const total = updates.length;

    // Batch update, but retain individual results so a partial failure is not
    // reported as a successful reschedule.
    const updateResults = await Promise.all(updates.map(async (update) => {
        try {
            const { error: updateError } = await supabaseClient
                .from('assignments')
                .update({ due_date: update.due_date })
                .eq('id', update.id);
            return { id: update.id, error: updateError || null };
        } catch (updateError) {
            return { id: update.id, error: updateError };
        }
    }));
    const failedUpdates = updateResults.filter((result) => result.error);
    const successfulUpdates = total - failedUpdates.length;

    loadAssignments(courseId, 1);
    loadDashboardStats();
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }

    const msg = document.getElementById('pdfStatusMsg');
    if (msg) {
        if (failedUpdates.length > 0) {
            msg.textContent = `⚠️ ${successfulUpdates} of ${total} overdue lesson${total === 1 ? '' : 's'} rescheduled. ${failedUpdates.length} could not be updated.`;
            msg.className = 'text-xs text-center mt-2 text-amber-500';
        } else {
            msg.textContent = `✅ ${total} overdue lesson${total === 1 ? '' : 's'} rescheduled across this week in curriculum order.`;
            msg.className = 'text-xs text-center mt-2 text-green-500';
        }
        msg.classList.remove('hidden');
        setTimeout(() => msg.classList.add('hidden'), 5000);
    }
}

function addLocalDays(dateString, days) {
    const date = new Date(`${dateString}T12:00:00`);
    date.setDate(date.getDate() + days);
    return getLocalDateKey(date);
}

export function buildSequencePlanUpdates(assignments = [], startDate, endDate, courses = []) {
    if (!Array.isArray(assignments) || assignments.length === 0 || !startDate || !endDate) return [];

    const orderedAssignments = [...assignments].sort((a, b) => compareCourseworkOrder(a, b, courses));
    const plannedDates = spreadDatesAcrossRange(startDate, endDate, orderedAssignments.length);
    const courseById = new Map(courses.map((course) => [course.id, course]));
    return orderedAssignments.map((assignment, index) => ({
        id: assignment.id,
        due_date: clampDateToCourseWindow(plannedDates[index], courseById.get(assignment.course_id))
    }));
}

export async function planCourseworkInSequence(courseId) {
    const course = localCourses.find((item) => item.id === courseId) || { id: courseId };
    const { data: assignments, error } = await supabaseClient
        .from('assignments')
        .select('*')
        .eq('course_id', courseId);

    if (error || !assignments) {
        alert(`Could not load coursework: ${error?.message || 'Please try again.'}`);
        return;
    }
    const incompleteAssignments = assignments.filter((assignment) => !assignment.is_completed);
    if (incompleteAssignments.length === 0) {
        alert('No incomplete coursework found to plan.');
        return;
    }

    const today = getLocalDateKey(new Date());
    const bounds = getCourseDateBounds(course);
    if (!bounds.isValid || (bounds.endDate && bounds.endDate < today)) {
        alert('This class date range has ended or conflicts with its term date range. Update the dates before planning coursework.');
        return;
    }
    const scheduleStart = bounds.startDate && bounds.startDate > today ? bounds.startDate : today;
    const futureDates = [
        bounds.endDate,
        ...incompleteAssignments.map((assignment) => String(assignment.due_date || '').slice(0, 10))
    ]
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= scheduleStart && (!bounds.endDate || date <= bounds.endDate))
        .sort();
    const fallbackDays = Math.max(4, Math.ceil(incompleteAssignments.length / 5) * 5 - 1);
    const endDate = futureDates.at(-1) || addLocalDays(scheduleStart, fallbackDays);
    const boundedEndDate = bounds.endDate && endDate > bounds.endDate ? bounds.endDate : endDate;
    const updates = buildSequencePlanUpdates(incompleteAssignments, scheduleStart, boundedEndDate, [course]);

    const results = await Promise.all(updates.map(async (update) => {
        try {
            const { error: updateError } = await supabaseClient
                .from('assignments')
                .update({ due_date: update.due_date })
                .eq('id', update.id);
            return updateError || null;
        } catch (updateError) {
            return updateError;
        }
    }));
    const failures = results.filter(Boolean).length;
    const status = document.getElementById('courseSettingsMessage') || document.getElementById('pdfStatusMsg');
    if (status) {
        status.textContent = failures
            ? `⚠️ ${updates.length - failures} of ${updates.length} coursework items planned; ${failures} failed to update.`
            : `✅ ${updates.length} coursework item${updates.length === 1 ? '' : 's'} planned in unit/lesson order.`;
        status.className = `text-xs text-center mt-2 ${failures ? 'text-amber-500' : 'text-green-500'}`;
        status.classList.remove('hidden');
    }

    loadAssignments(courseId, 1);
    loadDashboardStats();
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function deleteCurrentCourse() {
    if (confirm('Delete this course and ALL its coursework?')) {
        const courseId = document.getElementById('editCourseId').value;
        await deleteDeckMastery(courseId);
        await supabaseClient.from('courses').delete().eq('id', courseId);
        closeCourseModal();
        loadCoursesPage();
    }
}

export async function toggleCourseComplete(courseId, currentState) {
    const newState = !currentState;
    await supabaseClient.from('courses').update({ is_completed: newState }).eq('id', courseId);
    const course = localCourses.find(c => c.id === courseId);
    if (course) course.is_completed = newState;
    if (newState) fireConfetti();
    openCourseModal(courseId);
    loadCoursesPage();
}

export async function toggleAssignment(assignId, currentState, courseId) {
    const newState = !currentState;
    const updates = { is_completed: newState, progress_percent: newState ? 100 : 0 };
    const { data: updated, error } = await supabaseClient.from('assignments')
        .update(updates)
        .eq('id', assignId)
        .select('id')
        .maybeSingle();
    if (error || !updated) {
        console.error('Could not update coursework completion:', error || new Error('No matching coursework item was updated.'));
        return;
    }
    const cachedAssignment = courseProgressAssignments.find((assignment) => assignment.id === assignId);
    if (cachedAssignment) Object.assign(cachedAssignment, updates);
    if (newState) {
        recordStudyActivity();
        let localType = '';
        try { localType = JSON.parse(localStorage.getItem('duevinci_assignment_types') || '{}')[assignId] || ''; } catch { /* Use the synced assignment type below. */ }
        recordStudyPlanCompletionIfEntitled({
            taskId: assignId,
            courseId: cachedAssignment?.course_id || courseId,
            taskType: localType || cachedAssignment?.task_type || cachedAssignment?.type || '',
            title: cachedAssignment?.title || '',
            estimatedMinutes: cachedAssignment?.estimated_minutes,
        });
    } else {
        removeStudyPlanCompletion(assignId);
    }
    if (newState) fireConfetti();
    renderAlphabeticals();
    const page = getCurrentPageName();
    if (page === 'index' || page === 'index.html') loadDashboardStats();
    else if (courseId) loadAssignments(courseId, currentAssignmentPage);
}

export async function updateAssignmentProgress(assignId, rawProgress, courseId) {
    if (!assignId) return;
    const progress = Number(rawProgress);
    if (!Number.isInteger(progress) || progress < 0 || progress > 100) {
        alert('Progress must be a whole number from 0 to 100.');
        if (courseId) loadAssignments(courseId, currentAssignmentPage);
        return;
    }

    const updates = { progress_percent: progress, is_completed: progress === 100 };
    const { data: updated, error } = await supabaseClient.from('assignments')
        .update(updates)
        .eq('id', assignId)
        .select('id')
        .maybeSingle();
    if (error || !updated) {
        alert(`Could not save progress: ${error?.message || (!updated ? 'No matching coursework item was updated.' : 'Please try again.')}`);
        if (courseId) loadAssignments(courseId, currentAssignmentPage);
        return;
    }

    const cachedAssignment = courseProgressAssignments.find((assignment) => String(assignment.id) === String(assignId));
    if (cachedAssignment) Object.assign(cachedAssignment, updates);
    if (progress === 100 && cachedAssignment) {
        recordStudyActivity();
        recordStudyPlanCompletionIfEntitled({
            taskId: assignId,
            courseId: cachedAssignment.course_id || courseId,
            taskType: cachedAssignment.task_type || cachedAssignment.type || '',
            title: cachedAssignment.title || '',
            estimatedMinutes: cachedAssignment.estimated_minutes,
        });
        fireConfetti();
    } else if (progress === 100) {
        recordStudyActivity();
    } else if (progress < 100) {
        removeStudyPlanCompletion(assignId);
    }

    renderAlphabeticals();
    if (courseId) await loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined') window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

export async function updateAssignmentDate(assignId, newDate, courseId) {
    if (!newDate) return;
    const parsedDate = parseInputDate(newDate);
    const course = localCourses.find((item) => item.id === courseId);
    if (course && !isDateWithinCourseWindow(parsedDate, course)) {
        alert('Choose a date inside this class and term date range.');
        loadAssignments(courseId, currentAssignmentPage);
        return;
    }
    await supabaseClient.from('assignments').update({ due_date: parsedDate }).eq('id', assignId);
    loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function updateAssignmentPriority(assignId, priority, courseId) {
    if (!assignId || !priority) return;

    // Dual-layer persistence to guarantee zero-reversion
    try {
        if (typeof localStorage !== 'undefined') {
            const prioMap = JSON.parse(localStorage.getItem('duevinci_assignment_priorities') || '{}');
            prioMap[assignId] = priority;
            localStorage.setItem('duevinci_assignment_priorities', JSON.stringify(prioMap));
        }
    } catch (e) {
        console.warn('localStorage priority write notice:', e);
    }

    try {
        await supabaseClient.from('assignments').update({ priority }).eq('id', assignId);
    } catch (err) {
        console.warn('Supabase priority update notice:', err);
    }

    loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function updateAssignmentEstimate(assignId, rawMinutes, courseId) {
    if (!assignId) return;
    const rawValue = String(rawMinutes ?? '').trim();
    const estimatedMinutes = rawValue === '' ? null : Number(rawValue);
    if (estimatedMinutes !== null && (!Number.isInteger(estimatedMinutes) || estimatedMinutes < 5 || estimatedMinutes > 480)) {
        alert('Estimated time must be between 5 and 480 minutes.');
        loadAssignments(courseId, currentAssignmentPage);
        return;
    }
    const { error } = await supabaseClient.from('assignments').update({ estimated_minutes: estimatedMinutes }).eq('id', assignId);
    if (error) {
        alert(`Could not save the time estimate: ${error.message || 'Please try again.'}`);
        loadAssignments(courseId, currentAssignmentPage);
        return;
    }
    const cachedAssignment = courseProgressAssignments.find((assignment) => assignment.id === assignId);
    if (cachedAssignment) cachedAssignment.estimated_minutes = estimatedMinutes;
    await loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined') window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
}

export async function updateAssignmentTitle(assignId, newTitle, courseId) {
    if (!assignId) return;
    const cleanTitle = (newTitle || '').trim();
    if (!cleanTitle) {
        alert('Coursework title cannot be empty.');
        loadAssignments(courseId, currentAssignmentPage);
        return;
    }

    try {
        await supabaseClient.from('assignments').update({ title: cleanTitle }).eq('id', assignId);
    } catch (err) {
        console.warn('Supabase title update error:', err);
    }

    loadAssignments(courseId, currentAssignmentPage);
    loadDashboardStats();
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export function editAssignmentTitlePrompt(assignId, currentRawTitle, courseId) {
    const isSub = currentRawTitle.startsWith('↳');
    const displayTitle = currentRawTitle.replace(/^↳\s*/, '');
    const newName = prompt('Edit coursework or lesson name:', displayTitle);
    if (newName !== null && newName.trim() !== '') {
        const finalTitle = isSub ? `↳ ${newName.trim()}` : newName.trim();
        updateAssignmentTitle(assignId, finalTitle, courseId);
    }
}

export async function updateAssignmentType(assignId, taskType, courseId) {
    if (!assignId || !taskType) return;

    // Dual-layer persistence to guarantee zero-reversion
    try {
        if (typeof localStorage !== 'undefined') {
            const typesMap = JSON.parse(localStorage.getItem('duevinci_assignment_types') || '{}');
            typesMap[assignId] = taskType;
            localStorage.setItem('duevinci_assignment_types', JSON.stringify(typesMap));
        }
    } catch (e) {
        console.warn('localStorage assignment type write notice:', e);
    }

    try {
        const { error } = await supabaseClient.from('assignments').update({ task_type: taskType, type: taskType }).eq('id', assignId);
        if (error) {
            console.warn('Supabase task_type update notice:', error.message);
        }
    } catch (err) {
        console.warn('Supabase task_type update exception:', err);
    }

    loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function toggleAssignmentGradeable(assignId, isGradeable, input) {
    if (!assignId || !input) return false;
    const savedValue = input.dataset?.savedGradeable === 'true';
    const nextValue = Boolean(isGradeable);
    input.disabled = true;
    input.setAttribute?.('aria-busy', 'true');
    setAssignmentGradeabilityStatus(input, 'Saving Grades setting.');

    try {
        const { data, error } = await supabaseClient.from('assignments')
            .update({ is_gradeable: nextValue })
            .eq('id', assignId)
            .select('id, is_gradeable')
            .maybeSingle();
        if (error) throw error;
        if (!data || data.is_gradeable !== nextValue) {
            throw new Error('This coursework item was not updated. Reload the class and try again.');
        }

        if (input.dataset) input.dataset.savedGradeable = nextValue ? 'true' : 'false';
        const cachedAssignment = courseProgressAssignments.find((assignment) => String(assignment.id) === String(assignId));
        if (cachedAssignment) cachedAssignment.is_gradeable = nextValue;
        setAssignmentGradeabilityStatus(input, nextValue ? 'Included in Grades.' : 'Removed from Grades.');
        return true;
    } catch (error) {
        input.checked = savedValue;
        setAssignmentGradeabilityStatus(input, `Could not save the Grades setting: ${error?.message || 'Please try again.'}`, true);
        return false;
    } finally {
        input.disabled = false;
        input.removeAttribute?.('aria-busy');
    }
}

export async function deleteAssignment(assignId, courseId) {
    if (!confirm('Are you sure you want to delete this coursework item?')) return;
    await supabaseClient.from('assignments').delete().eq('id', assignId);
    loadAssignments(courseId, currentAssignmentPage);
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function submitAddAssignment(event) {
    if (event) event.preventDefault();
    if (typeof document === 'undefined') return;
    const form = document.getElementById('addAssignmentForm');
    if (!form || form.dataset.submitting === 'true') return;
    form.dataset.submitting = 'true';
    const submitButton = form.querySelector('button[type="submit"]');
    const submitLabel = submitButton?.querySelector('span');
    const originalLabel = submitLabel?.textContent || '+ Add Lesson / Coursework';
    if (submitButton) {
        submitButton.disabled = true;
        submitLabel.textContent = 'Adding…';
    }
    try {
        const courseId = document.getElementById('editCourseId')?.value;
        const titleInput = document.getElementById('assignTitle');
        const unitInput = document.getElementById('assignUnit');
        const typeInput = document.getElementById('assignType');
        const priorityInput = document.getElementById('assignPriority');
        const dateInput = document.getElementById('assignDate');
        const recurrenceInput = document.getElementById('assignRecurrence');
        const repeatUntilInput = document.getElementById('assignRepeatUntil');

        const title = titleInput?.value.trim();
        const unitNum = unitInput?.value ? parseInt(unitInput.value, 10) : null;
        const taskType = typeInput?.value || 'lesson';
        const priority = priorityInput?.value || 'medium';
        const dueDate = dateInput?.value ? parseInputDate(dateInput.value) : getLocalDateKey();

        if (!courseId || !title) {
            alert('Please provide a title for the unit or lesson.');
            return;
        }

        const recurrence = recurrenceInput?.value || 'none';
        const recurrenceResult = recurrence === 'weekly'
            ? buildWeeklyRecurrenceDates(dateInput?.value, repeatUntilInput?.value)
            : { dates: [dueDate], error: null };
        if (recurrenceResult.error) {
            alert(recurrenceResult.error);
            return;
        }

        const course = localCourses.find((item) => item.id === courseId);
        if (course && recurrenceResult.dates.some((date) => !isDateWithinCourseWindow(date, course))) {
            alert('Every repeat date must fall inside this class and term date range. Adjust the repeat-through date.');
            return;
        }

        const user = await getPlannerUser();
        if (!user) return;

        const rows = recurrenceResult.dates.map((date) => ({
            course_id: courseId,
            user_id: user.id,
            title,
            unit_number: unitNum,
            task_type: taskType,
            type: taskType,
            priority,
            due_date: date,
            is_completed: false,
            progress_percent: 0,
            parent_assignment_id: null,
        }));
        const { error } = await supabaseClient.from('assignments').insert(rows);
        if (error) {
            alert(`Could not add this coursework: ${error.message || 'Please try again.'}`);
            return;
        }

        if (titleInput) titleInput.value = '';
        if (recurrenceInput) recurrenceInput.value = 'none';
        if (repeatUntilInput) repeatUntilInput.value = '';
        updateAssignmentRecurrenceControls();
        loadAssignments(courseId, currentAssignmentPage);
        loadDashboardStats();
        if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
            window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
        }
    } catch (error) {
        alert(`Could not add this coursework: ${error.message || 'Please try again.'}`);
    } finally {
        delete form.dataset.submitting;
        if (submitButton) {
            submitButton.disabled = false;
            submitLabel.textContent = originalLabel;
        }
    }
}

export async function addSubItem(parentId, courseId) {
    const inputEl = document.getElementById(`subInput-${parentId}`);
    const typeEl = document.getElementById(`subType-${parentId}`);
    const priorityEl = document.getElementById(`subPriority-${parentId}`);

    const title = inputEl ? inputEl.value.trim() : "";
    const taskType = typeEl ? typeEl.value : "lesson";
    const priority = priorityEl ? priorityEl.value : "medium";

    if (!title) return;

    const { data: parentAssign, error: parentError } = await supabaseClient.from('assignments')
        .select('id, course_id, unit_number, due_date, parent_assignment_id')
        .eq('id', parentId)
        .eq('course_id', courseId)
        .single();
    if (parentError || !parentAssign || parentAssign.parent_assignment_id) {
        alert('Choose a top-level coursework item in this class to add a subtask.');
        return;
    }
    const unitNum = parentAssign ? parentAssign.unit_number : null;
    const course = localCourses.find((item) => item.id === courseId);
    const parentDueDate = parentAssign.due_date || getLocalDateKey();
    const dueDate = !parentAssign.due_date && course
        ? clampDateToCourseWindow(parentDueDate, course)
        : parentDueDate;
    if (course && !isDateWithinCourseWindow(dueDate, course)) {
        alert('The parent item has a date outside this class and term date range. Update its date before adding a subtask.');
        return;
    }

    const user = await getPlannerUser();
    if (!user) return;

    const { error } = await supabaseClient.from('assignments').insert([{
        course_id: courseId,
        user_id: user.id,
        title: `↳ ${title}`,
        parent_assignment_id: parentAssign.id,
        unit_number: unitNum,
        task_type: taskType,
        type: taskType,
        priority: priority,
        due_date: dueDate,
        is_completed: false,
        progress_percent: 0
    }]);

    if (error) {
        alert(`Could not add this subtask: ${error.message || 'Please try again.'}`);
        return;
    }

    if (inputEl) inputEl.value = '';
    loadAssignments(courseId, currentAssignmentPage);
    loadDashboardStats();
    if (typeof window !== 'undefined' && typeof window.renderStudyPlanDashboardWidget === 'function') {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

export async function saveAssignmentInstructions(assignId) {
    const input = document.getElementById(`assignmentInstructions-${assignId}`);
    const status = document.getElementById(`assignmentChecklistStatus-${assignId}`);
    if (!input || !assignId) return;
    const instructions = input.value.trim();
    const { error } = await supabaseClient.from('assignments').update({ instructions }).eq('id', assignId);
    if (error) {
        if (status) {
            status.textContent = `Could not save instructions: ${error.message || 'Please try again.'}`;
            status.className = 'mt-2 text-[11px] text-red-600 dark:text-red-400';
        }
        return;
    }
    const cachedAssignment = courseProgressAssignments.find((assignment) => String(assignment.id) === String(assignId));
    if (cachedAssignment) cachedAssignment.instructions = instructions;
    if (status) {
        status.textContent = 'Instructions saved.';
        status.className = 'mt-2 text-[11px] text-emerald-700 dark:text-emerald-300';
    }
}

export function draftAssignmentChecklist(assignId) {
    const instructions = document.getElementById(`assignmentInstructions-${assignId}`)?.value || '';
    const proposal = document.getElementById(`assignmentChecklistProposal-${assignId}`);
    const status = document.getElementById(`assignmentChecklistStatus-${assignId}`);
    if (!proposal) return;
    const steps = extractAssignmentChecklistSteps(instructions);
    proposal.value = steps.join('\n');
    if (status) {
        status.textContent = steps.length
            ? `${steps.length} proposed step${steps.length === 1 ? '' : 's'} extracted. Edit or remove lines before adding them.`
            : 'No steps were found. Add checklist lines manually if needed.';
        status.className = 'mt-2 text-[11px] text-zinc-600 dark:text-zinc-300';
    }
}

export async function addAssignmentChecklistSubtasks(assignId, courseId) {
    const proposal = document.getElementById(`assignmentChecklistProposal-${assignId}`);
    const instructionsInput = document.getElementById(`assignmentInstructions-${assignId}`);
    const status = document.getElementById(`assignmentChecklistStatus-${assignId}`);
    const addButton = document.getElementById(`assignmentChecklistAdd-${assignId}`);
    if (!proposal || !assignId || addButton?.disabled) return;
    const steps = normalizeAssignmentChecklistProposalLines(proposal.value);
    if (!steps.length) {
        if (status) {
            status.textContent = 'Add at least one checklist step before saving.';
            status.className = 'mt-2 text-[11px] text-amber-700 dark:text-amber-300';
        }
        return;
    }
    if (steps.some((step) => step.length > 240)) {
        if (status) {
            status.textContent = 'Shorten each step to 240 characters or fewer before adding it.';
            status.className = 'mt-2 text-[11px] text-amber-700 dark:text-amber-300';
        }
        return;
    }
    if (addButton) addButton.disabled = true;
    try {
        const [{ data: parent, error: parentError }, { data: existingAssignments, error: assignmentsError }] = await Promise.all([
            supabaseClient.from('assignments').select('id, course_id, user_id, unit_number, due_date, task_type, parent_assignment_id')
                .eq('id', assignId).eq('course_id', courseId).single(),
            supabaseClient.from('assignments').select('title, parent_assignment_id, unit_number, due_date').eq('course_id', courseId)
        ]);
        if (parentError || assignmentsError || !parent || parent.parent_assignment_id) {
            throw new Error('Could not load this top-level coursework item. Refresh and try again.');
        }
        const newSteps = getNewAssignmentChecklistSteps(steps.join('\n'), parent, existingAssignments || []);
        if (!newSteps.length) {
            if (status) {
                status.textContent = 'These checklist steps already exist as subtasks.';
                status.className = 'mt-2 text-[11px] text-zinc-600 dark:text-zinc-300';
            }
            return;
        }
        const user = await getPlannerUser();
        if (!user) throw new Error('Sign in before saving checklist subtasks.');
        const instructions = instructionsInput?.value.trim() || '';
        const { error: instructionsError } = await supabaseClient.from('assignments')
            .update({ instructions }).eq('id', parent.id);
        if (instructionsError) throw new Error(`Could not save the instructions: ${instructionsError.message || 'Please try again.'}`);
        const cachedAssignment = courseProgressAssignments.find((assignment) => String(assignment.id) === String(parent.id));
        if (cachedAssignment) cachedAssignment.instructions = instructions;
        const parentCourse = localCourses.find((course) => course.id === courseId);
        const parentDueDate = parent.due_date || getLocalDateKey();
        const dueDate = !parent.due_date && parentCourse
            ? clampDateToCourseWindow(parentDueDate, parentCourse)
            : parentDueDate;
        if (parentCourse && !isDateWithinCourseWindow(dueDate, parentCourse)) {
            throw new Error('The parent item has a date outside this class and term date range. Update its date before adding checklist subtasks.');
        }
        const rows = newSteps.map((step) => ({
            course_id: parent.course_id,
            user_id: parent.user_id || user.id,
            title: `↳ ${step}`,
            parent_assignment_id: parent.id,
            unit_number: parent.unit_number,
            task_type: parent.task_type || 'assignment',
            type: parent.task_type || 'assignment',
            priority: 'medium',
            due_date: dueDate,
            is_completed: false,
            progress_percent: 0
        }));
        const { error } = await supabaseClient.from('assignments').insert(rows);
        if (error) throw error;
        if (status) {
            status.textContent = `${rows.length} reviewed subtask${rows.length === 1 ? '' : 's'} added.`;
            status.className = 'mt-2 text-[11px] text-emerald-700 dark:text-emerald-300';
        }
        await loadAssignments(courseId, currentAssignmentPage);
    } catch (error) {
        if (status) {
            status.textContent = `Could not add checklist subtasks: ${error.message || 'Please try again.'}`;
            status.className = 'mt-2 text-[11px] text-red-600 dark:text-red-400';
        }
    } finally {
        if (addButton) addButton.disabled = false;
    }
}

export function changeAssignmentPage(courseId, page) {
    loadAssignments(courseId, page);
}

export async function loadAssignments(courseId, page = 1) {
    if (typeof document === 'undefined') return;
    const { data: assignments } = await supabaseClient.from('assignments').select('*').eq('course_id', courseId);
    if (assignments) {
        courseProgressAssignments = [
            ...courseProgressAssignments.filter((assignment) => assignment.course_id !== courseId),
            ...assignments,
        ];
        renderAlphabeticals();
    }
    const course = localCourses.find((item) => item.id === courseId) || {};
    const weeklyCourse = isWeeklyCourse(course);
    const courseArg = inlineArg(courseId);
    const listEl = document.getElementById('assignmentList');
    const weekSummaryEl = document.getElementById('course-week-summary');
    const weekCatchupEl = document.getElementById('course-week-catchup');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (!assignments || !assignments.length) {
        if (weekSummaryEl) {
            weekSummaryEl.classList.add('hidden');
            weekSummaryEl.replaceChildren();
        }
        if (weekCatchupEl) {
            weekCatchupEl.classList.add('hidden');
            weekCatchupEl.open = false;
            weekCatchupEl.querySelector('summary')?.replaceChildren();
            weekCatchupEl.querySelector('div')?.replaceChildren();
        }
        listEl.innerHTML = '<div class="p-4 border border-dashed border-zinc-300 dark:border-brand-600 rounded-lg text-center"><p class="text-sm text-zinc-500 dark:text-zinc-400">No coursework added yet. Use the form above to add weekly units and lessons.</p></div>';
        return;
    }

    if (weekSummaryEl) {
        if (!weeklyCourse) {
            weekSummaryEl.classList.add('hidden');
            weekSummaryEl.replaceChildren();
        } else {
            const weeks = new Map();
            assignments.forEach((assignment) => {
                const week = parseInt(assignment.unit_number, 10) || Number(assignment.title.match(/(?:week|wk)\s*(\d+)/i)?.[1]) || 0;
                if (!week) return;
                const entry = weeks.get(week) || { total: 0, complete: 0, due: assignment.due_date };
                entry.total += 1;
                if (assignment.is_completed) entry.complete += 1;
                if (assignment.due_date && (!entry.due || new Date(assignment.due_date) > new Date(entry.due))) entry.due = assignment.due_date;
                weeks.set(week, entry);
            });
            weekSummaryEl.classList.toggle('hidden', !weeks.size);
            weekSummaryEl.innerHTML = [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([week, entry]) => {
                const target = entry.due ? (window.formatDate ? window.formatDate(entry.due, false) : String(entry.due).slice(0, 10)) : 'No target';
                return `<div class="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-2 dark:border-emerald-900/50 dark:bg-emerald-950/20"><strong class="block text-[11px] text-emerald-800 dark:text-emerald-200">Week ${week}</strong><span class="block text-[10px] text-emerald-700/80 dark:text-emerald-300/80">${entry.complete}/${entry.total} complete · ${escapeHtml(target)}</span></div>`;
            }).join('');
        }
    }

    if (weekCatchupEl) {
        const bounds = getCourseDateBounds(course);
        const todayKey = getLocalDateKey();
        const weekStart = new Date(`${todayKey}T12:00:00`);
        weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
        const weekStartKey = getLocalDateKey(weekStart);
        const catchupAssignments = weeklyCourse && !course.is_completed && bounds.isValid
            && (!bounds.endDate || bounds.endDate >= todayKey)
            ? assignments.filter((assignment) => {
                const dueDate = String(assignment.due_date || '').slice(0, 10);
                return !assignment.is_completed
                    && dueDate
                    && dueDate < weekStartKey
                    && isDateWithinCourseWindow(dueDate, course)
                    && isCourseProgressItem(assignment);
            }).sort((a, b) => compareCourseworkOrder(a, b, [course]))
            : [];
        const summary = weekCatchupEl.querySelector('summary');
        const list = weekCatchupEl.querySelector('div');
        if (summary && list) {
            weekCatchupEl.classList.toggle('hidden', catchupAssignments.length === 0);
            weekCatchupEl.open = false;
            summary.textContent = `Catch up on past weeks (${catchupAssignments.length} overdue item${catchupAssignments.length === 1 ? '' : 's'})`;
            list.innerHTML = catchupAssignments.map((assignment) => {
                const assignmentArg = inlineArg(assignment.id);
                const title = String(assignment.title || '').replace(/^\s*↳\s*/, '');
                const displayDate = window.formatDate ? window.formatDate(assignment.due_date, false) : String(assignment.due_date).slice(0, 10);
                return `<div class="flex flex-col gap-2 rounded-lg border border-amber-200/70 bg-white/70 px-3 py-2 dark:border-amber-900/40 dark:bg-brand-900/70 sm:flex-row sm:items-center sm:justify-between">
                    <div class="min-w-0"><p class="truncate text-xs font-semibold text-zinc-800 dark:text-zinc-100">${escapeHtml(title)}</p><p class="mt-0.5 text-[10px] text-zinc-500 dark:text-zinc-400">${escapeHtml(displayDate)} · Week ${escapeHtml(getUnitNumber(assignment) || '?')}</p></div>
                    <button type="button" onclick="toggleAssignment('${assignmentArg}', false, '${courseArg}')" class="shrink-0 rounded-lg border border-emerald-300 px-2.5 py-1.5 text-[10px] font-bold text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/40">Mark complete</button>
                </div>`;
            }).join('');
        }
    }

    assignments.sort((a, b) => compareCourseworkOrder(a, b, [course]));

    const pageSize = 6;
    const totalPages = Math.ceil(assignments.length / pageSize);
    if (page > totalPages && totalPages > 0) page = totalPages;
    if (page < 1) page = 1;
    currentAssignmentPage = page;

    const startIndex = (page - 1) * pageSize;
    const paginatedAssignments = assignments.slice(startIndex, startIndex + pageSize);
    let localTypes = {};
    let localPrios = {};
    try {
        if (typeof localStorage !== 'undefined') {
            localTypes = JSON.parse(localStorage.getItem('duevinci_assignment_types') || '{}');
            localPrios = JSON.parse(localStorage.getItem('duevinci_assignment_priorities') || '{}');
        }
    } catch (e) {}

    const parentWrites = [];
    paginatedAssignments.forEach(assign => {
        const assignmentId = String(assign.id ?? '');
        const assignmentIdAttr = escapeHtml(assignmentId);
        const assignmentArg = inlineArg(assignmentId);
        const titleArg = inlineArg(assign.title || '');
        const dueDateValue = escapeHtml(assign.due_date ? String(assign.due_date).split('T')[0] : '');
        const effortValue = Number.isInteger(Number(assign.estimated_minutes)) && assign.estimated_minutes !== null
            ? escapeHtml(assign.estimated_minutes)
            : '';
        const isSubItem = Boolean(assign.parent_assignment_id)
            || String(assign.title || '').startsWith('↳')
            || (weeklyCourse && isWeeklyImportedItem(assign));
        const unitBadge = assign.unit_number ? `<span class="text-xs bg-indigo-500/10 text-indigo-500 px-1.5 py-0.5 rounded font-bold mr-1">${weeklyCourse ? 'Week' : 'Unit'} ${escapeHtml(assign.unit_number)}</span>` : '';
        const canvasBadge = assign.lms_provider === 'canvas'
            ? '<span class="text-[10px] bg-indigo-500/10 text-indigo-500 px-1.5 py-0.5 rounded font-semibold shrink-0" title="Imported from Canvas">↻ Canvas</span>'
            : '';
        const wguBadge = assign.lms_provider === 'browser_wgu'
            ? '<span class="text-[10px] bg-emerald-500/10 text-emerald-600 px-1.5 py-0.5 rounded font-semibold shrink-0" title="Imported from a WGU pacing guide">↻ WGU</span>'
            : '';
        const maestroBadge = assign.lms_provider === 'browser_maestro'
            ? '<span class="text-[10px] bg-violet-500/10 text-violet-600 px-1.5 py-0.5 rounded font-semibold shrink-0" title="Imported from a Maestro weekly course">↻ Maestro</span>'
            : '';
        const displayTitle = weeklyCourse && isWeeklyImportedItem(assign)
            ? assign.title.replace(/^\s*(?:week|wk|unit)\s*\d+\s*(?:·|•|:|-|↳)\s*/i, '')
            : assign.title;

        // Determine current type (respect local overrides & explicit assignment type over regex heuristics)
        let currentType = localTypes[assign.id] || assign.task_type || assign.type;
        if (!currentType) {
            if (/exam|final|midterm|test/i.test(assign.title)) currentType = 'exam';
            else if (/review|recap|summary|synthesis/i.test(assign.title)) currentType = 'review';
            else if (/lab|project|code/i.test(assign.title)) currentType = 'lab';
            else if (/reading|chapter|book/i.test(assign.title)) currentType = 'reading';
            else currentType = 'lesson';
        }

        // Determine current priority
        let currentPriority = localPrios[assign.id] || assign.priority || 'medium';
        if (currentPriority === 'urgent') currentPriority = 'high';
        if (currentPriority === 'normal') currentPriority = 'medium';

        const linkedSubtasks = assignments.filter((item) => String(item.parent_assignment_id || '') === String(assign.id));
        const legacyUnitLessons = assign.unit_number == null ? [] : assignments.filter((item) =>
            item.id !== assign.id
            && item.unit_number === assign.unit_number
            && (String(item.title || '').startsWith('↳') || (weeklyCourse && isWeeklyImportedItem(item)))
        );
        const childAssignments = [...new Map([...linkedSubtasks, ...legacyUnitLessons].map((item) => [item.id, item])).values()];
        const isCourseUnitHeader = /^(?:unit|week|wk|module|mod|chapter)\s*#?\d+\b/i.test(String(assign.title || '').trim());
        const isAggregateParent = !isSubItem && isCourseUnitHeader && childAssignments.length > 0;
        const isCompletedForDisplay = isAggregateParent
            ? childAssignments.every((item) => getAssignmentProgress(item) === 100)
            : Boolean(assign.is_completed);
        // The database treats 100% as complete, even if only rounding produced it.
        const progressValue = isAggregateParent
            ? Math.min(isCompletedForDisplay ? 100 : 99, Math.round(childAssignments.reduce((sum, item) => sum + getAssignmentProgress(item), 0) / childAssignments.length))
            : getAssignmentProgress(assign);

        let checkboxHtml = '';
        if (isAggregateParent) {
            const stateClasses = isCompletedForDisplay
                ? 'bg-green-500 text-white border-green-500'
                : 'bg-zinc-200 dark:bg-brand-700 text-zinc-400 border-transparent';
            checkboxHtml = `<span aria-label="${escapeHtml(displayTitle)}: ${progressValue}% through subtasks" class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border ${stateClasses}" title="Progress follows linked subtasks"><svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></span>`;
            const parentUpdates = { is_completed: isCompletedForDisplay, progress_percent: progressValue };
            if (assign.is_completed !== parentUpdates.is_completed || Number(assign.progress_percent) !== progressValue) {
                parentWrites.push({ assign, parentUpdates });
            }
        } else {
            checkboxHtml = renderAssignmentCompletionControl({ ...assign, title: displayTitle }, courseId);
        }

        const tClass = isCompletedForDisplay ? "line-through text-zinc-400 dark:text-zinc-500" : "text-zinc-800 dark:text-zinc-200 font-bold";
        const progressId = `assignmentProgress-${assignmentIdAttr}`;
        const progressHtml = `
            <div class="mt-2 flex items-center gap-2 border-t border-zinc-200/60 pt-2 dark:border-brand-700/60">
                <label for="${progressId}" class="w-20 shrink-0 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">${isAggregateParent ? 'Subtask progress' : 'Progress'}</label>
                <input id="${progressId}" type="range" min="0" max="100" step="1" value="${progressValue}" aria-label="Progress for ${escapeHtml(displayTitle)}" ${isAggregateParent ? 'disabled' : ''} oninput="this.nextElementSibling.value = this.value + '%'" onchange="updateAssignmentProgress('${assignmentArg}', this.value, '${courseArg}')" class="h-11 min-w-0 flex-1 accent-indigo-600 disabled:opacity-70">
                <output for="${progressId}" class="w-10 text-right text-[11px] font-semibold tabular-nums text-zinc-700 dark:text-zinc-200" aria-live="polite">${progressValue}%</output>
                ${isAggregateParent ? `<span class="text-[10px] text-zinc-500 dark:text-zinc-400">${childAssignments.filter((item) => getAssignmentProgress(item) === 100).length}/${childAssignments.length} lessons</span>` : (linkedSubtasks.length ? `<span class="text-[10px] text-zinc-500 dark:text-zinc-400">${linkedSubtasks.filter((item) => getAssignmentProgress(item) === 100).length}/${linkedSubtasks.length} subtasks complete</span>` : '')}
            </div>`;

        let subItemForm = '';
        let instructionsChecklistForm = '';
        if (!isSubItem) {
            subItemForm = `
                <details class="mt-2 border-t border-zinc-200/60 pt-1 dark:border-brand-700/60">
                    <summary class="flex min-h-11 cursor-pointer items-center text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Add a subtask</summary>
                    <div class="flex flex-wrap items-center gap-1.5 pb-1">
                        <input type="text" id="subInput-${assignmentIdAttr}" aria-label="Subtask title for ${escapeHtml(displayTitle)}" placeholder="Subtask title" class="h-11 min-w-[140px] flex-1 rounded border border-zinc-300 p-2 text-xs dark:border-brand-600 dark:bg-brand-900 dark:text-white">
                        <select id="subType-${assignmentIdAttr}" class="min-h-11 rounded border border-zinc-300 p-2 text-[11px] font-medium dark:border-brand-600 dark:bg-brand-900 dark:text-white" title="Subtask Type">
                            <option value="lesson">📖 Lesson</option>
                            <option value="review">📝 Review</option>
                            <option value="exam">🎯 Exam</option>
                            <option value="lab">🔬 Lab</option>
                            <option value="assignment">💻 Assign</option>
                        </select>
                        <select id="subPriority-${assignmentIdAttr}" class="min-h-11 rounded border border-zinc-300 p-2 text-[11px] font-medium dark:border-brand-600 dark:bg-brand-900 dark:text-white" title="Priority">
                            <option value="medium">⚡ Normal</option>
                            <option value="high">🔥 Urgent</option>
                            <option value="low">🌱 Low</option>
                        </select>
                        <button type="button" onclick="addSubItem('${assignmentArg}', '${courseArg}')" class="min-h-11 rounded bg-indigo-600 px-3 text-xs font-bold text-white transition hover:bg-indigo-500">Add subtask</button>
                    </div>
                </details>`;
            instructionsChecklistForm = `
                <details class="mt-2 border-t border-zinc-200/60 pt-1 dark:border-brand-700/60">
                    <summary class="flex min-h-11 cursor-pointer items-center text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Instructions &amp; checklist</summary>
                    <div class="space-y-2 pb-2">
                        <label for="assignmentInstructions-${assignmentIdAttr}" class="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Assignment instructions</label>
                        <textarea id="assignmentInstructions-${assignmentIdAttr}" rows="4" maxlength="20000" aria-label="Assignment instructions for ${escapeHtml(displayTitle)}" placeholder="Paste or write the assignment instructions here." class="min-h-24 w-full rounded border border-zinc-300 bg-white p-2 text-xs leading-relaxed dark:border-brand-600 dark:bg-brand-900 dark:text-white">${escapeHtml(assign.instructions || '')}</textarea>
                        <div class="flex flex-wrap gap-2">
                            <button type="button" onclick="saveAssignmentInstructions('${assignmentArg}')" class="min-h-11 rounded border border-zinc-300 px-3 text-xs font-semibold hover:bg-zinc-100 dark:border-brand-600 dark:hover:bg-brand-800">Save instructions</button>
                            <button type="button" onclick="draftAssignmentChecklist('${assignmentArg}')" class="min-h-11 rounded border border-indigo-300 px-3 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 dark:border-indigo-800 dark:text-indigo-300 dark:hover:bg-indigo-950/30">Extract checklist steps</button>
                        </div>
                        <label for="assignmentChecklistProposal-${assignmentIdAttr}" class="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">Review and edit up to 20 proposed steps, one per line</label>
                        <textarea id="assignmentChecklistProposal-${assignmentIdAttr}" rows="4" aria-label="Editable checklist proposals for ${escapeHtml(displayTitle)}" placeholder="Extracted steps appear here. You can also write your own." class="min-h-24 w-full rounded border border-zinc-300 bg-white p-2 text-xs leading-relaxed dark:border-brand-600 dark:bg-brand-900 dark:text-white"></textarea>
                        <button id="assignmentChecklistAdd-${assignmentIdAttr}" type="button" onclick="addAssignmentChecklistSubtasks('${assignmentArg}', '${courseArg}')" class="min-h-11 rounded bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-500">Add reviewed steps as subtasks</button>
                        <p id="assignmentChecklistStatus-${assignmentIdAttr}" class="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400" aria-live="polite"></p>
                        <p class="text-[10px] leading-relaxed text-zinc-500 dark:text-zinc-400">Step extraction runs on this device using line and sentence boundaries. Review every line; nothing is added until you choose the button above.</p>
                    </div>
                </details>`;
        }

        listEl.innerHTML += `
            <div class="p-3 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 text-xs hover:border-indigo-500/30 transition">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2 flex-1 min-w-[180px] group/title">
                        ${checkboxHtml}
                        <span class="truncate ${tClass} cursor-pointer hover:underline" title="Click or tap ✏️ to rename" onclick="editAssignmentTitlePrompt('${assignmentArg}', '${titleArg}', '${courseArg}')">${unitBadge}${escapeHtml(displayTitle)}</span>${canvasBadge}${wguBadge}${maestroBadge}
                        <button type="button" onclick="editAssignmentTitlePrompt('${assignmentArg}', '${titleArg}', '${courseArg}')" class="opacity-40 group-hover/title:opacity-100 hover:text-indigo-600 dark:hover:text-indigo-400 p-0.5 text-zinc-400 transition" title="Rename Coursework">✏️</button>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <select onchange="updateAssignmentType('${assignmentArg}', this.value, '${courseArg}')" class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 rounded px-1.5 py-0.5 text-[11px] font-medium cursor-pointer" title="Change Type">
                            <option value="lesson" ${currentType === 'lesson' ? 'selected' : ''}>📖 Lesson</option>
                            <option value="review" ${currentType === 'review' ? 'selected' : ''}>📝 Review</option>
                            <option value="exam" ${currentType === 'exam' ? 'selected' : ''}>🎯 Exam</option>
                            <option value="assignment" ${currentType === 'assignment' ? 'selected' : ''}>💻 Assign</option>
                            <option value="reading" ${currentType === 'reading' ? 'selected' : ''}>📚 Reading</option>
                            <option value="lab" ${currentType === 'lab' ? 'selected' : ''}>🔬 Lab</option>
                        </select>
                        <select onchange="updateAssignmentPriority('${assignmentArg}', this.value, '${courseArg}')" class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 rounded px-1.5 py-0.5 text-[11px] font-medium cursor-pointer ${currentPriority === 'high' ? 'text-rose-500 font-bold' : ''}" title="Change Priority">
                            <option value="high" ${currentPriority === 'high' ? 'selected' : ''}>🔥 Urgent</option>
                            <option value="medium" ${currentPriority === 'medium' ? 'selected' : ''}>⚡ Normal</option>
                            <option value="low" ${currentPriority === 'low' ? 'selected' : ''}>🌱 Low</option>
                        </select>
                        <label class="flex items-center gap-1 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">Min
                            <input type="number" min="5" max="480" step="5" value="${effortValue}" placeholder="${currentType === 'exam' ? '50' : '25'}" aria-label="Estimated minutes for ${escapeHtml(displayTitle)}" onchange="updateAssignmentEstimate('${assignmentArg}', this.value, '${courseArg}')" class="w-14 bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 rounded px-1.5 py-1 text-[11px] font-mono">
                        </label>
                        <input type="date" value="${dueDateValue}" onchange="updateAssignmentDate('${assignmentArg}', this.value, '${courseArg}')" class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer">
                        <button type="button" onclick="deleteAssignment('${assignmentArg}', '${courseArg}')" class="text-zinc-400 hover:text-rose-500 p-1 transition" title="Delete Coursework Item">✕</button>
                    </div>
                </div>
                ${renderAssignmentGradeabilityControl(assign)}
                ${subItemForm}
                ${instructionsChecklistForm}
                ${progressHtml}
            </div>`;
    });

    if (totalPages > 1) {
        let paginationHtml = '<div class="flex justify-between items-center mt-4 pt-3 border-t border-zinc-200 dark:border-brand-700 text-xs">';
        paginationHtml += `<button type="button" onclick="changeAssignmentPage('${courseArg}', ${page - 1})" ${page === 1 ? 'disabled class="opacity-40 font-bold px-2 py-1"' : 'class="font-bold text-indigo-500 hover:underline px-2 py-1"'}">&larr; Prev</button>`;
        paginationHtml += `<span class="text-zinc-400 font-medium">Page ${page} of ${totalPages}</span>`;
        paginationHtml += `<button type="button" onclick="changeAssignmentPage('${courseArg}', ${page + 1})" ${page === totalPages ? 'disabled class="opacity-40 font-bold px-2 py-1"' : 'class="font-bold text-indigo-500 hover:underline px-2 py-1"'}>Next &rarr;</button>`;
        paginationHtml += '</div>';
        listEl.innerHTML += paginationHtml;
    }

    await Promise.all(parentWrites.map(async ({ assign, parentUpdates }) => {
        try {
            const { data, error, queued } = await supabaseClient.from('assignments')
                .update(parentUpdates).eq('id', assign.id).select('id').maybeSingle();
            if (error || (!data && queued !== true)) throw error || new Error('No matching coursework item was updated.');
            Object.assign(assign, parentUpdates);
        } catch (error) {
            console.error('Could not save parent coursework progress:', error);
        }
    }));
}

export function downloadCourseNotesAsMarkdown(courseId) {
    const course = localCourses.find(c => c.id === courseId);
    if (!course) return;

    const content = `# ${course.emoji || '📚'} ${course.code} Study Notes & Scratchpad\n\n${course.scratchpad || '*No notes recorded.*'}\n\n---\n*Exported from DueVinci on ${new Date().toLocaleDateString()}*`;
    const cleanCode = course.code.replace(/[^a-zA-Z0-9_-]/g, '_');
    
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${cleanCode}_Study_Notes.md`;
    link.click();
    URL.revokeObjectURL(link.href);
}

export function filterDashboardUpNext(priority = 'all') {
    if (typeof window !== 'undefined') {
        window.activePriorityFilter = priority;
        ['all', 'high', 'medium', 'low'].forEach(p => {
            const btn = document.getElementById(`filter-priority-${p}`);
            if (btn) {
                if (p === priority) {
                    btn.className = "px-2.5 py-1 rounded-full text-xs font-bold bg-indigo-600 text-white shadow-sm transition";
                    btn.setAttribute('aria-pressed', 'true');
                } else {
                    btn.className = "px-2.5 py-1 rounded-full text-xs font-medium bg-zinc-200 dark:bg-brand-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-300 dark:hover:bg-brand-600 transition";
                    btn.setAttribute('aria-pressed', 'false');
                }
            }
        });
        loadDashboardStats();
    }
}

export async function openQuickAddModal() {
    let modal = document.getElementById('quickAddModal');
    if (!modal && typeof document !== 'undefined') {
        const div = document.createElement('div');
        div.id = 'quickAddModal';
        div.className = 'fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/60 backdrop-blur-sm hidden p-4';
        div.setAttribute('aria-hidden', 'true');
        div.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="quickAddDialogTitle" class="bg-white dark:bg-brand-800 rounded-2xl border border-zinc-200 dark:border-brand-700 w-full max-w-md p-6 shadow-2xl space-y-4">
                <div class="flex items-center justify-between pb-3 border-b border-zinc-200 dark:border-brand-700">
                    <div class="flex items-center gap-2">
                        <span class="text-xl">⚡</span>
                        <h3 id="quickAddDialogTitle" class="text-base font-bold text-zinc-900 dark:text-white">Quick Add Assignment</h3>
                    </div>
                    <button type="button" aria-label="Close Quick Add Assignment" onclick="closeQuickAddModal()" class="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 text-lg font-bold">✕</button>
                </div>
                <form id="quickAddForm" onsubmit="submitQuickAddTask(event)" class="space-y-3">
                    <div>
                        <label for="quickAddCourseSelect" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Class / Course</label>
                        <select id="quickAddCourseSelect" required onchange="updateQuickAddDateBounds(this.value)" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer">
                            <option value="">Select a class...</option>
                        </select>
                    </div>
                    <div>
                        <label for="quickAddTitle" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Assignment or Exam Title</label>
                        <input type="text" id="quickAddTitle" required placeholder="e.g. Unit 3 Quiz or Practice Exam" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500">
                    </div>
                    <div>
                        <label for="quickAddUnit" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Unit / Week # <span class="font-normal text-zinc-400">(optional)</span></label>
                        <input type="number" id="quickAddUnit" min="1" step="1" inputmode="numeric" placeholder="e.g. 3" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500">
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div>
                            <label for="quickAddType" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Type</label>
                            <select id="quickAddType" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer">
                                <option value="lesson">📖 Lesson</option>
                                <option value="review">📝 Review</option>
                                <option value="exam">🎯 Exam</option>
                                <option value="assignment">💻 Assign</option>
                                <option value="reading">📚 Reading</option>
                                <option value="lab">🔬 Lab</option>
                            </select>
                        </div>
                        <div>
                            <label for="quickAddPriority" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Priority</label>
                            <select id="quickAddPriority" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer">
                                <option value="medium">⚡ Normal</option>
                                <option value="high">🔥 Urgent</option>
                                <option value="low">🌱 Low</option>
                            </select>
                        </div>
                        <div>
                            <label for="quickAddDueDate" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Due Date</label>
                            <input type="date" id="quickAddDueDate" required class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2 text-xs focus:outline-none focus:border-indigo-500">
                        </div>
                    </div>
                    <div class="pt-2">
                        <button type="submit" id="quickAddSubmitBtn" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 rounded-lg text-xs transition shadow-sm">+ Add to Course Plan</button>
                    </div>
                    <p id="quickAddStatus" role="status" aria-live="polite" class="hidden text-xs text-red-500"></p>
                </form>
            </div>
        `;
        document.body.appendChild(div);
        div.addEventListener('click', (event) => {
            if (event.target === div) closeQuickAddModal();
        });
        div.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeQuickAddModal();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...div.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
                .filter((element) => !element.disabled && element.offsetParent !== null);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
    }

    // Dashboard users may open Quick Add before visiting Courses, so refresh
    // the cache from Supabase instead of relying only on page navigation.
    let courseLookupError = null;
    try {
        const { data: courses, error } = await supabaseClient
            .from('courses')
            .select('*')
            .order('code', { ascending: true });
        if (error) {
            courseLookupError = error;
        } else if (Array.isArray(courses)) {
            localCourses = courses;
            if (typeof window !== 'undefined') window.localCourses = localCourses;
        }
    } catch (error) {
        courseLookupError = error;
        console.warn('Quick Add course lookup notice:', error);
    }

    const select = document.getElementById('quickAddCourseSelect');
    if (select) {
        const cachedCourses = localCourses.length > 0 && courseLookupError ? localCourses : [];
        const coursesForSelect = courseLookupError ? cachedCourses : localCourses;
        const options = coursesForSelect.map((course) => {
            const label = `${course.emoji || '📚'} ${course.code || course.name || 'Untitled class'}`;
            return `<option value="${escapeHtml(String(course.id))}">${escapeHtml(label)}</option>`;
        }).join('');
        const emptyLabel = courseLookupError
            ? 'Unable to load classes — try again'
            : 'No classes found';
        select.innerHTML = `<option value="">${options ? 'Select a class...' : emptyLabel}</option>${options}`;
        select.disabled = coursesForSelect.length === 0;
        updateQuickAddDateBounds(select.value);
    }

    const modalEl = document.getElementById('quickAddModal');
    if (modalEl) {
        if (modalEl.classList.contains('hidden')) lastQuickAddTrigger = document.activeElement;
        modalEl.classList.remove('hidden');
        modalEl.setAttribute('aria-hidden', 'false');
        document.getElementById('quickAddStatus')?.classList.add('hidden');
        const focusCourseSelect = () => document.getElementById('quickAddCourseSelect')?.focus();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusCourseSelect);
        else focusCourseSelect();
    }
}

export function closeQuickAddModal() {
    const modalEl = document.getElementById('quickAddModal');
    if (modalEl) {
        modalEl.classList.add('hidden');
        modalEl.setAttribute('aria-hidden', 'true');
    }
    if (lastQuickAddTrigger && typeof lastQuickAddTrigger.focus === 'function') lastQuickAddTrigger.focus();
    lastQuickAddTrigger = null;
}

function setQuickAddStatus(message, tone = 'error') {
    const status = document.getElementById('quickAddStatus');
    if (!status) return;
    status.textContent = message;
    status.className = `text-xs ${tone === 'success' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}`;
    status.classList.remove('hidden');
}

export async function submitQuickAddTask(event) {
    if (event) event.preventDefault();
    const courseId = document.getElementById('quickAddCourseSelect')?.value;
    const title = document.getElementById('quickAddTitle')?.value.trim();
    const unitInput = document.getElementById('quickAddUnit')?.value;
    const dueDate = document.getElementById('quickAddDueDate')?.value;
    const priority = document.getElementById('quickAddPriority')?.value || 'medium';
    const taskType = document.getElementById('quickAddType')?.value || 'lesson';

    if (!courseId || !title || !dueDate) {
        setQuickAddStatus('Choose a class, enter a title, and select a due date.');
        return;
    }
    const selectedCourse = localCourses.find((course) => course.id === courseId);
    if (selectedCourse && !isDateWithinCourseWindow(dueDate, selectedCourse)) {
        setQuickAddStatus('Choose a due date inside this class and term date range.');
        return;
    }

    let user;
    try {
        user = await getPlannerUser();
    } catch (error) {
        setQuickAddStatus(`Could not verify your account: ${error.message || 'Please try again.'}`);
        return;
    }
    if (!user) {
        setQuickAddStatus('Please sign in before adding a task.');
        return;
    }

    const parsedUnit = parseInt(unitInput, 10);
    const inferredUnit = getUnitNumber(title);
    const unitNumber = Number.isInteger(parsedUnit) && parsedUnit > 0
        ? parsedUnit
        : (inferredUnit > 0 ? inferredUnit : null);

    const newAssignment = {
        course_id: courseId,
        user_id: user.id,
        title: title.startsWith('↳') ? title : `↳ ${title}`,
        due_date: dueDate,
        task_type: taskType,
        type: taskType,
        priority: priority,
        is_completed: false
    };
    if (unitNumber) newAssignment.unit_number = unitNumber;

    const submitButton = document.getElementById('quickAddSubmitBtn');
    if (submitButton?.disabled) return;
    const originalSubmitLabel = submitButton?.textContent || '+ Add to Course Plan';
    if (submitButton) {
        submitButton.disabled = true;
        submitButton.textContent = 'Adding…';
    }

    try {
        const { error } = await supabaseClient.from('assignments').insert([newAssignment]);
        if (error) {
            setQuickAddStatus(`Could not add this task: ${error.message || 'Please try again.'}`);
            return;
        }
        closeQuickAddModal();
    } catch (error) {
        setQuickAddStatus(`Could not add this task: ${error.message || 'Please try again.'}`);
        return;
    } finally {
        if (submitButton) {
            submitButton.disabled = false;
            submitButton.textContent = originalSubmitLabel;
        }
    }
    
    // Refresh stats and study plan
    loadDashboardStats();
    if (window.renderStudyPlanDashboardWidget) {
        window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
    }
}

// Bind to window for HTML event handlers
if (typeof window !== 'undefined') {
    window.loadDashboardStats = loadDashboardStats;
    window.celebrateRunner = celebrateRunner;
    window.submitCourseForm = submitCourseForm;
    window.initCourseForm = initCourseForm;
    window.loadCoursesPage = loadCoursesPage;
    window.renderTermFolders = renderTermFolders;
    window.renderAlphabeticals = renderAlphabeticals;
    window.toggleArchivedTerms = toggleArchivedTerms;
    window.filterCourses = filterCourses;
    window.selectVisibleCourses = selectVisibleCourses;
    window.toggleCourseSelection = toggleCourseSelection;
    window.clearSelectedCourses = clearSelectedCourses;
    window.moveSelectedCoursesToTerm = moveSelectedCoursesToTerm;
    window.handleDragStart = handleDragStart;
    window.allowDrop = allowDrop;
    window.handleDropToTerm = handleDropToTerm;
    window.updateCourseTerm = updateCourseTerm;
    window.updateQuickAddDateBounds = updateQuickAddDateBounds;
    window.createNewTermFolder = createNewTermFolder;
    window.showTermRolloverForm = showTermRolloverForm;
    window.rolloverTermToNextTerm = rolloverTermToNextTerm;
    window.openTermModal = openTermModal;
    window.closeTermModal = closeTermModal;
    window.saveCurrentTermDateRange = saveCurrentTermDateRange;
    window.restoreCurrentTermFolder = restoreCurrentTermFolder;
    window.deleteCurrentTermFolder = deleteCurrentTermFolder;
    window.openCourseModal = openCourseModal;
    window.closeCourseModal = closeCourseModal;
    window.switchCourseTab = switchCourseTab;
    window.renderStaticCoursePanels = renderStaticCoursePanels;
    window.addCourseResourceLink = addCourseResourceLink;
    window.removeCourseResourceLink = removeCourseResourceLink;
    window.saveCourseScratchpad = saveCourseScratchpad;
    window.updateScratchpadPreview = updateScratchpadPreview;
    window.downloadCourseNotesAsMarkdown = downloadCourseNotesAsMarkdown;
    window.filterDashboardUpNext = filterDashboardUpNext;
    window.openQuickAddModal = openQuickAddModal;
    window.closeQuickAddModal = closeQuickAddModal;
    window.submitQuickAddTask = submitQuickAddTask;
    window.getCoursePacingProfile = getCoursePacingProfile;
    window.getCoursePacingUpdates = getCoursePacingUpdates;
    window.submitEditCourseForm = submitEditCourseForm;
    window.buildSequencePlanUpdates = buildSequencePlanUpdates;
    window.planCourseworkInSequence = planCourseworkInSequence;
    window.parseSyllabusPDF = parseSyllabusPDF;
    window.parseLessonsImage = parseLessonsImage;
    window.deleteCurrentCourse = deleteCurrentCourse;
    window.rescheduleOverdueToThisWeek = rescheduleOverdueToThisWeek;
    window.toggleCourseComplete = toggleCourseComplete;
    window.toggleAssignment = toggleAssignment;
    window.updateAssignmentProgress = updateAssignmentProgress;
    window.updateAssignmentRecurrenceControls = updateAssignmentRecurrenceControls;
    window.updateAssignmentDate = updateAssignmentDate;
    window.updateAssignmentPriority = updateAssignmentPriority;
    window.updateAssignmentEstimate = updateAssignmentEstimate;
    window.toggleAssignmentGradeable = toggleAssignmentGradeable;
    window.updateAssignmentType = updateAssignmentType;
    window.updateAssignmentTitle = updateAssignmentTitle;
    window.editAssignmentTitlePrompt = editAssignmentTitlePrompt;
    window.deleteAssignment = deleteAssignment;
    window.submitAddAssignment = submitAddAssignment;
    window.addSubItem = addSubItem;
    window.saveAssignmentInstructions = saveAssignmentInstructions;
    window.draftAssignmentChecklist = draftAssignmentChecklist;
    window.addAssignmentChecklistSubtasks = addAssignmentChecklistSubtasks;
    window.changeAssignmentPage = changeAssignmentPage;
    window.loadAssignments = loadAssignments;
}
