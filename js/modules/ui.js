import { supabaseClient } from './config.js';
import { currentUser } from './auth.js';
import { fireConfetti, getBasePath } from './utils.js';
import { DEGREE_THEMES, getDegreeTheme } from './degreeThemes.js';
import { uploadProfileAvatar, removeProfileAvatar, getProfileDisplayName, saveProfileDisplayName, getProfileEasterEgg, setProfileEasterEgg } from './profileAvatar.js';
import { refreshReminderSettings } from './reminders.js';
import { applySubscriptionCatalog, clearSubscriptionSnapshot } from './subscription.js';
import { clearOfflineUserData } from './offlineDb.js';
import { getWeekStartDay, getWeekStartDayIndex, setWeekStartDay } from './weekPreferences.js';
import { initializePreferenceSync, stopPreferenceSync } from './preferences.js';

const WORKSPACE_FEATURES = new Set(['timer', 'grades', 'calendar', 'tutor', 'nursing_hub', 'academics', 'today_focus', 'daily_brief', 'up_next', 'goals', 'study_plan', 'reminders', 'weekly_review']);
const DASHBOARD_WIDGET_ORDER_KEY = 'duevinci_dashboard_widget_order';
const DASHBOARD_WIDGETS = [
    ['today_focus', 'Today’s focus'],
    ['daily_brief', 'Pro Daily Brief'],
    ['up_next', 'Up Next'],
    ['goals', 'Goals & completion'],
    ['study_plan', 'Study plan'],
    ['reminders', 'Upcoming reminders'],
    ['weekly_review', 'Weekly review'],
];

const modalReturnFocus = new WeakMap();
const sidebarReturnFocus = new WeakMap();
const sidebarFocusableSelector = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function getVisibleSidebarFocusables(sidebar) {
    if (!sidebar || typeof sidebar.querySelectorAll !== 'function') return [];
    return [...sidebar.querySelectorAll(sidebarFocusableSelector)].filter((element) => (
        !element.disabled
        && element.getAttribute?.('aria-hidden') !== 'true'
        && !element.closest?.('.hidden')
        && element.offsetParent !== null
    ));
}

export function focusFirstSidebarElement(sidebar) {
    if (!sidebar) return null;
    const first = getVisibleSidebarFocusables(sidebar)[0];
    if (first) {
        first.focus();
        return first;
    }
    sidebar.tabIndex = -1;
    sidebar.focus?.();
    return sidebar;
}

export function trapSidebarTabKey(sidebar, event, activeElement = typeof document !== 'undefined' ? document.activeElement : null) {
    if (!sidebar || event?.key !== 'Tab') return false;
    const focusable = getVisibleSidebarFocusables(sidebar);
    if (!focusable.length) {
        event.preventDefault();
        sidebar.focus?.();
        return true;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const activeOutsideSidebar = !sidebar.contains(activeElement);
    if (event.shiftKey && (activeElement === first || activeOutsideSidebar)) {
        event.preventDefault();
        last.focus();
        return true;
    }
    if (!event.shiftKey && (activeElement === last || activeOutsideSidebar)) {
        event.preventDefault();
        first.focus();
        return true;
    }
    return false;
}

function bindSidebarKeyboard(sidebar) {
    if (sidebar.dataset.sidebarKeyboardBound === 'true') return;
    sidebar.addEventListener('keydown', (event) => {
        const isMobileOpen = typeof window !== 'undefined'
            && window.matchMedia('(max-width: 1023px)').matches
            && !sidebar.classList.contains('-translate-x-full')
            && !sidebar.inert;
        const visibleDialogOutsideSidebar = [...document.querySelectorAll('#settingsModal, #supportModal, #canvasSyncModal, [role="dialog"]')]
            .some((dialog) => !dialog.closest('.hidden')
                && dialog.getAttribute('aria-hidden') !== 'true'
                && !sidebar.contains(dialog));
        if (!isMobileOpen || visibleDialogOutsideSidebar) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            toggleSidebar(false);
            return;
        }
        trapSidebarTabKey(sidebar, event);
    });
    sidebar.dataset.sidebarKeyboardBound = 'true';
}

function showAccessibleModal(modal, closeModal) {
    if (!modal) return;
    if (modal.classList.contains('hidden')) modalReturnFocus.set(modal, document.activeElement);
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    if (modal.dataset.a11yBound !== 'true') {
        modal.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeModal();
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
    const initialFocus = modal.querySelector('[aria-current="page"]') || modal.querySelector('[data-modal-close]');
    if (initialFocus) {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => initialFocus.focus());
        else initialFocus.focus();
    }
}

function hideAccessibleModal(modal) {
    if (!modal) return;
    const trigger = modalReturnFocus.get(modal);
    const fallback = modal.id === 'settingsModal'
        ? document.querySelector('duevinci-sidebar button[aria-label="Open profile settings"]')
        : document.querySelector('button[onclick*="openSupportModal"]');
    const focusIsInsideModal = () => Boolean(modal.contains?.(document.activeElement));
    const focusOutsideModal = (target) => {
        if (!target?.isConnected || typeof target.focus !== 'function' || modal.contains?.(target)) return false;
        target.focus();
        return !focusIsInsideModal();
    };

    if (!focusOutsideModal(trigger)) focusOutsideModal(fallback);
    if (focusIsInsideModal()) document.activeElement?.blur?.();

    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    modalReturnFocus.delete(modal);
}

export function isWorkspaceFeatureVisible(feature) {
    if (!WORKSPACE_FEATURES.has(feature)) return true;
    if (feature === 'nursing_hub') return typeof localStorage !== 'undefined' && localStorage.getItem('duevinci_workspace_nursing_hub') === 'visible';
    if (typeof localStorage === 'undefined') return true;
    if (feature === 'academics') return localStorage.getItem('duevinci_hide_academics') !== 'true';
    return localStorage.getItem(`duevinci_workspace_${feature}`) !== 'hidden';
}

