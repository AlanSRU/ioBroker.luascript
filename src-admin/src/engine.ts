/**
 * Everything that makes this tab the Lua editor.
 *
 * The rest of the tab is ioBroker.python's (MIT, (c) 2026 Denis Haev), copied verbatim from the tag
 * in ../upstream.json by ../sync-upstream.mjs. Only this file, lua-language.ts, log.ts and the help
 * text are the Lua engine's own. What the members mean is described on `EngineConfig` in types.ts.
 */
import type { EngineConfig } from './types';
import { parseLog } from './log';
import { registerLuaLanguage, setSecrets } from './lua-language';
import enDoc from './assets/doc/en.md?raw';

export const ENGINE: EngineConfig = {
    adapter: 'luascript',
    engineType: 'Lua/lua',
    prefix: 'script.lua.',
    storagePrefix: 'luascript',
    language: 'lua',
    extension: 'lua',
    tabSize: 4,
    registerLanguage: registerLuaLanguage,
    template: `-- A Lua logic script.
-- on, schedule, get_state, set_state, log and on_stop are provided.
-- Each script runs in its own sandbox with a CPU and a memory limit.
--
-- The handler receives one event table: id, state, old_state.

on("system.adapter.admin.0.alive", function(event)
    log.info(event.id .. " is now " .. tostring(event.state.val))
end)
`,
    cron: {
        // croner: five fields, or six with seconds first.
        maxFields: 6,
        snippet: expression => `schedule("${expression}", function()\n    \nend)\n`,
    },
    parseLog,
    texts: {
        title: {
            en: 'Lua scripts',
            de: 'Lua-Skripte',
            ru: 'Скрипты Lua',
            pt: 'Scripts Lua',
            nl: 'Lua-scripts',
            fr: 'Scripts Lua',
            it: 'Script Lua',
            es: 'Scripts de Lua',
            pl: 'Skrypty Lua',
            uk: 'Скрипти Lua',
            'zh-cn': 'Lua 脚本',
        },
        noScripts: {
            en: 'No Lua scripts yet. Use "New" to create one.',
            de: 'Noch keine Lua-Skripte. Mit "Neu" eines anlegen.',
            ru: 'Скриптов Lua пока нет. Нажмите «Создать».',
            pt: 'Ainda não há scripts Lua. Use "Novo" para criar um.',
            nl: 'Nog geen Lua-scripts. Gebruik "Nieuw" om er een aan te maken.',
            fr: 'Aucun script Lua pour l\'instant. Utilisez "Nouveau" pour en créer un.',
            it: 'Nessuno script Lua ancora. Usa "Nuovo" per crearne uno.',
            es: 'Todavía no hay scripts de Lua. Use "Nuevo" para crear uno.',
            pl: 'Brak skryptów Lua. Użyj "Nowy", aby utworzyć skrypt.',
            uk: 'Lua-скриптів ще немає. Скористайтеся "Новий", щоб створити.',
            'zh-cn': '还没有 Lua 脚本。使用"新建"创建一个。',
        },
        noInstance: {
            en: 'no luascript instance',
            de: 'keine luascript-Instanz',
            ru: 'нет экземпляра luascript',
            pt: 'nenhuma instância luascript',
            nl: 'geen luascript-instantie',
            fr: 'aucune instance luascript',
            it: 'nessuna istanza luascript',
            es: 'sin instancia de luascript',
            pl: 'brak instancji luascript',
            uk: 'немає екземпляра luascript',
            'zh-cn': '无 luascript 实例',
        },
        noInstanceToAssign: {
            en: 'There is no luascript instance to assign the script to.',
            de: 'Es gibt keine luascript-Instanz, der das Skript zugeordnet werden kann.',
            ru: 'Нет экземпляра luascript, которому можно назначить скрипт.',
            pt: 'Não há nenhuma instância luascript à qual atribuir o script.',
            nl: 'Er is geen luascript-instantie om het script aan toe te wijzen.',
            fr: "Il n'y a aucune instance luascript à laquelle attribuer le script.",
            it: "Non c'è nessuna istanza luascript a cui assegnare lo script.",
            es: 'No hay ninguna instancia de luascript a la que asignar el script.',
            pl: 'Brak instancji luascript, do której można przypisać skrypt.',
            uk: 'Немає екземпляра luascript, якому можна призначити скрипт.',
            'zh-cn': '没有可分配该脚本的 luascript 实例。',
        },
    },
    // No formatter: the format button is hidden.
    // getSecrets: the editor completes SECRETS. with the names the engine reports (never a value).
    setSecrets,
    // The help is English only; every other language reads it.
    docs: { en: enDoc },
};
