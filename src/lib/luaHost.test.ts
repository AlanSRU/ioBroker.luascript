import assert from 'node:assert/strict';
import * as SunCalc from 'suncalc2';
import { LuaHost } from './luaHost';
import { ObjectInfo } from './objectInfo';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function makeHost(
    limits?: any,
    { states = {}, getDelayMs = 0, objects = {}, location, timers, secrets = null, sendToWait, http }: any = {},
): {
    host: LuaHost;
    writes: any[];
    logs: string[];
    problems: any[];
    sends: any[];
    info: ObjectInfo;
    created: any[];
} {
    const created: any[] = [];
    const info = new ObjectInfo({
        getObject: id => Promise.resolve(objects[id] ?? null),
        getEnums: () =>
            Promise.resolve(
                Object.fromEntries(Object.entries(objects).filter(([id]) => id.startsWith('enum.'))) as any,
            ),
    });
    const writes: any[] = [];
    const logs: any[] = [];
    const problems: any[] = [];
    const sends: any[] = [];
    const host = new LuaHost(
        {
            setState: (id, val, ack) => writes.push({ id, val, ack }),
            sendTo: (instance, command, message) => sends.push({ instance, command, message }),
            timers: timers || { setTimeout, clearTimeout, setInterval, clearInterval },
            info,
            location: () => location,
            namespace: 'luascript.0',
            getObject: id => Promise.resolve(objects[id] ?? null),
            createState: (id, common, initial) => {
                if (objects[id]) {
                    return Promise.resolve(false);
                }
                objects[id] = { type: 'state', common };
                created.push({ id, common, initial });
                return Promise.resolve(true);
            },
            secrets: () => secrets,
            ...(sendToWait ? { sendToWait } : {}),
            ...(http ? { http } : {}),
            getState: async id => {
                await sleep(getDelayMs);
                return states[id] ?? null;
            },
            log: (level, msg) => logs.push(`${level} ${msg}`),
            problem: (id, reason) => problems.push({ id, reason }),
        },
        limits,
    );
    return { host, writes, logs, problems, sends, info, created };
}

const DOUBLE = `
on("t.0.in", function(e) set_state("t.0.out", e.state.val * 2, true) end)
on_stop(function() log.info("double bye") end)
`;

it('handler runs and writes', async () => {
    const { host, writes } = makeHost();
    assert.equal(await host.load('s.double', DOUBLE), true);
    await host.dispatch('t.0.in', { val: 21, ack: false }, null);
    assert.deepEqual(writes, [{ id: 't.0.out', val: 42, ack: true }]);
    await host.stopAll();
});

it('runaway handler is stopped and does not affect another script', async () => {
    const { host, writes, logs, problems } = makeHost({ cpuMs: 100 });
    await host.load('s.double', DOUBLE);
    await host.load('s.spin', `on("t.0.in", function(e) while true do end end)`);
    const t0 = Date.now();
    await host.dispatch('t.0.in', { val: 1 }, null);
    const took = Date.now() - t0;
    assert.ok(took < 1000, `dispatch blocked ${took} ms`);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(
        logs.some(l => l.includes('s.spin') && l.includes('exceeded its limits')),
        logs.join('\n'),
    );
    assert.ok(problems.some(p => p.id === 's.spin' && /limit exceeded/.test(p.reason)));
    // the survivor still handles the next event
    await host.dispatch('t.0.in', { val: 5 }, null);
    assert.deepEqual(
        writes.map(w => w.val),
        [2, 10],
    );
    await host.stopAll();
});

it('runaway top-level body is refused at load and reported', async () => {
    const { host, logs, problems } = makeHost({ cpuMs: 100 });
    const t0 = Date.now();
    assert.equal(await host.load('s.spin', 'while true do end'), false);
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(
        logs.some(l => l.includes('could not be started')),
        logs.join('\n'),
    );
    assert.ok(problems.some(p => p.id === 's.spin' && p.reason));
});

it('memory hog is capped and stopped, other script unaffected', async () => {
    const { host, writes, logs } = makeHost({ memoryBytes: 4 * 1024 * 1024, cpuMs: 2000 });
    await host.load('s.double', DOUBLE);
    await host.load(
        's.hog',
        `
        local t = {}
        on("t.0.in", function(e) for i = 1, 1e8 do t[i] = string.rep("x", 1000) .. i end end)
    `,
    );
    await host.dispatch('t.0.in', { val: 3 }, null);
    assert.deepEqual(host.running(), ['s.double']);
    assert.ok(
        logs.some(l => l.includes('s.hog') && /not enough memory/.test(l)),
        logs.join('\n'),
    );
    await host.dispatch('t.0.in', { val: 4 }, null);
    assert.deepEqual(
        writes.map(w => w.val),
        [6, 8],
    );
    await host.stopAll();
});

it('ordinary error is logged, script keeps running, no problem reported', async () => {
    const { host, logs, problems } = makeHost();
    await host.load('s.err', `on("t.0.in", function(e) error("boom") end)`);
    await host.dispatch('t.0.in', { val: 1 }, null);
    await host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(host.running(), ['s.err']);
    assert.equal(logs.filter(l => l.includes('raised')).length, 2);
    assert.deepEqual(problems, [{ id: 's.err', reason: null }]); // only the "started fine" clear
    await host.stopAll();
});

