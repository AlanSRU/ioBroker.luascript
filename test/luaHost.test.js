'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LuaHost } = require('../lib/luaHost');

function makeHost(limits) {
    const writes = [];
    const logs = [];
    const host = new LuaHost(
        {
            setState: (id, val, ack) => writes.push({ id, val, ack }),
            log: (level, msg) => logs.push(`${level} ${msg}`),
        },
        limits,
    );
    return { host, writes, logs };
}

const DOUBLE = `
on("t.0.in", function(e) set_state("t.0.out", e.state.val * 2, true) end)
on_stop(function() log.info("double bye") end)
`;

test('handler runs and writes', async () => {
    const { host, writes } = makeHost();
    assert.equal(await host.load('s.double', DOUBLE), true);
    host.dispatch('t.0.in', { val: 21, ack: false }, null);
    assert.deepEqual(writes, [{ id: 't.0.out', val: 42, ack: true }]);
    host.stopAll();
});

test('runaway handler is stopped and does not affect another script', async () => {
    const { host, writes, logs } = makeHost({ cpuMs: 100 });
    await host.load('s.double', DOUBLE);
    await host.load('s.spin', `on("t.0.in", function(e) while true do end end)`);
    const t0 = Date.now();
    host.dispatch('t.0.in', { val: 1 }, null);
    const took = Date.now() - t0;
    assert.ok(took < 1000, `dispatch blocked ${took} ms`);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(logs.some((l) => l.includes('s.spin') && l.includes('exceeded its limits')), logs.join('\n'));
    // the survivor still handles the next event
    host.dispatch('t.0.in', { val: 5 }, null);
    assert.deepEqual(writes.map((w) => w.val), [2, 10]);
    host.stopAll();
});

test('runaway top-level body is refused at load', async () => {
    const { host, logs } = makeHost({ cpuMs: 100 });
    const t0 = Date.now();
    assert.equal(await host.load('s.spin', 'while true do end'), false);
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(logs.some((l) => l.includes('could not be started')), logs.join('\n'));
});

test('memory hog is capped and stopped, other script unaffected', async () => {
    const { host, writes, logs } = makeHost({ memoryBytes: 4 * 1024 * 1024, cpuMs: 2000 });
    await host.load('s.double', DOUBLE);
    await host.load('s.hog', `
        local t = {}
        on("t.0.in", function(e) for i = 1, 1e8 do t[i] = string.rep("x", 1000) .. i end end)
    `);
    host.dispatch('t.0.in', { val: 3 }, null);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(logs.some((l) => l.includes('s.hog') && /not enough memory/.test(l)), logs.join('\n'));
    host.dispatch('t.0.in', { val: 4 }, null);
    assert.deepEqual(writes.map((w) => w.val), [6, 8]);
    host.stopAll();
});

test('ordinary error is logged, script keeps running', async () => {
    const { host, logs } = makeHost();
    await host.load('s.err', `on("t.0.in", function(e) error("boom") end)`);
    host.dispatch('t.0.in', { val: 1 }, null);
    host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(host.running(), ['s.err']);
    assert.equal(logs.filter((l) => l.includes('raised')).length, 2);
    host.stopAll();
});

test('sandbox: no io/os.execute/require, no path from event back into JS', async () => {
    const { host, writes } = makeHost();
    await host.load('s.probe', `
        on("t.0.in", function(e)
            set_state("r.io", io == nil, true)
            set_state("r.exec", os.execute == nil, true)
            set_state("r.require", require == nil, true)
            set_state("r.debug", debug == nil, true)
            set_state("r.ctor", type(e) == "table" and e.constructor == nil and getmetatable(e) == nil, true)
            set_state("r.setlog", pcall(function() return log.info.constructor end), true)
            local f, err = load("\\27Lua", "x", "b")
            set_state("r.bytecode", f == nil and string.dump == nil, true)
            set_state("r.loadtext", load("return 7")() == 7, true)
        end)
    `);
    host.dispatch('t.0.in', { val: 1 }, null);
    const r = Object.fromEntries(writes.map((w) => [w.id, w.val]));
    assert.equal(r['r.io'], true);
    assert.equal(r['r.exec'], true);
    assert.equal(r['r.require'], true);
    assert.equal(r['r.debug'], true);
    assert.equal(r['r.ctor'], true);
    // indexing a host function from Lua must fail rather than reach Function.prototype
    assert.equal(r['r.setlog'], false);
    assert.equal(r['r.bytecode'], true);
    assert.equal(r['r.loadtext'], true);
    host.stopAll();
});

test('edit replaces handlers and runs on_stop of the old version', async () => {
    const { host, writes, logs } = makeHost();
    await host.load('s.double', DOUBLE);
    await host.load('s.double', `on("t.0.in", function(e) set_state("t.0.out", e.state.val * 3, true) end)`);
    host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(writes.map((w) => w.val), [6]);
    assert.ok(logs.some((l) => l.includes('double bye')));
    host.stopAll();
});

test('memory per idle script', async () => {
    const { host } = makeHost();
    const before = process.memoryUsage().rss;
    for (let i = 0; i < 20; i++) {
        await host.load(`s.m${i}`, DOUBLE);
    }
    const perScriptLua = host.scripts.get('s.m0').memoryUsed();
    const rssPer = (process.memoryUsage().rss - before) / 20;
    console.log(`lua heap per script: ${(perScriptLua / 1024).toFixed(0)} KiB, rss per script: ${(rssPer / 1024).toFixed(0)} KiB`);
    host.stopAll();
});
