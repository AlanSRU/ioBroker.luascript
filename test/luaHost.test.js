'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LuaHost } = require('../lib/luaHost');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeHost(limits, { states = {}, getDelayMs = 0 } = {}) {
    const writes = [];
    const logs = [];
    const problems = [];
    const sends = [];
    const host = new LuaHost(
        {
            setState: (id, val, ack) => writes.push({ id, val, ack }),
            sendTo: (instance, command, message) => sends.push({ instance, command, message }),
            timers: { setTimeout, clearTimeout, setInterval, clearInterval },
            getState: async (id) => {
                await sleep(getDelayMs);
                return states[id] ?? null;
            },
            log: (level, msg) => logs.push(`${level} ${msg}`),
            problem: (id, reason) => problems.push({ id, reason }),
        },
        limits,
    );
    return { host, writes, logs, problems, sends };
}

const DOUBLE = `
on("t.0.in", function(e) set_state("t.0.out", e.state.val * 2, true) end)
on_stop(function() log.info("double bye") end)
`;

test('handler runs and writes', async () => {
    const { host, writes } = makeHost();
    assert.equal(await host.load('s.double', DOUBLE), true);
    await host.dispatch('t.0.in', { val: 21, ack: false }, null);
    assert.deepEqual(writes, [{ id: 't.0.out', val: 42, ack: true }]);
    await host.stopAll();
});

test('runaway handler is stopped and does not affect another script', async () => {
    const { host, writes, logs, problems } = makeHost({ cpuMs: 100 });
    await host.load('s.double', DOUBLE);
    await host.load('s.spin', `on("t.0.in", function(e) while true do end end)`);
    const t0 = Date.now();
    await host.dispatch('t.0.in', { val: 1 }, null);
    const took = Date.now() - t0;
    assert.ok(took < 1000, `dispatch blocked ${took} ms`);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(logs.some((l) => l.includes('s.spin') && l.includes('exceeded its limits')), logs.join('\n'));
    assert.ok(problems.some((p) => p.id === 's.spin' && /limit exceeded/.test(p.reason)));
    // the survivor still handles the next event
    await host.dispatch('t.0.in', { val: 5 }, null);
    assert.deepEqual(writes.map((w) => w.val), [2, 10]);
    await host.stopAll();
});

test('runaway top-level body is refused at load and reported', async () => {
    const { host, logs, problems } = makeHost({ cpuMs: 100 });
    const t0 = Date.now();
    assert.equal(await host.load('s.spin', 'while true do end'), false);
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(logs.some((l) => l.includes('could not be started')), logs.join('\n'));
    assert.ok(problems.some((p) => p.id === 's.spin' && p.reason));
});

test('memory hog is capped and stopped, other script unaffected', async () => {
    const { host, writes, logs } = makeHost({ memoryBytes: 4 * 1024 * 1024, cpuMs: 2000 });
    await host.load('s.double', DOUBLE);
    await host.load('s.hog', `
        local t = {}
        on("t.0.in", function(e) for i = 1, 1e8 do t[i] = string.rep("x", 1000) .. i end end)
    `);
    await host.dispatch('t.0.in', { val: 3 }, null);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(logs.some((l) => l.includes('s.hog') && /not enough memory/.test(l)), logs.join('\n'));
    await host.dispatch('t.0.in', { val: 4 }, null);
    assert.deepEqual(writes.map((w) => w.val), [6, 8]);
    await host.stopAll();
});

test('ordinary error is logged, script keeps running, no problem reported', async () => {
    const { host, logs, problems } = makeHost();
    await host.load('s.err', `on("t.0.in", function(e) error("boom") end)`);
    await host.dispatch('t.0.in', { val: 1 }, null);
    await host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(host.running(), ['s.err']);
    assert.equal(logs.filter((l) => l.includes('raised')).length, 2);
    assert.deepEqual(problems, [{ id: 's.err', reason: null }]); // only the "started fine" clear
    await host.stopAll();
});

