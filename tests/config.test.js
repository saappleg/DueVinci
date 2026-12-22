import { describe, expect, it } from 'vitest';
import { resolveSupabaseEnvironment } from '../js/modules/config.js';

describe('Supabase environment selection', () => {
    it.each(['duevinci.tech', 'www.duevinci.tech', 'DUEVINCI.TECH'])(
        'uses Production only on an owned production host (%s)',
        (hostname) => expect(resolveSupabaseEnvironment(hostname)).toBe('production'),
    );

    it.each(['localhost', '127.0.0.1', '192.168.1.20', 'preview.example', 'attackerduevinci.tech', '']) (
        'uses Dev for local, LAN, and unrecognized hosts (%s)',
        (hostname) => expect(resolveSupabaseEnvironment(hostname)).toBe('development'),
    );
});
