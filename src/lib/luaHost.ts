/**
 * One sandboxed Lua 5.4 state per script (wasmoon), with no ioBroker dependency.
 *
 *  - CPU: every stretch of Lua execution gets its own budget (instruction-count hook). Time a handler
 *    spends waiting for get_state() is not counted, so a slow database cannot kill a script.
 *  - Memory: each state has its own allocation limit.
 *  - A script that exceeds a limit is stopped and reported; the other scripts carry on.
 *
 * Handlers run as Lua coroutines, which is what lets them wait for a JS promise (get_state).
 */
import { Cron } from 'croner';
import * as SunCalc from 'suncalc2';
import { randomUUID } from 'node:crypto';
import { LUA_REGISTRYINDEX, LuaEventMasks, LuaFactory, LuaReturn } from 'wasmoon';
import type { LuaEngine, LuaThread as Thread } from 'wasmoon';
import { ObjectInfo, type StateInfo } from './objectInfo';
import type { HttpRequest, HttpResponse } from './http';

/** Resource limits per script */
export interface Limits {
    /** CPU time for one stretch of Lua execution */
    cpuMs: number;
    /** Memory of one Lua state */
    memoryBytes: number;
    /** Wall time of one handler run, waits included */
    wallMs: number;
}

const DEFAULTS: Limits = { cpuMs: 200, memoryBytes: 8 * 1024 * 1024, wallMs: 60_000 };
/** How long send_to_wait waits for a reply by default, and at most */
const SEND_WAIT_DEFAULT_MS = 10_000;
const SEND_WAIT_MAX_MS = 30_000;
const INSTANCE = /^[a-z0-9_-]+\.\d+$/i;
/** Active timers per script, so a script cannot pile up host resources */
const MAX_TIMERS = 1000;
/** Most on() triggers, schedules and unanswered database reads a script may hold */
const MAX_TRIGGERS = 1000;
const MAX_SCHEDULES = 1000;
const MAX_WAITS = 1000;
/** Instructions between two checks of the CPU budget */
const HOOK_EVERY = 1000;
/** A shorter interval would mostly measure the engine, not do anything useful */
const MIN_INTERVAL_MS = 100;
/** Largest delay a JS timer takes (about 24.8 days) */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** Opaque timer handle of whatever timer functions the host passes in */
type TimerHandle = unknown;

/** Timer functions; the adapter passes its own, which it clears on unload */
export interface HostTimers {
    /** Run fn once after ms */
    setTimeout: (fn: () => void, ms: number) => TimerHandle;
    /** Cancel a setTimeout */
    clearTimeout: (handle: TimerHandle) => void;
    /** Run fn every ms */
    setInterval: (fn: () => void, ms: number) => TimerHandle;
    /** Cancel a setInterval */
    clearInterval: (handle: TimerHandle) => void;
}

/** A state as scripts see it (the parts of ioBroker.State a condition may test) */
type StateLike = Record<string, unknown> | null | undefined;

/** What the engine needs from its host */
export interface HostApi {
    /** Write a state (fire-and-forget) */
    setState: (id: string, val: unknown, ack: boolean) => void;
    /** Read a state from the database */
    getState: (id: string) => Promise<unknown>;
    /** Write to the instance log */
    log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void;
    /** A script stopped by a problem (reason), or running again (null) */
    problem: (id: string, reason: string | null) => void;
    /** Send a message to another instance, without waiting for a reply */
    sendTo: (instance: string, command: string, message: unknown) => void;
    /** Send a message to another instance and wait for its reply; rejects after timeoutMs */
    sendToWait: (instance: string, command: string, message: unknown, timeoutMs: number) => Promise<unknown>;
    /** Make an HTTP request (allow list, limits); undefined when HTTP is switched off for the instance */
    http?: (req: HttpRequest) => Promise<HttpResponse>;
    /** Names, channels, devices and enums of states */
    info: ObjectInfo;
    /** System location for astro times */
    location?: () => { latitude: number; longitude: number } | undefined;
    /** This instance, e.g. luascript.0 */
    namespace: string;
    /** Read an object */
    getObject: (id: string) => Promise<{ type?: string; common?: unknown } | null | undefined>;
    /** Create a state if it does not exist; resolves to whether it was created */
    createState: (id: string, common: Record<string, unknown>, initial: unknown) => Promise<boolean>;
    /** Credential name -> decrypted fields, or null when scripts may not read them */
    secrets: () => Map<string, Record<string, unknown>> | null;
    /** Timers that the host clears when it stops */
    timers: HostTimers;
}

/**
 * ioBroker id glob ("hue.0.*") -> RegExp; `*` is the only wildcard
 *
 * @param pattern the glob
 */
export function globToRegExp(pattern: string): RegExp {
    return new RegExp(
        `^${pattern
            .split('*')
            .map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('.*')}$`,
    );
}

/**
 * null -> undefined everywhere: a key disappears, a list entry becomes a hole (nil in Lua)
 *
 * @param v any JSON value
 */
