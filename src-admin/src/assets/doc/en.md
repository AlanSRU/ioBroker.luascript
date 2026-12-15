# Lua scripts

Each script runs in its own Lua 5.4 sandbox with a CPU budget and a memory cap (set in the instance
settings). A script that exceeds a limit is stopped; the other scripts carry on. Its
`luascript.<instance>.scriptProblem.<name>` state then says `true` until it runs again.

## Reacting to state changes

```lua
on("0_userdata.0.in", function(event)
    log.info(event.id .. " = " .. tostring(event.state.val))
end)
```

`on(pattern, handler)` calls the handler on every write to a matching state, even when the value
stays the same. `*` is the only wildcard: `on("hue.0.*.on", ...)`.

### Conditions

Pass a table instead of a pattern to fire only on some writes:

```lua
on({ id = "0_userdata.0.temp", change = "ne", ack = true, val_gt = 25 }, function(event)
    log.warn("too warm: " .. event.state.val)
end)
```

| Key | Fires when |
|---|---|
| `id` | a pattern, or a list of patterns (any of them) |
| `change` | the value compared with the old one: `"ne"`, `"eq"`, `"gt"`, `"ge"`, `"lt"`, `"le"`, or `"any"` (the default) |
| `val`, `ack`, `q`, `from`, `ts`, `lc` | the new state's field equals this; a list means "any of these" |
| `val_ne`, `val_gt`, `val_ge`, `val_lt`, `val_le` | compare instead of equal (works for every field above) |
| `old_val`, `old_val_gt`, ... | the same, against the state before the write |
| `name`, `channel_id`, `channel_name`, `device_id`, `device_name` | equals this (a list: any of these); add `_ne` for "not" |
| `enum_id`, `enum_name` | the state, or a channel or device above it, is in this enum (a list: any of these) |

With `enum_id` or `enum_name` you can leave `id` out: the trigger then covers every state in the
enum, and follows the enum when members are added or removed:

```lua
on({ enum_name = "Living room", change = "ne" }, function(event)
    log.info(event.channel_name .. ": " .. tostring(event.state.val))
end)
```

An enum name that does not exist stops the script when it starts, so a typo shows up straight away.

All conditions must hold. An unknown key stops the script when it starts, so a JavaScript-style
`valGt` is caught straight away (the log says "did you mean val_gt?").

The handler receives one table:

| Field | Meaning |
|---|---|
| `id` | the state that changed |
| `state` | the new state: `val`, `ack`, `ts`, `lc`, `from`, `q` |
| `old_state` | the state before, or `nil` |
| `name` | the state's name, in the system language |
| `common` | the state object's `common` part: `role`, `unit`, `type`, ... |
| `channel_id`, `channel_name` | the nearest channel above the state, or `nil` |
| `device_id`, `device_name` | the nearest device above the state, or `nil` |
| `enum_ids`, `enum_names` | the enums (rooms, functions) the state or one of its parents is in |

Names are read from the objects when an event fires and kept for five minutes, so a rename shows up
within that time.

## Schedules

```lua
schedule("0 7 * * *", function()
    set_state("0_userdata.0.morning", true, true)
end)
```

Five cron fields, or six with seconds first (`"*/10 * * * * *"` runs every ten seconds). The clock
button in the toolbar opens a cron editor and writes the call for you.

### Sun times

```lua
schedule({ astro = "sunset", shift = -15 }, function()
    set_state("0_userdata.0.outside_lights", true)
end)
```

`astro` is one of `sunrise`, `sunriseEnd`, `goldenHourEnd`, `solarNoon`, `goldenHour`, `sunsetStart`,
`sunset`, `dusk`, `nauticalDusk`, `night`, `nadir`, `nightEnd`, `nauticalDawn`, `dawn`. `shift` moves it
by that many minutes (negative: earlier). The times come from the latitude and longitude in the
ioBroker system settings; without them the script does not start. On days when an event does not
happen (far north in summer), that day is skipped.

`get_astro(name, shift)` gives today's time of the event in seconds, like `os.time()`, so a handler
can check whether it is dark:

```lua
if os.time() > get_astro("sunset") or os.time() < get_astro("sunrise") then
    set_state("0_userdata.0.porch", true)
end
```

It returns `nil` on a day the event does not happen.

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

### Objects

```lua
local o = get_object("hue.0.lamp.level")
log.info(o.common.name .. " in " .. (o.common.unit or ""))
```

`get_object(id)` returns the object's `type` and `common`, or `nil`. `native` is left out, and
`system.*` objects cannot be read (user objects there hold password hashes).

### Creating states

```lua
create_state("visitors", 0)                                       -- luascript.0.visitors on instance 0
create_state("0_userdata.0.hall.mode", "off", { role = "text", name = "Hall mode" })
```

`create_state(id, initial, common)` creates a state below `0_userdata.0` or below this instance; a
bare name goes below this instance. It returns `true` when it created the state and `false` when it
already existed, in which case nothing is changed, so it is safe to run on every start. The initial
value is written with `ack = true`. `type` is taken from the initial value unless `common` says
otherwise; `common` may also set `name`, `role`, `unit`, `min`, `max`, `step`, `states`, `desc`, `def`,
`read` and `write`.

## Timers

```lua
local on = false
local blink
blink = set_interval(function()
    on = not on
    set_state("0_userdata.0.lamp", on)
end, 1000)

set_timeout(function()
    clear_timer(blink)
end, 10000)
```

`set_timeout(fn, ms)` runs once, `set_interval(fn, ms)` repeats (at least every 100 ms). Both return
an id for `clear_timer(id)`. All timers stop with the script; a script can have up to 1000 at once.

To stop an interval from inside itself, declare the variable first (`local t` then `t = set_interval(...)`).
In `local t = set_interval(function() clear_timer(t) end, ...)` the `t` inside the function is a different,
empty variable, so `clear_timer` reports an error.
Each run of a timer has the same CPU budget as a handler.

## Messages to other adapters

```lua
send_to("telegram.0", "send", { text = "Door open" })
```

`send_to(instance, command, message)` sends a message and does not wait for an answer.

## Credentials

```lua
send_to("mail.0", "send", { to = "ops@example.com", pass = SECRETS.MailAccount.password })
```

`SECRETS.Name.field` reads the central credential store (admin: Basic settings → Credentials), with
the encrypted fields decrypted. A credential edited in admin is seen at once, without a restart.
`SECRETS` is read-only, and a name or field that does not exist is an error.

Reading credentials is **off by default**: tick "Allow scripts to read the credentials" in the
instance settings. With it off, every script can still run; only reading `SECRETS` fails.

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

`on_stop` handlers run when the script is disabled, edited or the adapter stops. Subscriptions,
schedules and timers are removed for you.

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
