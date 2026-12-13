'use strict';
/**
 * Spike adapter: runs script.lua.* objects (engineType "Lua/lua") in sandboxed Lua states.
 * No editor, no config: limits are fixed in LIMITS below.
 */
const utils = require('@iobroker/adapter-core');
const { LuaHost } = require('./lib/luaHost');

const LIMITS = { cpuMs: 200, memoryBytes: 8 * 1024 * 1024 };
const PREFIX = 'script.lua.';

class LuaScript extends utils.Adapter {
    constructor(options = {}) {
        super({ ...options, name: 'luascript' });
        this.host = null;
        this.subscribed = new Set();
        this.lastStates = new Map();
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        this.host = new LuaHost(
            {
                setState: (id, val, ack) => {
                    this.setForeignStateAsync(id, val, ack).catch((e) => this.log.warn(`set_state ${id}: ${e.message}`));
                },
                log: (level, msg) => this.log[level](msg),
            },
            LIMITS,
        );
        await this.subscribeForeignObjectsAsync(`${PREFIX}*`);
        const view = await this.getObjectViewAsync('system', 'script', { startkey: PREFIX, endkey: `${PREFIX}香` });
        for (const row of view.rows) {
            await this.apply(row.id, row.value);
        }
        await this.syncSubscriptions();
        this.log.info(`${this.host.running().length} Lua script(s) running`);
    }

    /** Is this script object ours to run? */
    isMine(obj) {
        return (
            obj?.type === 'script' &&
            obj.common?.engineType === 'Lua/lua' &&
            obj.common?.engine === `system.adapter.${this.namespace}` &&
            obj.common?.enabled === true
        );
    }

    async apply(id, obj) {
        if (this.isMine(obj)) {
            await this.host.load(id, obj.common.source || '');
        } else {
            this.host.unload(id);
        }
    }

    async onObjectChange(id, obj) {
        if (!this.host || !id.startsWith(PREFIX)) {
            return;
        }
        await this.apply(id, obj);
        await this.syncSubscriptions();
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
        const before = new Set(this.host.running());
        this.host.dispatch(id, state, old);
        // a script killed for exceeding its limits drops its triggers
        if (this.host.running().length !== before.size) {
            this.syncSubscriptions().catch((e) => this.log.warn(`resubscribe: ${e.message}`));
        }
    }

    onUnload(callback) {
        try {
            this.host?.stopAll();
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = (options) => new LuaScript(options);
} else {
    (() => new LuaScript())();
}
