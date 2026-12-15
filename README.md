# ioBroker.luascript (spike)

A proof of concept: an ioBroker script engine for **Lua**, in which every script runs in its own
sandboxed Lua 5.4 state with its own **CPU budget** and **memory cap**.

> **Status: spike.** It answers whether such an engine is feasible. It is not an adapter to install on a
> real system: there is no editor yet, and scripts are created as objects by hand.

## Why Lua

The `javascript` adapter (Node `vm`) and the `python` adapter (asyncio) run every script in one
process and one event loop. A script with an endless loop stalls all of them. A Lua state from
[wasmoon](https://github.com/ceifa/wasmoon) (Lua compiled to WebAssembly) can be given hard limits:

- **CPU:** an instruction-count hook stops a handler that runs longer than its budget (200 ms by default).
- **Memory:** each state has its own allocation limit (8 MB by default).
- **Sandbox:** no `io`, `os.execute`, `require`, `debug`, no precompiled bytecode, and events
  arrive as plain Lua tables with no path back into JavaScript.

A script that exceeds a limit is stopped, and the other scripts carry on. Both limits are set in the
instance settings (CPU 10–10000 ms, memory 1–256 MB).

## What a script looks like

```lua
on("0_userdata.0.in", function(e)
    log.info("in=" .. tostring(e.state.val) .. " old=" .. tostring(e.old_state and e.old_state.val))
    set_state("0_userdata.0.out", e.state.val * 2, true)
end)

schedule("0 7 * * *", function()
    local s = get_state("0_userdata.0.in")
    log.info("in at 07:00 was " .. tostring(s and s.val))
end)

on_stop(function() log.info("bye") end)
```

The API so far:

- `on(pattern, fn)`: `*` is the only wildcard; `fn` gets `{id, state, old_state}`; fires on every write
- `on({id=..., change="ne", ack=true, val_gt=25, ...}, fn)`: conditions, named like the
  [python engine](https://github.com/ioBroker/ioBroker.python)'s: `change`, and `val`/`ack`/`q`/`from`/`ts`/`lc`
  with `_ne`/`_gt`/`_ge`/`_lt`/`_le` and `old_` variants. An unknown key (`valGt`) stops the script at start
- the event also has `name`, `common`, `channel_id`/`channel_name`, `device_id`/`device_name`,
  `enum_ids`/`enum_names` (python engine names); names cached for five minutes, enums followed live
- `on({enum_name="Living room", ...}, fn)` or `enum_id`: every state in the enum (members may be channels
  or devices), `id` optional; conditions on `name`, `channel_*`, `device_*` too
- `schedule({astro="sunset", shift=-15}, fn)`: sun times from the system location
  ([suncalc2](https://www.npmjs.com/package/suncalc2), as the javascript adapter uses)
- `set_timeout(fn, ms)`, `set_interval(fn, ms)` (at least 100 ms), `clear_timer(id)`: up to 1000 per script,
  stopped with the script
- `send_to(instance, command, message)`: fire-and-forget
- `get_object(id)`: `{type, common}` or nil; no `native`, and `system.*` is refused
- `create_state(id, initial, common)`: below `0_userdata.0` or the running instance (`luascript.N`) only;
  a bare name goes below the instance; returns false and changes nothing if it exists
- `get_astro(name, shift, days)`: a sun time in seconds (today unless `days` says otherwise), to compare with `os.time()`
- `json.decode(text)`, `json.encode(value)`: arrays count from 1, `null` becomes `nil`
- `SECRETS.Name.field`: the central credential store, decrypted, read-only. **Off by default** (the
  javascript and python engines default to on), switched on per instance
- `schedule(cron, fn)`: 5 fields, or 6 with seconds first ([croner](https://github.com/hexagon/croner));
  returns an id for `clear_schedule(id)` (astro schedules too)
- `get_state(id)`: returns `{val, ack, ts, ...}` or `nil`; reads the database, so it waits
- `set_state(id, val, ack)`
- a bare name (`"visitors"`) means a state below the running instance in all of these, as in
  `create_state`; ids that start with an instance (`hue.0.…`, `0_userdata.0.…`) and `*` patterns are
  used as they are
- `log.info/warn/error/debug`, `on_stop(fn)`

Scripts are ordinary script objects, routed by `common.engine` the same way `javascript` and
`python` scripts are. Several instances can run side by side, each with its own limits and its own
scripts (those whose `common.engine` names it):

```json
{
  "_id": "script.lua.test.double",
  "type": "script",
  "common": {
    "engineType": "Lua/lua",
    "engine": "system.adapter.luascript.0",
    "enabled": true,
    "source": "..."
  }
}
```

## Script status

Each script gets a boolean state `luascript.<instance>.scriptProblem.<name>`. It is `true` while the script
is stopped because it failed to start, threw at the top level or exceeded a limit, and `false` once it
runs again. The script object itself stays enabled.

## Results

Tests (`npm test`, Node 22+) cover a normal handler, a runaway handler, a runaway top-level body,
a memory hog, an ordinary error, the sandbox, editing a running script, `get_state` (also when the
read is slower than the CPU budget), `schedule` and a bad cron expression.

The same scenarios were run on js-controller 8.0.0 (Debian 12, Node 24), with `javascript` and
`python` instances on the same host:

| Scenario | Result |
|---|---|
| `while true do end` in a handler | stopped after 202 ms, script shut down |
| unbounded memory growth | stopped at the 8 MB cap after 110 ms |
| a well-behaved script next to both | handled every event, including those straight after each kill |
| disabling a script | its `on_stop` ran |
| `get_state` and `schedule` | read back and fired as expected (`*/10 * * * * *`) |
| `scriptProblem` | `true` for the runaway and the bad cron, back to `false` once fixed |
| CPU setting of 999999 ms | clamped to 10000 ms |
| memory | about 20 KiB of Lua heap per idle script; the adapter process about 106 MB RSS |

## Things learned about wasmoon

- `enableProxy: false` is required. With proxies on, a script can walk from an event to
  `constructor.constructor`, which is JavaScript's `Function`.
- With proxies off, a JavaScript `null` inside a pushed object fails (`reading 'then'`), so nulls are
  removed before an event is handed over.
- `functionTimeout` only covers calls from JavaScript into Lua. The top-level body of a script
  needs a timeout on the global thread.
- A Lua callback cannot wait for a JavaScript promise directly. With `injectObjects: true` a
  promise can be awaited, but only inside a coroutine. Every handler therefore runs in its own
  coroutine, driven by a resume loop: each run between two waits gets the full CPU budget, and time
  spent waiting for the database is not counted. A wall-clock limit (60 s) still catches a script
  that waits forever.
- `thread.run` applies one wall-clock timeout to the whole run, waits included, so it can't be used
  for this.

## Editor tab

A "Lua scripts" tab in admin: script tree with folders, Monaco editor with Lua highlighting and
completions for the script API, a syntax check while you type, a state picker, a cron editor, a log
pane per script, and start/stop/restart. The tab talks to the adapter with three messagebox
commands: `listScripts`, `reloadScript` and `checkScript`.

The tab is a fork of the [ioBroker.python](https://github.com/ioBroker/ioBroker.python) editor
tab (MIT, © 2026 Denis Haev, forked at `6ba4a0f`). Everything Lua-specific is in
`src-admin/src/engine.ts` and `src-admin/src/lua-language.ts`; the rest stays close to upstream.

Build it with `npm run build` (installs and builds `src-admin`, output in `admin/`).

## Layout

- `lib/luaHost.js`: the engine, with no ioBroker dependency
- `main.js`: a thin ioBroker adapter around it
- `src-admin/`: the editor tab source
- `test/`: `node --test`

## License

MIT. The editor tab in `src-admin/` is derived from ioBroker.python and keeps its MIT licence
(`src-admin/LICENSE`).

The icon is the [Lua logo](https://www.lua.org/images/), unmodified. Graphic design by Alexandre
Nakonechnyj, © 1998 Lua.org, free to use under the terms on that page.
