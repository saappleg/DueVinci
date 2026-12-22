// --- WALKTHROUGH & WHAT'S NEW CHANGELOG MODAL MODULE ---
import { getBasePath, getCurrentPageName, getTourCookie, setTourCookie } from './utils.js';
import { supabaseClient } from './config.js';

const ONBOARDING_KEY = 'duevinci_onboarding_v1';
// Each feature drop uses a versioned dismissal marker so students see the
// latest release notes once after the app updates.
export const WHATS_NEW_VERSION = '2.8.0';
const WHATS_NEW_SEEN_KEY = 'duevinci_whats_new_seen';
const WHATS_NEW_SEEN_VALUE = `v${WHATS_NEW_VERSION}`;
const WHATS_NEW_ITEMS = [
    ['Nursing Hub', 'Track rotations and skills, practice fictional care plans and dosage arithmetic, and review anatomy and flashcards. Do not enter real patient information.'],
    ['More Useful Grades and GPA Estimates', 'Use weighted grade categories, estimate a target score, and calculate a credit-weighted GPA. Compare recent grades and term trends.'],
    ['Plan Coursework in Smaller Steps', 'Repeat coursework, split assignments into subtasks, track partial progress, and turn instructions into editable checklist proposals. Take timed mock exams from your notes and exchange flashcards as Anki text or CSV.'],
    ['Connect Calendars and Plan from Events', 'Pro can import read-only events from configured Google Calendar and Outlook connections, and SNHU Brightspace feeds. Convert a calendar event into an assignment when you choose.'],
    ['More Context for Study Support', 'Socratic Tutor can return checked excerpts from selected course materials. Optional Canvas refresh and posted-grade alerts help you keep imported coursework current.'],
    ['Personalized Study Estimates', 'Opt in to Pro study-plan estimates based on recent focus sessions and completed coursework. Clear this history in Settings at any time.'],
    ['Move into a New Term', 'Copy course setup into a new term while the original term, assignments, and lesson progress stay in place. Calendar events converted to assignments remain on the calendar.'],
];
const COURSEWORK_IMPORTER_REPO = 'https://github.com/saappleg/duevinci-coursework-importer';
const IMPORTER_POLL_SUBMITTED_KEY = 'duevinci_importer_beta_poll_submitted_v2';
const IMPORTER_BETA_DISMISSED_KEY = 'duevinci_importer_beta_dismissed_v2';
const tourModalReturnFocus = new WeakMap();
const tourModalClosers = new WeakMap();

function isVisibleFocusTarget(target) {
    if (!target?.isConnected || target === document.body || target === document.documentElement || typeof target.focus !== 'function' || target.closest?.('.hidden, [aria-hidden="true"]')) return false;
    return typeof target.getClientRects !== 'function' || target.getClientRects().length > 0;
}

function closeOtherDialogs(activeModal) {
    const settings = document.getElementById('settingsModal');
    if (settings && !settings.classList.contains('hidden')) window.closeSettingsModal?.();
    const support = document.getElementById('supportModal');
    if (support && !support.classList.contains('hidden')) window.closeSupportModal?.();

    document.querySelectorAll('#firstRunOnboarding, #whatsNewModal, #importerBetaModal').forEach((modal) => {
        if (modal === activeModal || modal.classList.contains('hidden')) return;
        const close = tourModalClosers.get(modal);
        if (close) close();
        else hideTourModal(modal);
    });
}

function showTourModal(modal, closeModal) {
    if (!modal) return;
    closeOtherDialogs(modal);
    if (modal.classList.contains('hidden')) {
        const activeTarget = document.activeElement;
        tourModalReturnFocus.set(modal, isVisibleFocusTarget(activeTarget) ? activeTarget : null);
    }
    tourModalClosers.set(modal, closeModal);
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    modal.inert = false;
    const dialog = modal.querySelector('[role="dialog"]');
    if (dialog && !dialog.hasAttribute('tabindex')) dialog.tabIndex = -1;
    if (modal.dataset.a11yBound !== 'true') {
        modal.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeModal();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...modal.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
                .filter((element) => !element.disabled && element.offsetParent !== null && !element.closest('[aria-hidden="true"], .hidden'));
            if (!focusable.length) {
                event.preventDefault();
                modal.querySelector('[role="dialog"]')?.focus();
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const activeIndex = focusable.indexOf(document.activeElement);
            if (event.shiftKey && activeIndex <= 0) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && (activeIndex === focusable.length - 1 || activeIndex === -1)) {
                event.preventDefault();
                first.focus();
            }
        });
        modal.dataset.a11yBound = 'true';
    }
    const focusTarget = modal.querySelector('[data-modal-initial-focus]')
        || modal.querySelector('[data-modal-close]')
        || modal.querySelector('button:not([disabled]), a[href]');
    if (focusTarget) {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => {
            if (!modal.classList.contains('hidden') && modal.contains(focusTarget)) focusTarget.focus();
        });
        else focusTarget.focus();
    }
}