it('sandbox: no io/os.execute/require, no path from event or promise back into JS', async () => {
    const { host, writes } = makeHost();
    await host.load(
        's.probe',
        `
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
    `,
    );
    await host.dispatch('t.0.in', { val: 1 }, null);
    const r = Object.fromEntries(writes.map(w => [w.id, w.val]));
    assert.equal(r['luascript.0.r.io'], true);
    assert.equal(r['luascript.0.r.exec'], true);
    assert.equal(r['luascript.0.r.require'], true);
    assert.equal(r['luascript.0.r.debug'], true);
    assert.equal(r['luascript.0.r.ctor'], true);
    // indexing a host function from Lua must fail rather than reach Function.prototype
    assert.equal(r['luascript.0.r.setlog'], false);
    assert.equal(r['luascript.0.r.bytecode'], true);
    assert.equal(r['luascript.0.r.loadtext'], true);
    assert.equal(r['luascript.0.r.hostfns'], true);
    await host.stopAll();
});

it('edit replaces handlers and runs on_stop of the old version', async () => {
    const { host, writes, logs } = makeHost();
    await host.load('s.double', DOUBLE);
    await host.load('s.double', `on("t.0.in", function(e) set_state("t.0.out", e.state.val * 3, true) end)`);
    await host.dispatch('t.0.in', { val: 2 }, null);
    assert.deepEqual(
        writes.map(w => w.val),
        [6],
    );
    assert.ok(logs.some(l => l.includes('double bye')));
    await host.stopAll();
});

it('get_state from a handler and from the script body', async () => {
    const { host, writes } = makeHost({}, { states: { 'x.0.level': { val: 7, ack: true, q: 0, lc: null } } });
    await host.load(
        's.read',
        `
        local at_start = get_state("x.0.level")
        set_state("r.start", at_start.val, true)
        on("t.0.in", function(e)
            local s = get_state("x.0.level")
            local missing = get_state("x.0.nothing")
            set_state("r.sum", s.val + e.state.val, true)
            set_state("r.missing", missing == nil, true)
            set_state("r.lc", s.lc == nil, true)
        end)
    `,
    );
    await host.dispatch('t.0.in', { val: 3 }, null);
    const r = Object.fromEntries(writes.map(w => [w.id, w.val]));
    assert.equal(r['luascript.0.r.start'], 7);
    assert.equal(r['luascript.0.r.sum'], 10);
    assert.equal(r['luascript.0.r.missing'], true);
    assert.equal(r['luascript.0.r.lc'], true); // null fields arrive as nil
    await host.stopAll();
});

it('waiting for get_state does not count against the CPU budget', async () => {
    const { host, writes } = makeHost({ cpuMs: 100 }, { states: { 'x.0.a': { val: 1 } }, getDelayMs: 300 });
    await host.load(
        's.slow',
        `
        on("t.0.in", function(e)
            local a = get_state("x.0.a")
            set_state("r.after", a.val, true)
        end)
    `,
    );
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.deepEqual(host.running(), ['s.slow']);
    assert.deepEqual(writes, [{ id: 'luascript.0.r.after', val: 1, ack: true }]);
    await host.stopAll();
});

it('runaway loop after a get_state is still stopped', async () => {
    const { host } = makeHost({ cpuMs: 100 }, { states: { 'x.0.a': { val: 1 } } });
    await host.load('s.spin2', `on("t.0.in", function(e) get_state("x.0.a") while true do end end)`);
    const t0 = Date.now();
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.ok(Date.now() - t0 < 1000);
    assert.deepEqual(host.running(), []);
});

it('schedule fires, and stops with the script', async () => {
    const { host, writes } = makeHost();
    await host.load(
        's.tick',
        `
        local n = 0
        schedule("* * * * * *", function() n = n + 1; set_state("r.tick", n, true) end)
    `,
    );
    await sleep(2300);
    const fired = writes.length;
    assert.ok(fired >= 2 && fired <= 3, `fired ${fired} times in 2.3 s`);
    await host.stopAll();
    await sleep(1200);
    assert.equal(writes.length, fired, 'schedule kept firing after stop');
});

it('bad cron expression refuses the script', async () => {
    const { host, logs } = makeHost();
    assert.equal(await host.load('s.badcron', `schedule("every tuesday", function() end)`), false);
    assert.ok(
        logs.some(l => l.includes('could not be started') && /CronPattern/.test(l)),
        logs.join('\n'),
    );
});

it('memory per idle script', async () => {
    const { host } = makeHost();
    const before = process.memoryUsage().rss;
    for (let i = 0; i < 20; i++) {
        await host.load(`s.m${i}`, DOUBLE);
    }
    const perScriptLua = (host as any).scripts.get('s.m0').memoryUsed();
    const rssPer = (process.memoryUsage().rss - before) / 20;
    console.log(
        `lua heap per script: ${(perScriptLua / 1024).toFixed(0)} KiB, rss per script: ${(rssPer / 1024).toFixed(0)} KiB`,
    );
    await host.stopAll();
});

