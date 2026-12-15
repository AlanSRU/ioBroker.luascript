'use strict';
/**
 * Spike: one sandboxed Lua 5.4 state per script (wasmoon), no ioBroker dependency.
 *
 *  - CPU: every stretch of Lua execution gets its own budget (instruction-count hook). Time a handler
 *    spends waiting for get_state() is not counted, so a slow database cannot kill a script.
 *  - Memory: each state has its own allocation limit.
 *  - A script that exceeds a limit is stopped and reported; the other scripts carry on.
 *
 * Handlers run as Lua coroutines, which is what lets them wait for a JS promise (get_state).
 */
const { LuaFactory, LuaReturn, LUA_REGISTRYINDEX } = require('wasmoon');
const { Cron } = require('croner');
const SunCalc = require('suncalc2');
const { ObjectInfo } = require('./objectInfo');

const DEFAULTS = { cpuMs: 200, memoryBytes: 8 * 1024 * 1024, wallMs: 60_000 };
/** Active timers per script, so a script cannot pile up host resources */
const MAX_TIMERS = 1000;
/** A shorter interval would mostly measure the engine, not do anything useful */
const MIN_INTERVAL_MS = 100;
/** Largest delay a JS timer takes (about 24.8 days) */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** ioBroker id glob ("hue.0.*") -> RegExp; `*` is the only wildcard */
function globToRegExp(pattern) {
    return new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
}

/**
 * Copy into plain data so nothing JS-side (prototypes, functions) is reachable from Lua.
 * Nulls are dropped: wasmoon's table conversion (enableProxy: false) crashes on a null value
 * ("reading 'then'"), and in Lua a missing key and nil are the same thing anyway.
 */
function plain(value) {
    return value == null ? undefined : dropNulls(JSON.parse(JSON.stringify(value)));
}

/** null -> undefined everywhere: a key disappears, a list entry becomes a hole (nil in Lua) */
function dropNulls(v) {
    if (v === null) {
        return undefined;
    }
    if (Array.isArray(v)) {
        return v.map(dropNulls);
    }
    if (typeof v === 'object') {
        const out = {};
        for (const [k, x] of Object.entries(v)) {
            if (x !== null) {
                out[k] = dropNulls(x);
            }
        }
        return out;
    }
    return v;
}

// on({...}) conditions: a field, optionally with a comparison suffix. The fields are those of a state
// and of the state before the change; names follow the python engine (snake_case).
const COND_FIELDS = ['val', 'ack', 'q', 'from', 'ts', 'lc'];
const COND_OPS = { '': 'eq', _ne: 'ne', _gt: 'gt', _ge: 'ge', _lt: 'lt', _le: 'le' };
const CHANGE_VALUES = ['ne', 'eq', 'gt', 'ge', 'lt', 'le', 'any'];
// conditions on what the state is rather than its value: equal (a list = any of) or _ne
const INFO_FIELDS = ['name', 'channel_id', 'channel_name', 'device_id', 'device_name'];
// membership: the state (or a parent) is in one of these enums
const ENUM_FIELDS = { enum_id: 'ids', enum_name: 'names' };
/** Times suncalc2 knows, as the javascript adapter offers them */
const ASTRO = [
    'sunrise', 'sunriseEnd', 'goldenHourEnd', 'solarNoon', 'goldenHour', 'sunsetStart', 'sunset',
    'dusk', 'nauticalDusk', 'night', 'nadir', 'nightEnd', 'nauticalDawn', 'dawn',
];

function compare(op, a, b) {
    switch (op) {
        case 'eq':
            return Array.isArray(b) ? b.some((x) => x === a) : a === b;
        case 'ne':
            return Array.isArray(b) ? !b.some((x) => x === a) : a !== b;
        case 'gt':
            return a > b;
        case 'ge':
            return a >= b;
        case 'lt':
            return a < b;
        case 'le':
            return a <= b;
    }
    return false;
}

