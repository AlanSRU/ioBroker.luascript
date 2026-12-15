'use strict';
/**
 * Spike adapter: runs script.lua.* objects (engineType "Lua/lua") in sandboxed Lua states.
 * Limits come from the instance settings (clamped here, not only in the UI).
 */
const utils = require('@iobroker/adapter-core');
const { LuaHost } = require('./lib/luaHost');
const { ObjectInfo } = require('./lib/objectInfo');

const PREFIX = 'script.lua.';
const CREDENTIALS = 'system.credentials.';

/** A number from the settings, kept within [min, max]; the default when it isn't a number */
function clamp(value, min, max, def) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

class LuaScript extends utils.Adapter {
    constructor(options = {}) {
        super({ ...options, name: 'luascript' });
        this.host = null;
        this.subscribed = new Set();
        this.lastStates = new Map();
        this.secrets = null; // name -> decrypted fields, or null when scripts may not read them
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        const limits = {
            cpuMs: clamp(this.config.cpuMs, 10, 10_000, 200),
            memoryBytes: clamp(this.config.memoryMB, 1, 256, 8) * 1024 * 1024,
        };
        this.log.info(`limits per script: ${limits.cpuMs} ms CPU per run, ${limits.memoryBytes / 1024 / 1024} MB memory`);
        const sys = (await this.getForeignObjectAsync('system.config'))?.common || {};
        // the setting may be text; an empty one means "not set", not 0
        const coord = (v) => (v === '' || v == null ? NaN : Number(v));
        const location = { latitude: coord(sys.latitude), longitude: coord(sys.longitude) };
        if (location.latitude === 0 && location.longitude === 0) {
            // a fresh install has 0/0, which is a placeholder, not a place
            location.latitude = location.longitude = NaN;
        }
        this.info = new ObjectInfo(
            {
                getObject: (id) => this.getForeignObjectAsync(id),
                getEnums: () => this.getForeignObjectsAsync('enum.*', 'enum'),
            },
            sys.language || 'en',
        );
        await this.info.load();
        await this.subscribeForeignObjectsAsync('enum.*');
        if (this.config.enableSecrets === true) {
            await this.loadSecrets();
            await this.subscribeForeignObjectsAsync(`${CREDENTIALS}*`);
        }
        this.host = new LuaHost(
            {
                setState: (id, val, ack) => {
                    this.setForeignStateAsync(id, val, ack).catch((e) => this.log.warn(`set_state ${id}: ${e.message}`));
                },
                getState: (id) => this.getForeignStateAsync(id),
                info: this.info,
                namespace: this.namespace,
                getObject: (id) => this.getForeignObjectAsync(id),
                createState: async (id, common, initial) => {
                    if (await this.getForeignObjectAsync(id)) {
                        return false; // never change what exists
                    }
                    await this.setForeignObjectNotExistsAsync(id, { type: 'state', common, native: {} });
                    if (initial !== undefined) {
                        await this.setForeignStateAsync(id, initial, true);
                    }
                    return true;
                },
                secrets: () => this.secrets,
                location: () => location,
                log: (level, msg) => this.log[level](msg),
                sendTo: (instance, command, message) => this.sendTo(instance, command, message),
                timers: {
                    setTimeout: (fn, ms) => this.setTimeout(fn, ms),
                    clearTimeout: (h) => this.clearTimeout(h),
                    setInterval: (fn, ms) => this.setInterval(fn, ms),
                    clearInterval: (h) => this.clearInterval(h),
                },
                problem: (id, reason) => {
                    this.setProblem(id, reason).catch((e) => this.log.warn(`scriptProblem ${id}: ${e.message}`));
                },
            },
            limits,
        );
        await this.subscribeForeignObjectsAsync(`${PREFIX}*`);
        const view = await this.getObjectViewAsync('system', 'script', { startkey: PREFIX, endkey: `${PREFIX}香` });
        for (const row of view.rows) {
            await this.apply(row.id, row.value);
        }
        await this.syncSubscriptions();
        this.log.info(`${this.host.running().length} Lua script(s) running`);
    }

    /** The central credential store, decrypted, as the scripts' SECRETS (only when switched on) */
    async loadSecrets() {
        this.secrets = new Map();
        try {
            for (const entry of await utils.Credentials.listCredentials(this)) {
                await this.updateSecret(entry.id);
            }
            this.log.info(`${this.secrets.size} credential(s) readable by scripts as SECRETS`);
        } catch (e) {
            this.log.warn(`cannot read the credentials: ${e.message}`);
        }
    }