it('check reports syntax errors with their line, without running anything', async () => {
    const { host, writes } = makeHost();
    assert.deepEqual(await host.check('set_state("x", 1)\n'), []);
    assert.equal(writes.length, 0, 'check ran the script');
    const [p] = await host.check('local a = 1\nif a then\n  x = \nend\n');
    assert.equal(p.line, 4, JSON.stringify(p));
    assert.match(p.message, /unexpected symbol near 'end'/);
});

const st = (val: unknown, ack = false): any => ({
    val,
    ack,
    ts: Date.now(),
    lc: Date.now(),
    from: 'system.adapter.x.0',
    q: 0,
});

it('on() conditions: change, ack, comparisons, lists, old_ fields', async () => {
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
    const got = (id: any): any => writes.filter(w => w.id === id).map(w => w.val);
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

it('on() refuses unknown conditions at load, with the snake_case hint', async () => {
    const { host, logs } = makeHost();
    assert.equal(await host.load('s.bad1', `on({ id = "t.0.a", valGt = 1 }, function() end)`), false);
    assert.ok(
        logs.some(l => l.includes('unknown condition "valGt" (did you mean "val_gt"?)')),
        logs.join('\n'),
    );
    assert.equal(await host.load('s.bad2', `on({ id = "t.0.a", change = "maybe" }, function() end)`), false);
    assert.equal(await host.load('s.bad3', `on({ change = "ne" }, function() end)`), false);
    assert.deepEqual(host.patterns(), []);
});

it('set_timeout fires once, set_interval repeats, clear_timer stops it', async () => {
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
    const got = (id: any): any => writes.filter(w => w.id === id).map(w => w.val);
    assert.deepEqual(got('t.0.once'), [1]);
    assert.deepEqual(got('t.0.tick'), [1, 2, 3]);
    assert.deepEqual(got('t.0.never'), []);
    assert.equal((host as any).scripts.get('s.timers').timers.size, 0, 'finished and cleared timers are released');
    await host.stopAll();
});

it('clear_timer with a nil id (the self-reference trap) is an error, not silently ignored', async () => {
    const { host, writes, logs } = makeHost();
    await host.load('s.trap', `local iv = set_interval(function() set_state("t.0.trap", 1); clear_timer(iv) end, 100)`);
    await sleep(350);
    assert.ok(
        logs.some(l => /clear_timer: expected a timer id, got nil/.test(l)),
        logs.join('\n'),
    );
    await host.stopAll();
    assert.ok(writes.length >= 1);
});

it('timers stop with the script; a runaway timer handler is stopped by the CPU limit', async () => {
    const { host, writes, problems } = makeHost({ cpuMs: 50 });
    await host.load('s.iv', `set_interval(function() set_state("t.0.iv", 1) end, 100)`);
    await sleep(250);
    await host.unload('s.iv');
    const count = writes.length;
    await sleep(300);
    assert.equal(writes.length, count, 'interval kept firing after stop');

    await host.load('s.spin', `set_timeout(function() while true do end end, 10)`);
    await sleep(300);
    assert.equal((host as any).scripts.get('s.spin').running, false);
    assert.ok(problems.some(p => p.id === 's.spin' && /limit exceeded/.test(p.reason)));
});

it('send_to passes instance, command and a plain message; bad instance is an error', async () => {
    const { host, sends, logs } = makeHost();
    await host.load('s.send', `send_to("telegram.0", "send", { text = "hi", n = 2 })`);
    assert.deepEqual(sends, [{ instance: 'telegram.0', command: 'send', message: { text: 'hi', n: 2 } }]);
    assert.equal(await host.load('s.send2', `send_to("telegram", "send", "x")`), false);
    assert.ok(logs.some(l => l.includes('is not an instance like "telegram.0"')));
    await host.stopAll();
});

// a small object tree: a device with a channel in the living room, and a state in the kitchen
const TREE = {
    'hm.0.dev1': { type: 'device', common: { name: 'Dimmer box' } },
    'hm.0.dev1.ch1': { type: 'channel', common: { name: { en: 'Ceiling light', de: 'Deckenlicht' } } },
    'hm.0.dev1.ch1.level': { type: 'state', common: { name: 'Level', role: 'level.dimmer', unit: '%' } },
    'hm.0.kitchen.temp': { type: 'state', common: { name: 'Kitchen temperature' } },
    'enum.rooms.living': { type: 'enum', common: { name: { en: 'Living room' }, members: ['hm.0.dev1.ch1'] } },
    'enum.rooms.kitchen': { type: 'enum', common: { name: 'Kitchen', members: ['hm.0.kitchen.temp'] } },
    'enum.functions.light': { type: 'enum', common: { name: 'Light', members: ['hm.0.dev1.ch1'] } },
};

it('the event carries name, common, channel, device and enums', async () => {
    const { host, writes, info } = makeHost(undefined, { objects: TREE });
    await info.load();
    await host.load(
        's.ev',
        `on("hm.0.*", function(e)
            set_state("t.0.ev", table.concat({ e.name, e.common.unit, e.channel_id, e.channel_name,
                e.device_id, e.device_name, table.concat(e.enum_names, "+"), #e.enum_ids }, "|"))
        end)`,
    );
    await host.dispatch('hm.0.dev1.ch1.level', { val: 40, ack: true }, null);
    assert.equal(writes[0].val, 'Level|%|hm.0.dev1.ch1|Ceiling light|hm.0.dev1|Dimmer box|Living room+Light|2');
    await host.stopAll();
});

it('enum triggers: subscribe to the members, fire for members only, follow enum changes', async () => {
    const { host, writes, info } = makeHost(undefined, { objects: TREE });
    await info.load();
    await host.load(
        's.enum',
        `on({ enum_name = "Living room", ack = true }, function(e) set_state("t.0.room", e.id) end)
         on({ enum_id = "enum.functions.light", channel_name = "Ceiling light" }, function(e) set_state("t.0.light", e.id) end)
         on({ id = "hm.0.*", enum_name = "Kitchen", name_ne = "x" }, function(e) set_state("t.0.kitchen", e.id) end)`,
    );
    assert.deepEqual(host.patterns().sort(), ['hm.0.*', 'hm.0.dev1.ch1', 'hm.0.dev1.ch1.*']);
    await host.dispatch('hm.0.dev1.ch1.level', { val: 1, ack: true }, null);
    await host.dispatch('hm.0.dev1.ch1.level', { val: 2, ack: false }, null); // ack condition fails
    await host.dispatch('hm.0.kitchen.temp', { val: 20, ack: true }, null);
    const got = (id: any): any => writes.filter(w => w.id === id).map(w => w.val);
    assert.deepEqual(got('t.0.room'), ['hm.0.dev1.ch1.level']);
    assert.deepEqual(got('t.0.light'), ['hm.0.dev1.ch1.level', 'hm.0.dev1.ch1.level']);
    assert.deepEqual(got('t.0.kitchen'), ['hm.0.kitchen.temp']);

    // the kitchen joins the living room: the room trigger now covers it
    info.enumChanged('enum.rooms.living', {
        type: 'enum',
        common: { name: 'Living room', members: ['hm.0.dev1.ch1', 'hm.0.kitchen.temp'] },
    });
    assert.ok(host.patterns().includes('hm.0.kitchen.temp'));
    await host.dispatch('hm.0.kitchen.temp', { val: 21, ack: true }, null);
    assert.deepEqual(got('t.0.room'), ['hm.0.dev1.ch1.level', 'hm.0.kitchen.temp']);
    await host.stopAll();
});

it('enum triggers: an unknown enum or a bad key stops the script at start', async () => {
    const { host, logs, info } = makeHost(undefined, { objects: TREE });
    await info.load();
    assert.equal(await host.load('s.e1', `on({ enum_name = "Livingroom" }, function() end)`), false);
    assert.ok(
        logs.some(l => l.includes('no enum matches "Livingroom"')),
        logs.join('\n'),
    );
    assert.equal(await host.load('s.e2', `on({ id = "x", channelName = "y" }, function() end)`), false);
    assert.ok(logs.some(l => l.includes('did you mean "channel_name"')));
    await host.stopAll();
});

it('astro schedules: armed for the next event, re-armed after it runs, refused without a location', async () => {
    const armed: any[] = [];
    const timers = {
        setTimeout: (fn: any, ms: any) => armed.push({ fn, ms }) && armed.length,
        clearTimeout: () => {},
        setInterval,
        clearInterval,
    };
    const location = { latitude: 55.95, longitude: -3.19 };
    const { host, writes, logs } = makeHost(undefined, { location, timers });
    const before = Date.now();
    assert.equal(
        await host.load(
            's.astro',
            `schedule({ astro = "sunset", shift = 15 }, function() set_state("t.0.dusk", true) end)`,
        ),
        true,
    );
    assert.equal(armed.length, 1);
    const at = before + armed[0].ms;
    const sunset = SunCalc.getTimes(new Date(at), location.latitude, location.longitude).sunset.getTime() + 15 * 60_000;
    assert.ok(
        Math.abs(at - sunset) < 2000,
        `armed for ${new Date(at).toISOString()}, sunset+15 ${new Date(sunset).toISOString()}`,
    );
    assert.ok(armed[0].ms > 0 && armed[0].ms < 2 * 86_400_000);

    armed[0].fn();
    await sleep(50);
    assert.deepEqual(
        writes.map(w => w.id),
        ['t.0.dusk'],
    );
    assert.equal(armed.length, 2, 're-armed for the next day');
    assert.ok(armed[1].ms > 12 * 3_600_000, 'next run is about a day later');

    assert.equal(await host.load('s.a2', `schedule({ astro = "sundown" }, function() end)`), false);
    assert.ok(logs.some(l => l.includes('astro must be one of')));
    await host.stopAll();

    const bare = makeHost();
    assert.equal(await bare.host.load('s.a3', `schedule({ astro = "sunset" }, function() end)`), false);
    assert.ok(bare.logs.some(l => l.includes('need latitude and longitude')));
    await bare.host.stopAll();
});

it('get_object reads type and common; system objects are refused', async () => {
    const { host, writes, logs } = makeHost(undefined, { objects: TREE });
    await host.load(
        's.obj',
        `local o = get_object("hm.0.dev1.ch1.level")
         set_state("t.0.o", o.type .. "|" .. o.common.role .. "|" .. tostring(o.native))
         set_state("t.0.none", tostring(get_object("hm.0.nothing")))`,
    );
    assert.deepEqual(
        writes.map(w => w.val),
        ['state|level.dimmer|nil', 'nil'],
    );
    assert.equal(await host.load('s.sys', `get_object("system.user.admin")`), false);
    assert.ok(logs.some(l => l.includes('system objects are not readable')));
    await host.stopAll();
});

it('create_state: below this instance or 0_userdata.0 only, never changes what exists', async () => {
    const objects = { 'luascript.0.exists': { type: 'state', common: { name: 'old' } } };
    const { host, writes, logs, created } = makeHost(undefined, { objects });
    await host.load(
        's.create',
        `set_state("t.0.a", tostring(create_state("counter", 0)))
         set_state("t.0.b", tostring(create_state("0_userdata.0.lamp", false, { role = "switch", name = "Lamp" })))
         set_state("t.0.c", tostring(create_state("exists", 5)))`,
    );
    assert.deepEqual(
        writes.map(w => w.val),
        ['true', 'true', 'false'],
    );
    assert.deepEqual(created[0], {
        id: 'luascript.0.counter',
        common: { type: 'number', name: 'counter', role: 'state', read: true, write: true },
        initial: 0,
    });
    assert.deepEqual(created[1].common, {
        role: 'switch',
        name: 'Lamp',
        type: 'boolean',
        read: true,
        write: true,
        def: false,
    });
    assert.equal(objects['luascript.0.exists'].common.name, 'old');

    assert.equal(await host.load('s.c2', `create_state("hm.0.foo", 1)`), false);
    assert.ok(logs.some(l => l.includes('only below 0_userdata.0 or luascript.0')));
    assert.equal(await host.load('s.c3', `create_state("x", 1, { colour = "red" })`), false);
    assert.ok(logs.some(l => l.includes('unknown common key "colour"')));
    assert.equal(await host.load('s.c4', `create_state("a..b", 1)`), false);
    assert.ok(logs.some(l => l.includes('is not a valid state id')));
    await host.stopAll();
});

it('get_astro gives today in seconds, shifted; refused without a location', async () => {
    const location = { latitude: 55.95, longitude: -3.19 };
    const { host, writes } = makeHost(undefined, { location });
    await host.load(
        's.sun',
        `set_state("t.0.sunset", get_astro("sunset"))
         set_state("t.0.later", get_astro("sunset", 30) - get_astro("sunset"))
         set_state("t.0.after", os.time() > get_astro("solarNoon"))`,
    );
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const sunset = Math.round(SunCalc.getTimes(noon, 55.95, -3.19).sunset.getTime() / 1000);
    assert.equal(writes[0].val, sunset);
    assert.equal(writes[1].val, 1800);
    assert.equal(typeof writes[2].val, 'boolean');
    await host.stopAll();
    const bare = makeHost();
    assert.equal(await bare.host.load('s.sun2', `get_astro("sunset")`), false);
    assert.ok(bare.logs.some(l => l.includes('get_astro: astro times need latitude')));
});

it('SECRETS: off by default, read-only, a missing name or field is an error', async () => {
    const off = makeHost();
    assert.equal(await off.host.load('s.s0', `local x = SECRETS.Camera.password`), false);
    assert.ok(off.logs.some(l => l.includes('switched off in the instance settings')));

    const secrets = new Map([
        ['Camera', { login: 'cam', password: 'pw1' }],
        ['Mail', { key: 'k' }],
    ]);
    const { host, writes, logs } = makeHost(undefined, { secrets });
    await host.load('s.s1', `set_state("t.0.s", SECRETS.Camera.login .. ":" .. SECRETS.Camera.password)`);
    assert.equal(writes[0].val, 'cam:pw1');
    secrets.set('Camera', { login: 'cam', password: 'pw2' }); // edited in admin: no restart needed
    await host.load('s.s1', `set_state("t.0.s", SECRETS.Camera.password)`);
    assert.equal(writes[1].val, 'pw2');

    for (const [src, msg] of [
        [`local x = SECRETS.Camra.login`, 'no credential named "Camra" (available: Camera, Mail)'],
        [`local x = SECRETS.Camera.pasword`, 'has no field "pasword"'],
        [`SECRETS.Camera.password = "x"`, 'SECRETS is read-only'],
        [`SECRETS.New = {}`, 'SECRETS is read-only'],
    ]) {
        assert.equal(await host.load('s.bad', src), false, src);
        assert.ok(
            logs.some(l => l.includes(msg)),
            `${src}: ${msg}`,
        );
    }
    await host.stopAll();
});

it('json: decode to tables (nulls become nil, lists count from 1), encode back, errors name json', async () => {
    const { host, writes, logs } = makeHost();
    await host.load(
        's.json',
        `local t = json.decode('{"a":1,"list":[10,null,30],"o":{"x":"y"},"n":null}')
         set_state("t.0.d", table.concat({ t.a, t.list[1], tostring(t.list[2]), t.list[3], t.o.x, tostring(t.n) }, "|"))
         set_state("t.0.e", json.encode({ name = "x", items = { 1, 2, 3 } }))
         set_state("t.0.empty", json.encode({}))
         set_state("t.0.scalar", tostring(json.decode("5")) .. "|" .. json.encode("q"))`,
    );
    const got = Object.fromEntries(writes.map(w => [w.id, w.val]));
    assert.equal(got['t.0.d'], '1|10|nil|30|y|nil');
    assert.deepEqual(JSON.parse(got['t.0.e']), { name: 'x', items: [1, 2, 3] });
    assert.equal(got['t.0.empty'], '{}');
    assert.equal(got['t.0.scalar'], '5|"q"');
    assert.equal(await host.load('s.j2', `json.decode("{bad")`), false);
    assert.ok(logs.some(l => l.includes('json.decode:')));
    assert.equal(await host.load('s.j3', `json.decode(nil)`), false);
    assert.ok(logs.some(l => l.includes('json.decode: expected text, got nil')));
    await host.stopAll();
});

it('schedule returns an id; clear_schedule stops a cron and an astro job', async () => {
    const armed: any[] = [];
    const cleared: any[] = [];
    const timers = {
        setTimeout: (fn: any, ms: any) => armed.push({ fn, ms }) && armed.length,
        clearTimeout: (h: any) => cleared.push(h),
        setInterval,
        clearInterval,
    };
    const { host, writes, logs } = makeHost(undefined, { location: { latitude: 55.95, longitude: -3.19 }, timers });
    await host.load(
        's.sch',
        `local n = 0
         local job
         job = schedule("* * * * * *", function()
             n = n + 1
             set_state("t.0.tick", n)
             clear_schedule(job)
         end)
         local sun = schedule({ astro = "sunset" }, function() end)
         set_state("t.0.ids", tostring(job) .. "," .. tostring(sun))
         clear_schedule(sun)`,
    );
    assert.equal(writes.find(w => w.id === 't.0.ids').val, '1,2');
    assert.deepEqual(cleared, [1], 'the astro timer was cleared');
    await sleep(2300);
    assert.deepEqual(
        writes.filter(w => w.id === 't.0.tick').map(w => w.val),
        [1],
        'cron ran once, then was cleared',
    );
    assert.equal((host as any).scripts.get('s.sch').crons.size, 0);
    assert.equal(await host.load('s.bad', `clear_schedule(nil)`), false);
    assert.ok(logs.some(l => l.includes('clear_schedule: expected a schedule id, got nil')));
    await host.stopAll();
});

it('get_astro takes a day offset', async () => {
    const { host, writes } = makeHost(undefined, { location: { latitude: 55.95, longitude: -3.19 } });
    await host.load('s.days', `set_state("t.0.diff", get_astro("sunset", 0, 1) - get_astro("sunset"))`);
    const d = writes[0].val;
    assert.ok(d > 86_000 && d < 86_800, `tomorrow's sunset is about a day later (${d} s)`);
    assert.equal(await host.load('s.d2', `get_astro("sunset", 0, 1.5)`), false);
    await host.stopAll();
});

it('a bare name means a state below this instance, as create_state puts it there', async () => {
    const { host, writes } = makeHost(
        {},
        {
            states: {
                'luascript.0.visitors': { val: 4, ack: true, q: 0, lc: null },
                'hue.0.lamp.on': { val: true, ack: true, q: 0, lc: null },
            },
        },
    );
    await host.load(
        's.bare',
        `
        create_state("visitors", 0)
        set_state("seen", get_state("visitors").val, true)          -- bare: below luascript.0
        set_state("hue.0.lamp.level", 50, false)                    -- an instance id stays as it is
        set_state("0_userdata.0.x", get_state("hue.0.lamp.on").val, true)
        set_state("seen_object", get_object("visitors") ~= nil, true)
        on("visitors", function(e) set_state("fired", e.id, true) end)
        on("*.temperature", function(e) set_state("wild", e.id, true) end)
        `,
    );
    await host.dispatch('luascript.0.visitors', { val: 5, ack: true }, null);
    await host.dispatch('visitors', { val: 6, ack: true }, null); // the old top-level id no longer fires
    await host.dispatch('hall.temperature', { val: 20, ack: true }, null); // wildcards stay global
    assert.deepEqual(writes, [
        { id: 'luascript.0.seen', val: 4, ack: true },
        { id: 'hue.0.lamp.level', val: 50, ack: false },
        { id: '0_userdata.0.x', val: true, ack: true },
        { id: 'luascript.0.seen_object', val: true, ack: true },
        { id: 'luascript.0.fired', val: 'luascript.0.visitors', ack: true },
        { id: 'luascript.0.wild', val: 'hall.temperature', ack: true },
    ]);
    assert.ok(host.patterns().includes('luascript.0.visitors'));
    await host.stopAll();
});

it('runs add no CPU hooks to the WebAssembly table, and stopping frees the one per script (wasmoon 1.16.0 leak)', async () => {
    const { host, writes } = makeHost({}, { states: { 't.0.level': { val: 1, ack: true, q: 0, lc: null } } });
    await host.load(
        's.hooks',
        `on("t.0.in", function(e) set_state("t.0.out", get_state("t.0.level").val + e.state.val, true) end)`,
    );
    const module = (host as any).scripts.get('s.hooks').engine.global.lua.module;
    let added = 0;
    const removed: number[] = [];
    const add = module.addFunction;
    const remove = module.removeFunction;
    module.addFunction = (...a: unknown[]) => {
        added++;
        return add(...a);
    };
    module.removeFunction = (ptr: number) => {
        removed.push(ptr);
        return remove(ptr);
    };
    for (let i = 0; i < 50; i++) {
        await host.dispatch('t.0.in', { val: i, ack: true }, null);
    }
    assert.equal(writes.length, 50);
    assert.equal(added, 0, 'no hook per run');
    const hook = (host as any).scripts.get('s.hooks').hookPtr;
    assert.ok(hook > 0);
    await host.stopAll();
    assert.ok(removed.includes(hook), "the script's hook is freed when it stops");
});

describe('review round 1', () => {
    it('no Promise or Error global, and no host promise reachable from a script coroutine', async () => {
        const rejections: unknown[] = [];
        const onRejection = (e: unknown): void => {
            rejections.push(e);
        };
        process.on('unhandledRejection', onRejection);
        try {
            const { host, writes } = makeHost({}, { states: { 'x.0.level': { val: 7, ack: true, q: 0, lc: null } } });
            await host.load(
                's.promise',
                `
                set_state("r.globals", Promise == nil and Error == nil, true)
                local co = coroutine.create(function() return get_state("x.0.level") end)
                local _, p = coroutine.resume(co)
                set_state("r.userdata", type(p) == "userdata", true)
                if type(p) == "userdata" then pcall(function() p:next(function() error("x") end) end) end
                `,
            );
            await sleep(50);
            const r = Object.fromEntries(writes.map(w => [w.id, w.val]));
            assert.equal(r['luascript.0.r.globals'], true);
            assert.equal(r['luascript.0.r.userdata'], false);
            assert.deepEqual(rejections, []);
            await host.stopAll();
        } finally {
            process.off('unhandledRejection', onRejection);
        }
    });

    it('a coroutine kept between runs still works after other scripts ran', async () => {
        const { host, writes, logs } = makeHost();
        await host.load(
            's.co',
            `
            local n = 0
            co = coroutine.create(function() while true do for i = 1, 20000 do end; n = n + 1; set_state("r.co", n, true); coroutine.yield() end end)
            on("t.0.in", function() assert(coroutine.resume(co)) end)
            `,
        );
        await host.load('s.other', `on("t.0.x", function() set_state("r.other", 1, true) end)`);
        for (let i = 0; i < 3; i++) {
            await host.dispatch('t.0.x', { val: i }, null);
            await host.dispatch('t.0.in', { val: i }, null);
        }
        assert.deepEqual(
            writes.filter(w => w.id === 'luascript.0.r.co').map(w => w.val),
            [1, 2, 3],
            logs.join('\n'),
        );
        await host.stopAll();
    });

    it('overlapping reloads of one script leave exactly one copy running', async () => {
        const { host, writes } = makeHost(
            {},
            { getDelayMs: 150, states: { 'x.0.level': { val: 1, ack: true, q: 0, lc: null } } },
        );
        const src = (v: string): string =>
            `set_interval(function() set_state("r.tick", "${v}", true) end, 100)
             on_stop(function() get_state("x.0.level") end)`;
        await host.load('s.r', src('v1'));
        await Promise.all([host.load('s.r', src('v2')), host.load('s.r', src('v3'))]);
        writes.length = 0;
        await sleep(350);
        assert.deepEqual([...new Set(writes.map(w => w.val))], ['v3']);
        await host.stopAll();
        writes.length = 0;
        await sleep(250);
        assert.deepEqual(writes, [], 'nothing keeps running after stopAll');
    });

    it('load without env sees the globals', async () => {
        const { host, writes } = makeHost();
        await host.load('s.load', `set_state("r.pi", load("return math.pi")() == math.pi, true)`);
        assert.deepEqual(writes, [{ id: 'luascript.0.r.pi', val: true, ack: true }]);
        await host.stopAll();
    });

    it('the wall limit also stops a run whose database read never answers', async () => {
        const { host, problems } = makeHost({ wallMs: 300 }, { getDelayMs: 5_000 });
        await host.load('s.wall', `on("t.0.in", function() get_state("x.0.level") end)`);
        const t0 = Date.now();
        await host.dispatch('t.0.in', { val: 1 }, null);
        assert.ok(Date.now() - t0 < 1_500, `took ${Date.now() - t0} ms`);
        assert.equal(problems.at(-1)?.id, 's.wall');
        await host.stopAll();
    });

    it('a pcall around slow code cannot catch its way past the CPU limit', async () => {
        const { host, problems } = makeHost({ cpuMs: 100 });
        await host.load(
            's.pcall',
            `on("t.0.in", function()
                local t = os.clock()
                while os.clock() - t < 3 do pcall(function() for i = 1, 1e12 do end end) end
            end)`,
        );
        const t0 = Date.now();
        await host.dispatch('t.0.in', { val: 1 }, null);
        assert.ok(Date.now() - t0 < 1_000, `held the event loop for ${Date.now() - t0} ms`);
        assert.equal(problems.at(-1)?.id, 's.pcall');
        assert.deepEqual(host.running(), []);
        await host.stopAll();
    });

    it('an xpcall message handler cannot run past the CPU limit', async () => {
        const { host, problems, writes } = makeHost({ cpuMs: 100 });
        await host.load(
            's.xpcall',
            `on("t.0.in", function()
                xpcall(function() while true do end end, function(e)
                    local t = os.clock()
                    while os.clock() - t < 3 do end
                    return e
                end)
            end)
            set_state("r.ok", select(2, xpcall(function() error("plain") end, function(e) return "handled" end)), true)`,
        );
        const t0 = Date.now();
        await host.dispatch('t.0.in', { val: 1 }, null);
        assert.ok(Date.now() - t0 < 1_000, `held the event loop for ${Date.now() - t0} ms`);
        assert.equal(problems.at(-1)?.id, 's.xpcall');
        assert.deepEqual(
            writes,
            [{ id: 'luascript.0.r.ok', val: 'handled', ack: true }],
            'other errors still reach the handler',
        );
        await host.stopAll();
    });
});

it('send_to_wait returns the reply, and fails when none comes', async () => {
    const asked: any[] = [];
    const { host, writes, logs } = makeHost(undefined, {
        sendToWait: (instance: string, command: string, message: any, ms: number) => {
            asked.push({ instance, command, message, ms });
            return instance === 'sql.0'
                ? Promise.resolve({ result: [{ n: 3, gone: null }] })
                : Promise.reject(new Error(`send_to_wait: no reply from ${instance} within ${ms} ms`));
        },
    });
    await host.load(
        's.ask',
        `on("t.0.in", function()
            local r = send_to_wait("sql.0", "query", "SELECT 3 AS n")
            set_state("t.0.n", r.result[1].n, true)
            local ok, err = pcall(send_to_wait, "mute.0", "ping", nil, 500)
            set_state("t.0.err", tostring(err), true)
        end)`,
    );
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.deepEqual(asked[0], { instance: 'sql.0', command: 'query', message: 'SELECT 3 AS n', ms: 10_000 });
    assert.equal(asked[1].ms, 500);
    assert.deepEqual(writes[0], { id: 't.0.n', val: 3, ack: true });
    assert.match(writes[1].val, /no reply from mute\.0 within 500 ms/);
    assert.deepEqual(
        logs.filter(l => l.startsWith('error')),
        [],
    );
    await host.stopAll();
});

it('send_to_wait refuses a name that is not an instance', async () => {
    const { host, writes } = makeHost(undefined, { sendToWait: () => Promise.resolve(1) });
    await host.load('s.bad', `local ok, err = pcall(send_to_wait, "sql", "q") set_state("t.0.e", tostring(err), true)`);
    assert.match(writes[0].val, /"sql" is not an instance/);
    await host.stopAll();
});

it('http is an error while switched off', async () => {
    const { host, writes } = makeHost();
    await host.load('s.off', `local ok, err = pcall(http.get, "http://x/") set_state("t.0.e", tostring(err), true)`);
    assert.match(writes[0].val, /HTTP is switched off in the instance settings/);
    await host.stopAll();
});

it('http.get / http.post hand the request to the host and return the answer', async () => {
    const asked: any[] = [];
    const { host, writes } = makeHost(undefined, {
        http: (req: any) => {
            asked.push(req);
            return Promise.resolve({
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: '{"t":21.5}',
            });
        },
    });
    await host.load(
        's.web',
        `local r = http.get("http://api.example/t", { timeout = 3000, headers = { Accept = "application/json" } })
        set_state("t.0.temp", json.decode(r.body).t, true)
        set_state("t.0.status", r.status, true)
        http.post("http://api.example/log", { level = "info", n = 2 })
        http.request{ method = "PUT", url = "http://api.example/x", body = "raw" }`,
    );
    assert.deepEqual(writes.slice(0, 2), [
        { id: 't.0.temp', val: 21.5, ack: true },
        { id: 't.0.status', val: 200, ack: true },
    ]);
    assert.equal(asked[0].method, 'GET');
    assert.equal(asked[0].timeoutMs, 3000);
    assert.deepEqual(asked[0].headers, { Accept: 'application/json' });
    assert.equal(asked[1].method, 'POST');
    assert.deepEqual(JSON.parse(asked[1].body), { level: 'info', n: 2 });
    assert.equal(asked[1].json, true);
    assert.deepEqual([asked[2].method, asked[2].body, asked[2].json], ['PUT', 'raw', false]);
    await host.stopAll();
});

it('a failed request is a Lua error the script can catch', async () => {
    const { host, writes } = makeHost(undefined, {
        http: () => Promise.reject(new Error("http: evil.example is not on this instance's allow list")),
    });
    await host.load(
        's.deny',
        `local ok, err = pcall(http.get, "http://evil.example/") set_state("t.0.e", tostring(err), true)`,
    );
    assert.match(writes[0].val, /evil\.example is not on this instance's allow list/);
    await host.stopAll();
});

it('time spent waiting for http does not count against the CPU budget', async () => {
    const { host, writes, problems } = makeHost(
        { cpuMs: 50 },
        {
            http: () => new Promise(r => setTimeout(() => r({ status: 204, headers: {}, body: '' }), 300)),
        },
    );
    await host.load('s.slow', `on("t.0.in", function() set_state("t.0.s", http.get("http://a/").status, true) end)`);
    await host.dispatch('t.0.in', { val: 1 }, null);
    assert.deepEqual(writes, [{ id: 't.0.s', val: 204, ack: true }]);
    assert.deepEqual(
        problems.filter(p => p.reason),
        [],
    );
    await host.stopAll();
});
