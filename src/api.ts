// Proxies can return plain text/HTML even when the application always sends JSON.
export function createApi(base: string, fetcher: typeof fetch = fetch) {
  let generation = 0;
  const responses = new Map<string, { etag: string; data: any }>();
  return async function api(
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number },
  ): Promise<any> {
    const write = body !== undefined;
    if (write) {
      generation++;
      responses.clear();
    }
    const started = generation,
      previous = responses.get(path);
    for (let attempt = 0; ; attempt++) {
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (write) headers['Content-Type'] = 'application/json';
        if (previous && !write) headers['If-None-Match'] = previous.etag;
        const r = await fetcher(base + 'api/' + path, {
          method: write ? 'POST' : 'GET',
          headers,
          body: write ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(options?.timeoutMs ?? 15000),
        });
        if (r.status === 304 && previous) return previous.data;
        const text = await r.text();
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          /* Report the HTTP failure, never raw proxy text. */
        }
        const valid = data !== null && typeof data === 'object' && !Array.isArray(data);
        if (!r.ok || !valid) {
          const temporary = r.status >= 500 || (r.ok && !valid);
          const fallback = temporary
            ? 'The site is temporarily unavailable. Please try again.'
            : r.status === 401
              ? 'Please sign in again.'
              : r.status === 429
                ? 'Too many requests. Please wait a minute and try again.'
                : 'The request failed. Please try again.';
          const message =
            valid && typeof data.error === 'string' && data.error.length <= 500
              ? data.error
              : fallback;
          throw Object.assign(new Error(message), { status: r.status, retryable: temporary });
        }
        const etag = r.headers.get('ETag');
        if (etag && !write && started === generation) {
          if (responses.size >= 64) responses.delete(responses.keys().next().value!);
          responses.set(path, { etag, data });
        }
        return data;
      } catch (cause) {
        const e = cause as Error & { status?: number; retryable?: boolean };
        const retryable = e.retryable || !e.status;
        // Never replay writes: a lost response does not mean the write failed.
        if (!write && attempt === 0 && retryable) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
        if (e.status) throw e;
        throw new Error(
          write
            ? 'Could not confirm the request. Check the site before trying again.'
            : 'Unable to reach the site. Check your connection and try again.',
        );
      }
    }
  };
}