export function setWorkspaceFeatureVisibility(feature, visible) {
    if (!WORKSPACE_FEATURES.has(feature) || typeof localStorage === 'undefined') return;
    if (feature === 'academics') {
        window.toggleAcademicsVisibility?.(visible);
        window.syncPreferencesNow?.();
        return;
    }
    const nursingHubActionButton = feature === 'nursing_hub' && visible
        ? document.activeElement?.closest('#nursingHub button[onclick*="nursing_hub"]')
        : null;
    localStorage.setItem(`duevinci_workspace_${feature}`, visible ? 'visible' : 'hidden');
    if (typeof document !== 'undefined') document.querySelectorAll('duevinci-sidebar').forEach((sidebar) => sidebar.refresh?.());
    if (feature === 'today_focus') window.renderTodayWorkspace?.();
    if (feature === 'daily_brief') window.renderTodayWorkspace?.();
    if (feature === 'up_next' || feature === 'goals') window.loadDashboardStats?.();
    if (feature === 'study_plan') window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
    if (feature === 'reminders') window.renderReminderDashboard?.();
    if (feature === 'weekly_review') window.renderWeeklyReview?.();
    applyDashboardWidgetLayout();
    if (feature === 'nursing_hub') {
        const pageLoad = window.loadNursingPage?.();
        if (nursingHubActionButton) {
            Promise.resolve(pageLoad).catch(() => {}).finally(() => window.requestAnimationFrame?.(() => {
                    const heading = document.querySelector('#nursingHub h2');
                    if (!heading) return;
                    heading.tabIndex = -1;
                    heading.focus({ preventScroll: true });
                    heading.scrollIntoView({ block: 'start', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
                }));
        }
    }
    window.syncPreferencesNow?.();
}

function getDashboardWidgetOrder() {
    const defaultOrder = DASHBOARD_WIDGETS.map(([id]) => id);
    try {
        const saved = JSON.parse(localStorage.getItem(DASHBOARD_WIDGET_ORDER_KEY) || '[]');
        if (!Array.isArray(saved)) return defaultOrder;
        return [...saved.filter((id) => defaultOrder.includes(id)), ...defaultOrder.filter((id) => !saved.includes(id))];
    } catch {
        return defaultOrder;
    }
}

export function moveDashboardWidget(feature, direction) {
    const order = getDashboardWidgetOrder();
    const index = order.indexOf(feature);
    const nextIndex = index + Number(direction);
    if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return;
    [order[index], order[nextIndex]] = [order[nextIndex], order[index]];
    localStorage.setItem(DASHBOARD_WIDGET_ORDER_KEY, JSON.stringify(order));
    window.syncPreferencesNow?.();
    applyDashboardWidgetLayout();
    refreshDashboardLayoutControls();
}

function refreshDashboardLayoutControls() {
    const order = getDashboardWidgetOrder();
    document.querySelectorAll('[data-dashboard-order]').forEach((row) => {
        const index = order.indexOf(row.dataset.dashboardOrder);
        row.querySelector('[data-move="up"]')?.toggleAttribute('disabled', index <= 0);
        row.querySelector('[data-move="down"]')?.toggleAttribute('disabled', index < 0 || index >= order.length - 1);
    });
}

export function applyDashboardWidgetLayout() {
    if (typeof document === 'undefined') return;
    const container = document.getElementById('dashboardWidgets');
    if (!container) return;

    const savedOrder = getDashboardWidgetOrder();
    const widgets = [...container.querySelectorAll(':scope > [data-dashboard-widget]')];
    const byId = new Map(widgets.map((widget) => [widget.dataset.dashboardWidget, widget]));
    savedOrder.forEach((id) => {
        const widget = byId.get(id);
        if (widget) container.appendChild(widget);
    });

    widgets.forEach((widget) => {
        const feature = widget.dataset.dashboardWidget;
        widget.classList.toggle('hidden', !isWorkspaceFeatureVisible(feature));
        widget.draggable = false;
        widget.removeAttribute('title');
    });
    refreshDashboardLayoutControls();
}

export function changeTheme(themeValue) {
    if (typeof localStorage !== 'undefined') localStorage.setItem('theme', themeValue);
    window.syncPreferencesNow?.();
    if (typeof document === 'undefined') return;
    if (themeValue === 'dark' || (themeValue === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
    } else {
        document.documentElement.classList.remove('dark');
    }
}

export function toggleGreekTheme() {
    if (typeof document === 'undefined') return;
    const enabled = document.documentElement.classList.toggle('greek-theme');
    if (typeof localStorage !== 'undefined') localStorage.setItem('greekTheme', enabled ? 'on' : 'off');
    window.syncPreferencesNow?.();
}

export function updateDateFormat(format) {
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_date_format', format);
    window.syncPreferencesNow?.();
    if (typeof window.loadDashboardStats === 'function') window.loadDashboardStats();
    if (typeof window.loadCoursesPage === 'function') window.loadCoursesPage();
}

export function toggleMuteAlarm(muted) {
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_mute_alarm', muted);
    window.syncPreferencesNow?.();
}

export function updateAlarmSound(sound) {
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_alarm_sound', sound);
    window.syncPreferencesNow?.();
}

export function updateAmbientNoise(type) {
    if (typeof window.toggleAmbientNoise === 'function') {
        window.toggleAmbientNoise(type);
    }
}

export function updateGpaScale(scale) {
    if (typeof localStorage !== 'undefined') localStorage.setItem('duevinci_gpa_scale', scale);
    window.syncPreferencesNow?.();
    if (typeof window.loadDashboardStats === 'function') window.loadDashboardStats();
}

export function toggleSidebar(forceOpen = null) {
    if (typeof document === 'undefined') return;
    const aside = document.getElementById('appSidebar') || document.querySelector('aside');
    if (aside) {
        const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches;
        if (isMobile) {
            const isOpen = !aside.classList.contains('-translate-x-full');
            const shouldOpen = forceOpen === null ? !isOpen : Boolean(forceOpen);
            const trigger = document.activeElement;
            if (shouldOpen && !isOpen) sidebarReturnFocus.set(aside, trigger);
            aside.classList.toggle('-translate-x-full', !shouldOpen);
            aside.inert = !shouldOpen;
            aside.setAttribute('aria-hidden', String(!shouldOpen));
            document.getElementById('sidebarBackdrop')?.classList.toggle('hidden', !shouldOpen);
            if (shouldOpen && !isOpen) {
                trigger?.setAttribute?.('aria-expanded', 'true');
                trigger?.setAttribute?.('aria-controls', 'appSidebar');
                bindSidebarKeyboard(aside);
                focusFirstSidebarElement(aside);
            } else if (!shouldOpen && isOpen) {
                const returnFocus = sidebarReturnFocus.get(aside);
                returnFocus?.setAttribute?.('aria-expanded', 'false');
                sidebarReturnFocus.delete(aside);
                if (returnFocus?.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
            }
        } else {
            if (forceOpen === null) aside.classList.toggle('hidden');
            else aside.classList.toggle('hidden', !forceOpen);
        }
        if (typeof window.updateFloatingTimer === 'function') window.updateFloatingTimer();
    }
}

export function injectAppearanceSettingsExtras() {
    if (typeof document === 'undefined') return;
    const appearanceTab = document.getElementById('content-appearance');
    if (!appearanceTab || document.getElementById('appearanceExtrasContainer')) return;

    const currentFormat = localStorage.getItem('duevinci_date_format') || 'YYYY-MM-DD';
    const currentWeekStartDay = getWeekStartDay();
    const currentDegreeTheme = getDegreeTheme();
    const degreeThemeOptions = DEGREE_THEMES.map((theme) => `<option value="${theme.id}" ${theme.id === currentDegreeTheme ? 'selected' : ''}>${theme.label}</option>`).join('');
    const currentGpaScale = localStorage.getItem('duevinci_gpa_scale') || '4.0';
    const isAcademicsHidden = localStorage.getItem('duevinci_hide_academics') === 'true';
    const hideCompletedCourses = localStorage.getItem('duevinci_hide_completed_courses') === 'true';

    const workspaceFeatures = [
        ['timer', 'Focus timer', 'Show or hide the timer panel in your sidebar.'],
        ['grades', 'Grades', 'Show or hide Grades in sidebar navigation.'],
        ['calendar', 'Calendar', 'Show or hide Calendar in sidebar navigation.'],
        ['tutor', 'Study Companion', 'Show or hide the optional AI Tutor in sidebar navigation.'],
        ['academics', 'Academics widget', 'Show or hide dashboard analytics and progress summaries.'],
        ['today_focus', 'Today’s focus', 'Show or hide the dashboard focus recommendation.'],
        ['daily_brief', 'Pro Daily Brief', 'Show or hide your paid daily workload and focus summary.'],
        ['up_next', 'Up Next', 'Show or hide the upcoming coursework card.'],
        ['goals', 'Goals & completion', 'Show or hide course progress summaries.'],
        ['study_plan', 'Study plan', 'Show or hide the dashboard study-plan workspace.'],
        ['reminders', 'Upcoming reminders', 'Show or hide the dashboard reminder card.'],
        ['weekly_review', 'Weekly review', 'Show or hide the weekly planning prompt.'],
    ];

    const container = document.createElement('div');
    container.id = 'appearanceExtrasContainer';
    container.className = 'max-w-sm space-y-4 pt-4 border-t border-zinc-200 dark:border-brand-700';
    container.innerHTML = `
        <section class="space-y-2">
            <div><label for="degreeThemeSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Degree theme</label><p class="text-[11px] text-zinc-500 dark:text-zinc-400">Choose accent colors for your field of study. This preference syncs with your account.</p></div>
        <select id="degreeThemeSelect" onchange="setDegreeTheme(this.value)" class="min-h-[44px] w-full text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-900 cursor-pointer">${degreeThemeOptions}</select>
        </section>
        <section>
            <label for="weekStartDaySelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Week starts on</label>
            <p class="mb-2 text-[11px] text-zinc-500 dark:text-zinc-400">Choose Sunday or Monday for the calendar, study plan, and weekly workload summaries. Monday is selected by default. This preference syncs with your account.</p>
            <select id="weekStartDaySelect" onchange="updateWeekStartDay(this.value)" class="min-h-[44px] w-full text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-900 cursor-pointer">
                <option value="sunday" ${currentWeekStartDay === 'sunday' ? 'selected' : ''}>Sunday</option>
                <option value="monday" ${currentWeekStartDay === 'monday' ? 'selected' : ''}>Monday</option>
            </select>
        </section>
        <div>
            <label for="dateFormatSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Date Format Display</label>
            <select id="dateFormatSelect" onchange="updateDateFormat(this.value)" class="min-h-[44px] w-full text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer">
                <option value="YYYY-MM-DD" ${currentFormat === 'YYYY-MM-DD' ? 'selected' : ''}>YYYY-MM-DD</option>
                <option value="MM-DD-YYYY" ${currentFormat === 'MM-DD-YYYY' ? 'selected' : ''}>MM-DD-YYYY</option>
                <option value="DD-MM-YYYY" ${currentFormat === 'DD-MM-YYYY' ? 'selected' : ''}>DD-MM-YYYY</option>
            </select>
        </div>
        <div>
            <label for="gpaScaleSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">GPA Scale Target</label>
            <select id="gpaScaleSelect" onchange="updateGpaScale(this.value)" class="min-h-[44px] w-full text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer">
                <option value="4.0" ${currentGpaScale === '4.0' ? 'selected' : ''}>4.0 Scale</option>
                <option value="5.0" ${currentGpaScale === '5.0' ? 'selected' : ''}>5.0 Scale</option>
            </select>
        </div>
        <label class="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900"><span><span class="block text-xs font-semibold text-zinc-700 dark:text-zinc-200">Hide completed classes</span><span class="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">Keep finished courses out of the Classes and Grades lists. Turn this off to show them again.</span></span><input type="checkbox" ${hideCompletedCourses ? 'checked' : ''} onchange="setHideCompletedCourses(this.checked)" class="h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500"></label>
        <section class="space-y-2 pt-3 border-t border-zinc-100 dark:border-brand-800">
            <div><h3 class="text-sm font-bold text-zinc-800 dark:text-white">Nursing Hub</h3><p class="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Optional nursing study tools. Turn it on to add rotations, fictional care-plan practice, dosage drills, flashcards, and anatomy review. Turning it off hides the Hub and keeps your drafts.</p></div>
            <p id="nursingHubToggleHelp" class="text-[11px] text-zinc-500 dark:text-zinc-400">Use fictional study cases only; never save real patient information here.</p>
            <label class="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900"><span><span class="block text-xs font-semibold text-zinc-700 dark:text-zinc-200">Enable Nursing Hub</span><span id="nursingHubToggleDetails" class="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">Off by default. Your saved study drafts are kept if you switch it off.</span></span><input id="nursingHubEnabled" type="checkbox" aria-label="Enable Nursing Hub" aria-describedby="nursingHubToggleDetails nursingHubToggleHelp" data-feature-toggle="nursing_hub" ${isWorkspaceFeatureVisible('nursing_hub') ? 'checked' : ''} onchange="setWorkspaceFeatureVisibility('nursing_hub', this.checked)" class="h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-300 text-indigo-600 focus-visible:ring-2 focus-visible:ring-indigo-500"></label>
        </section>
        <section class="space-y-2 pt-3 border-t border-zinc-100 dark:border-brand-800">
            <div><h3 class="text-sm font-bold text-zinc-800 dark:text-white">Workspace visibility</h3><p class="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Choose which areas appear. Turning a section off only hides it; it does not delete saved work.</p></div>
            ${workspaceFeatures.map(([feature, label, description]) => `<label class="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900"><span><span class="block text-xs font-semibold text-zinc-700 dark:text-zinc-200">${label}</span><span id="${feature}VisibilityHelp" class="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">${description}</span></span><input type="checkbox" data-feature-toggle="${feature}" aria-label="Show ${label}" aria-describedby="${feature}VisibilityHelp" ${isWorkspaceFeatureVisible(feature) ? 'checked' : ''} onchange="setWorkspaceFeatureVisibility('${feature}', this.checked)" class="h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-300 text-indigo-600 focus-visible:ring-2 focus-visible:ring-indigo-500"></label>`).join('')}
        </section>
        <section class="space-y-2 pt-3 border-t border-zinc-100 dark:border-brand-800">
            <div><h3 class="text-sm font-bold text-zinc-800 dark:text-white">Dashboard layout</h3><p class="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Use the arrows to arrange dashboard cards. Your order is saved on this device.</p></div>
            ${DASHBOARD_WIDGETS.map(([feature, label]) => `<div data-dashboard-order="${feature}" class="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900"><span class="text-xs font-semibold text-zinc-700 dark:text-zinc-200">${label}</span><span class="flex gap-1"><button type="button" data-move="up" onclick="moveDashboardWidget('${feature}', -1)" aria-label="Move ${label} up" class="rounded-lg border border-zinc-200 px-2 py-1 text-xs font-bold text-zinc-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-brand-600 dark:text-zinc-200">↑</button><button type="button" data-move="down" onclick="moveDashboardWidget('${feature}', 1)" aria-label="Move ${label} down" class="rounded-lg border border-zinc-200 px-2 py-1 text-xs font-bold text-zinc-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-brand-600 dark:text-zinc-200">↓</button></span></div>`).join('')}
        </section>
    `;
    appearanceTab.appendChild(container);
}

export function setHideCompletedCourses(hidden) {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem('duevinci_hide_completed_courses', String(Boolean(hidden)));
    window.syncPreferencesNow?.();
    window.loadCoursesPage?.();
    window.loadGradesPage?.();
}

export function updateWeekStartDay(value) {
    const weekStartDay = setWeekStartDay(value);
    const select = document.getElementById('weekStartDaySelect');
    if (select) select.value = weekStartDay;
    window.setCalendarWeekStart?.(getWeekStartDayIndex(weekStartDay));
    window.renderTodayWorkspace?.();
    window.renderStudyPlanDashboardWidget?.('studyPlanWidgetContainer');
    window.syncPreferencesNow?.();
    return weekStartDay;
}

function injectReminderSettings() {
    if (typeof document === 'undefined') return;
    const appearanceTab = document.getElementById('content-study');
    if (!appearanceTab || document.getElementById('reminderSettingsContainer')) return;
    const currentAmbientNoise = localStorage.getItem('duevinci_ambient_noise') || 'off';
    const currentAlarmSound = localStorage.getItem('duevinci_alarm_sound') || 'gentleChime';
    const isMuted = localStorage.getItem('duevinci_mute_alarm') === 'true';
    const container = document.createElement('div');
    container.id = 'reminderSettingsContainer';
    container.className = 'max-w-sm space-y-3 pt-4 border-t border-zinc-200 dark:border-brand-700';
    container.innerHTML = `
        <div class="space-y-3">
            <label for="alarmSoundSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Timer Alarm Chime</label>
            <div class="flex gap-2 items-center">
                <select id="alarmSoundSelect" onchange="updateAlarmSound(this.value)" class="min-h-[44px] flex-1 text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer">
                    <option value="gentleChime" ${currentAlarmSound === 'gentleChime' ? 'selected' : ''}>Gentle Rising Chime</option>
                    <option value="zenBowl" ${currentAlarmSound === 'zenBowl' ? 'selected' : ''}>Zen Singing Bowl</option>
                    <option value="digitalBeep" ${currentAlarmSound === 'digitalBeep' ? 'selected' : ''}>Digital Beep</option>
                </select>
                <button type="button" onclick="playTimerAlarm(document.getElementById('alarmSoundSelect').value)" class="min-h-[44px] px-2.5 py-2 bg-zinc-200 dark:bg-brand-700 hover:bg-zinc-300 dark:hover:bg-brand-600 rounded text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">Test</button>
            </div>
            <label class="flex items-center justify-between rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-brand-700 dark:bg-brand-900">
                <span class="text-xs font-medium text-zinc-700 dark:text-zinc-300">Mute timer alarm sound</span>
                <input type="checkbox" id="muteAlarmSwitch" ${isMuted ? 'checked' : ''} onchange="toggleMuteAlarm(this.checked)" class="h-4 w-4 cursor-pointer rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500">
            </label>
        </div>
        <div>
            <label for="ambientNoiseSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Ambient Focus Generator</label>
            <select id="ambientNoiseSelect" onchange="updateAmbientNoise(this.value)" class="min-h-[44px] w-full text-xs px-2.5 py-2 rounded border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer">
                <option value="off" ${currentAmbientNoise === 'off' ? 'selected' : ''}>Off</option>
                <option value="brown" ${currentAmbientNoise === 'brown' ? 'selected' : ''}>Soothing Rain / Brown Noise</option>
                <option value="white" ${currentAmbientNoise === 'white' ? 'selected' : ''}>Pure Focus White Noise</option>
            </select>
        </div>
        <div><h3 class="text-sm font-bold text-zinc-800 dark:text-white">Due-date reminders</h3><p class="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Choose when reminders arrive. Background alerts can reach this device after you enable browser alerts.</p></div>
        <label class="flex items-center justify-between gap-4 rounded-xl bg-zinc-50 dark:bg-brand-900 p-3 border border-zinc-200 dark:border-brand-700"><span class="text-xs font-semibold text-zinc-700 dark:text-zinc-200">Enable reminders</span><input id="remindersEnabled" type="checkbox" class="h-4 w-4 accent-indigo-600"></label>
        <div><label for="reminderSchedule" class="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">Remind me</label><select id="reminderSchedule" class="min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white p-2 text-xs dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"><option value="0">On the due date</option><option value="0,1">On the due date and 1 day before</option><option value="0,1,3">On the due date, 1 day, and 3 days before</option><option value="0,1,3,7">On the due date, 1 day, 3 days, and 1 week before</option></select></div>
        <div><label for="reminderTime" class="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">Send at</label><input id="reminderTime" type="time" value="09:00" class="min-h-[44px] w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm text-zinc-900 dark:border-brand-600 dark:bg-brand-900 dark:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"><p id="reminderTimezoneLabel" class="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Time zone will be saved with your account.</p><button type="button" onclick="useDeviceTimezoneForReminders()" class="mt-2 min-h-[44px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-800">Use this device’s time zone</button></div>
        <div class="flex flex-wrap gap-2"><button type="button" onclick="saveReminderSettingsFromUI()" class="min-h-[44px] rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">Save reminders</button><button type="button" onclick="requestReminderPermission()" class="min-h-[44px] rounded-lg bg-zinc-200 px-3 py-2 text-xs font-bold text-zinc-800 hover:bg-zinc-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:bg-brand-700 dark:text-white">Enable browser alerts</button></div>
        <p id="reminderSettingsMsg" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
        <div class="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900/60 dark:bg-indigo-950/20">
            <div><h3 class="text-sm font-bold text-zinc-900 dark:text-white">Personalized study plan · Pro</h3><p class="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">With your permission, completed focus sessions and finished study-plan tasks help estimate future study time. History stays in your DueVinci account and can be cleared here.</p></div>
            <label class="flex items-center justify-between gap-3 rounded-lg bg-white/80 p-3 text-xs font-semibold text-zinc-700 dark:bg-brand-900 dark:text-zinc-200"><span>Use my study history to adjust estimates</span><input id="studyCalibrationEnabled" type="checkbox" class="h-4 w-4 accent-indigo-600"></label>
            <div class="flex flex-wrap gap-2"><button type="button" onclick="saveStudyCalibrationSettingsFromUI()" class="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">Save setting</button><button type="button" onclick="clearStudyCalibrationHistory()" class="rounded-lg bg-white px-3 py-2 text-xs font-bold text-zinc-700 hover:bg-zinc-100 dark:bg-brand-700 dark:text-white dark:hover:bg-brand-600">Clear history</button></div>
            <p id="studyCalibrationSettingsMsg" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
        </div>
        <div class="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/20">
            <div><h3 class="text-sm font-bold text-zinc-900 dark:text-white">Canvas assignment change alerts · Pro</h3><p class="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">Get a browser push alert after Canvas sync adds a dated assignment or changes its due date. Your existing classes and assignments stay in the free plan.</p></div>
            <label class="flex items-center justify-between gap-3 rounded-lg bg-white/80 p-3 text-xs font-semibold text-zinc-700 dark:bg-brand-900 dark:text-zinc-200"><span>Alert me about Canvas assignment changes</span><input id="lmsChangeAlertsEnabled" type="checkbox" class="h-4 w-4 accent-emerald-600"></label>
            <button type="button" onclick="saveLmsChangeAlertSettingsFromUI()" class="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500">Save alert setting</button>
            <p id="lmsChangeAlertsMsg" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
        </div>`;
    appearanceTab.appendChild(container);
}

export function ensureSettingsModalExists() {
    if (typeof document === 'undefined') return;
    let div = document.getElementById('settingsModal');
    if (!div) {
        div = document.createElement('div');
        div.id = 'settingsModal';
        div.className = 'fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-zinc-900/60 backdrop-blur-sm hidden';
        div.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="settingsModalTitle" class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 w-full max-w-2xl rounded-t-2xl sm:rounded-2xl shadow-2xl flex flex-col sm:flex-row overflow-hidden min-h-0 max-h-[90vh]">
                <div class="w-full min-h-0 overflow-y-auto sm:w-48 bg-zinc-50 dark:bg-brand-900 border-b sm:border-b-0 sm:border-r border-zinc-200 dark:border-brand-700 p-3 sm:p-4 shrink-0 flex flex-col justify-between">
                    <div>
                        <h3 class="hidden sm:block text-xs font-bold text-zinc-400 uppercase tracking-wider mb-4 px-2">Settings</h3>
                        <nav class="flex gap-1 overflow-x-auto sm:block sm:space-y-1" aria-label="Settings sections">
                            <button type="button" onclick="switchSettingsTab('profile')" aria-current="page" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-bold bg-zinc-200 dark:bg-brand-700 text-indigo-600 dark:text-indigo-400 transition" id="tab-profile">Profile</button>
                            <button type="button" onclick="switchSettingsTab('appearance')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="tab-appearance">Appearance</button>
                            <button type="button" onclick="switchSettingsTab('study')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="tab-study">Study & Reminders</button>
                            <button type="button" onclick="switchSettingsTab('backup')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="tab-backup">Cloud & Backup</button>
                            <button type="button" onclick="switchSettingsTab('privacy')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="tab-privacy">Privacy & AI</button>
                            <button type="button" onclick="switchSettingsTab('canvas')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="tab-canvas">Subscription</button>
                        </nav>
                    </div>
                    <div class="pt-4 border-t border-zinc-200/60 dark:border-brand-700/60 text-[11px] space-y-1 px-1">
                        <button type="button" onclick="openWhatsNewModal()" class="block text-indigo-600 dark:text-indigo-400 font-bold hover:underline">What's New</button>
                        <a href="https://github.com/saappleg/duevinci-coursework-importer" target="_blank" rel="noopener noreferrer" class="block text-violet-600 dark:text-violet-400 font-bold hover:underline">Coursework Importer Beta</a>
                        <a href="${getBasePath()}legal/privacy.html" class="block text-zinc-500 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-400 font-medium">Privacy Policy</a>
                        <a href="${getBasePath()}legal/terms.html" class="block text-zinc-500 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-400 font-medium">Terms of Use</a>
                    </div>
                </div>
                <div class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <button type="button" data-modal-close aria-label="Close Settings" onclick="closeSettingsModal()" class="absolute right-3 top-3 z-20 rounded-lg px-2 py-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-300 dark:hover:bg-brand-700 dark:hover:text-white">✕</button>
                    <div class="settings-scroll-pane min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pt-14 sm:p-6 sm:pt-16">
                    <!-- Tab: Profile -->
                        <div id="content-profile" aria-hidden="false" class="block space-y-6">
                        <div>
                            <h2 id="settingsModalTitle" class="text-xl font-bold dark:text-white mb-1">Profile & Security</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Update your email, password, and manage your account.</p>
                        </div>
                        <form id="settingsForm" class="max-w-sm space-y-4">
                            <div>
                                <label for="profileDisplayName" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Display Name</label>
                                <input type="text" id="profileDisplayName" maxlength="80" autocomplete="name" placeholder="How DueVinci should address you" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-sm focus:outline-none focus:border-indigo-500">
                                <p class="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">Shown in your profile menu. Your email remains private.</p>
                            </div>
                            <div>
                                <p id="profileAvatarHelp" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-2">Profile photo</p>
                                <div class="flex items-center gap-3">
                                    <label for="profileAvatarInput" class="cursor-pointer rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 transition focus-within:outline-none focus-within:ring-2 focus-within:ring-indigo-500 focus-within:ring-offset-2 dark:focus-within:ring-offset-brand-800">Upload photo
                                        <input id="profileAvatarInput" type="file" accept="image/jpeg,image/png,image/webp" aria-describedby="profileAvatarHelp" class="sr-only">
                                    </label>
                                    <button type="button" onclick="removeProfileAvatar()" class="text-xs font-semibold text-zinc-500 hover:text-red-600 dark:text-zinc-400">Remove</button>
                                    <span class="text-[11px] text-zinc-400">JPG, PNG, or WebP · up to 2 MB</span>
                                </div>
                                <p id="avatarMsg" class="hidden mt-2 text-xs"></p>
                            </div>
                            <div>
                                <label for="profileAvatarBadgeSelect" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Profile picture badge</label>
                                <select id="profileAvatarBadgeSelect" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-sm focus:outline-none focus:border-indigo-500">
                                    <option value="">No badge</option>
                                    <option value="maestro">The Maestro Shield</option>
                                    <option value="nightowl">Night Owl</option>
                                </select>
                                <p id="profileBadgeMsg" class="hidden mt-1 text-xs text-zinc-500 dark:text-zinc-400" aria-live="polite"></p>
                            </div>
                            <div>
                                <label for="profileEmail" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">Email Address</label>
                                <input type="email" id="profileEmail" autocomplete="email" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-sm focus:outline-none focus:border-indigo-500">
                            </div>
                            <div>
                                <label for="profilePassword" class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-1">New Password</label>
                                <input type="password" id="profilePassword" autocomplete="new-password" placeholder="Leave blank to keep current" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-sm focus:outline-none focus:border-indigo-500">
                            </div>
                            <button type="submit" class="w-full bg-zinc-900 dark:bg-indigo-600 text-white font-bold py-2.5 rounded-lg hover:bg-zinc-800 dark:hover:bg-indigo-700 transition shadow-sm">Save Profile Changes</button>
                            <p id="settingsMsg" class="text-sm text-center hidden mt-2"></p>
                        </form>

                        <div class="pt-4 border-t border-zinc-200 dark:border-brand-700 flex items-center justify-between p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl">
                            <div>
                                <div class="font-bold text-sm text-zinc-900 dark:text-white flex items-center gap-1.5">
                                    Passkeys & Biometric Login
                                </div>
                                <div class="text-xs text-zinc-500 dark:text-zinc-400">Sign in with Touch ID, Face ID, or Windows Hello</div>
                            </div>
                            <button type="button" onclick="registerPasskey()" class="px-3 py-1.5 bg-zinc-900 dark:bg-zinc-100 hover:opacity-90 text-white dark:text-zinc-900 rounded-lg text-xs font-bold transition shadow-sm flex items-center gap-1">
                                + Register Passkey
                            </button>
                        </div>

                        <div class="pt-4 border-t border-zinc-200 dark:border-brand-700 flex items-center justify-between p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl">
                            <div>
                                <div class="font-bold text-sm text-zinc-900 dark:text-white">Interactive Walkthrough</div>
                                <div class="text-xs text-zinc-500 dark:text-zinc-400">Relaunch the step-by-step tour anytime</div>
                            </div>
                            <button type="button" onclick="replayTourFromSettings()" class="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold transition shadow-sm">Replay Tour</button>
                        </div>

                        <div class="pt-6 border-t border-red-200 dark:border-red-900/50 space-y-3">
                            <div class="flex items-center gap-2 text-red-600 dark:text-red-400 font-bold text-sm">
                                <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                                Danger Zone: Permanent Data Deletion
                            </div>
                            <p class="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                                Permanently wipe all your enrolled classes, assignments, grades, study notes, calendar events, and account information from our database. This action cannot be undone.
                            </p>
                            <button type="button" onclick="confirmAccountDeletion()" class="px-4 py-2 bg-red-50 hover:bg-red-100 dark:bg-red-950/40 dark:hover:bg-red-900/60 text-red-600 dark:text-red-400 text-xs font-bold rounded-lg border border-red-200 dark:border-red-800/60 transition flex items-center gap-2">
                                <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                                Delete Account & All Data
                            </button>
                        </div>
                    </div>

                    <!-- Tab: Appearance -->
                        <div id="content-appearance" aria-hidden="true" class="hidden space-y-6">
                        <div>
                            <h2 class="text-xl font-bold dark:text-white mb-1">Appearance & Preferences</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Themes and week-start preferences sync with your account. Dashboard card order stays on this device.</p>
                        </div>
                        <div class="max-w-sm">
                            <label class="block text-sm font-bold text-zinc-700 dark:text-zinc-300 mb-2">Theme Preference</label>
                            <select id="themeSelect" onchange="changeTheme(this.value)" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-brand-900 cursor-pointer shadow-sm">
                                <option value="system">Follow System</option>
                                <option value="light">Light Mode</option>
                                <option value="dark">Dark Mode</option>
                            </select>
                        </div>
                    </div>

                        <div id="content-study" aria-hidden="true" class="hidden space-y-6"><div><h2 class="text-xl font-bold dark:text-white mb-1">Study & Reminders</h2><p class="text-sm text-zinc-500 dark:text-zinc-400">Control study-time reminders and browser alerts.</p></div></div>

                    <!-- Tab: Backup & Cloud Sync -->
                    <div id="content-backup" aria-hidden="true" class="hidden space-y-6">
                        <div>
                            <h2 class="text-xl font-bold dark:text-white mb-1">Supabase Cloud Sync & Data Backup</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Export local snapshots, restore course history, and sync with Supabase PostgreSQL.</p>
                        </div>

                        <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                            <div>
                                <div class="font-bold text-sm text-zinc-900 dark:text-white flex items-center gap-1.5">
                                    Supabase Cloud Database Sync
                                </div>
                                <div class="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">Real-time PostgreSQL synchronization for your courses, assignments, and study sessions.</div>
                            </div>
                            <button type="button" onclick="syncDataWithSupabase()" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold transition shadow-xs shrink-0 flex items-center gap-1.5">
                                Sync to Cloud Now
                            </button>
                        </div>

                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-3">
                                <div>
                                    <h4 class="font-bold text-sm text-zinc-900 dark:text-white flex items-center gap-1.5">
                                        Export JSON Backup
                                    </h4>
                                    <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-1">Download a portable JSON archive of all your courses, assignments, custom events, timers, and preferences.</p>
                                </div>
                                <button type="button" onclick="exportUserDataJSON()" class="w-full py-2 px-3 bg-zinc-900 hover:bg-zinc-800 dark:bg-brand-700 dark:hover:bg-brand-600 text-white rounded-lg text-xs font-bold transition">
                                    Download Backup (.json)
                                </button>
                            </div>

                            <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-3">
                                <div>
                                    <h4 class="font-bold text-sm text-zinc-900 dark:text-white flex items-center gap-1.5">
                                        Restore from Backup
                                    </h4>
                                    <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-1">Select a previously exported DueVinci JSON file to restore and sync courses and assignments back into Supabase.</p>
                                </div>
                                <label for="backupRestoreInput" class="w-full py-2 px-3 bg-zinc-200 hover:bg-zinc-300 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-800 dark:text-zinc-200 rounded-lg text-xs font-bold transition cursor-pointer text-center block focus-within:outline-none focus-within:ring-2 focus-within:ring-indigo-500 focus-within:ring-offset-2 dark:focus-within:ring-offset-brand-900">
                                    Choose JSON File to Restore
                                    <input id="backupRestoreInput" type="file" accept=".json,application/json" onchange="importUserDataJSON(this)" class="sr-only">
                                </label>
                            </div>
                        </div>
                    </div>

                    <!-- Tab: Privacy & AI -->
                    <div id="content-privacy" aria-hidden="true" class="hidden space-y-6">
                        <div>
                            <h2 class="text-xl font-bold dark:text-white mb-1">Privacy & AI Data Transparency</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">How your student information and AI requests are protected.</p>
                        </div>
                        <div class="space-y-4 text-xs">
                            <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-2">
                                <div class="flex items-center gap-2 font-bold text-sm text-indigo-600 dark:text-indigo-400">
                                    Google Gemini AI Processing
                                </div>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    <strong>What is sent:</strong> Only uploaded syllabus text or schedule screenshots strictly for automated assignment parsing.<br>
                                    <strong>What is never sent:</strong> Student passwords, IDs, grades, or personal profile details.<br>
                                    <strong>Zero Model Training:</strong> Processed transiently in-memory and <em>never</em> used to train Google's foundation AI models.
                                </p>
                            </div>
                            <div class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-2">
                                <div class="flex items-center gap-2 font-bold text-sm text-indigo-600 dark:text-indigo-400">
                                    Data Retention & Supabase Backups
                                </div>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    <strong>Active Storage:</strong> Encrypted PostgreSQL with Row Level Security (RLS) guarantees total account isolation.<br>
                                    <strong>Immediate Deletion:</strong> Any course, assignment, or event you delete is permanently removed from live database tables immediately.<br>
                                    <strong>Backup Retention:</strong> Automated encrypted disaster recovery snapshots are kept on a rolling 7–30 day lifecycle before being overwritten and destroyed.
                                </p>
                            </div>
                            <div class="p-4 bg-indigo-50/50 dark:bg-brand-900 rounded-xl border border-indigo-100 dark:border-brand-700 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                                <div>
                                    <div class="font-bold text-zinc-900 dark:text-white">Live Legal & Compliance Policies</div>
                                    <div class="text-[11px] text-zinc-500 dark:text-zinc-400">Review our complete data retention and terms documentation.</div>
                                </div>
                                <div class="flex gap-2 shrink-0">
                                    <a href="${getBasePath()}legal/privacy.html" class="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold text-xs transition">Privacy Policy</a>
                                    <a href="${getBasePath()}legal/terms.html" class="px-3 py-1.5 bg-zinc-200 hover:bg-zinc-300 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-800 dark:text-zinc-200 rounded-lg font-bold text-xs transition">Terms of Use</a>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Tab: Subscription -->
                    <div id="content-canvas" aria-hidden="true" class="hidden space-y-5">
                        <div>
                        <h2 class="text-xl font-bold dark:text-white mb-1">DueVinci Pro</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Your existing DueVinci planning tools remain free forever. A subscription adds connected learning and guided study support.</p>
                            <div class="mt-3 rounded-xl border border-indigo-200 bg-indigo-50 p-3 dark:border-indigo-900/70 dark:bg-indigo-950/30">
                            <div class="text-xs font-bold text-indigo-800 dark:text-indigo-200">Included with every DueVinci Pro subscription</div>
                                <ul data-pro-feature-list class="mt-2 space-y-1 text-xs text-indigo-700 dark:text-indigo-300"></ul>
                                <p class="mt-2 text-[11px] text-indigo-600 dark:text-indigo-300">These benefits are also available throughout the <span data-pro-trial-days>30</span>-day free trial.</p>
                            </div>
                        </div>

                        <!-- Subscription Status Banner -->
                        <div id="canvasSubscriptionArea" class="p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-3">
                            <div class="flex items-center justify-between">
                                <div class="font-bold text-sm text-zinc-900 dark:text-white">Subscription Status</div>
                                <span id="canvasSubBadge" class="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-zinc-200 dark:bg-brand-700 text-zinc-500 dark:text-zinc-400">Loading…</span>
                            </div>
                            <p id="canvasSubMsg" class="text-xs text-zinc-500 dark:text-zinc-400">Checking your plan…</p>
                            <button id="canvasStartTrialBtn" type="button" onclick="handleCanvasStartTrial()" class="hidden w-full py-2 px-4 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl shadow-sm transition flex items-center justify-center gap-2">
                                Start 30-Day Free Trial — No Card Required
                            </button>
                        <div id="canvasCheckoutOptions" class="hidden space-y-2">
                                <p class="text-[11px] text-zinc-500 dark:text-zinc-400">Subscribe to keep Pro integrations and the Socratic Study Companion enabled. Cancel anytime.</p>
                                <div class="grid grid-cols-2 gap-2">
                                    <button type="button" data-canvas-checkout data-pro-monthly-price onclick="handleCanvasCheckout('monthly')" class="py-2 px-3 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-lg transition disabled:opacity-50">$5 / month</button>
                                    <button type="button" data-canvas-checkout data-pro-yearly-price onclick="handleCanvasCheckout('yearly')" class="py-2 px-3 bg-violet-600 hover:bg-violet-500 text-white font-bold text-xs rounded-lg transition disabled:opacity-50">$45 / year</button>
                                </div>
                            </div>
                        </div>
                        <button id="canvasManageBillingBtn" type="button" onclick="handleCanvasBillingPortal()" class="hidden w-full py-2 px-4 border border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-300 font-bold text-xs rounded-xl transition">Manage subscription</button>

                        <!-- Guided Canvas Setup -->
                        <div id="canvasOnboardingArea" class="hidden rounded-xl border border-indigo-200 bg-indigo-50/70 p-4 dark:border-indigo-900/70 dark:bg-indigo-950/20">
                            <div id="canvasOnboardingSteps"></div>
                        </div>

                        <!-- Canvas Connector Form -->
                        <form id="canvasConnectorArea" onsubmit="event.preventDefault(); handleCanvasConnect()" class="hidden p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-4">
                            <div class="font-bold text-sm text-zinc-900 dark:text-white">Connect Your Canvas Instance</div>
                            <div id="canvasConnectorMsg" class="hidden text-xs rounded-lg px-3 py-2 border"></div>
                            <div>
                                <label for="canvasDomainInput" class="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">Canvas Instance URL</label>
                                <input type="text" id="canvasDomainInput" placeholder="https://canvas.myschool.edu" class="w-full px-3 py-2 bg-white dark:bg-brand-800 border border-zinc-300 dark:border-brand-600 rounded-lg text-xs text-zinc-900 dark:text-white placeholder-zinc-400 focus:outline-none focus:border-indigo-500 transition">
                            </div>
                            <div>
                                <label for="canvasTokenInput" class="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">Personal Access Token</label>
                                <input type="password" id="canvasTokenInput" autocomplete="off" placeholder="Canvas → Account → Settings → + New Access Token" class="w-full px-3 py-2 bg-white dark:bg-brand-800 border border-zinc-300 dark:border-brand-600 rounded-lg text-xs text-zinc-900 dark:text-white placeholder-zinc-400 focus:outline-none focus:border-indigo-500 font-mono transition">
                                <p class="text-[11px] text-zinc-400 mt-1.5">Canvas: Account → Settings → Approved Integrations → + New Access Token.</p>
                            </div>
                            <button type="submit" id="canvasConnectBtn" class="w-full py-2 px-4 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl transition flex items-center justify-center gap-2">
                                Connect Canvas LMS
                            </button>
                            <button type="button" id="canvasMockConnectBtn" onclick="handleCanvasConnectMock()" class="hidden w-full py-2 px-4 border border-dashed border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-300 font-bold text-xs rounded-xl transition">
                                Try the guided sample setup (Dev only)
                            </button>
                            <p class="hidden text-[11px] text-zinc-400" id="canvasMockConnectHint">Use the sample account to test connecting, choosing courses, and importing assignments without Canvas credentials.</p>
                        </form>

                        <!-- Connected State + Sync Trigger -->
                        <div id="canvasSyncTriggerArea" class="hidden p-4 bg-emerald-50 dark:bg-emerald-950/20 rounded-xl border border-emerald-200 dark:border-emerald-800/50 space-y-3">
                            <div class="flex items-center justify-between">
                                <div>
                                    <div class="font-bold text-sm text-zinc-900 dark:text-white flex items-center gap-1.5">
                                        <span class="w-2 h-2 rounded-full bg-emerald-500 inline-block"></span> Canvas Connected
                                    </div>
                                    <div id="canvasConnectedDomain" class="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 font-mono"></div>
                                    <div id="canvasLastSynced" class="text-[11px] text-zinc-400 mt-0.5">Not synced yet</div>
                                </div>
                                <button type="button" onclick="handleCanvasDisconnect()" class="text-[11px] text-zinc-400 hover:text-red-500 transition font-medium">Disconnect</button>
                            </div>
                            <button type="button" onclick="openCanvasSyncModal()" class="w-full py-2 px-4 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl transition flex items-center justify-center gap-2">
                                <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
                                Sync Canvas coursework…
                            </button>
                        </div>

                        <!-- SNHU Brightspace Calendar Sync -->
                        <div id="brightspaceSyncArea" class="hidden p-4 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-3">
                            <div>
                                <div class="font-bold text-sm text-zinc-900 dark:text-white">SNHU Brightspace Calendar</div>
                                <p class="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">Sync SNHU calendar events and assignment due dates into your DueVinci calendar. This calendar feed does not create course records or Smart Plan tasks.</p>
                            </div>
                            <form id="brightspaceConnectArea" onsubmit="event.preventDefault(); connectBrightspaceCalendar()" class="space-y-2">
                                <ol class="ml-4 list-decimal space-y-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                                    <li>In SNHU Brightspace, open Calendar → Settings and enable Calendar Feeds.</li>
                                    <li>Select Subscribe → All Calendars and Tasks, then copy the private feed link.</li>
                                    <li>Paste it below. DueVinci stores it encrypted and never displays it after saving.</li>
                                </ol>
                                <label for="brightspaceFeedUrlInput" class="block text-xs font-medium text-zinc-600 dark:text-zinc-300">Private calendar feed link</label>
                                <input type="password" id="brightspaceFeedUrlInput" autocomplete="off" spellcheck="false" placeholder="Paste the SNHU Brightspace feed link" class="w-full px-3 py-2 bg-white dark:bg-brand-800 border border-zinc-300 dark:border-brand-600 rounded-lg text-xs text-zinc-900 dark:text-white placeholder-zinc-400 focus:outline-none focus:border-indigo-500 font-mono transition">
                                <button type="submit" id="brightspaceConnectButton" class="w-full py-2 px-4 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl transition disabled:opacity-50">Connect and sync SNHU calendar</button>
                            </form>
                            <div id="brightspaceConnectedArea" class="hidden space-y-2">
                                <div class="flex items-center justify-between gap-2">
                                    <span class="text-xs font-semibold text-emerald-700 dark:text-emerald-300">SNHU calendar connected</span>
                                    <button type="button" id="brightspaceDisconnectButton" onclick="disconnectBrightspaceCalendar()" class="text-[11px] text-zinc-500 hover:text-red-500 transition">Disconnect</button>
                                </div>
                                <p id="brightspaceLastSynced" class="text-[11px] text-zinc-500 dark:text-zinc-400">Loading sync details…</p>
                                <button type="button" id="brightspaceSyncButton" onclick="syncBrightspaceCalendar()" class="w-full py-2 px-4 border border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-300 font-bold text-xs rounded-xl transition disabled:opacity-50">Sync now</button>
                            </div>
                            <p id="brightspaceSyncMessage" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
                        </div>

                        <div id="calendarProvidersArea" class="hidden space-y-3 border-t border-zinc-200 pt-4 dark:border-brand-700">
                            <div>
                                <h3 class="text-sm font-bold text-zinc-900 dark:text-white">Google Calendar and Outlook · Pro</h3>
                                <p class="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">Read-only sync imports event titles and dates from your default calendar, from 30 days ago through 180 days ahead. DueVinci does not edit your provider calendar. Disconnect removes the saved token and hides imported events.</p>
                            </div>
                            <div class="divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-brand-700 dark:border-brand-700">
                                <section class="space-y-2 p-3" aria-labelledby="googleCalendarTitle">
                                    <div class="flex flex-wrap items-start justify-between gap-3">
                                        <div class="min-w-0"><h4 id="googleCalendarTitle" class="text-xs font-bold text-zinc-900 dark:text-white">Google Calendar</h4><p id="googleCalendarStatus" class="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">Checking connection…</p></div>
                                        <button id="calendarGoogleConnectButton" type="button" onclick="connectCalendarProvider('google')" class="min-h-[44px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-800">Connect</button>
                                    </div>
                                    <div id="googleCalendarConnectedArea" class="hidden flex flex-wrap gap-2">
                                        <button id="googleCalendarSyncButton" type="button" onclick="syncCalendarProvider('google')" class="min-h-[44px] rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50">Sync now</button>
                                        <button id="googleCalendarDisconnectButton" type="button" onclick="disconnectCalendarProvider('google')" class="min-h-[44px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-800">Disconnect</button>
                                    </div>
                                </section>
                                <section class="space-y-2 p-3" aria-labelledby="outlookCalendarTitle">
                                    <div class="flex flex-wrap items-start justify-between gap-3">
                                        <div class="min-w-0"><h4 id="outlookCalendarTitle" class="text-xs font-bold text-zinc-900 dark:text-white">Microsoft Outlook</h4><p id="outlookCalendarStatus" class="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">Checking connection…</p></div>
                                        <button id="calendarOutlookConnectButton" type="button" onclick="connectCalendarProvider('outlook')" class="min-h-[44px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-800">Connect</button>
                                    </div>
                                    <div id="outlookCalendarConnectedArea" class="hidden flex flex-wrap gap-2">
                                        <button id="outlookCalendarSyncButton" type="button" onclick="syncCalendarProvider('outlook')" class="min-h-[44px] rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50">Sync now</button>
                                        <button id="outlookCalendarDisconnectButton" type="button" onclick="disconnectCalendarProvider('outlook')" class="min-h-[44px] rounded-lg border border-zinc-300 px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-brand-600 dark:text-zinc-200 dark:hover:bg-brand-800">Disconnect</button>
                                    </div>
                                </section>
                            </div>
                            <p id="calendarProviderSyncMessage" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
                        </div>

                        <div id="canvasAutoSyncArea" class="hidden space-y-3 border-t border-zinc-200 pt-4 dark:border-brand-700">
                            <div>
                                <h3 class="text-sm font-bold text-zinc-900 dark:text-white">Automatic Canvas refresh · Pro</h3>
                                <p class="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">DueVinci checks selected Canvas courses about once an hour. If enabled, it can send a browser push alert when Canvas posts or changes a grade. Refresh only reads your selected courses and submissions.</p>
                            </div>
                            <label class="flex min-h-[44px] items-center justify-between gap-3 rounded-lg border border-zinc-200 px-3 text-xs font-semibold text-zinc-700 dark:border-brand-700 dark:text-zinc-200">
                                <span>Refresh my selected Canvas courses automatically</span><input id="canvasAutoSyncEnabled" type="checkbox" class="h-4 w-4 accent-indigo-600">
                            </label>
                            <label class="flex min-h-[44px] items-center justify-between gap-3 rounded-lg border border-zinc-200 px-3 text-xs font-semibold text-zinc-700 dark:border-brand-700 dark:text-zinc-200">
                                <span>Alert me when a Canvas grade is posted</span><input id="canvasGradeAlertsEnabled" type="checkbox" class="h-4 w-4 accent-indigo-600">
                            </label>
                            <button type="button" id="canvasAutoSyncSaveButton" onclick="saveCanvasAutoSyncSettings()" class="min-h-[44px] rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50">Save refresh settings</button>
                            <p id="canvasAutoSyncStatus" role="status" aria-live="polite" class="hidden text-xs text-zinc-500 dark:text-zinc-400"></p>
                        </div>

                        <!-- Canvas Sync Modal -->
                        <div id="canvasSyncModal" aria-hidden="true" onclick="if (event.target === this) closeCanvasSyncModal()" class="hidden fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
                            <div role="dialog" aria-modal="true" aria-labelledby="canvasSyncModalTitle" class="relative w-full max-w-lg bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
                                <div class="flex items-center justify-between p-5 border-b border-zinc-200 dark:border-brand-700">
                                    <div>
                                        <h3 id="canvasSyncModalTitle" class="text-sm font-bold text-zinc-900 dark:text-white">Sync Canvas coursework</h3>
                                        <p class="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">Import selected courses plus their dated assignments.</p>
                                    </div>
                                    <button type="button" data-modal-close aria-label="Close Canvas sync" onclick="closeCanvasSyncModal()" class="text-zinc-400 hover:text-zinc-700 dark:hover:text-white transition text-lg">✕</button>
                                </div>
                                <div id="canvasSyncModalMsg" class="hidden mx-5 mt-4 p-3 rounded-xl text-xs border"></div>
                                <div class="flex-1 overflow-y-auto p-5" id="canvasCourseList">
                                    <div class="flex flex-col items-center justify-center py-10 text-zinc-400 gap-3">
                                        <svg class="animate-spin h-5 w-5 text-indigo-500" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"/><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"/></svg>
                                        <span class="text-xs">Loading courses from Canvas…</span>
                                    </div>
                                </div>
                                <div class="p-4 border-t border-zinc-200 dark:border-brand-700 flex justify-between items-center gap-3">
                                    <span id="canvasSyncCount" class="text-xs text-zinc-500 dark:text-zinc-400"></span>
                                    <div class="flex gap-2">
                                        <button type="button" onclick="closeCanvasSyncModal()" class="px-3 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 bg-zinc-100 dark:bg-brand-700 hover:bg-zinc-200 dark:hover:bg-brand-600 rounded-lg transition">Cancel</button>
                                        <button type="button" id="canvasSyncConfirmBtn" onclick="handleCanvasSyncConfirm()" class="px-4 py-1.5 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition disabled:opacity-50">Sync selected</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                    </div>
                    </div>
                </div>
        `;
        document.body.appendChild(div);
        div.addEventListener('click', (event) => {
            if (event.target === div) closeSettingsModal();
        });
    }

    const form = document.getElementById('settingsForm');
    if (form && !form.dataset.listenerAttached) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = document.getElementById('profileEmail').value;
            const password = document.getElementById('profilePassword').value;
            const displayName = document.getElementById('profileDisplayName').value;
            const msgEl = document.getElementById('settingsMsg');

            let updates = {};
            if (email && email !== currentUser?.email) updates.email = email;
            if (password) updates.password = password;

            const savedDisplayName = await getProfileDisplayName(currentUser);
            const hasNameChange = String(displayName || '').trim() !== savedDisplayName;

            if (Object.keys(updates).length === 0 && !hasNameChange) {
                msgEl.textContent = "No changes made.";
                msgEl.className = "text-xs text-center mt-2 text-zinc-500";
                msgEl.classList.remove('hidden');
                return;
            }

            let error = null;
            if (hasNameChange) {
                try {
                    await saveProfileDisplayName(displayName, currentUser);
                } catch (nameError) {
                    error = nameError;
                }
            }
            if (!error && Object.keys(updates).length > 0) {
                ({ error } = await supabaseClient.auth.updateUser(updates));
            }
            if (error) {
                msgEl.textContent = error.message;
                msgEl.className = "text-xs text-center mt-2 text-red-500";
            } else {
                msgEl.textContent = "Profile updated successfully!";
                msgEl.className = "text-xs text-center mt-2 text-green-500";
                document.getElementById('profilePassword').value = '';
            }
            msgEl.classList.remove('hidden');
        });
        form.dataset.listenerAttached = 'true';
    }
}

export function openSettingsModal() {
    if (typeof document === 'undefined') return;
    ensureSettingsModalExists();
    const modal = document.getElementById('settingsModal');
    if (!modal) return;
    // Reveal the dialog before loading optional subscription/profile/preferences data. A
    // slow or unavailable enhancement should never make the Settings panel appear broken.
    showAccessibleModal(modal, closeSettingsModal);
    try {
        applySubscriptionCatalog(document);
        if (currentUser) {
            const emailInput = document.getElementById('profileEmail');
            if (emailInput) emailInput.value = currentUser.email;
            const displayNameInput = document.getElementById('profileDisplayName');
            if (displayNameInput) {
                getProfileDisplayName(currentUser).then((displayName) => {
                    displayNameInput.value = displayName || currentUser?.user_metadata?.full_name || currentUser?.user_metadata?.name || '';
                }).catch((error) => console.warn('Settings profile name could not be loaded:', error));
            }
            const avatarInput = document.getElementById('profileAvatarInput');
            if (avatarInput && !avatarInput.dataset.bound) {
                avatarInput.addEventListener('change', (event) => uploadProfileAvatar(event.target.files?.[0], currentUser));
                avatarInput.dataset.bound = 'true';
            }
            const badgeSelect = document.getElementById('profileAvatarBadgeSelect');
            if (badgeSelect) {
                badgeSelect.value = getProfileEasterEgg(currentUser) || '';
                if (!badgeSelect.dataset.bound) {
                    badgeSelect.addEventListener('change', () => {
                        const saved = setProfileEasterEgg(badgeSelect.value, currentUser);
                        const message = document.getElementById('profileBadgeMsg');
                        if (message) {
                            message.textContent = saved
                                ? (badgeSelect.value ? 'Profile badge updated.' : 'Profile badge removed.')
                                : 'Could not update the profile badge.';
                            message.classList.remove('hidden');
                        }
                    });
                    badgeSelect.dataset.bound = 'true';
                }
            }
        }
        const themeSelect = document.getElementById('themeSelect');
        if (themeSelect) themeSelect.value = localStorage.getItem('theme') || 'system';

        injectAppearanceSettingsExtras();
        const degreeThemeSelect = document.getElementById('degreeThemeSelect');
        if (degreeThemeSelect) degreeThemeSelect.value = getDegreeTheme();
        document.querySelectorAll('[data-feature-toggle]').forEach((input) => {
            input.checked = isWorkspaceFeatureVisible(input.dataset.featureToggle);
        });
        injectReminderSettings();
        refreshReminderSettings();
        Promise.resolve(window.refreshStudyCalibrationSettings?.()).catch(() => {});
        Promise.resolve(window.refreshLmsChangeAlertSettings?.()).catch(() => {});
        Promise.resolve(window.refreshCalendarProviderSettings?.()).catch(() => {});

        const dfSelect = document.getElementById('dateFormatSelect');
        if (dfSelect) dfSelect.value = localStorage.getItem('duevinci_date_format') || 'YYYY-MM-DD';
        const weekStartDaySelect = document.getElementById('weekStartDaySelect');
        if (weekStartDaySelect) weekStartDaySelect.value = getWeekStartDay();

        const muteSwitch = document.getElementById('muteAlarmSwitch');
        if (muteSwitch) muteSwitch.checked = localStorage.getItem('duevinci_mute_alarm') === 'true';

        const gpaSelect = document.getElementById('gpaScaleSelect');
        if (gpaSelect) gpaSelect.value = localStorage.getItem('duevinci_gpa_scale') || '4.0';

        const acadSwitch = document.getElementById('academicsSwitch');
        if (acadSwitch) acadSwitch.checked = localStorage.getItem('duevinci_hide_academics') !== 'true';

        applyDashboardWidgetLayout();
    } catch (error) {
        console.error('Settings opened, but some preferences could not be loaded:', error);
    }
}

export function closeSettingsModal() {
    const m = document.getElementById('settingsModal');
    hideAccessibleModal(m);
    const msg = document.getElementById('settingsMsg');
    if (msg) msg.classList.add('hidden');
}

const SETTINGS_MOVED_NOTICE_KEY = 'duevinci_settings_moved_notice_v1';

export function showSettingsMovedNotice() {
    if (typeof document === 'undefined' || typeof localStorage === 'undefined') return;
    if (localStorage.getItem(SETTINGS_MOVED_NOTICE_KEY)) return;
    if (document.getElementById('settingsMovedNotice')) return;

    const modal = document.createElement('div');
    modal.id = 'settingsMovedNotice';
    modal.className = 'fixed inset-0 z-[70] flex items-center justify-center bg-zinc-900/55 p-4 backdrop-blur-sm';
    modal.innerHTML = `
        <section class="w-full max-w-sm rounded-3xl border border-zinc-200 bg-white p-7 text-center shadow-2xl dark:border-brand-600 dark:bg-brand-800" role="dialog" aria-modal="true" aria-labelledby="settingsMovedTitle">
            <h2 id="settingsMovedTitle" class="text-xl font-extrabold text-zinc-900 dark:text-white">Settings have moved</h2>
            <p class="mt-2 text-sm leading-relaxed text-zinc-500 dark:text-zinc-300">Your profile card at the bottom of the sidebar is now your home for Settings, account details, and your profile photo.</p>
            <button type="button" id="settingsMovedDismiss" class="mt-6 w-full rounded-xl bg-indigo-600 px-4 py-3 text-sm font-bold text-white transition hover:bg-indigo-700">Got it</button>
        </section>`;
    document.body.appendChild(modal);
    const dismiss = () => {
        localStorage.setItem(SETTINGS_MOVED_NOTICE_KEY, 'true');
        modal.remove();
    };
    modal.addEventListener('click', (event) => {
        if (event.target === modal) dismiss();
    });
    document.getElementById('settingsMovedDismiss')?.addEventListener('click', dismiss);
}

export function switchSettingsTab(tabName, options = {}) {
    const tabs = ['profile', 'appearance', 'study', 'backup', 'privacy', 'canvas'];
    if (!tabs.includes(tabName)) return;
    tabs.forEach(t => {
        const content = document.getElementById(`content-${t}`);
        const tabBtn = document.getElementById(`tab-${t}`);
        if (content) {
            if (t === tabName) content.classList.remove('hidden');
            else content.classList.add('hidden');
            content.setAttribute('aria-hidden', t === tabName ? 'false' : 'true');
        }
        if (tabBtn) {
            if (t === tabName) tabBtn.setAttribute('aria-current', 'page');
            else tabBtn.removeAttribute('aria-current');
            if (t === tabName) {
                tabBtn.classList.add('font-bold', 'bg-zinc-200', 'dark:bg-brand-700', 'text-indigo-600', 'dark:text-indigo-400');
                tabBtn.classList.remove('font-medium', 'text-zinc-600', 'dark:text-zinc-400');
            } else {
                tabBtn.classList.remove('font-bold', 'bg-zinc-200', 'dark:bg-brand-700', 'text-indigo-600', 'dark:text-indigo-400');
                tabBtn.classList.add('font-medium', 'text-zinc-600', 'dark:text-zinc-400');
            }
        }
    });
    const scrollPane = document.querySelector('#settingsModal .settings-scroll-pane');
    if (scrollPane) scrollPane.scrollTop = 0;
    document.getElementById(`tab-${tabName}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // When switching to Canvas tab, refresh its state
    if (tabName === 'canvas' && options.refresh !== false) {
        if (typeof window.initCanvasSettingsTab === 'function') window.initCanvasSettingsTab();
    }
}

export function ensureSupportModalExists() {
    if (typeof document === 'undefined') return;
    let div = document.getElementById('supportModal');
    if (!div) {
        div = document.createElement('div');
        div.id = 'supportModal';
        div.className = 'fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/60 backdrop-blur-sm hidden p-4';
        div.setAttribute('aria-hidden', 'true');
        div.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="supportModalTitle" class="bg-white dark:bg-brand-800 border border-zinc-200 dark:border-brand-600 w-full max-w-2xl rounded-2xl shadow-2xl flex flex-col sm:flex-row overflow-hidden min-h-0 max-h-[90vh]">
                <div class="w-full sm:w-48 bg-zinc-50 dark:bg-brand-900 border-b sm:border-b-0 sm:border-r border-zinc-200 dark:border-brand-700 p-3 sm:p-4 shrink-0 flex flex-col justify-between">
                    <div>
                        <div class="flex items-center gap-2 mb-4 px-2">
                            <span class="text-indigo-600 dark:text-indigo-400 font-bold text-sm">Help & Support</span>
                        </div>
                        <nav class="flex gap-1 overflow-x-auto sm:block sm:space-y-1" aria-label="Support sections">
                            <button type="button" onclick="switchSupportTab('contact')" aria-current="page" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-bold bg-zinc-200 dark:bg-brand-700 text-indigo-600 dark:text-indigo-400 transition" id="support-tab-contact">Contact Steven</button>
                            <button type="button" onclick="switchSupportTab('faq')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="support-tab-faq">Quick FAQ</button>
                            <button type="button" onclick="switchSupportTab('github')" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="support-tab-github">GitHub & Bugs</button>
                            <button type="button" onclick="switchSupportTab('inbox'); loadSupportInbox()" class="shrink-0 sm:w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-brand-700 transition" id="support-tab-inbox">Support Inbox</button>
                        </nav>
                    </div>
                    <div class="pt-4 border-t border-zinc-200/60 dark:border-brand-700/60 text-[11px] space-y-1 px-1">
                        <span class="text-zinc-400 dark:text-zinc-500 block">DueVinci Support</span>
                        <a href="${getBasePath()}legal/privacy.html" class="block text-zinc-500 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-400 font-medium">Privacy Policy</a>
                    </div>
                </div>
                <div class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <button type="button" data-modal-close aria-label="Close Help and Support" onclick="closeSupportModal()" class="absolute right-3 top-3 z-20 rounded-lg px-2 py-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-300 dark:hover:bg-brand-700 dark:hover:text-white">✕</button>
                    <div class="support-scroll-pane min-h-0 flex-1 overflow-y-auto overscroll-contain p-6 pt-16">
                    <div id="support-content-contact" aria-hidden="false" class="block space-y-4">
                        <div>
                            <h2 id="supportModalTitle" class="text-xl font-bold dark:text-white mb-1">Get Help & Reach Out</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Have a question or need assistance? Send a message directly to Steven.</p>
                        </div>
                        <form id="supportForm" onsubmit="submitSupportMessage(event)" class="space-y-3">
                            <div>
                                <label for="supportCategory" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Topic / Category</label>
                                <select id="supportCategory" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500 cursor-pointer">
                                    <option value="General Question">General Question & Support</option>
                                    <option value="Bug Report">Bug or Glitch Report</option>
                                    <option value="Syllabus AI Parsing">Syllabus AI Import Assistance</option>
                                    <option value="Grades & Calculation">Grades & GPA Calculation Question</option>
                                    <option value="Feature Request">Feature Request / Idea</option>
                                </select>
                            </div>
                            <div>
                                <label for="supportEmail" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Your Email</label>
                                <input type="email" id="supportEmail" autocomplete="email" required placeholder="your.email@school.edu" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500">
                            </div>
                            <div>
                                <label for="supportSubject" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Subject</label>
                                <input type="text" id="supportSubject" required placeholder="Brief description of what you need help with" class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500">
                            </div>
                            <div>
                                <label for="supportMessageText" class="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1">Message</label>
                                <textarea id="supportMessageText" rows="4" required placeholder="Describe your question or issue in detail..." class="w-full border border-zinc-300 dark:border-brand-600 dark:bg-brand-900 dark:text-white rounded-lg p-2.5 text-xs focus:outline-none focus:border-indigo-500"></textarea>
                            </div>
                            <div class="flex gap-2 pt-1">
                                <button type="submit" id="supportSubmitBtn" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 rounded-lg transition text-xs shadow-sm">Send Message</button>
                                <button type="button" onclick="sendDirectMailto()" class="px-4 bg-zinc-100 hover:bg-zinc-200 dark:bg-brand-700 dark:hover:bg-brand-600 text-zinc-800 dark:text-zinc-200 font-medium py-2.5 rounded-lg transition text-xs flex items-center gap-1.5" title="Open directly in your default mail app">
                                    <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg> Email App
                                </button>
                            </div>
                            <p id="supportFeedbackMsg" class="text-xs text-center hidden mt-2"></p>
                        </form>
                    </div>

                    <div id="support-content-faq" aria-hidden="true" class="hidden space-y-4">
                        <div>
                            <h2 class="text-xl font-bold dark:text-white mb-1">Frequently Asked Questions</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Quick answers to common questions about DueVinci.</p>
                        </div>
                        <div class="space-y-3 text-xs">
                            <div class="p-3.5 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-1">
                                <h4 class="font-bold text-zinc-900 dark:text-white text-sm">How do I import a syllabus via AI?</h4>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    Go to the <strong>Classes</strong> page and click <strong>Import Course</strong>. Upload your syllabus PDF or screenshot, and Google Gemini will automatically extract course details, units, and weekly assignments.
                                </p>
                            </div>
                            <div class="p-3.5 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-1">
                                <h4 class="font-bold text-zinc-900 dark:text-white text-sm">How does GPA calculation work?</h4>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    The <strong>Grades</strong> page calculates average scores across your course assignments. You can customize the scale (4.0 or 5.0) in Settings and check <em>Exclude</em> on any lesson to omit it from calculations.
                                </p>
                            </div>
                            <div class="p-3.5 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-1">
                                <h4 class="font-bold text-zinc-900 dark:text-white text-sm">How do I export my calendar?</h4>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    Head to the <strong>Calendar</strong> page and click <strong>Export Calendar (.ics)</strong> at the bottom of the sidebar to download a calendar file compatible with Google Calendar, Apple Calendar, and Outlook.
                                </p>
                            </div>
                            <div class="p-3.5 bg-zinc-50 dark:bg-brand-900 rounded-xl border border-zinc-200 dark:border-brand-700 space-y-1">
                                <h4 class="font-bold text-zinc-900 dark:text-white text-sm">How do I permanently delete my account?</h4>
                                <p class="text-zinc-600 dark:text-zinc-300 leading-relaxed">
                                    Open <strong>Settings > Profile</strong> and locate the <strong>Danger Zone</strong>. Click <em>Delete Account & All Data</em> and type DELETE to erase all database rows and local tokens.
                                </p>
                            </div>
                        </div>
                    </div>

                    <div id="support-content-github" aria-hidden="true" class="hidden space-y-4">
                        <div>
                            <h2 class="text-xl font-bold dark:text-white mb-1">GitHub & Issue Tracker</h2>
                            <p class="text-sm text-zinc-500 dark:text-zinc-400">Track bugs, request features, and contribute to DueVinci.</p>
                        </div>
                        <div class="space-y-3 text-xs">
                            <a href="https://github.com/saappleg/DueVinci/issues" target="_blank" class="p-4 bg-zinc-50 dark:bg-brand-900 hover:bg-zinc-100 dark:hover:bg-brand-700 rounded-xl border border-zinc-200 dark:border-brand-700 block transition group">
                                <div class="font-bold text-zinc-900 dark:text-white text-sm flex items-center justify-between">
                                    <span>Submit a Bug Report on GitHub</span>
                                    <span class="text-indigo-600 dark:text-indigo-400 group-hover:translate-x-0.5 transition">→</span>
                                </div>
                                <p class="text-zinc-500 dark:text-zinc-400 mt-1">Found something broken or misbehaving? Open an issue on GitHub with steps to reproduce.</p>
                            </a>
                            <a href="https://github.com/saappleg/DueVinci/issues" target="_blank" class="p-4 bg-zinc-50 dark:bg-brand-900 hover:bg-zinc-100 dark:hover:bg-brand-700 rounded-xl border border-zinc-200 dark:border-brand-700 block transition group">
                                <div class="font-bold text-zinc-900 dark:text-white text-sm flex items-center justify-between">
                                    <span>Propose a Feature Request</span>
                                    <span class="text-indigo-600 dark:text-indigo-400 group-hover:translate-x-0.5 transition">→</span>
                                </div>
                                <p class="text-zinc-500 dark:text-zinc-400 mt-1">Have an idea for a new widget, study tool, or integration? Let us know on GitHub.</p>
                            </a>
                            <a href="https://github.com/saappleg/DueVinci" target="_blank" class="p-4 bg-zinc-50 dark:bg-brand-900 hover:bg-zinc-100 dark:hover:bg-brand-700 rounded-xl border border-zinc-200 dark:border-brand-700 block transition group">
                                <div class="font-bold text-zinc-900 dark:text-white text-sm flex items-center justify-between">
                                    <span>View DueVinci Repository</span>
                                    <span class="text-indigo-600 dark:text-indigo-400 group-hover:translate-x-0.5 transition">→</span>
                                </div>
                                <p class="text-zinc-500 dark:text-zinc-400 mt-1">Star the project or inspect the open-source code.</p>
                            </a>
                        </div>
                    </div>

                    <div id="support-content-inbox" aria-hidden="true" class="hidden space-y-3">
                        <div><h2 class="text-xl font-bold dark:text-white mb-1">Support Inbox</h2><p class="text-sm text-zinc-500 dark:text-zinc-400">Review and resolve incoming support tickets.</p></div>
                        <p id="supportInboxFeedback" class="text-xs text-red-500"></p>
                        <div id="supportInboxList" class="space-y-3"></div>
                    </div>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(div);
        div.addEventListener('click', (event) => {
            if (event.target === div) closeSupportModal();
        });
    }
}

export function openSupportModal() {
    ensureSupportModalExists();
    if (currentUser) {
        const emailInput = document.getElementById('supportEmail');
        if (emailInput && !emailInput.value) emailInput.value = currentUser.email;
    }
    const modal = document.getElementById('supportModal');
    showAccessibleModal(modal, closeSupportModal);
}

export function closeSupportModal() {
    const modal = document.getElementById('supportModal');
    hideAccessibleModal(modal);
    const msg = document.getElementById('supportFeedbackMsg');
    if (msg) msg.classList.add('hidden');
}

export function switchSupportTab(tabName) {
    const tabs = ['contact', 'faq', 'github', 'inbox'];
    if (!tabs.includes(tabName)) return;
    tabs.forEach(t => {
        const content = document.getElementById(`support-content-${t}`);
        const tabBtn = document.getElementById(`support-tab-${t}`);
        if (content) {
            if (t === tabName) content.classList.remove('hidden');
            else content.classList.add('hidden');
            content.setAttribute('aria-hidden', t === tabName ? 'false' : 'true');
        }
        if (tabBtn) {
            if (t === tabName) tabBtn.setAttribute('aria-current', 'page');
            else tabBtn.removeAttribute('aria-current');
            if (t === tabName) {
                tabBtn.classList.add('font-bold', 'bg-zinc-200', 'dark:bg-brand-700', 'text-indigo-600', 'dark:text-indigo-400');
                tabBtn.classList.remove('font-medium', 'text-zinc-600', 'dark:text-zinc-400');
            } else {
                tabBtn.classList.remove('font-bold', 'bg-zinc-200', 'dark:bg-brand-700', 'text-indigo-600', 'dark:text-indigo-400');
                tabBtn.classList.add('font-medium', 'text-zinc-600', 'dark:text-zinc-400');
            }
        }
    });
    const scrollPane = document.querySelector('#supportModal .support-scroll-pane');
    if (scrollPane) scrollPane.scrollTop = 0;
    document.getElementById(`support-tab-${tabName}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function escapeSupportHtml(value) {
    return String(value || '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character] || character));
}

export async function loadSupportInbox() {
    const list = document.getElementById('supportInboxList');
    const feedback = document.getElementById('supportInboxFeedback');
    if (!list || !feedback) return;
    list.innerHTML = '<p class="text-xs text-zinc-500">Loading tickets…</p>';
    feedback.textContent = '';
    try {
        const { data, error } = await supabaseClient.functions.invoke('manage-support-tickets', { body: { action: 'list' } });
        if (error || !data?.tickets) throw new Error(data?.error || error?.message || 'Unable to load tickets.');
        if (!data.tickets.length) { list.innerHTML = '<p class="text-xs text-zinc-500">No support tickets yet.</p>'; return; }
        list.innerHTML = data.tickets.map((ticket) => `<article class="border border-zinc-200 dark:border-brand-700 rounded-lg p-3 space-y-2"><div class="flex justify-between gap-3"><strong class="text-xs dark:text-white">${escapeSupportHtml(ticket.subject)}</strong><span class="text-[10px] text-zinc-500">${new Date(ticket.created_at).toLocaleString()}</span></div><p class="text-[11px] text-zinc-500">${escapeSupportHtml(ticket.email)} · ${escapeSupportHtml(ticket.category)}</p><p class="text-xs whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">${escapeSupportHtml(ticket.message)}</p><select onchange="updateSupportTicketStatus('${ticket.id}', this.value)" class="text-xs border rounded px-2 py-1 dark:bg-brand-900 dark:border-brand-600">${['open', 'in_progress', 'resolved', 'closed', 'delivery_failed'].map((status) => `<option value="${status}" ${ticket.status === status ? 'selected' : ''}>${status.replace('_', ' ')}</option>`).join('')}</select></article>`).join('');
    } catch (error) {
        list.innerHTML = '';
        feedback.textContent = error.message || 'Unable to load tickets.';
    }
}

export async function updateSupportTicketStatus(id, status) {
    const { data, error } = await supabaseClient.functions.invoke('manage-support-tickets', { body: { action: 'update', id, status } });
    if (error || !data?.success) alert(data?.error || error?.message || 'Unable to update ticket.');
}

export async function submitSupportMessage(e) {
    if (e) e.preventDefault();
    const category = document.getElementById('supportCategory')?.value || 'General';
    const email = document.getElementById('supportEmail')?.value || (currentUser?.email || '');
    const subject = document.getElementById('supportSubject')?.value || '';
    const message = document.getElementById('supportMessageText')?.value || '';
    const feedback = document.getElementById('supportFeedbackMsg');
    const btn = document.getElementById('supportSubmitBtn');

    if (!email || !subject || !message) {
        if (feedback) {
            feedback.textContent = "Please fill in all fields.";
            feedback.className = "text-xs text-center mt-2 text-red-500";
            feedback.classList.remove('hidden');
        }
        return;
    }

    if (btn) {
        btn.disabled = true;
        btn.textContent = "Sending...";
    }

    try {
        const { data, error } = await supabaseClient.functions.invoke('submit-support-ticket', {
            body: { category, email, subject, message }
        });
        let functionMessage = data?.error || error?.message;
        if (error?.context && typeof error.context.json === 'function') {
            const details = await error.context.json().catch(() => null);
            functionMessage = details?.error || functionMessage;
        }
        if (error || !data?.success) throw new Error(functionMessage || 'Unable to send support message.');
        fireConfetti();

        if (feedback) {
            feedback.textContent = "Thank you! Your message was delivered to Steven.";
            feedback.className = "text-xs text-center mt-2 text-green-500 font-bold";
            feedback.classList.remove('hidden');
        }

        if (document.getElementById('supportSubject')) document.getElementById('supportSubject').value = '';
        if (document.getElementById('supportMessageText')) document.getElementById('supportMessageText').value = '';

        setTimeout(() => {
            if (btn) {
                btn.disabled = false;
                btn.textContent = "Send Message";
            }
        }, 2000);
    } catch (err) {
        console.error("Support message error:", err);
        if (feedback) {
            feedback.textContent = `We couldn't send that message: ${err.message || 'please try again or use Email App.'}`;
            feedback.className = "text-xs text-center mt-2 text-red-500";
            feedback.classList.remove('hidden');
        }
        if (btn) {
            btn.disabled = false;
            btn.textContent = "Send Message";
        }
    }
}

export function sendDirectMailto() {
    const category = document.getElementById('supportCategory')?.value || 'DueVinci Help';
    const subject = document.getElementById('supportSubject')?.value || 'Support Request';
    const message = document.getElementById('supportMessageText')?.value || '';

    const mailSubject = encodeURIComponent(`[DueVinci ${category}] ${subject}`);
    const mailBody = encodeURIComponent(`${message}\n\n---\nSent from DueVinci User: ${currentUser?.email || 'Student'}`);

    if (typeof window !== 'undefined') {
        window.location.href = `mailto:support@duevinci.tech?subject=${mailSubject}&body=${mailBody}`;
    }
}

export async function confirmAccountDeletion() {
    const confirmed = confirm("Are you sure you want to permanently delete your account and all academic data? This removes your courses, assignments, grades, notes, calendar events, flashcard progress, Tutor usage history, and billing access. This action CANNOT be undone.");
    if (!confirmed) return;

    const typed = prompt("To confirm permanent deletion of your account and all data, please type DELETE in capital letters:");
    if (typed !== "DELETE") {
        alert("Deletion canceled. You must type DELETE to confirm.");
        return;
    }

    let preferenceSyncStopped = false;
    let accountDeletionSucceeded = false;
    try {
        const deletingUserId = currentUser?.id || null;
        if (currentUser && currentUser.id) {
            stopPreferenceSync();
            preferenceSyncStopped = true;
            const { data: deleteAccountData, error: deleteAccountError } = await supabaseClient.functions.invoke('delete-account');
            if (deleteAccountError) throw deleteAccountError;
            if (!deleteAccountData?.success) throw new Error(deleteAccountData?.error || 'Unable to delete account.');
            accountDeletionSucceeded = true;

            const cacheCleared = await clearOfflineUserData(deletingUserId);
            clearSubscriptionSnapshot();
            try { if (typeof localStorage !== 'undefined') localStorage.clear(); } catch { /* The server deletion has already completed. */ }
            try { if (typeof sessionStorage !== 'undefined') sessionStorage.clear(); } catch { /* The server deletion has already completed. */ }
            await supabaseClient.auth.signOut({ scope: 'local' }).catch(() => {});

            if (!cacheCleared) {
                alert('Your account was deleted, but this browser could not clear its offline cache. Clear this site’s browser data to remove the remaining local copy.');
            } else {
                alert('Your account and all associated data have been permanently deleted.');
            }
            if (typeof window !== 'undefined') window.location.href = 'index.html';
            return;
        }

        if (typeof localStorage !== 'undefined') localStorage.clear();
        if (typeof sessionStorage !== 'undefined') sessionStorage.clear();

        await supabaseClient.auth.signOut({ scope: 'local' });

        alert("Your account and all associated data have been permanently deleted.");
        if (typeof window !== 'undefined') window.location.href = 'index.html';
    } catch (err) {
        if (preferenceSyncStopped && !accountDeletionSucceeded && currentUser?.id) {
            initializePreferenceSync(currentUser).catch((syncError) => console.warn('Preference sync could not resume after deletion failed:', syncError.message || syncError));
        }
        console.error("Account deletion error:", err);
        let detail = err?.message || 'Please try again.';
        try {
            const body = await err?.context?.json?.();
            if (body?.error) detail = body.error;
        } catch { /* Keep the SDK error message. */ }
        alert(`Account deletion did not finish: ${detail} If the account is still available, you can retry deletion from Settings.`);
    }
}

// Restore Greek theme on load
if (typeof localStorage !== 'undefined' && localStorage.getItem('greekTheme') === 'on' && typeof document !== 'undefined') {
    document.documentElement.classList.add('greek-theme');
}

// Bind to window
if (typeof window !== 'undefined') {
    window.changeTheme = changeTheme;
    window.toggleGreekTheme = toggleGreekTheme;
    window.updateDateFormat = updateDateFormat;
    window.updateWeekStartDay = updateWeekStartDay;
    window.toggleMuteAlarm = toggleMuteAlarm;
    window.updateAlarmSound = updateAlarmSound;
    window.updateAmbientNoise = updateAmbientNoise;
    window.updateGpaScale = updateGpaScale;
    window.toggleSidebar = toggleSidebar;
    window.injectAppearanceSettingsExtras = injectAppearanceSettingsExtras;
    window.setWorkspaceFeatureVisibility = setWorkspaceFeatureVisibility;
    window.setHideCompletedCourses = setHideCompletedCourses;
    window.applyDashboardWidgetLayout = applyDashboardWidgetLayout;
    window.moveDashboardWidget = moveDashboardWidget;
    window.ensureSettingsModalExists = ensureSettingsModalExists;
    window.openSettingsModal = openSettingsModal;
    window.closeSettingsModal = closeSettingsModal;
    window.showSettingsMovedNotice = showSettingsMovedNotice;
    window.switchSettingsTab = switchSettingsTab;
    window.ensureSupportModalExists = ensureSupportModalExists;
    window.openSupportModal = openSupportModal;
    window.closeSupportModal = closeSupportModal;
    window.switchSupportTab = switchSupportTab;
    window.submitSupportMessage = submitSupportMessage;
    window.loadSupportInbox = loadSupportInbox;
    window.updateSupportTicketStatus = updateSupportTicketStatus;
    window.sendDirectMailto = sendDirectMailto;
    window.confirmAccountDeletion = confirmAccountDeletion;
    window.uploadProfileAvatar = (event) => uploadProfileAvatar(event?.target?.files?.[0], currentUser);
    window.removeProfileAvatar = () => removeProfileAvatar(currentUser);
}