function dropNulls(v: unknown): unknown {
    if (v === null) {
        return undefined;
    }
    if (Array.isArray(v)) {
        return v.map(dropNulls);
    }
    if (typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
            if (x !== null) {
                out[k] = dropNulls(x);
            }
        }
        return out;
    }
    return v;
}

/**
 * Copy into plain data so nothing JS-side (prototypes, functions) is reachable from Lua.
 * Nulls are dropped: wasmoon's table conversion (enableProxy: false) crashes on a null value
 * ("reading 'then'"), and in Lua a missing key and nil are the same thing anyway.
 *
 * @param value any value
 */
function plain(value: unknown): unknown {
    return value == null ? undefined : dropNulls(JSON.parse(JSON.stringify(value)));
}

// on({...}) conditions: a field, optionally with a comparison suffix. The fields are those of a state
// and of the state before the change; names follow the python engine (snake_case).
const COND_FIELDS = ['val', 'ack', 'q', 'from', 'ts', 'lc'];
type Op = 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le';
const COND_OPS: Record<string, Op> = { '': 'eq', _ne: 'ne', _gt: 'gt', _ge: 'ge', _lt: 'lt', _le: 'le' };
const CHANGE_VALUES = ['ne', 'eq', 'gt', 'ge', 'lt', 'le', 'any'];
// conditions on what the state is rather than its value: equal (a list = any of) or _ne
const INFO_FIELDS = ['name', 'channel_id', 'channel_name', 'device_id', 'device_name'];
// membership: the state (or a parent) is in one of these enums
const ENUM_FIELDS: Record<string, 'ids' | 'names'> = { enum_id: 'ids', enum_name: 'names' };
/** Times suncalc2 knows, as the javascript adapter offers them */
const ASTRO = [
    'sunrise',
    'sunriseEnd',
    'goldenHourEnd',
    'solarNoon',
    'goldenHour',
    'sunsetStart',
    'sunset',
    'dusk',
    'nauticalDusk',
    'night',
    'nadir',
    'nightEnd',
    'nauticalDawn',
    'dawn',
];