test('sandbox: no io/os.execute/require, no path from event or promise back into JS', async () => {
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
            set_state("r.hostfns", __host_get == nil and __host_on == nil, true)
        end)
    `);
    await host.dispatch('t.0.in', { val: 1 }, null);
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
    assert.equal(r['r.hostfns'], true);
    await host.stopAll();
});

test('edit replaces handlers and runs on_stop of the old version', async () => {
    const { host, writes, logs } = makeHost();
    await host.load('s.double', DOUBLE);
    await host.load('s.double', `on("t.0.in", function(e) set_state("t.0.out", e.state.val * 3, true) end)`);
    await host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(writes.map((w) => w.val), [6]);
    assert.ok(logs.some((l) => l.includes('double bye')));
    await host.stopAll();
});

test('get_state from a handler and from the script body', async () => {
    const { host, writes } = makeHost({}, { states: { 'x.0.level': { val: 7, ack: true, q: 0, lc: null } } });
    await host.load('s.read', `
        local at_start = get_state("x.0.level")
        set_state("r.start", at_start.val, true)
        on("t.0.in", function(e)
            local s = get_state("x.0.level")
            local missing = get_state("x.0.nothing")
            set_state("r.sum", s.val + e.state.val, true)
            set_state("r.missing", missing == nil, true)
            set_state("r.lc", s.lc == nil, true)
        end)
    `);
    await host.dispatch('t.0.in', { val: 3 }, null);
    const r = Object.fromEntries(writes.map((w) => [w.id, w.val]));
    assert.equal(r['r.start'], 7);
    assert.equal(r['r.sum'], 10);
    assert.equal(r['r.missing'], true);
    assert.equal(r['r.lc'], true); // null fields arrive as nil
    await host.stopAll();
});

test('waiting for get_state does not count against the CPU budget', async () => {
    const { host, writes } = makeHost({ cpuMs: 100 }, { states: { 'x.0.a': { val: 1 } }, getDelayMs: 300 });
    await host.load('s.slow', `
        on("t.0.in", function(e)
            local a = get_state("x.0.a")
            set_state("r.after", a.val, true)
        end)
    `);
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.deepEqual(host.running(), ['s.slow']);
    assert.deepEqual(writes, [{ id: 'r.after', val: 1, ack: true }]);
    await host.stopAll();
});

test('runaway loop after a get_state is still stopped', async () => {
    const { host } = makeHost({ cpuMs: 100 }, { states: { 'x.0.a': { val: 1 } } });
    await host.load('s.spin2', `on("t.0.in", function(e) get_state("x.0.a") while true do end end)`);
    const t0 = Date.now();
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.ok(Date.now() - t0 < 1000);
    assert.deepEqual(host.running(), []);
});

test('schedule fires, and stops with the script', async () => {
    const { host, writes } = makeHost();
    await host.load('s.tick', `
        local n = 0
        schedule("* * * * * *", function() n = n + 1; set_state("r.tick", n, true) end)
    `);
    await sleep(2300);
    const fired = writes.length;
    assert.ok(fired >= 2 && fired <= 3, `fired ${fired} times in 2.3 s`);
    await host.stopAll();
    await sleep(1200);
    assert.equal(writes.length, fired, 'schedule kept firing after stop');
});

test('bad cron expression refuses the script', async () => {
    const { host, logs } = makeHost();
    assert.equal(await host.load('s.badcron', `schedule("every tuesday", function() end)`), false);
    assert.ok(logs.some((l) => l.includes('could not be started') && /CronPattern/.test(l)), logs.join('\n'));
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
    await host.stopAll();
});

test('check reports syntax errors with their line, without running anything', async () => {
    const { host, writes } = makeHost();
    assert.deepEqual(await host.check('set_state("x", 1)\n'), []);
    assert.equal(writes.length, 0, 'check ran the script');
    const [p] = await host.check('local a = 1\nif a then\n  x = \nend\n');
    assert.equal(p.line, 4, JSON.stringify(p));
    assert.match(p.message, /unexpected symbol near 'end'/);
});

const st = (val, ack = false) => ({ val, ack, ts: Date.now(), lc: Date.now(), from: 'system.adapter.x.0', q: 0 });

test('on() conditions: change, ack, comparisons, lists, old_ fields', async () => {
    const { host, writes } = makeHost();
    await host.load(
        's.cond',
        `
        on({ id = "t.0.a", change = "ne" }, function(e) set_state("t.0.ne", e.state.val) end)
        on({ id = "t.0.a", ack = true, val_gt = 10 }, function(e) set_state("t.0.big", e.state.val) end)
        on({ id = { "t.0.b", "t.0.c" }, val = { "on", "open" } }, function(e) set_state("t.0.list", e.id) end)
        on({ id = "t.0.a", old_val_lt = 5, val_ge = 5 }, function(e) set_state("t.0.cross", e.state.val) end)
        `,
    );
    const got = (id) => writes.filter((w) => w.id === id).map((w) => w.val);
    await host.dispatch('t.0.a', st(3), undefined); // first: change ne fires (no old state)
    await host.dispatch('t.0.a', st(3), st(3)); // same value: ne does not fire
    await host.dispatch('t.0.a', st(12, false), st(3)); // command, not ack: big does not fire; crosses 5
    await host.dispatch('t.0.a', st(12, true), st(12)); // ack and > 10, but unchanged
    await host.dispatch('t.0.b', st('open'), undefined);
    await host.dispatch('t.0.c', st('closed'), undefined);
    assert.deepEqual(got('t.0.ne'), [3, 12]);
    assert.deepEqual(got('t.0.big'), [12]);
    assert.deepEqual(got('t.0.list'), ['t.0.b']);
    assert.deepEqual(got('t.0.cross'), [12]);
    assert.deepEqual(host.patterns().sort(), ['t.0.a', 't.0.b', 't.0.c']);
    await host.stopAll();
});

test('on() refuses unknown conditions at load, with the snake_case hint', async () => {
    const { host, logs } = makeHost();
    assert.equal(await host.load('s.bad1', `on({ id = "t.0.a", valGt = 1 }, function() end)`), false);
    assert.ok(logs.some((l) => l.includes('unknown condition "valGt" (did you mean "val_gt"?)')), logs.join('\n'));
    assert.equal(await host.load('s.bad2', `on({ id = "t.0.a", change = "maybe" }, function() end)`), false);
    assert.equal(await host.load('s.bad3', `on({ change = "ne" }, function() end)`), false);
    assert.deepEqual(host.patterns(), []);
});

test('set_timeout fires once, set_interval repeats, clear_timer stops it', async () => {
    const { host, writes } = makeHost();
    await host.load(
        's.timers',
        `
        set_timeout(function() set_state("t.0.once", 1) end, 20)
        local n = 0
        local iv
        iv = set_interval(function()
            n = n + 1
            set_state("t.0.tick", n)
            if n == 3 then clear_timer(iv) end
        end, 100)
        local gone = set_timeout(function() set_state("t.0.never", 1) end, 50)
        clear_timer(gone)
        `,
    );
    await sleep(550);
    const got = (id) => writes.filter((w) => w.id === id).map((w) => w.val);
    assert.deepEqual(got('t.0.once'), [1]);
    assert.deepEqual(got('t.0.tick'), [1, 2, 3]);
    assert.deepEqual(got('t.0.never'), []);
    assert.equal(host.scripts.get('s.timers').timers.size, 0, 'finished and cleared timers are released');
    await host.stopAll();
});

test('clear_timer with a nil id (the self-reference trap) is an error, not silently ignored', async () => {
    const { host, writes, logs } = makeHost();
    await host.load(
        's.trap',
        `local iv = set_interval(function() set_state("t.0.trap", 1); clear_timer(iv) end, 100)`,
    );
    await sleep(350);
    assert.ok(logs.some((l) => /clear_timer: expected a timer id, got nil/.test(l)), logs.join('\n'));
    await host.stopAll();
    assert.ok(writes.length >= 1);
});

test('timers stop with the script; a runaway timer handler is stopped by the CPU limit', async () => {
    const { host, writes, problems } = makeHost({ cpuMs: 50 });
    await host.load('s.iv', `set_interval(function() set_state("t.0.iv", 1) end, 100)`);
    await sleep(250);
    await host.unload('s.iv');
    const count = writes.length;
    await sleep(300);
    assert.equal(writes.length, count, 'interval kept firing after stop');

    await host.load('s.spin', `set_timeout(function() while true do end end, 10)`);
    await sleep(300);
    assert.equal(host.scripts.get('s.spin').running, false);
    assert.ok(problems.some((p) => p.id === 's.spin' && /limit exceeded/.test(p.reason)));
});

test('send_to passes instance, command and a plain message; bad instance is an error', async () => {
    const { host, sends, logs } = makeHost();
    await host.load('s.send', `send_to("telegram.0", "send", { text = "hi", n = 2 })`);
    assert.deepEqual(sends, [{ instance: 'telegram.0', command: 'send', message: { text: 'hi', n: 2 } }]);
    assert.equal(await host.load('s.send2', `send_to("telegram", "send", "x")`), false);
    assert.ok(logs.some((l) => l.includes('is not an instance like "telegram.0"')));
    await host.stopAll();
});
