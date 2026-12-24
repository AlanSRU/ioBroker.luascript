/**
 * HTTP for scripts: only to the hosts on the instance's allow list, with a timeout and a size cap.
 *
 * Redirects are not followed: a 3xx comes back to the script with its `location` header, and a request
 * to that address is checked against the allow list like any other. Following them here would let an
 * allowed host send the request anywhere.
 */

/** One allow-list entry: `host`, `host:port` or `*.domain` (any subdomain, not the domain itself) */
export interface AllowEntry {
    /** host name or IP address, lower case */
    host: string;
    /** '' = any port */
    port: string;
    /** true for `*.domain`: subdomains match, the domain itself does not */
    subdomains: boolean;
}

/** What a script asks for */
export interface HttpRequest {
    /** GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS */
    method: string;
    /** an http or https URL */
    url: string;
    /** request headers */
    headers?: Record<string, string>;
    /** request body; ignored for GET and HEAD */
    body?: string;
    /** the body is JSON: sets content-type unless the script set one */
    json?: boolean;
    /** default 10 s, at most 30 s */
    timeoutMs?: number;
}

/** What a script gets back; any status is an answer, only a failed request is an error */
export interface HttpResponse {
    /** the HTTP status */
    status: number;
    /** header names in lower case */
    headers: Record<string, string>;
    /** the body as text, at most HTTP_MAX_BYTES */
    body: string;
}

export const HTTP_DEFAULT_TIMEOUT_MS = 10_000;
export const HTTP_MAX_TIMEOUT_MS = 30_000;
export const HTTP_MAX_BYTES = 1024 * 1024;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/**
 * The allow list as typed in the settings: entries separated by commas, spaces or new lines
 *
 * @param text the setting
 */
export function parseAllowList(text: string): AllowEntry[] {
    return String(text || '')
        .split(/[\s,]+/)
        .map(entry => entry.trim().toLowerCase())
        .filter(Boolean)
        .flatMap(entry => {
            const subdomains = entry.startsWith('*.');
            const bare = entry
                .replace(/^[a-z]+:\/\//, '')
                .replace(/^\*\./, '')
                .replace(/\/.*$/, '');
            try {
                const url = new URL(`http://${bare}`);
                // the port as written: URL.port drops one equal to the scheme's default, and '' means any port
                const port = /(?:^\[[^\]]*\]|^[^:]*):(\d+)$/.exec(bare)?.[1] ?? '';
                return [{ host: url.hostname, port: port === '' ? '' : String(Number(port)), subdomains }];
            } catch {
                return [];
            }
        });
}

/**
 * Is this address on the allow list?
 *
 * @param list the parsed allow list
 * @param url the address
 */
export function isAllowed(list: AllowEntry[], url: URL): boolean {
    const host = url.hostname.toLowerCase();
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return list.some(
        e => (e.subdomains ? host.endsWith(`.${e.host}`) : host === e.host) && (e.port === '' || e.port === port),
    );
}

/**
 * Make one request for a script
 *
 * @param req what the script asked for
 * @param list the allow list
 */
export async function httpRequest(req: HttpRequest, list: AllowEntry[]): Promise<HttpResponse> {
    let url: URL;
    try {
        url = new URL(String(req.url));
    } catch {
        throw new Error(`http: "${String(req.url)}" is not a URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`http: only http and https URLs, not ${url.protocol}`);
    }
    if (!isAllowed(list, url)) {
        throw new Error(`http: ${url.host} is not on this instance's allow list`);
    }
    const method = String(req.method || 'GET').toUpperCase();
    if (!METHODS.includes(method)) {
        throw new Error(`http: unknown method ${method}`);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
        headers[k] = String(v);
    }
    if (req.json && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
    }
    const timeoutMs = Math.min(HTTP_MAX_TIMEOUT_MS, Math.max(100, Number(req.timeoutMs) || HTTP_DEFAULT_TIMEOUT_MS));
    // the size cap aborts through `abort`; the timeout through its own signal, so no timer to clear
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
    try {
        const res = await fetch(url, {
            method,
            headers,
            body: req.body === undefined || method === 'GET' || method === 'HEAD' ? undefined : String(req.body),
            redirect: 'manual',
            signal,
        });
        const out: Record<string, string> = {};
        res.headers.forEach((v, k) => (out[k] = v));
        const chunks: Uint8Array[] = [];
        let size = 0;
        if (res.body) {
            for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
                size += chunk.length;
                if (size > HTTP_MAX_BYTES) {
                    abort.abort();
                    throw new Error(`http: the response is larger than ${HTTP_MAX_BYTES / 1024 / 1024} MB`);
                }
                chunks.push(chunk);
            }
        }
        return { status: res.status, headers: out, body: Buffer.concat(chunks).toString('utf8') };
    } catch (e) {
        if ((signal.reason as Error | undefined)?.name === 'TimeoutError') {
            throw new Error(`http: no answer from ${url.host} within ${timeoutMs} ms`);
        }
        if (e instanceof Error && e.message.startsWith('http:')) {
            throw e;
        }
        const cause = (e as { cause?: { code?: string; message?: string } })?.cause;
        throw new Error(`http: ${url.host}: ${cause?.code || cause?.message || (e as Error)?.message || String(e)}`);
    }
}
