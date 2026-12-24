/**
 * What Monaco knows about a Lua logic script beyond the editor itself: the grammar and completions.
 *
 * Adapted from ioBroker.python's `python-language.ts` (MIT). The Python version reads its API from
 * the engine's `.pyi` stub; the Lua engine has no stub, so the API is listed here and must be kept
 * in step with `src/lib/luaHost.ts`.
 */
import * as monaco from './monaco';
import type { SecretInfo } from './types';
import { conf as luaConf, language as luaGrammar } from 'monaco-editor/languages/definitions/lua/lua.js';

interface Entry {
    name: string;
    callable: boolean;
    detail: string;
    doc: string;
    /** Snippet inserted for a call; plain name otherwise. */
    snippet?: string;
}

const STATE: Entry[] = [
    { name: 'val', callable: false, detail: 'any', doc: 'The value.' },
    { name: 'ack', callable: false, detail: 'boolean', doc: 'Confirmed by the device or adapter that owns the state.' },
    { name: 'ts', callable: false, detail: 'number', doc: 'Time of the last write, in ms.' },
    { name: 'lc', callable: false, detail: 'number', doc: 'Time of the last change of value, in ms.' },
    { name: 'from', callable: false, detail: 'string', doc: 'Who wrote it.' },
    { name: 'q', callable: false, detail: 'number', doc: 'Quality code.' },
];

const EVENT: Entry[] = [
    { name: 'id', callable: false, detail: 'string', doc: 'The state that changed.' },
    { name: 'state', callable: false, detail: 'State', doc: 'The new state.' },
    { name: 'old_state', callable: false, detail: 'State | nil', doc: 'The state before the change, or nil.' },
    { name: 'name', callable: false, detail: 'string', doc: 'Name of the state object (in the system language).' },
    { name: 'common', callable: false, detail: 'table', doc: 'The state object\'s common part: role, unit, type, ...' },
    { name: 'channel_id', callable: false, detail: 'string | nil', doc: 'Nearest channel above the state.' },
    { name: 'channel_name', callable: false, detail: 'string | nil', doc: 'Name of that channel.' },
    { name: 'device_id', callable: false, detail: 'string | nil', doc: 'Nearest device above the state.' },
    { name: 'device_name', callable: false, detail: 'string | nil', doc: 'Name of that device.' },
    { name: 'enum_ids', callable: false, detail: '{string}', doc: 'Enums (rooms, functions) the state or a parent belongs to.' },
    { name: 'enum_names', callable: false, detail: '{string}', doc: 'Names of those enums.' },
];

const LOG: Entry[] = ['debug', 'info', 'warn', 'error'].map(level => ({
    name: level,
    callable: true,
    detail: '(message)',
    doc: `Write a ${level} line to the ioBroker log, tagged with this script's id.`,
}));

const HTTP: Entry[] = [
    {
        name: 'get',
        callable: true,
        detail: '(url, { headers?, timeout? }) -> { status, headers, body }',
        doc: 'GET a URL on the allow list. Any status is an answer; a refused host, timeout or failed connection is an error.',
        snippet: 'get("${1:https://}")',
    },
    {
        name: 'post',
        callable: true,
        detail: '(url, body, { headers?, timeout? }) -> { status, headers, body }',
        doc: 'POST to a URL on the allow list. A table body is sent as JSON.',
        snippet: 'post("${1:https://}", ${2:body})',
    },
    {
        name: 'request',
        callable: true,
        detail: '{ method, url, headers?, body?, timeout? } -> { status, headers, body }',
        doc: 'Any method. Redirects are not followed: a 3xx comes back with `headers.location`.',
        snippet: 'request{ method = "${1:PUT}", url = "${2:https://}", body = ${3:body} }',
    },
];

/** The credentials the engine reported: names and field names, never a value. */
let secrets: SecretInfo[] = [];

/** Hand the editor the credentials the engine reported, or none when reading them is switched off. */
export function setSecrets(list: SecretInfo[]): void {
    secrets = list;
}