function hideTourModal(modal) {
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    modal.inert = true;
    const trigger = tourModalReturnFocus.get(modal);
    if (isVisibleFocusTarget(trigger)) {
        trigger.focus();
    } else {
        const fallback = [...document.querySelectorAll('#dashboardGrid h1, #dashboardGrid h2, main h1, main h2')]
            .find(isVisibleFocusTarget);
        if (fallback) {
            fallback.tabIndex = -1;
            fallback.focus({ preventScroll: true });
        } else if (modal.contains?.(document.activeElement)) {
            document.activeElement?.blur?.();
        }
    }
    tourModalReturnFocus.delete(modal);
}

function onboardingKey(user) { return `${ONBOARDING_KEY}:${user?.id || 'guest'}`; }

export function showFirstRunOnboarding(user) {
    if (typeof document === 'undefined' || getCurrentPageName() !== 'index' || !user?.id) return false;
    try {
        if (localStorage.getItem(onboardingKey(user))) return false;
    } catch { /* The onboarding can still be dismissed for this visit. */ }
    if (document.getElementById('firstRunOnboarding')) return true;
    const modal = document.createElement('div');
    modal.id = 'firstRunOnboarding';
    modal.className = 'fixed inset-0 z-[70] hidden flex items-start justify-center overflow-y-auto bg-zinc-950/65 px-3 py-3 sm:items-center sm:p-4';
    modal.setAttribute('aria-hidden', 'true');
    modal.innerHTML = `
        <section role="dialog" aria-modal="true" aria-labelledby="onboardingTitle" aria-describedby="onboardingDescription" tabindex="-1" class="onboarding-setup-dialog my-auto flex max-h-[calc(100vh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-brand-600 dark:bg-brand-800">
            <header class="shrink-0 border-b border-zinc-200 bg-zinc-50 px-4 py-5 dark:border-brand-700 dark:bg-brand-900 sm:px-6">
                <h2 id="onboardingTitle" data-modal-initial-focus tabindex="-1" class="text-xl font-bold text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:text-white dark:focus-visible:ring-offset-brand-900">Set up your study space</h2>
                <p id="onboardingDescription" class="mt-1 text-sm text-zinc-600 dark:text-zinc-300">Start with the classes and coursework you want to track.</p>
            </header>
            <div class="onboarding-setup-steps min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6">
                <ol class="divide-y divide-zinc-200 text-sm text-zinc-700 dark:divide-brand-700 dark:text-zinc-200">
                    <li class="flex items-center justify-between gap-3 py-3"><span class="min-w-0"><strong class="block">Add a class</strong><span class="text-xs text-zinc-500 dark:text-zinc-400">Create a home for your coursework.</span></span><button type="button" id="onboardingAddClass" class="min-h-[44px] shrink-0 px-3 text-sm font-bold text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-300">Open</button></li>
                    <li class="flex items-center justify-between gap-3 py-3"><span class="min-w-0"><strong class="block">Import a syllabus</strong><span class="text-xs text-zinc-500 dark:text-zinc-400">Let DueVinci build your plan from it.</span></span><button type="button" id="onboardingImportSyllabus" class="min-h-[44px] shrink-0 px-3 text-sm font-bold text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-300">Open</button></li>
                    <li class="flex items-center justify-between gap-3 py-3"><span class="min-w-0"><strong class="block">Choose your workspace</strong><span class="text-xs text-zinc-500 dark:text-zinc-400">Hide cards and arrange your dashboard.</span></span><button type="button" id="onboardingWorkspace" class="min-h-[44px] shrink-0 px-3 text-sm font-bold text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-300">Open</button></li>
                    <li class="flex items-center justify-between gap-3 py-3"><span class="min-w-0"><strong class="block">Try Study Companion</strong><span class="text-xs text-zinc-500 dark:text-zinc-400">Ask for guided help in a course context.</span></span><button type="button" id="onboardingTutor" class="min-h-[44px] shrink-0 px-3 text-sm font-bold text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-300">Open</button></li>
                </ol>
            </div>
            <div class="onboarding-setup-footer flex shrink-0 flex-col gap-2 border-t border-zinc-200 p-4 dark:border-brand-700 sm:flex-row sm:justify-end sm:p-6">
                <button type="button" id="onboardingTour" class="min-h-[44px] rounded-lg border border-zinc-300 px-4 py-2 text-sm font-semibold text-zinc-800 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-white dark:hover:bg-brand-700">Take the quick tour</button>
                <button type="button" id="onboardingDismiss" data-modal-close class="min-h-[44px] rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-800">I’ll set this up later</button>
            </div>
        </section>`;
    document.body.appendChild(modal);
    const finish = () => {
        try { localStorage.setItem(onboardingKey(user), 'true'); } catch { /* The dialog can still close for this visit. */ }
        hideTourModal(modal);
        modal.remove();
    };
    showTourModal(modal, finish);
    modal.addEventListener('click', (event) => {
        if (event.target === modal) finish();
    });
    const navigateTo = (route) => {
        const path = `${getBasePath()}${route}`;
        if (typeof window.navigateApp === 'function') return window.navigateApp(path);
        window.location.href = path;
    };
    document.getElementById('onboardingAddClass')?.addEventListener('click', () => { finish(); navigateTo('courses/index.html'); });
    document.getElementById('onboardingImportSyllabus')?.addEventListener('click', () => { finish(); navigateTo('courses/index.html'); });
    document.getElementById('onboardingWorkspace')?.addEventListener('click', () => { finish(); window.openSettingsModal?.(); window.switchSettingsTab?.('appearance'); });
    document.getElementById('onboardingTutor')?.addEventListener('click', () => { finish(); navigateTo('tutor/index.html'); });
    document.getElementById('onboardingTour')?.addEventListener('click', () => { finish(); startWalkthrough(false); });
    document.getElementById('onboardingDismiss')?.addEventListener('click', finish);
    return true;
}

