/*
 * Lua script engine: runs script.lua.* objects (engineType "Lua/lua") in sandboxed Lua states.
 * Limits come from the instance settings (clamped here, not only in the UI).
 */
import * as utils from '@iobroker/adapter-core';
import { httpRequest, parseAllowList } from './lib/http';
import { LuaHost } from './lib/luaHost';
import { ObjectInfo, type InfoObject } from './lib/objectInfo';

const PREFIX = 'script.lua.';
const CREDENTIALS = 'system.credentials.';

/**
 * A number from the settings, kept within [min, max]; the default when it isn't a number
 *
 * @param value the setting
 * @param min lowest allowed
 * @param max highest allowed
 * @param def used when the setting is not a number
 */
function clamp(value: unknown, min: number, max: number, def: number): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function message(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

class Luascript extends utils.Adapter {
    private luaHost: LuaHost | null = null;
    private info: ObjectInfo | null = null;
    private readonly subscribed = new Set<string>();
    private readonly lastStates = new Map<string, ioBroker.State | null | undefined>();
    /** Credential name -> decrypted fields, or null when scripts may not read them */
    private secrets: Map<string, Record<string, unknown>> | null = null;
    /** Set by onUnload; onReady checks it after each wait so a stop during start-up leaves nothing running */
    private stopping = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'luascript' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        const limits = {
            cpuMs: clamp(this.config.cpuMs, 10, 10_000, 200),
            memoryBytes: clamp(this.config.memoryMB, 1, 256, 8) * 1024 * 1024,
        };
        this.log.info(
            `limits per script: ${limits.cpuMs} ms CPU per run, ${limits.memoryBytes / 1024 / 1024} MB memory`,
        );
        const sys = (await this.getForeignObjectAsync('system.config'))?.common;
        // the setting may be text; an empty one means "not set", not 0
        const coord = (v: unknown): number => (v === '' || v == null ? NaN : Number(v));
        const location = { latitude: coord(sys?.latitude), longitude: coord(sys?.longitude) };
        if (location.latitude === 0 && location.longitude === 0) {
            // a fresh install has 0/0, which is a placeholder, not a place
            location.latitude = location.longitude = NaN;
        }
        const info = new ObjectInfo(
            {
                getObject: id => this.getForeignObjectAsync(id),
                getEnums: () =>
                    this.getForeignObjectsAsync('enum.*', 'enum') as unknown as Promise<Record<string, InfoObject>>,
            },
            sys?.language || 'en',
        );
        this.info = info;
        await info.load();
        await this.subscribeForeignObjectsAsync('enum.*');
        if (this.stopping) {
            return;
        }
        if (this.config.enableSecrets === true) {
            await this.loadSecrets();
            await this.subscribeForeignObjectsAsync(`${CREDENTIALS}*`);
        }
        const allowList = parseAllowList(this.config.httpAllow);
        if (this.config.enableHttp === true) {
            this.log.info(
                allowList.length
                    ? `scripts may make HTTP requests to: ${allowList.map(e => (e.subdomains ? '*.' : '') + e.host + (e.port ? `:${e.port}` : '')).join(', ')}`
                    : 'HTTP is switched on, but the allow list is empty: scripts cannot reach any host',
            );
        }
        this.luaHost = new LuaHost(
            {
                setState: (id, val, ack) => {
                    this.setForeignStateAsync(id, val as ioBroker.StateValue, ack).catch(e =>
                        this.log.warn(`set_state ${id}: ${message(e)}`),
                    );
                },
                getState: id => this.getForeignStateAsync(id),
                info,
                namespace: this.namespace,
                getObject: id => this.getForeignObjectAsync(id),
                createState: async (id, common, initial) => {
                    if (await this.getForeignObjectAsync(id)) {
                        return false; // never change what exists
                    }
                    // the id is below this instance or 0_userdata.0 (checked by the engine): two root segments
                    await this.ensureFolders(id, 2);
                    await this.setForeignObjectNotExistsAsync(id, {
                        type: 'state',
                        common: common as unknown as ioBroker.StateCommon,
                        native: {},
                    });
                    if (initial !== undefined) {
                        await this.setForeignStateAsync(id, initial as ioBroker.StateValue, true);
                    }
                    return true;
                },
                secrets: () => this.secrets,
                location: () => location,
                log: (level, msg) => this.log[level](msg),
                sendTo: (instance, command, msg) => this.sendTo(instance, command, msg as ioBroker.MessagePayload),
                sendToWait: (instance, command, msg, timeoutMs) =>
                    new Promise((resolve, reject) => {
                        const timer = this.setTimeout(
                            () => reject(new Error(`send_to_wait: no reply from ${instance} within ${timeoutMs} ms`)),
                            timeoutMs,
                        );
                        this.sendTo(
                            instance,
                            command,
                            msg as ioBroker.MessagePayload,
                            reply => {
                                this.clearTimeout(timer);
                                resolve(reply);
                            },
                            { timeout: timeoutMs },
                        );
                    }),
                http: this.config.enableHttp === true ? req => httpRequest(req, allowList) : undefined,
                timers: {
                    setTimeout: (fn, ms) => this.setTimeout(fn, ms),
                    clearTimeout: h => this.clearTimeout(h as ioBroker.Timeout),
                    setInterval: (fn, ms) => this.setInterval(fn, ms),
                    clearInterval: h => this.clearInterval(h as ioBroker.Interval),
                },
                problem: (id, reason) => {
                    this.setProblem(id, reason).catch(e => this.log.warn(`scriptProblem ${id}: ${message(e)}`));
                },
            },
            limits,
        );
        if (this.stopping) {
            this.luaHost = null;
            return;
        }
        await this.subscribeForeignObjectsAsync(`${PREFIX}*`);
        const view = await this.getObjectViewAsync('system', 'script', { startkey: PREFIX, endkey: `${PREFIX}香` });
        for (const row of view.rows) {
            await this.apply(row.id, row.value);
        }
        if (!this.luaHost) {
            return; // stopped while the scripts were starting; onUnload stops them
        }
        await this.syncSubscriptions();
        this.log.info(`${this.luaHost.running().length} Lua script(s) running`);
    }

    /**
     * Create a folder for every missing parent of `id` below its first `root` segments, so no state hangs
     * below nothing. Refuses when a parent is a state: a state cannot hold another one.
     *
     * @param id full object id
     * @param root how many leading segments are the root (e.g. 2 for luascript.0 or 0_userdata.0)
     */
    private async ensureFolders(id: string, root: number): Promise<void> {
        const parts = id.split('.');
        for (let i = root + 1; i < parts.length; i++) {
            const parent = parts.slice(0, i).join('.');
            const obj = await this.getForeignObjectAsync(parent);
            if (obj?.type === 'state') {
                throw new Error(`"${parent}" is a state, so it cannot hold "${id}"`);
            }
            if (!obj) {
                await this.setForeignObjectNotExistsAsync(parent, {
                    type: 'folder',
                    common: { name: parts[i - 1] },
                    native: {},
                });
            }
        }
    }

    /** The central credential store, decrypted, as the scripts' SECRETS (only when switched on) */
    private async loadSecrets(): Promise<void> {
        this.secrets = new Map();
        try {
            for (const entry of await utils.Credentials.listCredentials(this)) {
                await this.updateSecret(entry.id);
            }
            this.log.info(`${this.secrets.size} credential(s) readable by scripts as SECRETS`);
        } catch (e) {
            this.log.warn(`cannot read the credentials: ${message(e)}`);
        }
    }

    private async updateSecret(id: string): Promise<void> {
        if (!this.secrets) {
            return;
        }
        const name = id.substring(CREDENTIALS.length);
        try {
            const cred = await utils.Credentials.getCredentials(this, id);
            this.secrets.set(name, Object.freeze({ ...cred.values }));
        } catch {
            this.secrets.delete(name); // deleted, or unreadable
        }
    }

    /**
     * Is this script object ours to run?
     *
     * @param obj a script object, or null when deleted
     */
    private isMine(obj: ioBroker.Object | null | undefined): obj is ioBroker.ScriptObject {
        return (
            obj?.type === 'script' &&
            // String(): @iobroker/types 8.0.0 still lists only the javascript adapter's engine types;
            // js-controller#3733 opens the list in the next types release
            String(obj.common?.engineType) === 'Lua/lua' &&
            obj.common?.engine === `system.adapter.${this.namespace}`
        );
    }

    private async apply(id: string, obj: ioBroker.Object | null | undefined): Promise<void> {
        if (!this.luaHost) {
            return;
        }
        if (this.isMine(obj) && obj.common.enabled === true) {
            await this.luaHost.load(id, obj.common.source || '');
        } else {
            await this.luaHost.unload(id);
            if (!this.isMine(obj)) {
                // deleted, or handed to another engine: its problem state goes too, unless someone set up
                // history or similar on it (a rename in the tab is a delete plus a new object)
                await this.deleteProblem(id);
            } else {
                await this.setProblem(id, null).catch(e => this.log.warn(`scriptProblem ${id}: ${message(e)}`));
            }
        }
    }

    /**
     * `scriptProblem.<id below script.lua.>`, as the javascript adapter names it
     *
     * @param scriptId the script
     */
    private problemId(scriptId: string): string {
        return `scriptProblem.${scriptId.substring(PREFIX.length)}`;
    }

    private async deleteProblem(scriptId: string): Promise<void> {
        const id = `${this.namespace}.${this.problemId(scriptId)}`;
        const obj = await this.getForeignObjectAsync(id);
        // only the problem state: a folder of that name holds the problem states of the scripts below it
        if (obj?.type !== 'state') {
            return;
        }
        if (obj.common?.custom && Object.keys(obj.common.custom).length) {
            this.log.warn(`kept ${id}: it has custom settings (history, ...); delete it by hand if no longer needed`);
            return;
        }
        await this.delForeignObjectAsync(id).catch(() => {});
    }

    private async setProblem(scriptId: string, reason: string | null): Promise<void> {
        const id = this.problemId(scriptId);
        // the folder scriptProblem comes from instanceObjects; a script in a folder needs folders below it
        await this.ensureFolders(`${this.namespace}.${id}`, 3);
        // extendObject, not setObjectNotExists: an object from an older version gets the current metadata
        await this.extendObject(id, {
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

    private async onObjectChange(id: string, obj: ioBroker.Object | null | undefined): Promise<void> {
        if (!this.luaHost || !this.info) {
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

    /**
     * Commands from the editor tab (same names as the python adapter's tab uses)
     *
     * @param obj the message
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        const reply = (result: ioBroker.MessagePayload): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
        };
        const msg = (obj.message ?? {}) as { id?: unknown; source?: unknown };
        try {
            if (!this.luaHost) {
                throw new Error('not ready');
            }
            switch (obj.command) {
                case 'listScripts':
                    return reply(this.luaHost.running());
                case 'getSecrets':
                    // names and field names for the editor's completions, never a value
                    return reply({
                        enabled: this.secrets !== null,
                        secrets: [...(this.secrets || new Map()).entries()]
                            .map(([name, fields]) => ({ name, fields: Object.keys(fields) }))
                            .sort((a, b) => a.name.localeCompare(b.name)),
                    });
                case 'reloadScript': {
                    const id = typeof msg.id === 'string' ? msg.id : '';
                    if (!id.startsWith(PREFIX)) {
                        throw new Error(`not a Lua script: ${id}`);
                    }
                    await this.apply(id, await this.getForeignObjectAsync(id));
                    await this.syncSubscriptions();
                    return reply({ ok: true, running: this.luaHost.running().includes(id) });
                }
                case 'checkScript': {
                    const found = await this.luaHost.check(typeof msg.source === 'string' ? msg.source : '');
                    const problems = found.map(p => ({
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
            reply({ error: message(e) });
        }
    }

    /** Subscribe to exactly the patterns running scripts listen to */
    private async syncSubscriptions(): Promise<void> {
        if (!this.luaHost) {
            return;
        }
        const wanted = new Set(this.luaHost.patterns());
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

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        const host = this.luaHost;
        if (!host) {
            return;
        }
        const old = this.lastStates.get(id);
        this.lastStates.set(id, state);
        const before = host.running().length;
        host.dispatch(
            id,
            state as unknown as Record<string, unknown> | null,
            old as unknown as Record<string, unknown> | null,
        )
            .then(() => {
                // a script stopped for exceeding its limits drops its triggers
                if (this.luaHost && this.luaHost.running().length !== before) {
                    return this.syncSubscriptions();
                }
            })
            .catch(e => this.log.warn(`dispatch ${id}: ${message(e)}`));
    }

    private onUnload(callback: () => void): void {
        this.stopping = true;
        const host = this.luaHost;
        this.luaHost = null;
        this.secrets = null;
        Promise.resolve(host?.stopAll())
            .catch(() => {})
            .finally(() => callback());
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Luascript(options);
} else {
    // otherwise start the instance directly
    (() => new Luascript())();
}