const GLOBALS: Entry[] = [
    {
        name: 'on',
        callable: true,
        detail: '(pattern | {id=..., conditions}, function(event))',
        doc: 'Call the handler when a matching state is written. `*` is the only wildcard. A table adds conditions: `change` ("ne", "gt", "any", ...), `val`/`ack`/`q`/`from`/`ts`/`lc` with `_ne` `_gt` `_ge` `_lt` `_le` and `old_` variants, `name`/`channel_id`/`channel_name`/`device_id`/`device_name` (and `_ne`), and `enum_id`/`enum_name` (then `id` may be left out).',
        snippet: 'on("${1:id}", function(event)\n\t$0\nend)',
    },
    {
        name: 'on (conditions)',
        callable: false,
        detail: '{ id=..., change="ne" }',
        doc: 'Trigger with conditions: only fires when the value changed and was not acknowledged.',
        snippet: 'on({ id = "${1:id}", change = "ne", ack = false }, function(event)\n\t$0\nend)',
    },
    {
        name: 'on (enum)',
        callable: false,
        detail: '{ enum_name=..., change="ne" }',
        doc: 'Trigger for every state in an enum (a room or function), including states of member channels and devices.',
        snippet: 'on({ enum_name = "${1:Living room}", change = "ne" }, function(event)\n\t$0\nend)',
    },
    {
        name: 'schedule (astro)',
        callable: false,
        detail: '{ astro="sunset", shift=minutes }',
        doc: 'Run at a sun event, shifted by minutes (negative = before). Needs latitude and longitude in the system settings.',
        snippet: 'schedule({ astro = "${1|sunset,sunrise,dusk,dawn,goldenHour,goldenHourEnd,sunriseEnd,sunsetStart,solarNoon,night,nightEnd,nauticalDawn,nauticalDusk,nadir|}", shift = ${2:0} }, function()\n\t$0\nend)',
    },
    {
        name: 'set_timeout',
        callable: true,
        detail: '(function(), ms) -> id',
        doc: 'Run the function once after `ms` milliseconds. Cleared when the script stops.',
        snippet: 'set_timeout(function()\n\t$0\nend, ${1:1000})',
    },
    {
        name: 'set_interval',
        callable: true,
        detail: '(function(), ms) -> id',
        doc: 'Run the function every `ms` milliseconds (at least 100). Cleared when the script stops.',
        snippet: 'set_interval(function()\n\t$0\nend, ${1:1000})',
    },
    {
        name: 'clear_timer',
        callable: true,
        detail: '(id)',
        doc: 'Cancel a timer from `set_timeout` or `set_interval`.',
    },
    {
        name: 'send_to',
        callable: true,
        detail: '(instance, command, message)',
        doc: 'Send a message to another adapter instance, e.g. `send_to("telegram.0", "send", { text = "hi" })`. Fire-and-forget; `send_to_wait` waits for the reply.',
    },
    {
        name: 'send_to_wait',
        callable: true,
        detail: '(instance, command, message, timeout_ms?) -> reply',
        doc: 'Send a message and wait for the reply, e.g. `local r = send_to_wait("sql.0", "query", "SELECT 1")`. Waits 10 s by default, 30 s at most; no reply in time is an error. The wait does not count as CPU time.',
        snippet: 'send_to_wait("${1:instance.0}", "${2:command}", ${3:message})',
    },
    {
        name: 'http',
        callable: false,
        detail: 'http.get / http.post / http.request',
        doc: 'HTTP to the hosts on the allow list. Switched off unless "Allow scripts to make HTTP requests" is ticked in the instance settings.',
    },
    {
        name: 'schedule',
        callable: true,
        detail: '(cron, function())',
        doc: 'Call the handler on a cron schedule: 5 fields, or 6 with seconds first. Returns an id for `clear_schedule`.',
        snippet: 'schedule("${1:0 7 * * *}", function()\n\t$0\nend)',
    },
    {
        name: 'clear_schedule',
        callable: true,
        detail: '(id)',
        doc: 'Cancel a schedule by the id `schedule` returned.',
    },
    {
        name: 'json',
        callable: false,
        detail: 'table',
        doc: '`json.decode(text)` turns JSON into tables (arrays count from 1, `null` becomes `nil`); `json.encode(value)` writes JSON.',
    },
    {
        name: 'get_state',
        callable: true,
        detail: '(id) -> State | nil',
        doc: 'Read a state from the database. Waiting does not count against the CPU budget.',
    },
    {
        name: 'get_object',
        callable: true,
        detail: '(id) -> { type, common } | nil',
        doc: 'Read an object: its type and common part (name, role, unit, ...). `system.*` objects are not readable.',
    },
    {
        name: 'create_state',
        callable: true,
        detail: '(id, initial, common?) -> created',
        doc: 'Create a state below `0_userdata.0` or this instance (a bare name goes below this instance). Does nothing and returns false if it exists. `common` may set name, type, role, unit, min, max, step, states, desc, def, read, write.',
        snippet: 'create_state("${1:name}", ${2:0}, { role = "${3:value}" })',
    },
    {
        name: 'get_astro',
        callable: true,
        detail: '(name, shift?, days?) -> seconds | nil',
        doc: 'The time of a sun event in seconds (like `os.time()`), shifted by minutes; `days` = 1 for tomorrow, -1 for yesterday. `os.time() > get_astro("sunset")` is true after sunset.',
        snippet: 'get_astro("${1|sunset,sunrise,dusk,dawn,goldenHour,goldenHourEnd,sunriseEnd,sunsetStart,solarNoon,night,nightEnd,nauticalDawn,nauticalDusk,nadir|}")',
    },
    {
        name: 'SECRETS',
        callable: false,
        detail: 'SECRETS.Name.field',
        doc: 'Credentials from the central store (Basic settings → Credentials), decrypted. Read-only. Switched off unless "Allow scripts to read the credentials" is ticked in the instance settings.',
    },
    {
        name: 'set_state',
        callable: true,
        detail: '(id, val, ack)',
        doc: 'Write a state. `ack` defaults to false (a command).',
    },
    {
        name: 'on_stop',
        callable: true,
        detail: '(function())',
        doc: 'Run the handler when the script is stopped or edited.',
        snippet: 'on_stop(function()\n\t$0\nend)',
    },
    { name: 'log', callable: false, detail: 'Log', doc: 'log.info / log.warn / log.error / log.debug' },
];