export function showDashboardStartupNotice(user) {
    if (typeof document === 'undefined' || getCurrentPageName() !== 'index' || !user?.id) return;
    if (showFirstRunOnboarding(user)) return;
    let onboardingSeen = false;
    let whatsNewSeen = false;
    try {
        onboardingSeen = localStorage.getItem(onboardingKey(user)) === 'true';
        whatsNewSeen = localStorage.getItem(WHATS_NEW_SEEN_KEY) === WHATS_NEW_SEEN_VALUE;
    } catch { return; }
    if (!onboardingSeen || whatsNewSeen) return;
    const userId = user.id;
    setTimeout(() => {
        if (window.currentUser?.id !== userId || getCurrentPageName() !== 'index') return;
        if (document.querySelector('#settingsModal:not(.hidden), #supportModal:not(.hidden), #firstRunOnboarding:not(.hidden)')) return;
        openWhatsNewModal();
    }, 700);
}

export function startWalkthrough(manualStart = false) {
    if (typeof window === 'undefined' || typeof window.driver === 'undefined') return;

    if (manualStart) {
        setTourCookie('duevinci_tour_done', '', -1);
    }

    const driverFunc = window.driver.js ? window.driver.js.driver : window.driver;
    if (!driverFunc) return;
    const page = getCurrentPageName();

    let steps = [];

    if (page === 'index' || page === 'index.html') {
        steps = [
            { popover: { title: 'Welcome to DueVinci!', description: 'Your streamlined academic command center. Let’s explore your key tools.' } },
            { element: 'aside nav', popover: { title: '1. Navigation Bar', description: 'Quickly toggle between Dashboard, Classes, Grades, and Calendar.', side: "right" } },
            { element: '#timerContent', popover: { title: '2. Focus Timer', description: 'Run Pomodoro study blocks. When the sidebar collapses, this stays visible as a floating widget on your screen.', side: "right" } },
            { element: '#upNextList', popover: { title: '3. Up Next Deadlines', description: 'Shows chronological upcoming lessons across all your classes. Click any checkmark when you finish a lesson.', side: "top" } },
            { element: '#goalsList', popover: { title: '4. Completion Goals', description: 'Live progress bars calculate your total course completion automatically as you check off items.', side: "top" } },
            { element: 'a[href*="courses"]', popover: { title: 'Next: Adding Coursework', description: 'Head to the Classes page next to add courses and import syllabi via AI.', side: "right" } }
        ];
    } else if (page === 'courses' || page === 'courses.html') {
        steps = [
            { popover: { title: 'Class & Syllabus Center', description: 'Here is where you set up your classes and automatically parse coursework.' } },
            { element: '#courseForm', popover: { title: '1. Add a Class', description: 'Pick an emoji, type your course code (e.g. CS101), select a color badge, and click Add.', side: "bottom" } },
            { element: '#termFoldersGrid', popover: { title: '2. Term Folders', description: 'Create folders for your semesters, set their date ranges, and choose a term from each class row to organize your courses.', side: "top" } },
            { element: '#alphabeticalCourseList', popover: { title: '3. Syllabus & AI Scanner', description: 'Click any class card to open its modal. You can upload a PDF syllabus or a screenshot of lessons to let Gemini AI build your schedule automatically. Choose which coursework appears in Grades with the Include in Grades checkbox.', side: "top" } }
        ];
    } else if (page === 'grades' || page === 'grades.html') {
        steps = [
            { popover: { title: 'Academic Performance', description: 'Keep track of course averages and calculate your cumulative GPA in real-time.' } },
            { element: '#gpaBadgeContainer', popover: { title: '1. Cumulative GPA', description: 'Your overall GPA is dynamically calculated and pinned in the top header. You can switch between 4.0 and 5.0 scales in Settings.', side: "bottom" } },
            { element: '#gradesContainer', popover: { title: '2. Entering Grades', description: 'Choose coursework from the Classes page with Include in Grades, then enter its percentage here. Check "Exclude" for pass/fail assignments. Hide completed classes in Settings to remove them from grade totals.', side: "top" } }
        ];
    } else if (page === 'calendar' || page === 'calendar.html') {
        steps = [
            { popover: { title: 'Master Schedule', description: 'A unified timeline of all your deadlines and study events.' } },
            { element: '#calendar', popover: { title: '1. Due Dates & Events', description: 'Coursework targets show up here automatically. Click any assignment event to mark it complete immediately.', side: "top" } },
            { element: 'button[onclick="openEventModal()"]', popover: { title: '2. Custom Events', description: 'Add your own exams, study group meetings, or project deadlines.', side: "bottom" } },
            { element: 'button[onclick="exportToICS()"]', popover: { title: '3. Calendar Export (.ics)', description: 'Download your entire schedule as an .ics file to sync with Apple Calendar, Google Calendar, or Outlook.', side: "bottom" } }
        ];
    }

    if (steps.length === 0) return;

    const driverObj = driverFunc({
        showProgress: true,
        allowClose: true,
        steps: steps,
        onDestroyStarted: () => {
            setTourCookie('duevinci_tour_done', 'true');
            if (typeof updateTourButtonVisibility === 'function') updateTourButtonVisibility();
            if (driverObj && typeof driverObj.destroy === 'function') driverObj.destroy();
        },
        onDestroyed: () => {
            setTourCookie('duevinci_tour_done', 'true');
            if (typeof updateTourButtonVisibility === 'function') updateTourButtonVisibility();
        }
    });

    driverObj.drive();
}

