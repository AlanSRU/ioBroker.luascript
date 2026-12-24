import { I18n } from '@iobroker/gui-components';

import { ENGINE } from './engine';

/** What `common.engineType` must say for a script to belong to this engine. */
export const ENGINE_TYPE = ENGINE.engineType;

/** The engine's scripts live in their own branch; `script.js.*` belongs to the javascript adapter. */
export const PREFIX = ENGINE.prefix;

export const TEMPLATE = ENGINE.template;

/** A text that names the engine, per language; `en` is the fallback. */
export type EngineText = { en: string } & Partial<Record<ioBroker.Languages, string>>;

/** One of the texts that name the engine, in the UI language. */
export function engineText(key: keyof EngineConfig['texts']): string {
    const text = ENGINE.texts[key];
    return text[I18n.getLanguage()] || text.en;
}

/** One credential of the central store, as the engine reports it: names only, never a value. */
export interface SecretInfo {
    name: string;
    fields: string[];
}

/** One problem, as the engine reports it. */
export interface Problem {
    message: string;
    line: number;
    column: number;
    endLine: number;
    endColumn: number;
    code: string;
    severity: string;
}

/** A log message as the socket delivers it. */
export interface RawLog {
    message: string;
    from: string;
    ts: number;
    severity: string;
}

/** A log entry before the pane gives it its id. */
export type ParsedLog = Omit<LogLine, 'id'> & {
    /**
     * The line carried no record header, so it belongs to whatever came before it.
     *
     * Traceback frames are the reason. The engine writes an error and its traceback as one record,
     * but the host forwards the process's stdout line by line -- each frame arrives as its own
     * socket message, with its own `host.<name> system.adapter.<instance>` prefix and none of the
     * header that says which script and which level. Taken at face value they become separate
     * entries belonging to no script, which is how "handler 'react' raised:" ended up on screen
     * with nothing under it.
     */
    continuation?: boolean;
};

/**
 * Everything that makes this tab the editor of one particular script engine.
 *
 * The values live in `engine.ts` and nowhere else, so another engine (an adapter that answers the
 * same `listScripts`, `checkScript` ... messages) reuses the tab by replacing that one file.
 * The optional members are capabilities: an engine that does not offer one has the matching
 * button or feature hidden.
 */
export interface EngineConfig {
    /** The adapter name: instances, alive flags and the icon (`./<adapter>.svg`) derive from it. */
    adapter: string;
    /** What `common.engineType` must say for a script to belong to this engine. */
    engineType: string;
    /** The object branch the scripts live in, with its trailing dot, e.g. `script.py.`. */
    prefix: string;
    /** Prefix of every key the tab keeps in localStorage, e.g. `python` -> `python.session`. */
    storagePrefix: string;
    /** Monaco language id. */
    language: string;
    /** File extension of the editor models' URIs; nothing resolves them. */
    extension: string;
    /** Indentation the editor inserts. */
    tabSize: number;
    /** Register the grammar and completions with Monaco. Called once, before the first editor. */
    registerLanguage: () => void;
    /** Source of a new script. */
    template: string;
    /** How a schedule from the cron dialog is written into a script. */
    cron: {
        /** Most fields the engine's parser takes; extra leading fields (seconds) are dropped. */
        maxFields: number;
        /** A schedule written where the caret is not already inside one. */
        snippet: (expression: string) => string;
    };
    /** Turn a socket log message into entries; empty when it belongs to none of `instances`. */
    parseLog: (raw: RawLog, instances: string[]) => ParsedLog[];
    /** The texts that name the engine. */
    texts: {
        title: EngineText;
        noScripts: EngineText;
        noInstance: EngineText;
        noInstanceToAssign: EngineText;
    };
    /** The engine answers `formatScript`; without it the format button is hidden. */
    format?: boolean;
    /**
     * The engine answers `getSecrets`, and the editor offers what it reports through this
     * function. Without it the engine is never asked.
     */
    setSecrets?: (secrets: SecretInfo[]) => void;
    /** The help, as Markdown per language (`en` is the fallback). Without it the help button is hidden. */
    docs?: EngineText;
}

