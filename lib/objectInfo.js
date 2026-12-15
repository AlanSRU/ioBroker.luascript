'use strict';
/**
 * What a script's event says about the state beyond its value: name, channel, device, enums.
 * Names follow the python engine (channel_id, enum_names, ...).
 *
 * Enums are few and change rarely: all are loaded at start and kept current from object changes.
 * State, channel and device objects are many: each is read when first needed and kept for TTL_MS,
 * so a rename shows up within that time without following every object in the system.
 */
const TTL_MS = 5 * 60_000;

/** A name as text: a translated name in `lang`, else English, else the first one there is */
function text(name, lang) {
    if (name == null) {
        return undefined;
    }
    if (typeof name !== 'object') {
        return String(name);
    }
    return name[lang] ?? name.en ?? Object.values(name)[0];
}

class ObjectInfo {
    /**
     * @param {object} api getObject(id) -> Promise<object|null>, getEnums() -> Promise<{[id]: object}>,
     *   now() -> ms (for tests)
     * @param {string} [lang] system language for translated names
     */
    constructor(api, lang = 'en') {
        this.api = { now: () => Date.now(), ...api };
        this.lang = lang;
        this.enums = new Map(); // enum id -> { name, members: string[] }
        this.cache = new Map(); // object id -> { obj, at }
    }

    async load() {
        const all = (await this.api.getEnums()) || {};
        this.enums.clear();
        for (const [id, obj] of Object.entries(all)) {
            this.enumChanged(id, obj);
        }
    }

    /** Keep the enum list current; returns whether anything a trigger depends on changed */
    enumChanged(id, obj) {
        // only leaf enums (enum.rooms.kitchen) have members; the category itself (enum.rooms) does not
        if (obj && obj.type === 'enum' && Array.isArray(obj.common?.members)) {
            this.enums.set(id, { name: text(obj.common.name, this.lang) ?? id, members: obj.common.members });
        } else {
            this.enums.delete(id);
        }
    }

    /**
     * Enum ids for an `enum_id` / `enum_name` selector. Each list entry may match several enums
     * (the same room name under two categories). Returns null when an entry matches none.
     */
    resolveEnums(ids, names) {
        const found = new Set();
        for (const want of ids || []) {
            if (!this.enums.has(want)) {
                return null;
            }
            found.add(want);
        }
        for (const want of names || []) {
            const hits = [...this.enums].filter(([, e]) => e.name === want).map(([id]) => id);
            if (!hits.length) {
                return null;
            }
            hits.forEach((id) => found.add(id));
        }
        return [...found];
    }

    /** Subscription patterns for the members of these enums: a member may be a state or a parent */
    memberPatterns(enumIds) {
        const out = new Set();
        for (const id of enumIds) {
            for (const m of this.enums.get(id)?.members || []) {
                out.add(m);
                out.add(`${m}.*`);
            }
        }
        return [...out];
    }

    /** Ids of the enums `id` belongs to, directly or through a parent (a channel in a room) */
    enumsOf(id) {
        const out = [];
        for (const [enumId, e] of this.enums) {
            if (e.members.some((m) => id === m || id.startsWith(`${m}.`))) {
                out.push(enumId);
            }
        }
        return out;
    }

    async object(id) {
        const hit = this.cache.get(id);
        if (hit && this.api.now() - hit.at < TTL_MS) {
            return hit.obj;
        }
        let obj = null;
        try {
            obj = await this.api.getObject(id);
        } catch {
            // unreadable: describe what we can
        }
        this.cache.set(id, { obj, at: this.api.now() });
        return obj;
    }

    /** The extra event fields for state `id` */
    async describe(id) {
        const obj = await this.object(id);
        const info = { name: text(obj?.common?.name, this.lang) ?? id, common: obj?.common };
        // nearest channel and device above the state, as the javascript adapter reports them
        const parts = id.split('.');
        for (let i = parts.length - 1; i >= 2 && !(info.channel_id && info.device_id); i--) {
            const pid = parts.slice(0, i).join('.');
            const p = await this.object(pid);
            if (p?.type === 'channel' && !info.channel_id && !info.device_id) {
                info.channel_id = pid;
                info.channel_name = text(p.common?.name, this.lang) ?? pid;
            } else if (p?.type === 'device' && !info.device_id) {
                info.device_id = pid;
                info.device_name = text(p.common?.name, this.lang) ?? pid;
            }
        }
        info.enum_ids = this.enumsOf(id);
        info.enum_names = info.enum_ids.map((e) => this.enums.get(e).name);
        return info;
    }
}

module.exports = { ObjectInfo, text };
