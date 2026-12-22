// --- AUTHENTICATION & USER SESSION MODULE ---
import { supabaseClient } from './config.js';
import { getCurrentPageName, getBasePath } from './utils.js';
import { getAppRouteName, resolveAppRouteHref } from './navigation.js';
import { initializePreferenceSync, stopPreferenceSync, syncPreferencesNow } from './preferences.js';
import { clearCachedProfileAvatarUrl, invalidateProfileAvatarRequests, refreshProfileAvatar } from './profileAvatar.js';
import { initializeReminderSettings, startReminderService, stopReminderService } from './reminders.js';
import { clearSubscriptionSnapshot } from './subscription.js';

export let currentUser = null;
let lastProcessedSessionToken = undefined;

// Keep only a known workspace name in this tab across email, passkey and OAuth sign-in.
// Never carry query strings, fragments or arbitrary URLs into a new session.
const RETURN_ROUTE_KEY = 'duevinci_return_route';

function isWorkspaceRoute(page) {
    return Boolean(page && page !== 'index' && getAppRouteName(page) === page);
}

function takeReturnRoute() {
    try {
        const page = sessionStorage.getItem(RETURN_ROUTE_KEY);
        sessionStorage.removeItem(RETURN_ROUTE_KEY);
        return isWorkspaceRoute(page) ? page : null;
    } catch {
        return null; // Storage may be disabled. Continue to the dashboard.
    }
}

export function showAuthMessage(msg, colorClass = "text-red-500") {
    if (typeof document === 'undefined') return;
    const msgEl = document.getElementById('authMessage');
    if (msgEl) {
        msgEl.textContent = msg;
        msgEl.className = `text-sm mt-2 ${colorClass}`;
        msgEl.classList.remove('hidden');
    }
}

export async function checkUser() {
    try {
        const { data: { session } } = await supabaseClient.auth.getSession();
        handleAuth(session);
        supabaseClient.auth.onAuthStateChange((_event, session) => handleAuth(session));
    } catch (err) {
        console.error('Error checking user session:', err);
    }
}

