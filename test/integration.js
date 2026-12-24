const path = require('path');
const http = require('http');
const assert = require('assert');
const { tests } = require('@iobroker/testing');

/** A script that asks its own instance for a reply, makes an allowed and a refused request, and writes the results */
const SOURCE = port => `
create_state("itest.reply", "", { type = "string" })
create_state("itest.temp", 0, { type = "number" })
create_state("itest.denied", "", { type = "string" })
local reply = send_to_wait("luascript.0", "getSecrets", nil, 5000)
set_state("itest.reply", json.encode(reply), true)
local r = http.get("http://127.0.0.1:${port}/t")
set_state("itest.temp", json.decode(r.body).t, true)
local ok, err = pcall(http.get, "http://localhost:${port}/t")
set_state("itest.denied", tostring(err), true)
`;

async function waitForState(harness, id) {
    for (let i = 0; i < 100; i++) {
        const s = await harness.states.getStateAsync(id);
        if (s && s.val !== '' && s.val !== 0 && s.val !== null) {
            return s.val;
        }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`${id} was never written`);
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('send_to_wait, HTTP and getSecrets in a real installation', getHarness => {
            let server;
            let port;
            before(async () => {
                server = http.createServer((_req, res) => {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end('{"t":21.5}');
                });
                await new Promise(r => server.listen(0, '127.0.0.1', r));
                port = server.address().port;
            });
            after(() => server.close());

            it('a script gets a reply and an HTTP answer, and a host off the list is refused', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('luascript', {
                    native: { enableHttp: true, httpAllow: `127.0.0.1:${port}` },
                });
                await harness.objects.setObjectAsync('script.lua.itest', {
                    type: 'script',
                    common: {
                        name: 'itest',
                        engineType: 'Lua/lua',
                        engine: 'system.adapter.luascript.0',
                        enabled: true,
                        source: SOURCE(port),
                    },
                    native: {},
                });
                await harness.startAdapterAndWait();

                assert.deepStrictEqual(JSON.parse(await waitForState(harness, 'luascript.0.itest.reply')), {
                    enabled: false,
                    secrets: {},
                });
                assert.strictEqual(await waitForState(harness, 'luascript.0.itest.temp'), 21.5);
                assert.match(
                    await waitForState(harness, 'luascript.0.itest.denied'),
                    /localhost:\d+ is not on this instance's allow list/,
                );
            });

            it('the editor gets the credential names', async function () {
                this.timeout(30_000);
                const harness = getHarness();
                await harness.enableSendTo();
                const answer = await new Promise(resolve => harness.sendTo('luascript.0', 'getSecrets', null, resolve));
                assert.deepStrictEqual(answer, { enabled: false, secrets: [] });
            });
        });
    },
});
