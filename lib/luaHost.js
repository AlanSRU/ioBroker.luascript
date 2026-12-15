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
    return value == null ? undefined : JSON.parse(JSON.stringify(value, (k, v) => (v === null ? undefined : v)));
}

// on({...}) conditions: a field, optionally with a comparison suffix. The fields are those of a state
// and of the state before the change; names follow the python engine (snake_case).
const COND_FIELDS = ['val', 'ack', 'q', 'from', 'ts', 'lc'];
const COND_OPS = { '': 'eq', _ne: 'ne', _gt: 'gt', _ge: 'ge', _lt: 'lt', _le: 'le' };
const CHANGE_VALUES = ['ne', 'eq', 'gt', 'ge', 'lt', 'le', 'any'];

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
    const ids = Array.isArray(spec.id) ? spec.id : [spec.id];
    if (!ids.length || ids.some((p) => typeof p !== 'string' || !p)) {
        throw new Error('on: id must be a pattern or a list of patterns');
    }
    const checks = [];
    for (const [key, want] of Object.entries(spec)) {
        if (key === 'id') {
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
        res: ids.map(globToRegExp),
        test: (s, o) => checks.every((c) => c(s, o)),
    };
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
    __host_on, __host_schedule, __host_on_stop, __host_get = nil, nil, nil, nil
    __host_timer, __host_clear = nil, nil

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
    function schedule(cron, fn)
        if type(cron) ~= "string" then error("schedule(cron, function)", 2) end
        host_schedule(cron, add(fn))
    end
    function on_stop(fn) host_on_stop(add(fn)) end
    -- waits for the database; only from inside the script body or a handler
    function get_state(id) return host_get(tostring(id)):await() end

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
        this.crons = [];
        this.stopHandlers = [];
        this.timers = new Map(); // id -> { handle, every }
        this.timerSeq = 0;
        this.running = false;
        this.engine = null;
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
        g.set('__host_on', (spec, idx) => {
            // throws on an unknown condition, which the script sees as an error at that line
            this.triggers.push({ ...compileTrigger(spec), idx });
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
            const job = new Cron(expr, { protect: true }, () => this.run(idx, []));
            this.crons.push(job);
        });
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
        this.api.log('info', `[${this.id}] started (${this.triggers.length} trigger(s), ${this.crons.length} schedule(s))`);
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
        return this.triggers.flatMap((t) => t.patterns);
    }

    /** Deliver one state change to every matching trigger */
    async dispatch(id, state, oldState) {
        if (!this.running) {
            return;
        }
        const fire = this.triggers.filter((t) => t.res.some((re) => re.test(id)) && t.test(state, oldState));
        if (!fire.length) {
            return;
        }
        const event = plain({ id, state, old_state: oldState });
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
        this.crons = [];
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
     *   sendTo(instance, command, message), and timers {setTimeout, clearTimeout, setInterval, clearInterval}:
     *   the adapter passes its own, which it clears on unload (no plain JS timers in shipped code)
     */
    constructor(api, limits) {
        this.api = {
            problem: () => {},
            getState: async () => null,
            sendTo: () => {},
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