export async function handleAuth(session) {
    if (typeof document === 'undefined') return;
    if (!session && typeof navigator !== 'undefined' && navigator.onLine === false) {
        try {
            const offlineUser = JSON.parse(localStorage.getItem('duevinci_offline_user') || 'null');
            if (offlineUser?.id) session = { access_token: `offline:${offlineUser.id}`, user: offlineUser };
        } catch { /* Show the normal auth screen if no prior local session exists. */ }
    }
    const token = session?.access_token || null;
    if (token === lastProcessedSessionToken) return;
    lastProcessedSessionToken = token;

    const nextUserId = session?.user?.id || null;
    if (currentUser?.id && currentUser.id !== nextUserId) {
        stopReminderService();
        invalidateProfileAvatarRequests();
        clearCachedProfileAvatarUrl(currentUser);
        const image = document.getElementById('profileAvatarImage');
        image?.removeAttribute('src');
        image?.classList.add('hidden');
        document.getElementById('profileAvatarInitials')?.classList.remove('hidden');
    }

    if (session) {
        const destination = takeReturnRoute();
        if (destination && getCurrentPageName() === 'index' && session.user?.id) {
            window.location.replace(resolveAppRouteHref(`${destination}/index.html`, getBasePath(), window.location.href));
            return;
        }
        currentUser = session.user;
        if (currentUser?.id && typeof localStorage !== 'undefined') {
            localStorage.setItem('duevinci_offline_user', JSON.stringify({ id: currentUser.id, email: currentUser.email || '' }));
        }
        if (document.getElementById('authScreen')) document.getElementById('authScreen').classList.add('hidden');
        if (document.getElementById('appScreen')) document.getElementById('appScreen').classList.remove('hidden');
        document.body?.classList?.add('overflow-hidden');
        if (document.documentElement) document.documentElement.scrollTop = 0;
        if (document.body) document.body.scrollTop = 0;
        if (typeof window !== 'undefined') window.currentUser = currentUser;
        refreshProfileAvatar(currentUser).catch(() => {});
        const reminderUserId = currentUser?.id;
        initializeReminderSettings(currentUser).then(() => {
            if (reminderUserId && window.currentUser?.id === reminderUserId) startReminderService();
        }).catch((error) => console.warn('Reminders will retry when the account is available:', error.message || error));

        // Never block cached-page rendering on a cloud preference request.
        // Chrome's DevTools offline mode can still report navigator.onLine,
        // so this must be deliberately background-only.
        initializePreferenceSync(currentUser).catch((error) => {
            console.warn('Preference sync deferred until reconnect:', error.message || error);
        });

        const page = getCurrentPageName();
        if ((page === 'index' || page === 'index.html' || page === '') && document.getElementById('dashboardGrid')) {
            if (typeof window.loadDashboardStats === 'function') window.loadDashboardStats();
            if (typeof window.renderTodayWorkspace === 'function') window.renderTodayWorkspace();
            if (typeof window.renderWeeklyReview === 'function') window.renderWeeklyReview();
            if (typeof window.renderAcademicsDashboardWidget === 'function') window.renderAcademicsDashboardWidget('dashboardGrid');
            if (typeof window.renderStudyPlanDashboardWidget === 'function') window.renderStudyPlanDashboardWidget('studyPlanWidgetContainer');
            setTimeout(() => window.showDashboardStartupNotice?.(currentUser), 500);
        }
        if ((page === 'courses' || page === 'courses.html') && document.getElementById('coursesGrid')) {
            if (typeof window.loadCoursesPage === 'function') window.loadCoursesPage();
        }
        if ((page === 'calendar' || page === 'calendar.html') && document.getElementById('calendar')) {
            if (typeof window.initCalendar === 'function') window.initCalendar();
            if (typeof window.loadCalendarCourses === 'function') window.loadCalendarCourses();
        }
        if ((page === 'grades' || page === 'grades.html') && document.getElementById('gradesContainer')) {
            if (typeof window.loadGradesPage === 'function') window.loadGradesPage();
        }
        if ((page === 'tutor' || page === 'tutor.html') && document.getElementById('tutorWorkspace')) {
            if (typeof window.loadTutorPage === 'function') window.loadTutorPage();
        }
        if ((page === 'nursing' || page === 'nursing.html') && document.getElementById('nursingHub')) {
            if (typeof window.loadNursingPage === 'function') window.loadNursingPage();
        }
    } else {
        const wasSignedIn = Boolean(currentUser);
        currentUser = null;
        if (typeof window !== 'undefined') window.currentUser = null;
        stopPreferenceSync();
        stopReminderService();
        document.body?.classList?.remove('overflow-hidden');
        const page = getCurrentPageName();
        if (page !== 'index' && page !== 'index.html') {
            if (!wasSignedIn && isWorkspaceRoute(page)) {
                try { sessionStorage.setItem(RETURN_ROUTE_KEY, page); } catch { /* Sign-in still works without storage. */ }
            }
            if (typeof window !== 'undefined' && window.location) window.location.replace(getBasePath() + 'index.html');
        } else {
            if (document.getElementById('authScreen')) document.getElementById('authScreen').classList.remove('hidden');
            if (document.getElementById('appScreen')) document.getElementById('appScreen').classList.add('hidden');
        }
    }
}

export async function signUpWithEmail() {
    if (typeof document === 'undefined') return;
    const email = document.getElementById('authEmail')?.value;
    const password = document.getElementById('authPassword')?.value;
    if (!email || !password) return showAuthMessage("Please enter an email and password.");

    const { data, error } = await supabaseClient.auth.signUp({ email, password });
    if (error) showAuthMessage(error.message);
    else if (data?.session) showAuthMessage("Account created! You are now logged in.", "text-green-500");
    else showAuthMessage("Account created. Check your email to confirm it before signing in.", "text-green-500");
}

export async function signInWithEmail() {
    if (typeof document === 'undefined') return;
    const email = document.getElementById('authEmail')?.value;
    const password = document.getElementById('authPassword')?.value;
    if (!email || !password) return showAuthMessage("Please enter your email and password.");

    const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) showAuthMessage(error.message);
}

