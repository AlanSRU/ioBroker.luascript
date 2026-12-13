# ioBroker.luascript (spike)

A proof of concept: an ioBroker script engine for **Lua**, in which every script runs in its own
sandboxed Lua 5.4 state with its own **CPU budget** and **memory cap**.

> **Status: spike.** It answers whether such an engine is feasible. It is not an adapter to install on a
> real system: there is no editor, no configuration, no `get_state` and no `schedule` yet.

## Why Lua

The `javascript` adapter (Node `vm`) and the `python` adapter (asyncio) run every script in one
process and one event loop. A script with an endless loop stalls all of them. A Lua state from
[wasmoon](https://github.com/ceifa/wasmoon) (Lua compiled to WebAssembly) can be given hard limits:

- **CPU:** an instruction-count hook stops a handler that runs longer than its budget (200 ms here).
- **Memory:** each state has its own allocation limit (8 MB here).
- **Sandbox:** no `io`, `os.execute`, `require`, `debug`, no precompiled bytecode, and events
  arrive as plain Lua tables with no path back into JavaScript.

A script that exceeds a limit is stopped, and the other scripts carry on.

## What a script looks like

```lua
on("0_userdata.0.in", function(e)
    log.info("in=" .. tostring(e.state.val) .. " old=" .. tostring(e.old_state and e.old_state.val))
    set_state("0_userdata.0.out", e.state.val * 2, true)
end)

on_stop(function() log.info("bye") end)
```

The API so far: `on(pattern, fn)` (`*` is the only wildcard), `set_state(id, val, ack)`,
`log.info/warn/error/debug`, `on_stop(fn)`.

Scripts are ordinary script objects, routed by `common.engine` the same way `javascript` and
`python` scripts are:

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

## Results

Tests (`npm test`, Node 22+) cover a normal handler, a runaway handler, a runaway top-level body,
a memory hog, an ordinary error, the sandbox, and editing a running script.

The same scenarios were run on js-controller 8.0.0 (Debian 12, Node 24), with `javascript` and
`python` instances on the same host:

| Scenario | Result |
|---|---|
| `while true do end` in a handler | stopped after 202 ms, script shut down |
| unbounded memory growth | stopped at the 8 MB cap after 110 ms |
| a well-behaved script next to both | handled every event, including those straight after each kill |
| disabling a script | its `on_stop` ran |
| memory | about 20 KiB of Lua heap per idle script; the adapter process about 106 MB RSS |

## Things learned about wasmoon

- `enableProxy: false` is required. With proxies on, a script can walk from an event to
  `constructor.constructor`, which is JavaScript's `Function`.
- With proxies off, a JavaScript `null` inside a pushed object fails (`reading 'then'`), so nulls are
  removed before an event is handed over.
- `functionTimeout` only covers calls from JavaScript into Lua. The top-level body of a script
  needs a timeout on the global thread.
- A Lua callback cannot wait for a JavaScript promise, so a synchronous `get_state` needs a state cache.

## Layout

- `lib/luaHost.js`: the engine, with no ioBroker dependency
- `main.js`: a thin ioBroker adapter around it
- `test/`: `node --test`

## License

MIT
