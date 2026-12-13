'use strict';
/**
 * Spike: one sandboxed Lua 5.4 state per script (wasmoon), no ioBroker dependency.
 *
 * Questions this answers:
 *  - can a runaway loop be stopped (instruction-count hook, wasmoon `functionTimeout`)?
 *  - can a memory hog be capped per script (`traceAllocations` + `setMemoryMax`)?
 *  - do the other scripts keep working when one is killed?
 */
const { LuaFactory } = require('wasmoon');

const DEFAULTS = { cpuMs: 200, memoryBytes: 8 * 1024 * 1024 };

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

class LuaScript {
    /**
     * @param {LuaFactory} factory shared wasm module
     * @param {string} id script id, e.g. script.lua.test.double
     * @param {string} source Lua source
     * @param {object} api host callbacks: setState(id, val, ack), log(level, msg)
     * @param {{cpuMs?: number, memoryBytes?: number}} limits
     */
    constructor(factory, id, source, api, limits = {}) {
        this.factory = factory;
        this.id = id;
        this.source = source;
        this.api = api;
        this.limits = { ...DEFAULTS, ...limits };
        this.triggers = []; // { re, fn }
        this.stopHandlers = [];
        this.running = false;
        this.engine = null;
    }

    async start() {
        const { cpuMs, memoryBytes } = this.limits;
        this.engine = await this.factory.createEngine({
            enableProxy: false, // JS objects become Lua tables, not live proxies
            injectObjects: false,
            traceAllocations: true,
            functionTimeout: cpuMs, // every JS -> Lua call (i.e. every handler) gets this budget
        });
        const g = this.engine.global;
        const log = (level) => (msg) => this.api.log(level, `[${this.id}] ${String(msg)}`);
        g.set('log', { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') });
        g.set('on', (pattern, fn) => {
            if (typeof pattern !== 'string' || typeof fn !== 'function') {
                throw new Error('on(pattern, function)');
            }
            this.triggers.push({ pattern, re: globToRegExp(pattern), fn });
        });
        g.set('on_stop', (fn) => {
            this.stopHandlers.push(fn);
        });
        g.set('set_state', (id, val, ack) => {
            this.api.setState(String(id), val, ack === true);
        });
        this.engine.doStringSync(SANDBOX);
        g.setMemoryMax(memoryBytes);

        // The top-level body is not a JS -> Lua call, so functionTimeout does not cover it:
        // put the same budget on the global thread while it runs.
        g.setTimeout(Date.now() + cpuMs);
        try {
            g.loadString(this.source, `=${this.id}`);
            g.runSync();
        } catch (e) {
            this.kill(`could not be started: ${e.message}`);
            return false;
        } finally {
            if (!g.isClosed()) {
                g.setTimeout(undefined);
            }
        }
        this.running = true;
        this.api.log('info', `[${this.id}] started (${this.triggers.length} trigger(s))`);
        return true;
    }

    /** Patterns this script wants, for the host to subscribe to */
    patterns() {
        return this.triggers.map((t) => t.pattern);
    }

    /**
     * Deliver one state change. A budget or memory overrun stops the script; an ordinary
     * error is logged and the script keeps running.
     */
    dispatch(id, state, oldState) {
        if (!this.running) {
            return;
        }
        for (const t of this.triggers) {
            if (!t.re.test(id)) {
                continue;
            }
            const started = Date.now();
            try {
                t.fn(plain({ id, state, old_state: oldState }));
            } catch (e) {
                const fatal = isLimitError(e);
                this.api.log('error', `[${this.id}] handler for ${id} ${fatal ? 'exceeded its limits' : 'raised'} after ${Date.now() - started} ms: ${e.message}`);
                if (fatal) {
                    this.kill('stopped: limit exceeded');
                    return;
                }
            }
        }
    }

    /** Orderly stop: run on_stop handlers (with the same budget), then free the state */
    stop() {
        if (this.running) {
            for (const fn of this.stopHandlers) {
                try {
                    fn();
                } catch (e) {
                    this.api.log('warn', `[${this.id}] on_stop raised: ${e.message}`);
                }
            }
        }
        this.kill('stopped');
    }

    kill(reason) {
        this.running = false;
        this.triggers = [];
        this.stopHandlers = [];
        if (this.engine && !this.engine.global.isClosed()) {
            this.engine.global.close();
        }
        this.engine = null;
        this.api.log(reason === 'stopped' ? 'info' : 'error', `[${this.id}] ${reason}`);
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
    /** @param {object} api setState(id, val, ack), log(level, msg) */
    constructor(api, limits) {
        this.api = api;
        this.limits = limits;
        this.factory = new LuaFactory();
        this.scripts = new Map();
    }

    /** Start or replace a script; returns whether it is running */
    async load(id, source) {
        this.unload(id);
        const script = new LuaScript(this.factory, id, source, this.api, this.limits);
        this.scripts.set(id, script);
        return script.start();
    }

    unload(id) {
        const old = this.scripts.get(id);
        if (old) {
            old.stop();
            this.scripts.delete(id);
        }
    }

    /** Every pattern any running script listens to */
    patterns() {
        return [...new Set([...this.scripts.values()].flatMap((s) => (s.running ? s.patterns() : [])))];
    }

    dispatch(id, state, oldState) {
        for (const s of this.scripts.values()) {
            s.dispatch(id, state, oldState);
        }
    }

    running() {
        return [...this.scripts.values()].filter((s) => s.running).map((s) => s.id);
    }

    stopAll() {
        for (const id of [...this.scripts.keys()]) {
            this.unload(id);
        }
    }
}

module.exports = { LuaHost, globToRegExp };