export function updateTourButtonVisibility() {
    if (typeof document === 'undefined') return;
    const isDone = Boolean(getTourCookie('duevinci_tour_done'));
    document.querySelectorAll('#interactiveTourSidebarBtn').forEach(btn => {
        if (isDone) {
            btn.classList.add('hidden');
        } else {
            btn.classList.remove('hidden');
        }
    });
}

export function replayTourFromSettings() {
    if (typeof window.closeSettingsModal === 'function') window.closeSettingsModal();
    setTourCookie('duevinci_tour_done', '', -1);
    updateTourButtonVisibility();
    setTimeout(() => {
        startWalkthrough(true);
    }, 200);
}

export function ensureWhatsNewModalExists() {
    if (typeof document === 'undefined' || document.getElementById('whatsNewModal')) return;
    const div = document.createElement('div');
    div.id = 'whatsNewModal';
    div.className = 'fixed inset-0 z-50 hidden flex items-start justify-center overflow-y-auto bg-zinc-900/70 px-3 py-3 sm:items-center sm:p-4';
    div.setAttribute('aria-hidden', 'true');
    div.innerHTML = `
        <section role="dialog" aria-modal="true" aria-labelledby="whatsNewTitle" tabindex="-1" class="my-auto flex max-h-[calc(100vh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-brand-600 dark:bg-brand-800">
            <header class="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-zinc-50 p-4 dark:border-brand-700 dark:bg-brand-900 sm:p-6">
                <div>
                    <h2 id="whatsNewTitle" class="text-lg font-bold text-zinc-900 dark:text-white">What's New in DueVinci</h2>
                    <p class="text-xs text-zinc-600 dark:text-zinc-400">Version ${WHATS_NEW_VERSION}</p>
                </div>
                <button type="button" data-modal-close aria-label="Close What's New" onclick="closeWhatsNewModal()" class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-zinc-600 hover:bg-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-300 dark:hover:bg-brand-700">✕</button>
            </header>
            <div class="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 text-xs sm:p-6">
                ${WHATS_NEW_ITEMS.map(([title, description]) => `<section class="border-b border-zinc-200 pb-3 last:border-0 last:pb-0 dark:border-brand-700"><h3 class="text-sm font-semibold text-zinc-900 dark:text-white">${title}</h3><p class="mt-1 leading-relaxed text-zinc-600 dark:text-zinc-300">${description}</p></section>`).join('')}
            </div>
            <footer class="flex shrink-0 justify-end border-t border-zinc-200 bg-zinc-50 p-4 dark:border-brand-700 dark:bg-brand-900">
                <button type="button" data-modal-close onclick="closeWhatsNewModal()" class="min-h-[44px] w-full rounded-lg bg-indigo-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-900">Close</button>
            </footer>
        </section>
    `;
    document.body.appendChild(div);
    div.addEventListener('click', (event) => {
        if (event.target === div) closeWhatsNewModal();
    });
}

