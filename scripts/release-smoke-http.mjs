import { fetchWithJwtClockSkewRetry } from '../js/modules/retryFetch.js';

export async function request(url, options = {}, fetchImpl = globalThis.fetch, pause) {
    const response = await fetchWithJwtClockSkewRetry(url, options, fetchImpl, pause);
    const body = await response.text();
    if (!response.ok) throw new Error(`${options.method || 'GET'} ${url} returned ${response.status}: ${body.slice(0, 300)}`);
    return { response, body };
}