export async function signInWithGoogle() {
    try {
        const redirectTo = typeof window !== 'undefined'
            ? new URL('index.html', window.location.href).toString()
            : undefined;
        const { error } = await supabaseClient.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo },
        });
        if (error) showAuthMessage(error.message || 'Google sign-in could not be started.');
    } catch (error) {
        console.error('Google sign in error:', error);
        showAuthMessage('Google sign-in could not be started. Please try again.');
    }
}

export async function logout() {
    try {
        // Flush recent preferences before the local session disappears. If
        // offline or the request fails, syncPreferencesNow preserves a local
        // per-user pending snapshot for the next sign-in.
        await syncPreferencesNow();
        clearSubscriptionSnapshot();
        clearCachedProfileAvatarUrl(currentUser);
        if (typeof localStorage !== 'undefined') localStorage.removeItem('duevinci_offline_user');
        // A local sign-out works even when offline; the default global scope
        // can fail its network request before clearing the persisted session.
        await supabaseClient.auth.signOut({ scope: 'local' });
    } finally {
        currentUser = null;
        if (typeof window !== 'undefined') window.currentUser = null;
        if (typeof window !== 'undefined' && window.location) window.location.href = `${getBasePath()}index.html`;
    }
}

export function initPasskeyUI() {
    if (typeof document === 'undefined') return;
    const passkeySection = document.getElementById('passkeySignInSection');
    if (!passkeySection) return;

    // Check if WebAuthn / Platform Authenticator or Passkey is available in the browser
    if (typeof window !== 'undefined' && window.PublicKeyCredential) {
        passkeySection.classList.remove('hidden');
    }
}

export async function signInWithPasskey() {
    try {
        if (supabaseClient && supabaseClient.auth && typeof supabaseClient.auth.signInWithPasskey === 'function') {
            const { data, error } = await supabaseClient.auth.signInWithPasskey();
            if (error) {
                showAuthMessage(error.message || "Passkey sign-in failed. Please use email/password.");
            }
            return;
        }

        // WebAuthn platform prompt fallback
        if (typeof window !== 'undefined' && window.PublicKeyCredential) {
            showAuthMessage("Passkey credentials not found on this device. Sign in with email to register a passkey.");
        } else {
            showAuthMessage("Passkey authentication is not supported by your browser.");
        }
    } catch (err) {
        console.error("Passkey sign in error:", err);
        showAuthMessage("Passkey sign-in was cancelled or encountered an error.");
    }
}

export async function registerPasskey() {
    try {
        if (supabaseClient && supabaseClient.auth && typeof supabaseClient.auth.registerPasskey === 'function') {
            const { data, error } = await supabaseClient.auth.registerPasskey();
            if (error) {
                alert(`Passkey registration failed: ${error.message}`);
            } else {
                alert("Passkey registered successfully! You can now use Touch ID, Face ID, or your security key to log in.");
            }
            return;
        }

        if (typeof window !== 'undefined' && window.PublicKeyCredential) {
            alert("Passkey registration requires an active online session. Your biometric device is ready.");
        } else {
            alert("Passkeys are not supported on this browser or platform.");
        }
    } catch (err) {
        console.error("Passkey registration error:", err);
        alert("Passkey registration was cancelled or encountered an error.");
    }
}

// Bind to window for HTML event handlers
if (typeof window !== 'undefined') {
    window.checkUser = checkUser;
    window.handleAuth = handleAuth;
    window.showAuthMessage = showAuthMessage;
    window.signUpWithEmail = signUpWithEmail;
    window.signInWithEmail = signInWithEmail;
    window.signInWithGoogle = signInWithGoogle;
    window.logout = logout;
    window.signOut = logout;
    window.initPasskeyUI = initPasskeyUI;
    window.signInWithPasskey = signInWithPasskey;
    window.registerPasskey = registerPasskey;

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initPasskeyUI);
        } else {
            initPasskeyUI();
        }
    }
}
