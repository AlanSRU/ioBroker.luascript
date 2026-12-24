/**
 * What a script's event says about the state beyond its value: name, channel, device, enums.
 * Names follow the python engine (channel_id, enum_names, ...).
 *
 * Enums are few and change rarely: all are loaded at start and kept current from object changes.
 * State, channel and device objects are many: each is read when first needed and kept for TTL_MS,
 * so a rename shows up within that time without following every object in the system.
 */
const TTL_MS = 5 * 60_000;

/** The subset of an ioBroker object this module reads */
export interface InfoObject {
    /** Object type: state, channel, device, enum, ... */
    type?: string;
    /** The object's common part */
    common?: { name?: ioBroker.StringOrTranslated; members?: string[]; [key: string]: unknown };
}

/** How ObjectInfo reads the database */
export interface ObjectInfoApi {
    /** Read one object */
    getObject: (id: string) => Promise<InfoObject | null | undefined>;
    /** Read every enum */
    getEnums: () => Promise<Record<string, InfoObject> | null | undefined>;
    /** Current time in ms (replaceable for tests) */
    now?: () => number;
}

/** Extra event fields for a state */
export interface StateInfo {
    /** The state's name, translated */
    name: string;
    /** The state's common part */
    common?: InfoObject['common'];
    /** Nearest channel above the state */
    channel_id?: string;
    /** That channel's name */
    channel_name?: string;
    /** Nearest device above the state */
    device_id?: string;
    /** That device's name */
    device_name?: string;
    /** Enums the state belongs to, directly or through a parent */
    enum_ids: string[];
    /** Those enums' names */
    enum_names: string[];
}

/**
 * A name as text: a translated name in `lang`, else English, else the first one there is
 *
 * @param name a plain or translated name
 * @param lang the language to prefer
 */
export function text(name: ioBroker.StringOrTranslated | undefined | null, lang: string): string | undefined {
    if (name == null) {
        return undefined;
    }
    if (typeof name !== 'object') {
        return String(name);
    }
    const t = name as Record<string, string | undefined>;
    return t[lang] ?? t.en ?? Object.values(t)[0];
}

/** Names, parents and enums of states, for the events scripts receive */
export class ObjectInfo {
    private readonly api: Required<ObjectInfoApi>;
    private readonly enums = new Map<string, { name: string; members: string[] }>();
    private readonly cache = new Map<string, { obj: InfoObject | null; at: number }>();

    /**
     * @param api how to read objects and enums
     * @param lang system language for translated names
     */
    constructor(
        api: ObjectInfoApi,
        private readonly lang = 'en',
    ) {
        this.api = { now: () => Date.now(), ...api };
    }

    /** Read every enum */
    async load(): Promise<void> {
        const all = (await this.api.getEnums()) || {};
        this.enums.clear();
        for (const [id, obj] of Object.entries(all)) {
            this.enumChanged(id, obj);
        }
    }

    /**
     * Keep the enum list current
     *
     * @param id the enum id
     * @param obj the enum object, or null when deleted
     */
    enumChanged(id: string, obj: InfoObject | null | undefined): void {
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
     *
     * @param ids enum ids
     * @param names enum names
     */
    resolveEnums(ids: string[] | undefined, names: string[] | undefined): string[] | null {
        const found = new Set<string>();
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
            hits.forEach(id => found.add(id));
        }
        return [...found];
    }

    /**
     * Subscription patterns for the members of these enums: a member may be a state or a parent
     *
     * @param enumIds the enums
     */
    memberPatterns(enumIds: string[]): string[] {
        const out = new Set<string>();
        for (const id of enumIds) {
            for (const m of this.enums.get(id)?.members || []) {
                out.add(m);
                out.add(`${m}.*`);
            }
        }
        return [...out];
    }

    /**
     * Ids of the enums `id` belongs to, directly or through a parent (a channel in a room)
     *
     * @param id a state id
     */
    enumsOf(id: string): string[] {
        const out: string[] = [];
        for (const [enumId, e] of this.enums) {
            if (e.members.some(m => id === m || id.startsWith(`${m}.`))) {
                out.push(enumId);
            }
        }
        return out;
    }

    private async object(id: string): Promise<InfoObject | null> {
        const hit = this.cache.get(id);
        if (hit && this.api.now() - hit.at < TTL_MS) {
            return hit.obj;
        }
        let obj: InfoObject | null = null;
        try {
            obj = (await this.api.getObject(id)) ?? null;
        } catch {
            // unreadable: describe what we can
        }
        this.cache.set(id, { obj, at: this.api.now() });
        return obj;
    }

    /**
     * The extra event fields for state `id`
     *
     * @param id a state id
     */
    async describe(id: string): Promise<StateInfo> {
        const obj = await this.object(id);
        const info: StateInfo = {
            name: text(obj?.common?.name, this.lang) ?? id,
            common: obj?.common,
            enum_ids: [],
            enum_names: [],
        };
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
        info.enum_names = info.enum_ids.map(e => this.enums.get(e)!.name);
        return info;
    }
}
