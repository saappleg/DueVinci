import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeClientNavigation } from '../js/modules/navigation.js';

afterEach(() => vi.unstubAllGlobals());

function routeShell(label) {
    const attributes = new Map([['aria-label', label]]);
    const main = {
        get attributes() {
            return [...attributes].map(([name, value]) => ({ name, value }));
        },
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: (name) => attributes.delete(name),
        hasAttribute: (name) => attributes.has(name),
        getAttribute: (name) => attributes.get(name),
        childNodes: [],
        replaceChildren: vi.fn(),
        focus: vi.fn(),
        scrollTop: 0,
    };
    const header = { replaceWith: vi.fn() };
    const column = {
        attributes: [],
        querySelector: (selector) => selector.includes('main') ? main : header,
    };
    const sidebar = { nextElementSibling: column, syncActiveRoute: vi.fn() };
    const screen = {
        attributes: [],
        classList: { add: vi.fn(), remove: vi.fn() },
        querySelector: () => sidebar,
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
    };
    return { main, screen, sidebar };
}

function setBrowser({ mobile = true, onFetch } = {}) {
    const origin = 'https://duevinci.test';
    const location = { pathname: '/index.html', href: origin + '/index.html', origin, assign: vi.fn() };
    let sourceLabel = 'Classes';
    const current = routeShell('Dashboard');
    const setLocation = (href) => {
        location.href = href;
        location.pathname = new URL(href).pathname;
    };
    const browser = {
        location,
        history: { pushState: vi.fn((_state, _unused, href) => setLocation(href)) },
        matchMedia: () => ({ matches: mobile }),
        toggleSidebar: vi.fn(),
        addEventListener: vi.fn(),
    };
    const fetch = vi.fn(onFetch || (async (href) => ({ ok: true, url: href, text: async () => '' })));
    vi.stubGlobal('window', browser);
    vi.stubGlobal('document', {
        addEventListener: vi.fn(),
        getElementById: () => current.screen,
        querySelector: () => null,
        querySelectorAll: () => [],
        body: { classList: [], children: [] },
        importNode: (node) => node,
    });
    vi.stubGlobal('DOMParser', class {
        parseFromString() {
            return {
                getElementById: () => routeShell(sourceLabel).screen,
                querySelector: () => null,
                querySelectorAll: () => [],
                body: { classList: [], children: [] },
            };
        }
    });
    vi.stubGlobal('fetch', fetch);
    return { current, browser, fetch, setLocation, setSourceLabel: (label) => { sourceLabel = label; } };
}

describe('focus on signed-in section navigation', () => {
    it('closes the mobile drawer before focusing the new main and announces the section name', async () => {
        const { current, browser } = setBrowser();
        const navigate = initializeClientNavigation();
        await expect(navigate('/courses/index.html')).resolves.toBe(true);
        expect(browser.toggleSidebar).toHaveBeenCalledWith(false);
        expect(browser.toggleSidebar.mock.invocationCallOrder[0])
            .toBeLessThan(current.main.focus.mock.invocationCallOrder[0]);
        expect(current.main.getAttribute('aria-label')).toBe('Classes');
        expect(current.main.getAttribute('tabindex')).toBe('-1');
        expect(current.main.focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(current.sidebar.syncActiveRoute).toHaveBeenCalled();
    });

    it('preserves Back scroll position and does not steal focus on the active route', async () => {
        const { current, browser, setLocation, setSourceLabel } = setBrowser({ mobile: false });
        const navigate = initializeClientNavigation();
        current.main.scrollTop = 450;
        await navigate('/courses/index.html');
        expect(current.main.scrollTop).toBe(0);
        current.main.focus.mockClear();
        await navigate('/courses/index.html');
        expect(current.main.focus).not.toHaveBeenCalled();
        setLocation('https://duevinci.test/index.html');
        setSourceLabel('Dashboard');
        await navigate('/index.html', { pushHistory: false });
        expect(current.main.scrollTop).toBe(450);
        expect(current.main.focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(browser.history.pushState).toHaveBeenCalledTimes(1);
        expect(browser.toggleSidebar).not.toHaveBeenCalled();
    });

    it('does not move focus if the destination failed to load', async () => {
        const { current, browser } = setBrowser({ onFetch: async () => ({ ok: false }) });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await initializeClientNavigation()('/courses/index.html');
            expect(current.main.focus).not.toHaveBeenCalled();
            expect(browser.location.assign).toHaveBeenCalledWith('https://duevinci.test/courses/index.html');
        } finally {
            warn.mockRestore();
        }
    });

    it.each([
        ['index.html', 'Dashboard'],
        ['courses/index.html', 'Classes'],
        ['grades/index.html', 'Grades'],
        ['calendar/index.html', 'Calendar'],
        ['tutor/index.html', 'Study Companion'],
        ['nursing/index.html', 'Nursing Hub workspace'],
    ])('%s names its workspace landmark', (path, name) => {
        const page = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
        const shell = page.slice(page.indexOf('id="appScreen"'));
        expect(shell).toMatch(new RegExp('<main\\b[^>]*aria-label="' + name + '"'));
    });
});
