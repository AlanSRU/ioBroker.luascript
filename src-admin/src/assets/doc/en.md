# Lua scripts

Each script runs in its own Lua 5.4 sandbox with a CPU budget and a memory cap (set in the instance
settings). A script that exceeds a limit is stopped; the other scripts carry on. Its
`luascript.0.scriptProblem.<name>` state then says `true` until it runs again.

## Reacting to state changes

```lua
on("0_userdata.0.in", function(event)
    log.info(event.id .. " = " .. tostring(event.state.val))
end)
```

`on(pattern, handler)` calls the handler whenever a matching state changes. `*` is the only
wildcard: `on("hue.0.*.on", ...)`.

The handler receives one table:

| Field | Meaning |
|---|---|
| `id` | the state that changed |
| `state` | the new state: `val`, `ack`, `ts`, `lc`, `from`, `q` |
| `old_state` | the state before, or `nil` |

## Schedules

```lua
schedule("0 7 * * *", function()
    set_state("0_userdata.0.morning", true, true)
end)
```

Five cron fields, or six with seconds first (`"*/10 * * * * *"` runs every ten seconds). The clock
button in the toolbar opens a cron editor and writes the call for you.

## Reading and writing states

```lua
local s = get_state("0_userdata.0.in")
if s then
    set_state("0_userdata.0.out", s.val * 2, true)
end
```

- `get_state(id)` returns the state table, or `nil` when it does not exist. It waits for the
  database; the waiting does not count against the CPU budget.
- `set_state(id, val, ack)` writes a state. Leave `ack` out (or `false`) to send a command, `true`
  to report a value.

The `{}` button in the toolbar opens the state picker and inserts the id at the caret.

## Logging

`log.info(msg)`, `log.warn(msg)`, `log.error(msg)` and `log.debug(msg)` write to the ioBroker log,
tagged with the script's id. The log pane below the editor shows them; pick a script there to see
only its lines.

## Stopping

```lua
on_stop(function()
    log.info("bye")
end)
```

`on_stop` handlers run when the script is disabled, edited or the adapter stops. Subscriptions and
schedules are removed for you.

## What is not available

The sandbox has no `io`, `os.execute`, `require`, `debug`, `dofile`, `loadfile` or precompiled
bytecode. `os` offers only `time`, `clock`, `date` and `difftime`. `load` accepts text only.

## Limits

| Setting | Default | Range |
|---|---|---|
| CPU time per run | 200 ms | 10–10000 ms |
| Memory per script | 8 MB | 1–256 MB |

"Per run" is one handler call, or one stretch between two `get_state` waits. A script that waits
longer than 60 s in total is stopped as well.