function toCompletion(entry: Entry, range: monaco.IRange): monaco.languages.CompletionItem {
    const insert = entry.snippet || (entry.callable ? `${entry.name}($0)` : entry.name);
    return {
        label: entry.name,
        kind: entry.callable ? monaco.languages.CompletionItemKind.Function : monaco.languages.CompletionItemKind.Field,
        detail: entry.detail,
        documentation: entry.doc ? { value: entry.doc } : undefined,
        insertText: insert,
        insertTextRules: insert.includes('$') ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
        range,
    };
}

/** The name of the handler parameter in scope, read off the nearest enclosing `function(x)`. */
function handlerParam(model: monaco.editor.ITextModel, line: number): string {
    for (let at = line; at > 0; at--) {
        const match = /function\s*\(\s*([A-Za-z_]\w*)/.exec(model.getLineContent(at));
        if (match) {
            return match[1];
        }
    }
    return '';
}

/** Members after a dotted chain, or null when the chain leads nowhere known. */
function membersOf(parts: string[], param: string): Entry[] | null {
    if (parts.length === 1 && parts[0] === 'log') {
        return LOG;
    }
    if (parts.length === 1 && parts[0] === 'http') {
        return HTTP;
    }
    if (parts[0] === 'SECRETS') {
        if (parts.length === 1) {
            return secrets.map(secret => ({
                name: secret.name,
                callable: false,
                detail: secret.fields.join(', '),
                doc: 'A credential of the central store.',
            }));
        }
        const secret = parts.length === 2 ? secrets.find(item => item.name === parts[1]) : undefined;
        return (secret?.fields || []).map(field => ({ name: field, callable: false, detail: 'string', doc: '' }));
    }
    if (parts[0] === param) {
        if (parts.length === 1) {
            return EVENT;
        }
        if (parts.length === 2 && (parts[1] === 'state' || parts[1] === 'old_state')) {
            return STATE;
        }
    }
    return null;
}

let registered = false;

/** Register the language and its completion provider once, whatever number of editors come and go. */
export function registerLuaLanguage(): void {
    if (registered) {
        return;
    }
    registered = true;

    // Registered eagerly, as upstream does for Python: a lazy grammar is one more request that has to
    // succeed before anything is coloured.
    monaco.languages.register({ id: 'lua', extensions: ['.lua'], aliases: ['Lua', 'lua'] });
    monaco.languages.setLanguageConfiguration('lua', luaConf);
    monaco.languages.setMonarchTokensProvider('lua', luaGrammar);

    monaco.languages.registerCompletionItemProvider('lua', {
        triggerCharacters: ['.'],
        provideCompletionItems: (model, position) => {
            const upToCursor = model.getValueInRange({
                startLineNumber: position.lineNumber,
                startColumn: 1,
                endLineNumber: position.lineNumber,
                endColumn: position.column,
            });

            // Nothing inside a comment or an unclosed string -- least of all while an object id is typed.
            const bare = upToCursor.replace(/\\./g, '');
            if (bare.includes('--') || (bare.match(/["']/g) || []).length % 2 === 1) {
                return { suggestions: [] };
            }

            const chain = /([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\.\s*(\w*)$/.exec(upToCursor);
            if (chain) {
                const parts = chain[1].split('.').map(part => part.trim());
                const written = chain[2];
                const range: monaco.IRange = {
                    startLineNumber: position.lineNumber,
                    startColumn: position.column - written.length,
                    endLineNumber: position.lineNumber,
                    endColumn: position.column,
                };
                const members = membersOf(parts, handlerParam(model, position.lineNumber));
                return { suggestions: (members || []).map(entry => toCompletion(entry, range)) };
            }

            const word = model.getWordUntilPosition(position);
            const range: monaco.IRange = {
                startLineNumber: position.lineNumber,
                startColumn: word.startColumn,
                endLineNumber: position.lineNumber,
                endColumn: word.endColumn,
            };
            return { suggestions: GLOBALS.map(entry => toCompletion(entry, range)) };
        },
    });
}