function compare(op: Op, a: any, b: any): boolean {
    switch (op) {
        case 'eq':
            return Array.isArray(b) ? b.some(x => x === a) : a === b;
        case 'ne':
            return Array.isArray(b) ? !b.some(x => x === a) : a !== b;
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

/**
 * snake_case spelling for a name written the javascript way, for the error message
 *
 * @param name a camelCase name
 */
function snake(name: string): string {
    return name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
}

interface Trigger {
    /** Subscription patterns, or null for an enum-only trigger */
    patterns: string[] | null;
    res: RegExp[] | null;
    enumSel: { ids?: string[]; names?: string[] } | null;
    test: (state: StateLike, old: StateLike) => boolean;
    infoTest: ((info: StateInfo) => boolean) | null;
}

interface RegisteredTrigger extends Trigger {
    idx: number;
    enumIds?: string[];
}

/**
 * An id that already names its owner: an adapter instance (`hue.0.…`, `0_userdata.0.…`, `alias.0.…`)
 * or a system tree. Anything else is a bare name below the running instance.
 */
const FULL_ID = /^(?:[^.]+\.\d+(?:\.|$)|(?:system|enum|script)\.)/;

/**
 * Turn the first argument of on() into patterns plus a test. A string fires on every write; a table
 * carries `id` (a pattern or a list of them) and conditions. Unknown names are refused here, at load,
 * rather than becoming a trigger that silently fires on everything.
 *
 * @param spec what the script passed
 */
function compileTrigger(spec: unknown): Trigger {
    if (typeof spec === 'string') {
        return { patterns: [spec], res: [globToRegExp(spec)], enumSel: null, test: () => true, infoTest: null };
    }
    if (!spec || typeof spec !== 'object') {
        throw new Error('on: the first argument must be a pattern or a table with id');
    }
    const s = spec as Record<string, unknown>;
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
    const enumSel: { ids?: string[]; names?: string[] } = {};
    for (const [key, part] of Object.entries(ENUM_FIELDS)) {
        if (s[key] != null) {
            const v = list(s[key]);
            if (!v.length || v.some(x => typeof x !== 'string' || !x)) {
                throw new Error(`on: ${key} must be a text or a list of texts`);
            }
            enumSel[part] = v as string[];
        }
    }
    const hasEnum = Object.keys(enumSel).length > 0;
    let ids: string[] | null = null;
    if (s.id != null || !hasEnum) {
        const l = list(s.id);
        if (!l.length || l.some(p => typeof p !== 'string' || !p)) {
            throw new Error('on: id must be a pattern or a list of patterns (or give enum_id / enum_name)');
        }
        ids = l as string[];
    }
    const checks: ((st: StateLike, o: StateLike) => boolean)[] = [];
    const infoChecks: ((info: StateInfo) => boolean)[] = [];
    for (const [key, want] of Object.entries(s)) {
        if (key === 'id' || key in ENUM_FIELDS) {
            continue;
        }
        const base = key.endsWith('_ne') ? key.slice(0, -3) : key;
        if (INFO_FIELDS.includes(base)) {
            const op: Op = base === key ? 'eq' : 'ne';
            infoChecks.push(info => compare(op, info[base as keyof StateInfo], want));
            continue;
        }
        if (key === 'change') {
            if (typeof want !== 'string' || !CHANGE_VALUES.includes(want)) {
                throw new Error(`on: change must be one of ${CHANGE_VALUES.join(', ')}`);
            }
            if (want !== 'any') {
                checks.push((st, o) => compare(want as Op, st?.val, o?.val));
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
        checks.push((st, o) => {
            const src = old ? o : st;
            return src != null && compare(op, src[field], want);
        });
    }
    return {
        patterns: ids,
        res: ids ? ids.map(globToRegExp) : null,
        enumSel: hasEnum ? enumSel : null,
        test: (st, o) => checks.every(c => c(st, o)),
        infoTest: infoChecks.length ? info => infoChecks.every(c => c(info)) : null,
    };
}

/** Value types create_state accepts, as ioBroker defines them */
const STATE_TYPES = ['number', 'string', 'boolean', 'array', 'object', 'mixed', 'json'];
/** The parts of common a script may set when it creates a state */
const COMMON_KEYS = ['name', 'type', 'role', 'unit', 'min', 'max', 'step', 'states', 'desc', 'def', 'read', 'write'];

/**
 * Next time of an astro event after `after`, shifted by `shiftMin` minutes. Looks a few days ahead:
 * far north some events do not happen on a given day (suncalc2 gives an invalid date).
 *
 * @param name the event
 * @param shiftMin minutes to shift it by
 * @param lat latitude
 * @param lon longitude
 * @param after time in ms
 */
function nextAstro(name: string, shiftMin: number, lat: number, lon: number, after: number): number | null {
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
    -- an env given as nil is still an env, so only pass it on when the script gave one
    load = function(chunk, name, _, ...)
        if select("#", ...) > 0 then return load_(chunk, name, "t", ...) end
        return load_(chunk, name, "t")
    end
    string.dump = nil
    -- Lua runs an xpcall message handler with hooks off when the CPU-limit error passes through it, so a slow
    -- handler would run unbounded: the limit error skips the script's handler
    local xpcall_, find = xpcall, string.find
    xpcall = function(f, h, ...)
        if type(h) ~= "function" then return xpcall_(f, h, ...) end
        return xpcall_(f, function(e)
            if type(e) == "string" and find(e, "timeout exceeded: ", 1, true) then return e end
            return h(e)
        end, ...)
    end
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
    local host_send_wait, host_http = __host_send_wait, __host_http
    __host_send_wait, __host_http = nil, nil
    __host_on, __host_schedule, __host_on_stop, __host_get = nil, nil, nil, nil
    __host_timer, __host_clear = nil, nil
    __host_object, __host_create, __host_astro, __host_secret = nil, nil, nil, nil
    -- Database reads come back as a token. wait() hands it to the host's runner with a yield it recognises by
    -- NONCE; the runner resumes with ok, value, and no host promise ever reaches Lua. Called inside a coroutine
    -- of the script, the yield goes to that coroutine instead and the read is never answered (it counts
    -- towards the pending-read cap until the script stops); if the script resumes it, that is an error.
    local NONCE, yield = __host_nonce, coroutine.yield
    __host_nonce = nil
    local function wait(token)
        local ok, v = yield(NONCE, token)
        if ok == true then return v end
        if ok == false then error(v, 3) end
        error("get_state, get_object, create_state, send_to_wait and http only work in the script body or a "
            .. "handler, not inside a coroutine of the script", 3)
    end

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
    function get_state(id) return wait(host_get(tostring(id))) end
    function get_object(id) return wait(host_object(tostring(id))) end
    function create_state(id, initial, common)
        if common ~= nil and type(common) ~= "table" then error("create_state(id, initial, { type = ..., role = ... })", 2) end
        return wait(host_create(tostring(id), initial, common))
    end
    function get_astro(name, shift, days) return host_astro(tostring(name), shift, days) end
    -- send a message and wait for the reply (send_to does not wait)
    function send_to_wait(instance, command, message, timeout)
        return wait(host_send_wait(instance, command, message, timeout))
    end

    -- HTTP to the hosts on the instance's allow list; any status is an answer, a failed request an error
    http = {}
    function http.request(req)
        if type(req) ~= "table" then error('http.request{ url = "...", method = "GET" }', 2) end
        local r = {}
        for k, v in pairs(req) do r[k] = v end
        if type(r.body) == "table" then r.body = json.encode(r.body); r.json = true end
        return wait(host_http(r))
    end
    local function with(opts, extra)
        if opts ~= nil and type(opts) ~= "table" then error("options are a table, e.g. { timeout = 5000 }", 3) end
        local r = {}
        for k, v in pairs(opts or {}) do r[k] = v end
        for k, v in pairs(extra) do r[k] = v end
        return r
    end
    function http.get(url, opts) return http.request(with(opts, { method = "GET", url = url })) end
    function http.post(url, body, opts) return http.request(with(opts, { method = "POST", url = url, body = body })) end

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

/** A scheduled job: a croner job or an astro job */
interface Job {
    stop: () => void;
}

function isLimitError(e: unknown): boolean {
    const err = e as Error | undefined;
    return err?.name === 'LuaTimeoutError' || /timeout exceeded|not enough memory/.test(String(err?.message));
}

function message(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** One script in its own Lua state */
class LuaScript {
    private readonly limits: Limits;
    private triggers: RegisteredTrigger[] = [];
    private crons = new Map<number, Job>();
    private cronSeq = 0;
    private stopHandlers: number[] = [];
    private readonly timers = new Map<number, { handle: TimerHandle; every: boolean }>();
    private timerSeq = 0;
    /** Whether the script is running */
    running = false;
    private engine: LuaEngine | null = null;
    /** The CPU-budget hook, one per Lua state: coroutines copy their creator's hook, so it must outlive a run */
    private hookPtr = 0;
    /** When the running resume's CPU budget ends; Infinity between resumes */
    private cpuDeadline = Infinity;
    /** Database reads the script waits for, by token */
    private readonly waits = new Map<number, Promise<unknown>>();
    private waitSeq = 0;
    /** Marks the runner's own yields, so a script cannot fake or intercept one */
    private readonly nonce = randomUUID();

    /**
     * @param factory shared wasm module
     * @param id script id, e.g. script.lua.test.double
     * @param source Lua source
     * @param api host callbacks
     * @param limits resource limits
     */
    constructor(
        private readonly factory: LuaFactory,
        readonly id: string,
        private readonly source: string,
        private readonly api: HostApi,
        limits: Partial<Limits> = {},
    ) {
        this.limits = { ...DEFAULTS, ...limits };
    }

    /**
     * Check an astro name, shift and the system location; shared by schedule() and get_astro()
     *
     * @param spec astro name and shift
     * @param spec.astro the event
     * @param spec.shift minutes to shift it by
     * @param fn the calling function's name, for messages
     */
    private astroArgs(
        spec: { astro?: unknown; shift?: unknown },
        fn: string,
    ): { name: string; shift: number; lat: number; lon: number } {
        const name = spec.astro;
        if (typeof name !== 'string' || !ASTRO.includes(name)) {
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

    /**
     * create_state ids: below 0_userdata.0 or this instance; a bare name goes below this instance
     *
     * @param id what the script gave
     */
    private stateId(id: string): string {
        const ns = this.api.namespace;
        if (id.startsWith('0_userdata.0.') || id.startsWith(`${ns}.`)) {
            return id;
        }
        if (FULL_ID.test(id)) {
            throw new Error(`create_state: only below 0_userdata.0 or ${ns} ("${id}")`);
        }
        if (!id || id.startsWith('.') || id.endsWith('.') || id.includes('..') || /[*?[\]"'`,;\s]/.test(id)) {
            throw new Error(`create_state: "${id}" is not a valid state id`);
        }
        return `${ns}.${id}`;
    }

    /**
     * get_state, set_state, get_object and on() ids: a bare name means a state below this instance, as
     * create_state puts it there. Patterns with wildcards are left alone ("*.temperature" stays global).
     *
     * @param id what the script gave
     */
    private fullId(id: string): string {
        return FULL_ID.test(id) || /[*?]/.test(id) ? id : `${this.api.namespace}.${id}`;
    }

    /**
     * common for a new state: what the script gave (known keys only), with name, type and role filled in
     *
     * @param id the full state id
     * @param initial the initial value
     * @param given common as the script gave it
     */
    private stateCommon(id: string, initial: unknown, given: Record<string, unknown>): Record<string, unknown> {
        const unknown = Object.keys(given).filter(k => !COMMON_KEYS.includes(k));
        if (unknown.length) {
            throw new Error(`create_state: unknown common key "${unknown[0]}" (${COMMON_KEYS.join(', ')})`);
        }
        const common = { ...(plain(given) as Record<string, unknown>) };
        const guesses: Record<string, string> = { number: 'number', string: 'string', boolean: 'boolean' };
        common.type = common.type ?? guesses[typeof initial] ?? 'mixed';
        if (typeof common.type !== 'string' || !STATE_TYPES.includes(common.type)) {
            throw new Error(`create_state: type must be one of ${STATE_TYPES.join(', ')}`);
        }
        common.name = common.name ?? id.split('.').pop();
        common.role = common.role ?? 'state';
        common.read = common.read ?? true;
        common.write = common.write ?? true;
        if (common.def === undefined && (common.type === 'string' || common.type === 'boolean')) {
            common.def = typeof initial === common.type ? initial : common.type === 'string' ? '' : false;
        }
        return common;
    }

    /**
     * schedule({ astro = "sunset", shift = 15 }, fn): a job that re-arms itself after each run
     *
     * @param spec what the script gave
     * @param idx handler index
     */
    private astroJob(spec: Record<string, unknown>, idx: number): Job {
        const unknown = Object.keys(spec).filter(k => k !== 'astro' && k !== 'shift');
        if (unknown.length) {
            throw new Error(`schedule: unknown key "${unknown[0]}" (astro, shift)`);
        }
        const { name, shift, lat, lon } = this.astroArgs(spec, 'schedule');
        const t = this.api.timers;
        let handle: TimerHandle = null;
        let stopped = false;
        const arm = (after: number): void => {
            const at = nextAstro(name, shift, lat, lon, after);
            if (at == null || stopped) {
                return;
            }
            handle = t.setTimeout(
                () => {
                    handle = null;
                    arm(at);
                    this.run(idx, [], `astro ${name}`).catch(() => {}); // run() reports its own errors
                },
                Math.min(MAX_DELAY_MS, Math.max(0, at - Date.now())),
            );
        };
        arm(Date.now());
        return {
            stop: () => {
                stopped = true;
                if (handle) {
                    t.clearTimeout(handle);
                }
            },
        };
    }

    private clearTimer(id: number): void {
        const t = this.timers.get(id);
        if (t) {
            this.timers.delete(id);
            if (t.every) {
                this.api.timers.clearInterval(t.handle);
            } else {
                this.api.timers.clearTimeout(t.handle);
            }
        }
    }

    /** Create the Lua state and run the script body; resolves to whether it is running */
    async start(): Promise<boolean> {
        const { cpuMs, memoryBytes } = this.limits;
        this.engine = await this.factory.createEngine({
            enableProxy: false, // JS objects become Lua tables, not live proxies
            injectObjects: false, // no Promise/Error globals: database reads go through wait() tokens
            traceAllocations: true,
            functionTimeout: cpuMs, // covers JS -> Lua callbacks outside the coroutine runner
        });
        const g = this.engine.global;
        const lua = g.lua;
        this.hookPtr = lua.module.addFunction((L: number) => {
            if (Date.now() > this.cpuDeadline) {
                // check every instruction from now on: a pcall around the slow code catches this error, and the
                // next instruction must raise it again, or the script could catch its way past the limit forever
                lua.lua_sethook(L, this.hookPtr, LuaEventMasks.Count, 1);
                lua.lua_pushstring(L, `timeout exceeded: more than ${cpuMs} ms of CPU in one go`);
                lua.lua_error(L);
            }
        }, 'vii');
        g.set('__host_nonce', this.nonce);
        const log =
            (level: 'info' | 'warn' | 'error' | 'debug') =>
            (msg: unknown): void =>
                this.api.log(level, `[${this.id}] ${String(msg)}`);
        g.set('log', { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') });
        g.set('set_state', (id: unknown, val: unknown, ack: unknown) => {
            this.api.setState(this.fullId(String(id)), val, ack === true);
        });
        g.set('__host_get', (id: string) => this.waitFor(this.api.getState(this.fullId(id)).then(s => plain(s))));
        // checks happen before the promise, so a refusal is an error at the script's line
        g.set('__host_object', (id: string) => {
            if (id.startsWith('system.') || id.startsWith('_design/')) {
                throw new Error(`get_object: system objects are not readable from scripts ("${id}")`);
            }
            return this.waitFor(
                this.api
                    .getObject(this.fullId(id))
                    .then(o => (o ? plain({ type: o.type, common: o.common }) : undefined)),
            );
        });
        g.set('__host_create', (id: string, initial: unknown, common: Record<string, unknown> | undefined) => {
            const full = this.stateId(id);
            return this.waitFor(
                this.api.createState(full, this.stateCommon(full, initial, common || {}), plain(initial)),
            );
        });
        g.set('__host_astro', (name: string, shift: unknown, days: unknown) => {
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
        g.set('__host_secret', (name: string) => {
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
        g.set('__host_on', (spec: unknown, idx: number) => {
            // throws on an unknown condition or enum, which the script sees as an error at that line
            if (this.triggers.length >= MAX_TRIGGERS) {
                throw new Error(`on: too many triggers (${MAX_TRIGGERS})`);
            }
            const t: RegisteredTrigger = { ...compileTrigger(spec), idx };
            if (t.patterns) {
                t.patterns = t.patterns.map(p => this.fullId(p));
                t.res = t.patterns.map(globToRegExp);
            }
            if (t.enumSel) {
                const found = this.api.info.resolveEnums(t.enumSel.ids, t.enumSel.names);
                if (!found) {
                    const what = [...(t.enumSel.ids || []), ...(t.enumSel.names || [])].join('", "');
                    throw new Error(`on: no enum matches "${what}"`);
                }
                t.enumIds = found;
            }
            this.triggers.push(t);
        });
        g.set('send_to', (instance: unknown, command: unknown, msg: unknown) => {
            if (!INSTANCE.test(String(instance))) {
                throw new Error(`send_to: "${String(instance)}" is not an instance like "telegram.0"`);
            }
            this.api.sendTo(String(instance), String(command), msg ?? null);
        });
        g.set('__host_send_wait', (instance: unknown, command: unknown, msg: unknown, timeout: unknown) => {
            if (!INSTANCE.test(String(instance))) {
                throw new Error(`send_to_wait: "${String(instance)}" is not an instance like "sql.0"`);
            }
            const ms = Math.min(SEND_WAIT_MAX_MS, Math.max(100, Number(timeout) || SEND_WAIT_DEFAULT_MS));
            return this.waitFor(
                this.api.sendToWait(String(instance), String(command), msg ?? null, ms).then(r => plain(r)),
            );
        });
        g.set('__host_http', (req: Record<string, unknown>) => {
            const http = this.api.http;
            if (!http) {
                throw new Error('http: HTTP is switched off in the instance settings');
            }
            if (!req || typeof req !== 'object' || typeof req.url !== 'string') {
                throw new Error('http.request{ url = "...", method = "GET", headers = {...}, body = "..." }');
            }
            const body = req.body;
            if (body !== undefined && typeof body !== 'string' && typeof body !== 'number') {
                throw new Error('http: body is a string, or a table to send as JSON');
            }
            return this.waitFor(
                http({
                    method: typeof req.method === 'string' ? req.method : 'GET',
                    url: req.url,
                    headers: (req.headers as Record<string, string>) || undefined,
                    body: body === undefined ? undefined : String(body),
                    json: req.json === true,
                    timeoutMs: Number(req.timeout) || undefined,
                }).then(r => plain(r)),
            );
        });
        g.set('__host_timer', (idx: number, ms: unknown, every: boolean) => {
            if (this.timers.size >= MAX_TIMERS) {
                throw new Error(`too many timers (${MAX_TIMERS}); clear_timer the ones no longer needed`);
            }
            const delay = Math.min(MAX_DELAY_MS, Math.max(every ? MIN_INTERVAL_MS : 0, Number(ms) || 0));
            const id = ++this.timerSeq;
            const fire = (): void => {
                if (!every) {
                    this.timers.delete(id);
                }
                this.run(idx, [], every ? 'interval' : 'timeout').catch(() => {}); // run() reports its own errors
            };
            const t = this.api.timers;
            const handle = every ? t.setInterval(fire, delay) : t.setTimeout(fire, delay);
            this.timers.set(id, { handle, every });
            return id;
        });
        g.set('__host_clear', (id: number) => this.clearTimer(id));
        g.set('__host_on_stop', (idx: number) => {
            this.stopHandlers.push(idx);
        });
        g.set('__host_schedule', (expr: unknown, idx: number) => {
            if (this.crons.size >= MAX_SCHEDULES) {
                throw new Error(
                    `schedule: too many schedules (${MAX_SCHEDULES}); clear_schedule the ones no longer needed`,
                );
            }
            // throws on a bad expression, which the script sees as an error at that line
            const job: Job =
                typeof expr === 'object' && expr
                    ? this.astroJob(expr as Record<string, unknown>, idx)
                    : // returning the run's promise is what lets `protect` skip a run while the last one is busy
                      new Cron(String(expr), { protect: true }, () => this.run(idx, []));
            const id = ++this.cronSeq;
            this.crons.set(id, job);
            return id;
        });
        g.set('__host_unschedule', (id: number) => {
            this.crons.get(id)?.stop();
            this.crons.delete(id);
        });
        g.set('__host_json_decode', (text: unknown) => {
            if (typeof text !== 'string') {
                throw new Error(`json.decode: expected text, got ${text == null ? 'nil' : typeof text}`);
            }
            try {
                return dropNulls(JSON.parse(text));
            } catch (e) {
                throw new Error(`json.decode: ${message(e)}`);
            }
        });
        // an empty Lua table has no way to say whether it is a list or an object: it becomes {}
        g.set('__host_json_encode', (value: unknown) => JSON.stringify(value ?? null));
        this.engine.doStringSync(SANDBOX);
        this.engine.doStringSync(API);
        g.setMemoryMax(memoryBytes);

        try {
            await this.exec(th => th.loadString(this.source, `=${this.id}`), [], 0);
        } catch (e) {
            this.kill(`could not be started: ${message(e)}`);
            return false;
        }
        this.running = true;
        this.api.problem(this.id, null);
        this.api.log(
            'info',
            `[${this.id}] started (${this.triggers.length} trigger(s), ${this.crons.size} schedule(s))`,
        );
        return true;
    }

    /**
     * Run Lua as a coroutine until it finishes. Each resume gets the CPU budget; while the coroutine
     * waits for a promise no budget runs. wallMs caps the whole run, so endless awaiting ends too.
     *
     * @param load puts the function to run on the new thread
     * @param args arguments to push
     * @param argCount how many values the first resume passes
     */
    private async exec(load: (th: Thread) => void, args: unknown[], argCount: number): Promise<void> {
        const engine = this.engine!;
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
                this.cpuDeadline = Date.now() + this.limits.cpuMs;
                g.lua.lua_sethook(th.address, this.hookPtr, LuaEventMasks.Count, HOOK_EVERY);
                let res;
                try {
                    res = th.resume(n);
                } finally {
                    this.cpuDeadline = Infinity;
                    if (!g.isClosed()) {
                        g.lua.lua_sethook(th.address, null, 0, 0);
                    }
                }
                n = 0;
                if (res.result !== LuaReturn.Yield) {
                    th.assertOk(res.result);
                    return;
                }
                const yielded: unknown[] = [];
                for (let i = res.resultCount; i > 0; i--) {
                    yielded.push(th.getValue(-i));
                }
                th.pop(res.resultCount);
                const token = yielded.length === 2 && yielded[0] === this.nonce ? Number(yielded[1]) : 0;
                const wait = token ? this.waits.get(token) : undefined;
                if (token) {
                    this.waits.delete(token);
                }
                let answer: { ok: boolean; value: unknown } | undefined;
                if (wait) {
                    answer = await this.untilDeadline(wait, deadline);
                } else {
                    await new Promise(r => setImmediate(r));
                }
                if (this.engine !== engine) {
                    return; // stopped or replaced while waiting: abandon quietly
                }
                if (Date.now() > deadline) {
                    throw new Error(`timeout exceeded: still running after ${this.limits.wallMs} ms`);
                }
                if (answer) {
                    th.pushValue(answer.ok);
                    th.pushValue(answer.value);
                    n = 2;
                }
            }
        } finally {
            if (this.engine === engine && !g.isClosed()) {
                g.lua.luaL_unref(g.address, LUA_REGISTRYINDEX, ref);
            }
        }
    }

    /**
     * Keep a database read for the runner and give the script its token. The read is marked handled at once,
     * so a script that never waits for it cannot cause an unhandled rejection.
     *
     * @param p the read
     */
    private waitFor(p: Promise<unknown>): number {
        if (this.waits.size >= MAX_WAITS) {
            throw new Error(`too many database reads waiting (${MAX_WAITS})`);
        }
        p.catch(() => undefined);
        const token = ++this.waitSeq;
        this.waits.set(token, p);
        return token;
    }

    /**
     * Wait for a database read, but not past the run's wall deadline
     *
     * @param p the read
     * @param deadline when the run's wall limit ends
     */
    private async untilDeadline(p: Promise<unknown>, deadline: number): Promise<{ ok: boolean; value: unknown }> {
        const t = this.api.timers;
        let handle: TimerHandle = null;
        const late = new Promise<'late'>(resolve => {
            handle = t.setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now()));
        });
        try {
            const r = await Promise.race([p.then(value => ({ ok: true, value })), late]);
            if (r === 'late') {
                throw new Error(`timeout exceeded: still running after ${this.limits.wallMs} ms`);
            }
            return r;
        } catch (e) {
            if (isLimitError(e)) {
                throw e;
            }
            return { ok: false, value: message(e) };
        } finally {
            t.clearTimeout(handle);
        }
    }

    /**
     * Run handler `idx` with `args`; a limit overrun stops the script, other errors are only logged
     *
     * @param idx handler index
     * @param args arguments
     * @param what what ran, for messages
     */
    async run(idx: number, args: unknown[], what = 'handler'): Promise<void> {
        if (!this.running) {
            return;
        }
        const started = Date.now();
        try {
            await this.exec(
                th => th.loadString('return __iob_dispatch(...)', '=dispatch'),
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
                `[${this.id}] ${what} ${fatal ? 'exceeded its limits' : 'raised'} after ${Date.now() - started} ms: ${message(e)}`,
            );
            if (fatal) {
                this.kill(`stopped: limit exceeded (${message(e)})`);
            }
        }
    }

    /** Patterns this script wants, for the host to subscribe to */
    patterns(): string[] {
        return this.triggers.flatMap(t => t.patterns || this.api.info.memberPatterns(t.enumIds || []));
    }

    /**
     * Does a state id belong to this trigger? By its patterns, or for an enum-only trigger by membership
     *
     * @param t the trigger
     * @param id the state id
     */
    private matches(t: RegisteredTrigger, id: string): boolean {
        if (t.res) {
            return t.res.some(re => re.test(id));
        }
        const mine = this.api.info.enumsOf(id);
        return (t.enumIds || []).some(e => mine.includes(e));
    }

    /**
     * Deliver one state change to every matching trigger
     *
     * @param id the state id
     * @param state the new state
     * @param oldState the state before
     */
    async dispatch(id: string, state: StateLike, oldState: StateLike): Promise<void> {
        if (!this.running) {
            return;
        }
        let fire = this.triggers.filter(t => this.matches(t, id) && t.test(state, oldState));
        if (!fire.length) {
            return;
        }
        const info = await this.api.info.describe(id);
        if (!this.running) {
            return; // stopped while the object was read
        }
        fire = fire.filter(
            t => (!t.enumIds || t.enumIds.some(e => info.enum_ids.includes(e))) && (!t.infoTest || t.infoTest(info)),
        );
        if (!fire.length) {
            return;
        }
        const event = plain({ id, state, old_state: oldState, ...info });
        await Promise.all(fire.map(t => this.run(t.idx, [event], `handler for ${id}`)));
    }

    /** Orderly stop: run on_stop handlers (with the same budget), then free the state */
    async stop(): Promise<void> {
        if (this.running) {
            for (const idx of this.stopHandlers) {
                await this.run(idx, [], 'on_stop');
            }
        }
        this.kill('stopped');
    }

    /**
     * Stop at once and free the state
     *
     * @param reason 'stopped', or the problem that stopped it
     */
    kill(reason: string): boolean {
        const wasRunning = this.running;
        this.running = false;
        this.crons.forEach(c => c.stop());
        this.crons = new Map();
        [...this.timers.keys()].forEach(id => this.clearTimer(id));
        this.triggers = [];
        this.stopHandlers = [];
        this.waits.clear();
        if (this.engine && !this.engine.global.isClosed()) {
            const lua = this.engine.global.lua;
            this.engine.global.close();
            if (this.hookPtr) {
                lua.module.removeFunction(this.hookPtr);
            }
        }
        this.hookPtr = 0;
        this.engine = null;
        if (reason === 'stopped') {
            this.api.log('info', `[${this.id}] stopped`);
        } else {
            this.api.log('error', `[${this.id}] ${reason}`);
            this.api.problem(this.id, reason);
        }
        return wasRunning;
    }

    /** Bytes the Lua state uses */
    memoryUsed(): number {
        return this.engine ? this.engine.global.getMemoryUsed() : 0;
    }
}

/** Runs every script of one instance */
export class LuaHost {
    private readonly api: HostApi;
    private readonly factory = new LuaFactory();
    private readonly scripts = new Map<string, LuaScript>();
    /** The last load/unload queued per script id: they run one after another, never overlapping */
    private readonly queue = new Map<string, Promise<unknown>>();

    /**
     * @param api host callbacks; missing ones get harmless defaults
     * @param limits resource limits per script
     */
    constructor(
        api: Partial<HostApi> & Pick<HostApi, 'setState' | 'log' | 'timers'>,
        private readonly limits: Partial<Limits> = {},
    ) {
        this.api = {
            problem: () => {},
            getState: () => Promise.resolve(null),
            sendTo: () => {},
            sendToWait: () => Promise.reject(new Error('send_to_wait: not available here')),
            info: new ObjectInfo({ getObject: () => Promise.resolve(null), getEnums: () => Promise.resolve({}) }),
            namespace: 'luascript.0',
            getObject: () => Promise.resolve(null),
            createState: () => Promise.resolve(false),
            secrets: () => null,
            ...api,
        };
    }

    /**
     * Start or replace a script; resolves to whether it is running
     *
     * @param id script id
     * @param source Lua source
     */
    load(id: string, source: string): Promise<boolean> {
        return this.serial(id, async () => {
            await this.stopOne(id);
            const script = new LuaScript(this.factory, id, source, this.api, this.limits);
            this.scripts.set(id, script);
            return script.start();
        });
    }

    /**
     * Queue a load or unload behind the ones already queued for the same script. Without this, a reload
     * arriving while an on_stop handler waits for the database would start a second copy.
     *
     * @param id script id
     * @param job what to do
     */
    private serial<T>(id: string, job: () => Promise<T>): Promise<T> {
        const next = (this.queue.get(id) ?? Promise.resolve()).then(job);
        const tail = next.catch(() => undefined);
        this.queue.set(id, tail);
        void tail.then(() => {
            if (this.queue.get(id) === tail) {
                this.queue.delete(id);
            }
        });
        return next;
    }

    /**
     * Stop a script now; only from inside serial()
     *
     * @param id script id
     */
    private async stopOne(id: string): Promise<void> {
        const old = this.scripts.get(id);
        if (old) {
            this.scripts.delete(id);
            await old.stop();
        }
    }

    /**
     * Stop a script, running its on_stop handlers
     *
     * @param id script id
     */
    unload(id: string): Promise<void> {
        return this.serial(id, () => this.stopOne(id));
    }

    /** Every pattern any running script listens to */
    patterns(): string[] {
        return [...new Set([...this.scripts.values()].flatMap(s => (s.running ? s.patterns() : [])))];
    }

    /**
     * Deliver a state change to every script
     *
     * @param id state id
     * @param state new state
     * @param oldState state before
     */
    async dispatch(id: string, state: StateLike, oldState: StateLike): Promise<void> {
        await Promise.all([...this.scripts.values()].map(s => s.dispatch(id, state, oldState)));
    }

    /** Ids of the running scripts */
    running(): string[] {
        return [...this.scripts.values()].filter(s => s.running).map(s => s.id);
    }

    /**
     * Bytes used by a script's Lua state (for tests and diagnostics)
     *
     * @param id script id
     */
    memoryUsed(id: string): number {
        return this.scripts.get(id)?.memoryUsed() ?? 0;
    }

    /**
     * Compile without running, for the editor. Only syntax errors are found; Lua has no static
     * checker beyond its parser.
     *
     * @param source Lua source
     */
    async check(source: string): Promise<{ message: string; line: number }[]> {
        const engine = await this.factory.createEngine({ enableProxy: false, injectObjects: false });
        try {
            engine.global.set('__src', String(source));
            // load() reports a syntax error as text, or nothing when the source compiles
            const err: unknown = engine.doStringSync('local _, err = load(__src, "=script", "t"); return err');
            if (typeof err !== 'string' || !err) {
                return [];
            }
            const m = /^script:(\d+): (.*)$/s.exec(err);
            return [{ message: m ? m[2] : err, line: m ? Number(m[1]) : 1 }];
        } finally {
            engine.global.close();
        }
    }

    /** Stop every script */
    async stopAll(): Promise<void> {
        await Promise.all([...this.queue.values()]);
        for (const id of [...this.scripts.keys()]) {
            await this.unload(id);
        }
    }
}