export function ensureImporterBetaModalExists() {
    if (typeof document === 'undefined' || document.getElementById('importerBetaModal')) return;
    const div = document.createElement('div');
    div.id = 'importerBetaModal';
    div.className = 'fixed inset-0 z-[65] hidden flex items-start justify-center overflow-y-auto bg-zinc-900/70 px-3 py-3 sm:items-center sm:p-4';
    div.setAttribute('aria-hidden', 'true');
    div.innerHTML = `
        <section role="dialog" aria-modal="true" aria-labelledby="importerBetaTitle" tabindex="-1" class="my-auto max-h-[calc(100vh-1.5rem)] w-full max-w-lg overflow-y-auto overscroll-contain rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-brand-600 dark:bg-brand-800">
            <header class="flex items-start justify-between gap-3 border-b border-zinc-200 bg-zinc-50 p-4 dark:border-brand-700 dark:bg-brand-900 sm:p-6">
                <div>
                    <p class="text-xs font-semibold text-zinc-500 dark:text-zinc-400">Browser extension beta</p>
                    <h2 id="importerBetaTitle" class="mt-1 text-xl font-bold text-zinc-900 dark:text-white">Import coursework from WGU or Maestro</h2>
                </div>
                <button type="button" data-modal-close aria-label="Close importer beta announcement" onclick="closeImporterBetaModal()" class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-zinc-600 hover:bg-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-300 dark:hover:bg-brand-700">✕</button>
            </header>
            <div class="space-y-4 p-6 text-sm text-zinc-600 dark:text-zinc-300">
                <p>Try the Chrome beta to bring in pacing guides, weekly units, lessons, syllabus details, and course dates from the school page you already have open.</p>
                <p class="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">The importer previews everything before it reaches DueVinci. It does not open exams or activities automatically.</p>
                <div class="flex flex-wrap items-center gap-3 pt-1">
                    <a href="${COURSEWORK_IMPORTER_REPO}" target="_blank" rel="noopener noreferrer" class="inline-flex min-h-[44px] items-center rounded-lg bg-indigo-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">Open importer beta</a>
                    <button type="button" onclick="closeImporterBetaModal()" class="min-h-[44px] rounded-lg border border-zinc-300 px-4 py-2.5 text-sm font-semibold text-zinc-700 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-700">Not now</button>
                </div>
            </div>
        </section>`;
    document.body.appendChild(div);
    div.addEventListener('click', (event) => {
        if (event.target === div) closeImporterBetaModal();
    });
}

