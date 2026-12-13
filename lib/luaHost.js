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
    local handlers = {}
    local add = function(fn)
        if type(fn) ~= "function" then error("a function is required", 3) end
        handlers[#handlers + 1] = fn
        return #handlers
    end
    local host_on, host_schedule, host_on_stop, host_get = __host_on, __host_schedule, __host_on_stop, __host_get
    __host_on, __host_schedule, __host_on_stop, __host_get = nil, nil, nil, nil

    function on(pattern, fn)
        if type(pattern) ~= "string" then error("on(pattern, function)", 2) end
        host_on(pattern, add(fn))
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
        this.running = false;
        this.engine = null;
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
        g.set('__host_on', (pattern, idx) => {
            this.triggers.push({ pattern, re: globToRegExp(pattern), idx });
        });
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
        return this.triggers.map((t) => t.pattern);
    }

    /** Deliver one state change to every matching trigger */
    async dispatch(id, state, oldState) {
        if (!this.running) {
            return;
        }
        const event = plain({ id, state, old_state: oldState });
        await Promise.all(this.triggers.filter((t) => t.re.test(id)).map((t) => this.run(t.idx, [event], `handler for ${id}`)));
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
    /** @param {object} api setState(id, val, ack), getState(id), log(level, msg), problem(id, reason|null) */
    constructor(api, limits) {
        this.api = { problem: () => {}, getState: async () => null, ...api };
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