/**
 * A script object as this adapter uses it.
 *
 * ioBroker's own `ScriptCommon.engineType` is still a closed union of four JavaScript-ish values,
 * so `Python/py` does not type-check against it yet -- see the README's "What is missing".
 */
export interface ScriptObject extends Omit<ioBroker.ScriptObject, 'common'> {
    common: Omit<ioBroker.ScriptCommon, 'engineType'> & { engineType: string };
}

/**
 * A folder, stored as a `channel` object -- the same way the javascript adapter stores them, so the
 * two script trees look and behave alike. Folders are real objects rather than something inferred
 * from dotted ids: that is what lets an empty folder exist and survive a reload.
 */
export type FolderObject = ioBroker.ChannelObject;

export interface LogLine {
    id: number;
    ts: number;
    message: string;
    severity: string;
    /**
     * Full id of the script the line belongs to, e.g. `script.py.lights`.
     *
     * Undefined for the engine's own lines -- the ones that belong to the instance rather than to
     * any single script, such as its startup and the object cache it builds.
     */
    script?: string;
}

export interface TreeFolder {
    kind: 'folder';
    id: string;
    name: string;
    children: TreeNode[];
    /** Scripts anywhere below this folder -- what the count badge shows. */
    total: number;
}

export interface TreeScript {
    kind: 'script';
    id: string;
    name: string;
    obj: ScriptObject;
}

export type TreeNode = TreeFolder | TreeScript;

/** The instance number a script is assigned to, for the `[0]` badge. */
export function instanceOf(obj: ScriptObject): number {
    const match = /\.(\d+)$/.exec(obj.common.engine || '');
    return match ? Number(match[1]) : 0;
}

/**
 * Build the tree shown in the sidebar.
 *
 * Folders come from two places: real `channel` objects (so an empty one still shows) and the dotted
 * parts of script ids (so a script never disappears because its folder object is missing).
 */
export function buildTree(
    scripts: Record<string, ScriptObject>,
    folders: Record<string, FolderObject>,
    filter: string,
): TreeNode[] {
    const needle = filter.trim().toLowerCase();
    const roots: TreeFolder = { kind: 'folder', id: '', name: '', children: [], total: 0 };
    const byId = new Map<string, TreeFolder>([['', roots]]);

    const folderAt = (path: string[]): TreeFolder => {
        let current = roots;
        let id = '';
        for (const part of path) {
            id = id ? `${id}.${part}` : part;
            let next = byId.get(id);
            if (!next) {
                next = { kind: 'folder', id: PREFIX + id, name: part, children: [], total: 0 };
                byId.set(id, next);
                current.children.push(next);
            }
            current = next;
        }
        return current;
    };

    Object.keys(folders)
        .sort()
        .forEach(id => folderAt(id.substring(PREFIX.length).split('.')));

    Object.keys(scripts)
        .sort()
        .forEach(id => {
            const parts = id.substring(PREFIX.length).split('.');
            const name = parts.pop() as string;
            if (needle && !name.toLowerCase().includes(needle) && !id.toLowerCase().includes(needle)) {
                return;
            }
            folderAt(parts).children.push({ kind: 'script', id, name, obj: scripts[id] });
        });

    const sort = (folder: TreeFolder): number => {
        let total = 0;
        folder.children.forEach(child => {
            total += child.kind === 'folder' ? sort(child) : 1;
        });
        folder.children.sort((a, b) => {
            if (a.kind !== b.kind) {
                return a.kind === 'folder' ? -1 : 1; // folders first, like the javascript adapter
            }
            return a.name.localeCompare(b.name);
        });
        folder.total = total;
        return total;
    };
    sort(roots);

    return roots.children;
}

/** Every folder id in the tree -- used by "expand all". */
export function allFolderIds(nodes: TreeNode[]): string[] {
    const ids: string[] = [];
    const walk = (list: TreeNode[]): void =>
        list.forEach(node => {
            if (node.kind === 'folder') {
                ids.push(node.id);
                walk(node.children);
            }
        });
    walk(nodes);
    return ids;
}
