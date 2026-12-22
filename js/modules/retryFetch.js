export async function fetchWithJwtClockSkewRetry(
    input,
    init,
    fetchImpl = globalThis.fetch,
    pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
) {
    const request = new Request(input, init);
    for (let attempt = 0; ; attempt += 1) {
        const response = await fetchImpl(request.clone());
        if (response.status !== 401) return response;

        const body = await response.clone().text();
        const isFutureJwt = body.includes('PGRST303') && body.includes('JWT issued at future');
        if (!isFutureJwt || attempt >= 2) return response;
        await pause((attempt + 1) * 1000);
    }
}