export function openImporterBetaModal() {
    ensureImporterBetaModalExists();
    showTourModal(document.getElementById('importerBetaModal'), closeImporterBetaModal);
}

export function closeImporterBetaModal() {
    try { localStorage.setItem(IMPORTER_BETA_DISMISSED_KEY, 'true'); } catch { /* The modal still closes when storage is unavailable. */ }
    hideTourModal(document.getElementById('importerBetaModal'));
}

export function checkImporterBetaOnLaunch() {
    const page = getCurrentPageName();
    if (page !== 'index' && page !== 'index.html' && page !== '') return;
    if (typeof localStorage !== 'undefined' && localStorage.getItem(IMPORTER_BETA_DISMISSED_KEY) === 'true') return;
    setTimeout(openImporterBetaModal, 1500);
}

export function hydrateImporterPoll() {
    const card = document.getElementById('importerPollCard');
    const button = document.getElementById('submitImporterPoll');
    const status = document.getElementById('importerPollStatus');
    if (!card || !button || !status) return;
    const submitted = typeof localStorage !== 'undefined' && localStorage.getItem(IMPORTER_POLL_SUBMITTED_KEY) === 'true';
    if (submitted) {
        card.classList.add('hidden');
        return;
    }
    button.addEventListener('click', submitImporterPoll);
}

async function submitImporterPoll() {
    const selected = [...document.querySelectorAll('input[name="importerPreference"]:checked')].map((input) => input.value);
    const card = document.getElementById('importerPollCard');
    const button = document.getElementById('submitImporterPoll');
    const status = document.getElementById('importerPollStatus');
    if (!selected.length || !button || !status) {
        if (status) status.textContent = 'Choose at least one option.';
        return;
    }
    button.disabled = true;
    status.textContent = 'Submitting…';
    const { error } = await supabaseClient.from('extension_beta_poll_votes').insert({ preference: selected[0], preferences: selected });
    if (error) {
        button.disabled = false;
        status.textContent = 'Vote could not be saved yet. Please try again later.';
        return;
    }
    if (typeof localStorage !== 'undefined') localStorage.setItem(IMPORTER_POLL_SUBMITTED_KEY, 'true');
    if (card) {
        card.classList.add('opacity-0', 'transition-opacity', 'duration-300');
        setTimeout(() => card.classList.add('hidden'), 300);
    }
}

export function openWhatsNewModal() {
    ensureWhatsNewModalExists();
    const m = document.getElementById('whatsNewModal');
    showTourModal(m, closeWhatsNewModal);
}

export function closeWhatsNewModal() {
    try { localStorage.setItem(WHATS_NEW_SEEN_KEY, WHATS_NEW_SEEN_VALUE); } catch { /* The modal still closes when storage is unavailable. */ }
    const m = document.getElementById('whatsNewModal');
    hideTourModal(m);
}

export function checkWhatsNewOnLaunch() {
    showDashboardStartupNotice(typeof window !== 'undefined' ? window.currentUser : null);
}

// Bind to window for HTML inline handlers
if (typeof window !== 'undefined') {
    window.showFirstRunOnboarding = showFirstRunOnboarding;
    window.startWalkthrough = startWalkthrough;
    window.updateTourButtonVisibility = updateTourButtonVisibility;
    window.replayTourFromSettings = replayTourFromSettings;
    window.ensureWhatsNewModalExists = ensureWhatsNewModalExists;
    window.openWhatsNewModal = openWhatsNewModal;
    window.closeWhatsNewModal = closeWhatsNewModal;
    window.checkWhatsNewOnLaunch = checkWhatsNewOnLaunch;
    window.ensureImporterBetaModalExists = ensureImporterBetaModalExists;
    window.openImporterBetaModal = openImporterBetaModal;
    window.closeImporterBetaModal = closeImporterBetaModal;
    window.checkImporterBetaOnLaunch = checkImporterBetaOnLaunch;
    window.submitImporterPoll = submitImporterPoll;
}
