import { afterEach, describe, expect, it, vi } from 'vitest';
import { supabaseClient } from '../js/modules/config.js';
import { exportUserDataJSON, importUserDataJSON, validateBackupPayload } from '../js/modules/backup.js';

vi.mock('../js/modules/auth.js', async (importOriginal) => ({
    ...await importOriginal(),
    currentUser: { id: 'student' },
}));

describe('backup export and restore', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('does not download a backup after a required cloud query fails', async () => {
        const alert = vi.fn();
        vi.stubGlobal('alert', alert);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const select = vi.fn().mockResolvedValue({ data: null, error: new Error('network unavailable') });
        const from = vi.spyOn(supabaseClient, 'from').mockReturnValue({ select });

        await expect(exportUserDataJSON()).resolves.toBeUndefined();

        expect(from).toHaveBeenCalledOnce();
        expect(from).toHaveBeenCalledWith('courses');
        expect(alert).toHaveBeenCalledWith(expect.stringContaining('no file was downloaded'));
    });

    it('does not label a truncated planner table as a complete backup', async () => {
        vi.stubGlobal('alert', vi.fn());
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const select = vi.fn().mockResolvedValue({ data: [{ id: 'one' }], count: 2, error: null });
        const from = vi.spyOn(supabaseClient, 'from').mockReturnValue({ select });
        await exportUserDataJSON();
        expect(select).toHaveBeenCalledWith('*', { count: 'exact' });
        expect(from).toHaveBeenCalledOnce();
        expect(alert).toHaveBeenCalledWith(expect.stringContaining('no file was downloaded'));
    });

    it('rejects missing and duplicate planner IDs before writing any table', () => {
        expect(validateBackupPayload({ data: { courses: [{ id: 'one' }, { id: 'one' }], assignments: [] } }).valid).toBe(false);
        expect(validateBackupPayload({ data: { courses: [], assignments: [null] } }).valid).toBe(false);
    });

    it('names locally queued restores without claiming cloud success', async () => {
        const reload = vi.fn();
        vi.stubGlobal('window', { location: { reload } });
        vi.stubGlobal('confirm', () => true);
        vi.stubGlobal('alert', vi.fn());
        let reader;
        vi.stubGlobal('FileReader', class {
            readAsText() { reader = this; }
        });
        const upsert = vi.fn().mockResolvedValue({ error: null, queued: true });
        vi.spyOn(supabaseClient, 'from').mockReturnValue({ upsert });
        await importUserDataJSON({ files: [{}] });
        const result = JSON.stringify({ data: { courses: [{ id: 'course' }], assignments: [{ id: 'task' }] } });
        await reader.onload({ target: { result } });
        expect(upsert).toHaveBeenCalledTimes(2);
        expect(alert).toHaveBeenCalledWith(expect.stringContaining('Cloud sync is pending for courses, assignments'));
        expect(reload).toHaveBeenCalledOnce();
    });
});