/** snake_case spelling for a name written the javascript way, for the error message */
function snake(name) {
    return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Turn the first argument of on() into patterns plus a test. A string fires on every write; a table
 * carries `id` (a pattern or a list of them) and conditions. Unknown names are refused here, at load,
 * rather than becoming a trigger that silently fires on everything.
 * @returns {{patterns: string[], res: RegExp[], test: (state: object|null, old: object|null) => boolean}}
 */
function compileTrigger(spec) {
    if (typeof spec === 'string') {
        return { patterns: [spec], res: [globToRegExp(spec)], test: () => true };
    }
    if (!spec || typeof spec !== 'object') {
        throw new Error('on: the first argument must be a pattern or a table with id');
    }
    const list = (v) => (Array.isArray(v) ? v : [v]);
    const enumSel = {};
    for (const [key, part] of Object.entries(ENUM_FIELDS)) {
        if (spec[key] != null) {
            const v = list(spec[key]);
            if (!v.length || v.some((x) => typeof x !== 'string' || !x)) {
                throw new Error(`on: ${key} must be a text or a list of texts`);
            }
            enumSel[part] = v;
        }
    }
    const hasEnum = Object.keys(enumSel).length > 0;
    let ids = null;
    if (spec.id != null || !hasEnum) {
        ids = list(spec.id);
        if (!ids.length || ids.some((p) => typeof p !== 'string' || !p)) {
            throw new Error('on: id must be a pattern or a list of patterns (or give enum_id / enum_name)');
        }
    }
    const checks = [];
    const infoChecks = [];
    for (const [key, want] of Object.entries(spec)) {
        if (key === 'id' || key in ENUM_FIELDS) {
            continue;
        }
        const base = key.endsWith('_ne') ? key.slice(0, -3) : key;
        if (INFO_FIELDS.includes(base)) {
            const op = base === key ? 'eq' : 'ne';
            infoChecks.push((info) => compare(op, info[base], want));
            continue;
        }
        if (key === 'change') {
            if (!CHANGE_VALUES.includes(want)) {
                throw new Error(`on: change must be one of ${CHANGE_VALUES.join(', ')}`);
            }
            if (want !== 'any') {
                checks.push((s, o) => compare(want, s?.val, o?.val));
            }
            continue;
        }
        const m = /^(old_)?([a-z]+)(_ne|_gt|_ge|_lt|_le)?$/.exec(key);
        if (!m || !COND_FIELDS.includes(m[2])) {
            const hint = snake(key) !== key ? ` (did you mean "${snake(key)}"?)` : '';
            throw new Error(`on: unknown condition "${key}"${hint}`);
        }
        const [, old, field, suffix = ''] = m;
        const op = COND_OPS[suffix];
        checks.push((s, o) => {
            const src = old ? o : s;
            return src != null && compare(op, src[field], want);
        });
    }
    return {
        patterns: ids,
        res: ids ? ids.map(globToRegExp) : null,
        enumSel: hasEnum ? enumSel : null,
        test: (s, o) => checks.every((c) => c(s, o)),
        infoTest: infoChecks.length ? (info) => infoChecks.every((c) => c(info)) : null,
    };
}

/** Value types create_state accepts, as ioBroker defines them */
const STATE_TYPES = ['number', 'string', 'boolean', 'array', 'object', 'mixed', 'json'];
/** The parts of common a script may set when it creates a state */
const COMMON_KEYS = ['name', 'type', 'role', 'unit', 'min', 'max', 'step', 'states', 'desc', 'def', 'read', 'write'];

/**
 * Next time of an astro event after `after`, shifted by `shiftMin` minutes. Looks a few days ahead:
 * far north some events do not happen on a given day (suncalc2 gives an invalid date).
 */
function nextAstro(name, shiftMin, lat, lon, after) {
    const base = new Date(after);
    base.setHours(12, 0, 0, 0);
    for (let d = -1; d <= 7; d++) {
        const day = new Date(base.getTime() + d * 86_400_000);
        const t = SunCalc.getTimes(day, lat, lon)[name];
        const at = t instanceof Date ? t.getTime() + shiftMin * 60_000 : NaN;
        if (Number.isFinite(at) && at > after) {
            return at;
        }
    }
    return null;
}

// Removes everything that reaches outside the state. Kept: string, table, math, utf8, coroutine,
// and a read-only slice of os for time.
const SANDBOX = `
    io, debug, package, require, dofile, loadfile = nil, nil, nil, nil, nil, nil
    local os_ = os
    os = { time = os_.time, clock = os_.clock, date = os_.date, difftime = os_.difftime }
    -- precompiled bytecode is unverified and can corrupt the VM: source text only
    local load_ = load
    load = function(chunk, name, _, env) return load_(chunk, name, "t", env) end
    string.dump = nil
`;

// The script API as Lua sees it. Handlers stay in Lua (a JS wrapper of a Lua function could not
// yield); JS only learns their index. The raw host functions are captured as upvalues and removed
// from the globals.
const API = `
    -- a counter, not #handlers: one-shot timers leave holes, and # is undefined for a table with holes
    local handlers, n = {}, 0
    local add = function(fn)
        if type(fn) ~= "function" then error("a function is required", 3) end
        n = n + 1
        handlers[n] = fn
        return n
    end
    local host_on, host_schedule, host_on_stop, host_get = __host_on, __host_schedule, __host_on_stop, __host_get
    local host_timer, host_clear = __host_timer, __host_clear
    local host_object, host_create, host_astro, host_secret = __host_object, __host_create, __host_astro, __host_secret
    local host_unschedule, host_json_decode, host_json_encode = __host_unschedule, __host_json_decode, __host_json_encode
    __host_unschedule, __host_json_decode, __host_json_encode = nil, nil, nil
    __host_on, __host_schedule, __host_on_stop, __host_get = nil, nil, nil, nil
    __host_timer, __host_clear = nil, nil
    __host_object, __host_create, __host_astro, __host_secret = nil, nil, nil, nil

    -- on("id.*", fn) fires on every write; on({ id = ..., change = "ne", val_gt = 5, ... }, fn) only when
    -- the conditions hold
    function on(pattern, fn)
        if type(pattern) ~= "string" and type(pattern) ~= "table" then
            error("on(pattern, function) or on({ id = pattern, ... }, function)", 2)
        end
        host_on(pattern, add(fn))
    end

    local timers = {}
    local function timer(fn, ms, every, name)
        if type(fn) ~= "function" then error(name .. "(function, ms)", 3) end
        local i, id
        i = add(function()
            if not every then handlers[i] = nil; timers[id] = nil end
            return fn()
        end)
        id = host_timer(i, tonumber(ms) or 0, every)
        timers[id] = i
        return id
    end
    function set_timeout(fn, ms) return timer(fn, ms, false, "set_timeout") end
    function set_interval(fn, ms) return timer(fn, ms, true, "set_interval") end
    -- An id that is not a number is almost always the "local t = set_interval(function() clear_timer(t) end)"
    -- trap: t is not in scope inside its own function, so it is nil there. Say so instead of ignoring it.
    function clear_timer(id)
        if type(id) ~= "number" then
            error("clear_timer: expected a timer id, got " .. type(id)
                .. " (declare it first: local t; t = set_interval(...))", 2)
        end
        local i = timers[id]
        if i then
            timers[id] = nil
            handlers[i] = nil
            host_clear(id)
        end
    end
    local schedules = {}
    function schedule(cron, fn)
        if type(cron) ~= "string" and type(cron) ~= "table" then
            error('schedule("cron", function) or schedule({ astro = "sunset", shift = 0 }, function)', 2)
        end
        local i = add(fn)
        local id = host_schedule(cron, i)
        schedules[id] = i
        return id
    end
    function clear_schedule(id)
        if type(id) ~= "number" then error("clear_schedule: expected a schedule id, got " .. type(id), 2) end
        local i = schedules[id]
        if i then
            schedules[id] = nil
            handlers[i] = nil
            host_unschedule(id)
        end
    end

    json = { decode = host_json_decode, encode = host_json_encode }
    function on_stop(fn) host_on_stop(add(fn)) end
    -- these wait for the database; only from inside the script body or a handler
    function get_state(id) return host_get(tostring(id)):await() end
    function get_object(id) return host_object(tostring(id)):await() end
    function create_state(id, initial, common)
        if common ~= nil and type(common) ~= "table" then error("create_state(id, initial, { type = ..., role = ... })", 2) end
        return host_create(tostring(id), initial, common):await()
    end
    function get_astro(name, shift, days) return host_astro(tostring(name), shift, days) end

    -- the central credential store: SECRETS.Name.field. Read-only; a missing name or field is an error,
    -- not a nil that fails three lines later
    local function readonly() error("SECRETS is read-only", 2) end
    SECRETS = setmetatable({}, {
        __index = function(_, name)
            name = tostring(name)
            local fields = host_secret(name)
            return setmetatable({}, {
                __index = function(_, f)
                    local v = fields[f]
                    if v == nil then error('the credential "' .. name .. '" has no field "' .. tostring(f) .. '"', 2) end
                    return v
                end,
                __newindex = readonly,
            })
        end,
        __newindex = readonly,
    })

    __iob_dispatch = function(i, ...) return handlers[i](...) end
`;

class LuaScript {
    /**
     * @param {LuaFactory} factory shared wasm module
     * @param {string} id script id, e.g. script.lua.test.double
     * @param {string} source Lua source
     * @param {object} api host callbacks: setState(id, val, ack), getState(id) -> Promise, log(level, msg),
     *   problem(id, reason|null)
     * @param {{cpuMs?: number, memoryBytes?: number, wallMs?: number}} limits
     */
    constructor(factory, id, source, api, limits = {}) {
        this.factory = factory;
        this.id = id;
        this.source = source;
        this.api = api;
        this.limits = { ...DEFAULTS, ...limits };
        this.triggers = []; // { pattern, re, idx }
        this.crons = new Map(); // schedule id -> job with stop()
        this.cronSeq = 0;
        this.stopHandlers = [];
        this.timers = new Map(); // id -> { handle, every }
        this.timerSeq = 0;
        this.running = false;
        this.engine = null;
    }

    /** schedule({ astro = "sunset", shift = 15 }, fn): a job that re-arms itself after each run */
    /** Check an astro name, shift and the system location; shared by schedule() and get_astro() */
    astroArgs(spec, fn) {
        const name = spec.astro;
        if (!ASTRO.includes(name)) {
            throw new Error(`${fn}: astro must be one of ${ASTRO.join(', ')}`);
        }
        const shift = spec.shift == null ? 0 : Number(spec.shift);
        if (!Number.isFinite(shift) || Math.abs(shift) > 24 * 60) {
            throw new Error(`${fn}: shift is in minutes, between -1440 and 1440`);
        }
        const loc = this.api.location?.();
        if (!loc || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) {
            throw new Error(`${fn}: astro times need latitude and longitude in the system settings`);
        }
        return { name, shift, lat: loc.latitude, lon: loc.longitude };
    }

    /** create_state ids: below 0_userdata.0 or this instance; a bare name goes below this instance */
    stateId(id) {
        const ns = this.api.namespace;
        if (id.startsWith('0_userdata.0.') || id.startsWith(`${ns}.`)) {
            return id;
        }
        if (/^[^.]+\.\d+\./.test(id)) {
            throw new Error(`create_state: only below 0_userdata.0 or ${ns} ("${id}")`);
        }
        if (!id || id.startsWith('.') || id.endsWith('.') || id.includes('..') || /[*?\[\]"'`,;\s]/.test(id)) {
            throw new Error(`create_state: "${id}" is not a valid state id`);
        }
        return `${ns}.${id}`;
    }

    /** common for a new state: what the script gave (known keys only), with name, type and role filled in */
    stateCommon(id, initial, given) {
        const unknown = Object.keys(given).filter((k) => !COMMON_KEYS.includes(k));
        if (unknown.length) {
            throw new Error(`create_state: unknown common key "${unknown[0]}" (${COMMON_KEYS.join(', ')})`);
        }
        const common = { ...plain(given) };
        const guess = { number: 'number', string: 'string', boolean: 'boolean' }[typeof initial] || 'mixed';
        common.type = common.type ?? guess;
        if (!STATE_TYPES.includes(common.type)) {
            throw new Error(`create_state: type must be one of ${STATE_TYPES.join(', ')}`);
        }
        common.name = common.name ?? id.split('.').pop();
        common.role = common.role ?? 'state';
        common.read = common.read ?? true;
        common.write = common.write ?? true;
        return common;
    }

    astroJob(spec, idx) {
        const unknown = Object.keys(spec).filter((k) => k !== 'astro' && k !== 'shift');
        if (unknown.length) {
            throw new Error(`schedule: unknown key "${unknown[0]}" (astro, shift)`);
        }
        const { name, shift, lat, lon } = this.astroArgs(spec, 'schedule');
        const loc = { latitude: lat, longitude: lon };
        const t = this.api.timers;
        const job = { handle: null, stopped: false };
        const arm = (after) => {
            const at = nextAstro(name, shift, loc.latitude, loc.longitude, after);
            if (at == null || job.stopped) {
                return;
            }
            job.handle = t.setTimeout(() => {
                job.handle = null;
                arm(at);
                this.run(idx, [], `astro ${name}`);
            }, Math.min(MAX_DELAY_MS, Math.max(0, at - Date.now())));
        };
        job.stop = () => {
            job.stopped = true;
            if (job.handle) {
                t.clearTimeout(job.handle);
            }
        };
        arm(Date.now());
        return job;
    }

    clearTimer(id) {
        const t = this.timers.get(id);
        if (t) {
            this.timers.delete(id);
            (t.every ? this.api.timers.clearInterval : this.api.timers.clearTimeout)(t.handle);
        }
    }

    async start() {
        const { cpuMs, memoryBytes } = this.limits;
        this.engine = await this.factory.createEngine({
            enableProxy: false, // JS objects become Lua tables, not live proxies
            injectObjects: true, // needed for promises (get_state); they arrive as opaque userdata
            traceAllocations: true,
            functionTimeout: cpuMs, // covers JS -> Lua callbacks outside the coroutine runner
        });
        const g = this.engine.global;
        const log = (level) => (msg) => this.api.log(level, `[${this.id}] ${String(msg)}`);
        g.set('log', { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') });
        g.set('set_state', (id, val, ack) => {
            this.api.setState(String(id), val, ack === true);
        });
        g.set('__host_get', async (id) => plain(await this.api.getState(id)));
        // checks happen before the promise, so a refusal is an error at the script's line
        g.set('__host_object', (id) => {
            if (id.startsWith('system.') || id.startsWith('_design/')) {
                throw new Error(`get_object: system objects are not readable from scripts ("${id}")`);
            }
            return this.api.getObject(id).then((o) => (o ? plain({ type: o.type, common: o.common }) : undefined));
        });
        g.set('__host_create', (id, initial, common) => {
            const full = this.stateId(id);
            return this.api.createState(full, this.stateCommon(full, initial, common || {}), plain(initial));
        });
        g.set('__host_astro', (name, shift, days) => {
            const { lat, lon } = this.astroArgs({ astro: name, shift }, 'get_astro');
            const offset = days == null ? 0 : Number(days);
            if (!Number.isInteger(offset) || Math.abs(offset) > 366) {
                throw new Error('get_astro: days is a whole number of days from today, between -366 and 366');
            }
            const d = new Date();
            d.setHours(12, 0, 0, 0);
            d.setDate(d.getDate() + offset);
            const t = SunCalc.getTimes(d, lat, lon)[name];
            const at = t instanceof Date ? t.getTime() : NaN;
            // seconds, like os.time(); nil on a day the event does not happen
            return Number.isFinite(at) ? Math.round(at / 1000 + (Number(shift) || 0) * 60) : undefined;
        });
        g.set('__host_secret', (name) => {
            const store = this.api.secrets();
            if (!store) {
                throw new Error(
                    `cannot read the credential "${name}": reading credentials is switched off in the instance settings`,
                );
            }
            if (!store.has(name)) {
                const known = [...store.keys()].sort().join(', ') || 'none are stored';
                throw new Error(`there is no credential named "${name}" (available: ${known})`);
            }
            return plain(store.get(name));
        });
        g.set('__host_on', (spec, idx) => {
            // throws on an unknown condition or enum, which the script sees as an error at that line
            const t = { ...compileTrigger(spec), idx };
            if (t.enumSel) {
                t.enumIds = this.api.info.resolveEnums(t.enumSel.ids, t.enumSel.names);
                if (!t.enumIds) {
                    const what = [...(t.enumSel.ids || []), ...(t.enumSel.names || [])].join('", "');
                    throw new Error(`on: no enum matches "${what}"`);
                }
            }
            this.triggers.push(t);
        });
        g.set('send_to', (instance, command, message) => {
            if (!/^[a-z0-9_-]+\.\d+$/i.test(String(instance))) {
                throw new Error(`send_to: "${instance}" is not an instance like "telegram.0"`);
            }
            this.api.sendTo(String(instance), String(command), message ?? null);
        });
        g.set('__host_timer', (idx, ms, every) => {
            if (this.timers.size >= MAX_TIMERS) {
                throw new Error(`too many timers (${MAX_TIMERS}); clear_timer the ones no longer needed`);
            }
            const delay = Math.min(MAX_DELAY_MS, Math.max(every ? MIN_INTERVAL_MS : 0, Number(ms) || 0));
            const id = ++this.timerSeq;
            const fire = () => {
                if (!every) {
                    this.timers.delete(id);
                }
                return this.run(idx, [], every ? 'interval' : 'timeout');
            };
            const t = this.api.timers;
            const handle = every ? t.setInterval(fire, delay) : t.setTimeout(fire, delay);
            this.timers.set(id, { handle, every });
            return id;
        });
        g.set('__host_clear', (id) => this.clearTimer(id));
        g.set('__host_on_stop', (idx) => {
            this.stopHandlers.push(idx);
        });
        g.set('__host_schedule', (expr, idx) => {
            // throws on a bad expression, which the script sees as an error at that line
            const job =
                typeof expr === 'object' && expr
                    ? this.astroJob(expr, idx)
                    : new Cron(expr, { protect: true }, () => this.run(idx, []));
            const id = ++this.cronSeq;
            this.crons.set(id, job);
            return id;
        });
        g.set('__host_unschedule', (id) => {
            this.crons.get(id)?.stop();
            this.crons.delete(id);
        });
        g.set('__host_json_decode', (text) => {
            if (typeof text !== 'string') {
                throw new Error(`json.decode: expected text, got ${text == null ? 'nil' : typeof text}`);
            }
            try {
                return dropNulls(JSON.parse(text));
            } catch (e) {
                throw new Error(`json.decode: ${e.message}`);
            }
        });
        // an empty Lua table has no way to say whether it is a list or an object: it becomes {}
        g.set('__host_json_encode', (value) => JSON.stringify(value ?? null));
        this.engine.doStringSync(SANDBOX);
        this.engine.doStringSync(API);
        g.setMemoryMax(memoryBytes);

        try {
            await this.exec((th) => th.loadString(this.source, `=${this.id}`), [], 0);
        } catch (e) {
            this.kill(`could not be started: ${e.message}`);
            return false;
        }
        this.running = true;
        this.api.problem(this.id, null);
        this.api.log('info', `[${this.id}] started (${this.triggers.length} trigger(s), ${this.crons.size} schedule(s))`);
        return true;
    }

    /**
     * Run Lua as a coroutine until it finishes. Each resume gets the CPU budget; while the coroutine
     * waits for a promise no budget runs. wallMs caps the whole run, so endless awaiting ends too.
     */
    async exec(load, args, argCount) {
        const engine = this.engine;
        const g = engine.global;
        const th = g.newThread();
        // anchor the coroutine in the registry instead of the shared stack, where concurrent runs
        // would shift each other's positions
        const ref = g.lua.luaL_ref(g.address, LUA_REGISTRYINDEX);
        try {
            load(th);
            for (const a of args) {
                th.pushValue(a);
            }
            let n = argCount;
            const deadline = Date.now() + this.limits.wallMs;
            for (;;) {
                th.setTimeout(Date.now() + this.limits.cpuMs);
                let res;
                try {
                    res = th.resume(n);
                } finally {
                    th.setTimeout(undefined);
                }
                n = 0;
                if (res.result !== LuaReturn.Yield) {
                    th.assertOk(res.result);
                    return;
                }
                let yielded;
                if (res.resultCount > 0) {
                    yielded = th.getValue(-1);
                    th.pop(res.resultCount);
                }
                await (yielded && typeof yielded.then === 'function' ? yielded : new Promise((r) => setImmediate(r)));
                if (this.engine !== engine) {
                    return; // stopped or replaced while waiting: abandon quietly
                }
                if (Date.now() > deadline) {
                    throw new Error(`timeout exceeded: still running after ${this.limits.wallMs} ms`);
                }
            }
        } finally {
            if (this.engine === engine && !g.isClosed()) {
                g.lua.luaL_unref(g.address, LUA_REGISTRYINDEX, ref);
            }
        }
    }

    /** Run handler `idx` with `args`; a limit overrun stops the script, other errors are only logged */
    async run(idx, args, what = 'handler') {
        if (!this.running) {
            return;
        }
        const started = Date.now();
        try {
            await this.exec(
                (th) => th.loadString('return __iob_dispatch(...)', '=dispatch'),
                [idx, ...args],
                1 + args.length,
            );
        } catch (e) {
            if (!this.running) {
                return;
            }
            const fatal = isLimitError(e);
            this.api.log(
                'error',
                `[${this.id}] ${what} ${fatal ? 'exceeded its limits' : 'raised'} after ${Date.now() - started} ms: ${e.message}`,
            );
            if (fatal) {
                this.kill(`stopped: limit exceeded (${e.message})`);
            }
        }
    }

    /** Patterns this script wants, for the host to subscribe to */
    patterns() {
        return this.triggers.flatMap((t) => t.patterns || this.api.info.memberPatterns(t.enumIds));
    }

    /** Does a state id belong to this trigger? By its patterns, or for an enum-only trigger by membership */
    matches(t, id) {
        if (t.res) {
            return t.res.some((re) => re.test(id));
        }
        const mine = this.api.info.enumsOf(id);
        return t.enumIds.some((e) => mine.includes(e));
    }

    /** Deliver one state change to every matching trigger */
    async dispatch(id, state, oldState) {
        if (!this.running) {
            return;
        }
        let fire = this.triggers.filter((t) => this.matches(t, id) && t.test(state, oldState));
        if (!fire.length) {
            return;
        }
        const info = await this.api.info.describe(id);
        if (!this.running) {
            return; // stopped while the object was read
        }
        fire = fire.filter(
            (t) => (!t.enumIds || t.enumIds.some((e) => info.enum_ids.includes(e))) && (!t.infoTest || t.infoTest(info)),
        );
        if (!fire.length) {
            return;
        }
        const event = plain({ id, state, old_state: oldState, ...info });
        await Promise.all(fire.map((t) => this.run(t.idx, [event], `handler for ${id}`)));
    }

    /** Orderly stop: run on_stop handlers (with the same budget), then free the state */
    async stop() {
        if (this.running) {
            for (const idx of this.stopHandlers) {
                await this.run(idx, [], 'on_stop');
            }
        }
        this.kill('stopped');
    }

    kill(reason) {
        const wasRunning = this.running;
        this.running = false;
        this.crons.forEach((c) => c.stop());
        this.crons = new Map();
        [...this.timers.keys()].forEach((id) => this.clearTimer(id));
        this.triggers = [];
        this.stopHandlers = [];
        if (this.engine && !this.engine.global.isClosed()) {
            this.engine.global.close();
        }
        this.engine = null;
        if (reason === 'stopped') {
            this.api.log('info', `[${this.id}] stopped`);
        } else {
            this.api.log('error', `[${this.id}] ${reason}`);
            this.api.problem(this.id, reason);
        }
        return wasRunning;
    }

    memoryUsed() {
        return this.engine ? this.engine.global.getMemoryUsed() : 0;
    }
}

function isLimitError(e) {
    const msg = String(e && e.message);
    return (e && e.name === 'LuaTimeoutError') || /timeout exceeded|not enough memory/.test(msg);
}

class LuaHost {
    /**
     * @param {object} api setState(id, val, ack), getState(id), log(level, msg), problem(id, reason|null),
     *   sendTo(instance, command, message), info (an ObjectInfo: names, channel, device, enums),
     *   location() -> {latitude, longitude} for astro schedules, namespace, getObject(id),
     *   createState(id, common, initial) -> Promise<created>, secrets() -> Map name -> fields, or null when off,
     *   and timers {setTimeout, clearTimeout, setInterval, clearInterval}:
     *   the adapter passes its own, which it clears on unload (no plain JS timers in shipped code)
     */
    constructor(api, limits) {
        this.api = {
            problem: () => {},
            getState: async () => null,
            sendTo: () => {},
            info: new ObjectInfo({ getObject: async () => null, getEnums: async () => ({}) }),
            namespace: 'luascript.0',
            getObject: async () => null,
            createState: async () => false,
            secrets: () => null,
            ...api,
        };
        this.limits = limits;
        this.factory = new LuaFactory();
        this.scripts = new Map();
    }

    /** Start or replace a script; returns whether it is running */
    async load(id, source) {
        await this.unload(id);
        const script = new LuaScript(this.factory, id, source, this.api, this.limits);
        this.scripts.set(id, script);
        return script.start();
    }

    async unload(id) {
        const old = this.scripts.get(id);
        if (old) {
            this.scripts.delete(id);
            await old.stop();
        }
    }

    /** Every pattern any running script listens to */
    patterns() {
        return [...new Set([...this.scripts.values()].flatMap((s) => (s.running ? s.patterns() : [])))];
    }

    dispatch(id, state, oldState) {
        return Promise.all([...this.scripts.values()].map((s) => s.dispatch(id, state, oldState)));
    }

    running() {
        return [...this.scripts.values()].filter((s) => s.running).map((s) => s.id);
    }

    /**
     * Compile without running, for the editor. Only syntax errors are found; Lua has no static
     * checker beyond its parser.
     * @returns {Promise<Array<{message: string, line: number}>>}
     */
    async check(source) {
        const engine = await this.factory.createEngine({ enableProxy: false, injectObjects: false });
        try {
            engine.global.set('__src', String(source));
            const err = engine.doStringSync('local _, err = load(__src, "=script", "t"); return err');
            if (!err) {
                return [];
            }
            const m = /^script:(\d+): (.*)$/s.exec(String(err));
            return [{ message: m ? m[2] : String(err), line: m ? Number(m[1]) : 1 }];
        } finally {
            engine.global.close();
        }
    }

    async stopAll() {
        for (const id of [...this.scripts.keys()]) {
            await this.unload(id);
        }
    }
}

module.exports = { LuaHost, globToRegExp };
