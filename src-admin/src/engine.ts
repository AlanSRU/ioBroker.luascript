/**
 * Everything that makes this editor the Lua one.
 *
 * The tab is a fork of ioBroker.python's (MIT, https://github.com/ioBroker/ioBroker.python). The
 * engine-specific values live here so the rest stays as close to upstream as possible: the same
 * editor would serve another engine by swapping this module and the language one next to it.
 */

/** The adapter name: instances, the alive subscription and the icon all derive from it. */
export const ADAPTER = 'luascript';

/** What `common.engineType` must say for a script to belong to this engine. */
export const ENGINE_TYPE = 'Lua/lua';

/** Lua scripts live in their own branch; `script.js.*` belongs to the javascript adapter. */
export const PREFIX = 'script.lua.';

/** Monaco language id. */
export const LANGUAGE_ID = 'lua';

/** File extension for Monaco's model uris; nothing resolves them. */
export const EXTENSION = 'lua';

/** Indentation the editor inserts. */
export const TAB_SIZE = 4;

/** Features this engine offers. Upstream's Python engine has a formatter (ruff) and a secrets store. */
export const FEATURES = {
    format: false,
    secrets: false,
};

export const TEMPLATE = `-- A Lua logic script.
-- on, schedule, get_state, set_state, log and on_stop are provided.
-- Each script runs in its own sandbox with a CPU and a memory limit.
--
-- The handler receives one event table: id, state, old_state.

on("system.adapter.admin.0.alive", function(event)
    log.info(event.id .. " is now " .. tostring(event.state.val))
end)
`;

/** What the cron dialog inserts when the caret is not already inside a schedule expression. */
export function cronSnippet(cron: string): string {
    return `schedule("${cron}", function()\n    \nend)\n`;
}