    async updateSecret(id) {
        const name = id.substring(CREDENTIALS.length);
        try {
            this.secrets.set(name, Object.freeze({ ...(await utils.Credentials.getCredentials(this, id)).values }));
        } catch {
            this.secrets.delete(name); // deleted, or unreadable
        }
    }

    /** Is this script object ours to run? */
    isMine(obj) {
        return (
            obj?.type === 'script' &&
            obj.common?.engineType === 'Lua/lua' &&
            obj.common?.engine === `system.adapter.${this.namespace}`
        );
    }

    async apply(id, obj) {
        if (this.isMine(obj) && obj.common.enabled === true) {
            await this.host.load(id, obj.common.source || '');
        } else {
            await this.host.unload(id);
            if (!this.isMine(obj)) {
                // deleted, or handed to another engine: its problem state goes too
                await this.delObjectAsync(this.problemId(id)).catch(() => {});
            } else {
                await this.setProblem(id, null);
            }
        }
    }

    /** `scriptProblem.<id below script.lua.>`, as the javascript adapter names it */
    problemId(scriptId) {
        return `scriptProblem.${scriptId.substring(PREFIX.length)}`;
    }

    async setProblem(scriptId, reason) {
        const id = this.problemId(scriptId);
        await this.setObjectNotExistsAsync(id, {
            type: 'state',
            common: {
                name: `${scriptId.substring(PREFIX.length)}: stopped by a problem`,
                desc: 'true when the script could not start or was stopped for exceeding a limit',
                type: 'boolean',
                role: 'indicator.error',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setState(id, !!reason, true);
    }

    async onObjectChange(id, obj) {
        if (!this.host) {
            return;
        }
        if (id.startsWith(CREDENTIALS) && this.secrets) {
            await this.updateSecret(id);
            return;
        }
        if (id.startsWith('enum.')) {
            // enum-only triggers subscribe to the members, which may have changed
            this.info.enumChanged(id, obj);
            await this.syncSubscriptions();
            return;
        }
        if (!id.startsWith(PREFIX)) {
            return;
        }
        await this.apply(id, obj);
        await this.syncSubscriptions();
    }

    /** Commands from the editor tab (same names as the python adapter's tab uses) */
    async onMessage(obj) {
        if (!obj?.command) {
            return;
        }
        const reply = (result) => obj.callback && this.sendTo(obj.from, obj.command, result, obj.callback);
        try {
            if (!this.host) {
                throw new Error('not ready');
            }
            switch (obj.command) {
                case 'listScripts':
                    return reply(this.host.running());
                case 'reloadScript': {
                    const id = String(obj.message?.id || '');
                    if (!id.startsWith(PREFIX)) {
                        throw new Error(`not a Lua script: ${id}`);
                    }
                    await this.apply(id, await this.getForeignObjectAsync(id));
                    await this.syncSubscriptions();
                    return reply({ ok: true, running: this.host.running().includes(id) });
                }
                case 'checkScript': {
                    const found = await this.host.check(obj.message?.source ?? '');
                    const problems = found.map((p) => ({
                        message: p.message,
                        line: p.line,
                        column: 1,
                        endLine: p.line,
                        endColumn: 1000,
                        severity: 'error',
                    }));
                    return reply({ problems });
                }
                default:
                    return reply({ error: `unknown command: ${obj.command}` });
            }
        } catch (e) {
            reply({ error: e.message });
        }
    }

    /** Subscribe to exactly the patterns running scripts listen to */
    async syncSubscriptions() {
        const wanted = new Set(this.host.patterns());
        for (const p of this.subscribed) {
            if (!wanted.has(p)) {
                await this.unsubscribeForeignStatesAsync(p);
                this.subscribed.delete(p);
            }
        }
        for (const p of wanted) {
            if (!this.subscribed.has(p)) {
                await this.subscribeForeignStatesAsync(p);
                this.subscribed.add(p);
            }
        }
    }

    onStateChange(id, state) {
        if (!this.host) {
            return;
        }
        const old = this.lastStates.get(id);
        this.lastStates.set(id, state);
        const before = this.host.running().length;
        this.host
            .dispatch(id, state, old)
            .then(() => {
                // a script stopped for exceeding its limits drops its triggers
                if (this.host && this.host.running().length !== before) {
                    return this.syncSubscriptions();
                }
            })
            .catch((e) => this.log.warn(`dispatch ${id}: ${e.message}`));
    }

    onUnload(callback) {
        const host = this.host;
        this.host = null;
        this.secrets = null;
        Promise.resolve(host?.stopAll())
            .catch(() => {})
            .finally(() => callback());
    }
}

if (require.main !== module) {
    module.exports = (options) => new LuaScript(options);
} else {
    (() => new LuaScript())();
}
