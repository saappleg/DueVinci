import { fetchWithJwtClockSkewRetry } from '../js/modules/retryFetch.js';

export async function request(url, options = {}, fetchImpl = globalThis.fetch, pause) {
    const response = await fetchWithJwtClockSkewRetry(url, options, fetchImpl, pause);
    const body = await response.text();
    if (!response.ok) throw new Error(`${options.method || 'GET'} ${url} returned ${response.status}: ${body.slice(0, 300)}`);
    return { response, body };
}

export async function deleteSmokePlannerCourse(supabaseUrl, courseId, headers, requestImpl = request) {
    const url = `${supabaseUrl.replace(/\/$/, '')}/rest/v1/courses?id=eq.${encodeURIComponent(String(courseId))}`;
    const { body } = await requestImpl(url, {
        method: 'DELETE',
        headers: { ...headers, Prefer: 'return=representation' },
    });

    let deletedCourses;
    try {
        deletedCourses = JSON.parse(body);
    } catch {
        throw new Error('Planner cleanup did not return a valid deleted course list.');
    }

    if (!Array.isArray(deletedCourses)
        || !deletedCourses.some((course) => course && String(course.id) === String(courseId))) {
        throw new Error('Planner cleanup did not confirm deletion of the smoke course.');
    }

    return true;
}
