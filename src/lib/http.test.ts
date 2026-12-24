import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HTTP_MAX_BYTES, httpRequest, isAllowed, parseAllowList } from './http';

let server: Server;
let base: string;
let port: number;
const seen: { method?: string; headers: Record<string, unknown>; body: string }[] = [];

before(async () => {
    server = createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
            seen.push({ method: req.method, headers: req.headers, body });
            if (req.url === '/redirect') {
                res.writeHead(302, { location: 'http://elsewhere.example/' });
                return res.end();
            }
            if (req.url === '/big') {
                res.writeHead(200);
                return res.end(Buffer.alloc(HTTP_MAX_BYTES + 10, 'x'));
            }
            if (req.url === '/slow') {
                return; // never answers
            }
            res.writeHead(req.url === '/missing' ? 404 : 200, { 'X-Answer': '42', 'content-type': 'text/plain' });
            res.end(`hello ${req.method}`);
        });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
});
after(() => {
    server.closeAllConnections();
    server.close();
});

it('allow list: hosts, ports and subdomains', () => {
    const list = parseAllowList('api.example.com\n 192.168.1.5:8080, *.tado.com\n\nhttps://Weather.example/path');
    assert.deepEqual(
        list.map(e => `${e.subdomains ? '*.' : ''}${e.host}:${e.port}`),
        ['api.example.com:', '192.168.1.5:8080', '*.tado.com:', 'weather.example:'],
    );
    const ok = (u: string): boolean => isAllowed(list, new URL(u));
    assert.equal(ok('https://api.example.com/v1'), true);
    assert.equal(ok('http://api.example.com:9999/'), true, 'no port in the entry: any port');
    assert.equal(ok('http://evil.api.example.com/'), false, 'a plain entry does not allow subdomains');
    assert.equal(ok('http://192.168.1.5:8080/x'), true);
    assert.equal(ok('http://192.168.1.5/x'), false, 'the port is part of that entry');
    assert.equal(ok('https://my.tado.com/'), true);
    assert.equal(ok('https://tado.com/'), false, '*.domain is subdomains only');
    assert.equal(ok('https://nottado.com/'), false);
    assert.equal(ok('http://WEATHER.example/'), true);
    const p80 = parseAllowList('192.168.1.5:80\n[::1]:80\nhttps://secure.example:443');
    assert.deepEqual(
        p80.map(e => `${e.host}:${e.port}`),
        ['192.168.1.5:80', '[::1]:80', 'secure.example:443'],
        'a default port written in the entry is kept',
    );
    assert.equal(isAllowed(p80, new URL('http://192.168.1.5/')), true);
    assert.equal(isAllowed(p80, new URL('http://192.168.1.5:8080/')), false, ':80 allows port 80 only');
    assert.equal(isAllowed(p80, new URL('http://[::1]:8443/')), false);
    assert.deepEqual(parseAllowList(''), []);
});

it('GET: status, lower-case headers and body', async () => {
    const r = await httpRequest({ method: 'GET', url: `${base}/x` }, parseAllowList('127.0.0.1'));
    assert.equal(r.status, 200);
    assert.equal(r.body, 'hello GET');
    assert.equal(r.headers['x-answer'], '42');
});

it('a 404 is an answer, not an error', async () => {
    const r = await httpRequest({ method: 'GET', url: `${base}/missing` }, parseAllowList('127.0.0.1'));
    assert.equal(r.status, 404);
});

it('POST with a JSON body sets content-type unless the script did', async () => {
    seen.length = 0;
    await httpRequest({ method: 'POST', url: `${base}/p`, body: '{"a":1}', json: true }, parseAllowList('127.0.0.1'));
    await httpRequest(
        {
            method: 'POST',
            url: `${base}/p`,
            body: '{}',
            json: true,
            headers: { 'Content-Type': 'application/vnd+json' },
        },
        parseAllowList('127.0.0.1'),
    );
    assert.equal(seen[0].headers['content-type'], 'application/json');
    assert.equal(seen[0].body, '{"a":1}');
    assert.equal(seen[1].headers['content-type'], 'application/vnd+json');
});

it('refuses hosts that are not on the list, and other schemes', async () => {
    await assert.rejects(
        httpRequest({ method: 'GET', url: `${base}/` }, parseAllowList('example.com')),
        /not on this instance's allow list/,
    );
    await assert.rejects(httpRequest({ method: 'GET', url: `${base}/` }, []), /not on this instance's allow list/);
    await assert.rejects(
        httpRequest({ method: 'GET', url: 'file:///etc/passwd' }, parseAllowList('127.0.0.1')),
        /only http and https/,
    );
    await assert.rejects(httpRequest({ method: 'GET', url: 'not a url' }, parseAllowList('127.0.0.1')), /is not a URL/);
});

it('does not follow redirects: the 3xx comes back with its location', async () => {
    const r = await httpRequest({ method: 'GET', url: `${base}/redirect` }, parseAllowList(`127.0.0.1:${port}`));
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, 'http://elsewhere.example/');
});

it('caps the response size', async () => {
    await assert.rejects(
        httpRequest({ method: 'GET', url: `${base}/big` }, parseAllowList('127.0.0.1')),
        /larger than 1 MB/,
    );
});

it('times out', async () => {
    const t0 = Date.now();
    await assert.rejects(
        httpRequest({ method: 'GET', url: `${base}/slow`, timeoutMs: 200 }, parseAllowList('127.0.0.1')),
        /no answer from 127\.0\.0\.1:\d+ within 200 ms/,
    );
    assert.ok(Date.now() - t0 < 2000);
});

it('a refused connection is an error that names the host', async () => {
    const closed = createServer();
    await new Promise<void>(r => closed.listen(0, '127.0.0.1', r));
    const free = (closed.address() as AddressInfo).port;
    await new Promise(r => closed.close(r));
    await assert.rejects(
        httpRequest({ method: 'GET', url: `http://127.0.0.1:${free}/` }, parseAllowList('127.0.0.1')),
        new RegExp(`http: 127\\.0\\.0\\.1:${free}: ECONNREFUSED`),
    );
});
