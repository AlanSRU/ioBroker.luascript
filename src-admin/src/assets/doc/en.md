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

`schedule` returns an id. `clear_schedule(id)` cancels that schedule, for example to plan again when a
setting changes:

```lua
local job
local function plan()
    if job then clear_schedule(job) end
    job = schedule(get_state("0_userdata.0.wake_cron").val, wake_up)
end
on({ id = "0_userdata.0.wake_cron", change = "ne" }, plan)
plan()
```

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

`get_astro(name, shift, days)` gives the time of the event in seconds, like `os.time()`, so a handler
can check whether it is dark. `days` picks another day: `1` is tomorrow, `-1` yesterday (default today).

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

A bare name such as `"visitors"` means a state below the running instance (`luascript.0.visitors`
on instance 0), in `get_state`, `set_state`, `get_object`, `on` and `create_state` alike. An id that
starts with an instance (`hue.0.…`, `0_userdata.0.…`, `alias.0.…`) is used as it is. Patterns with
`*` are never changed, so `on("*.temperature", fn)` still matches across the whole system.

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

## JSON

```lua
local cfg = json.decode(get_state("0_userdata.0.settings").val)
set_state("0_userdata.0.settings", json.encode({ on = true, level = 40 }))
```

`json.decode` turns JSON text into tables: arrays count from 1, and `null` becomes `nil` (so it leaves
a hole in a list, and the key disappears from an object). Text that isn't valid JSON is an error; use
`pcall(json.decode, text)` when the text may be broken. `json.encode` writes a table with
keys 1..n as an array and anything else as an object; an empty table becomes `{}`.

## Messages to other adapters

```lua
send_to("telegram.0", "send", { text = "Door open" })
```

`send_to(instance, command, message)` sends a message and does not wait for an answer.

```lua
local reply = send_to_wait("sql.0", "query", "SELECT COUNT(*) AS n FROM datapoints")
log.info("rows: " .. tostring(reply.result[1].n))
```

`send_to_wait(instance, command, message, timeout_ms)` sends the message and waits for the reply,
which it returns. It waits 10 s unless you give a timeout (30 s at most); no reply in time is an
error, which `pcall` can catch. The wait does not count as CPU time.

## HTTP

```lua
local r = http.get("https://api.example.com/temperature", { timeout = 5000 })
if r.status == 200 then
    set_state("outside.temperature", json.decode(r.body).value, true)
end

http.post("http://192.168.1.20/api/scene", { scene = "evening" })   -- a table is sent as JSON
http.request{ method = "PUT", url = "http://192.168.1.20/api/x", headers = { ["X-Key"] = "..." }, body = "raw" }
```

HTTP is **off by default**: tick "Allow scripts to make HTTP requests" in the instance settings and
list the hosts scripts may reach under "Allowed hosts", one per line: `api.example.com`,
`192.168.1.20:8080` (only that port), or `*.example.com` (every subdomain). A host that is not on the
list is an error.

Each call returns `{ status, headers, body }`. Any status, 404 or 500 included, is an answer; a
refused host, a timeout or a failed connection is an error. `headers` has lower-case names and `body`
is text, at most 1 MB. Redirects are not followed: a 3xx comes back with `r.headers.location`, and a
request to that address is checked against the list like any other. The timeout is 10 s unless you
give one (30 s at most), and the wait does not count as CPU time.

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

## Coming from JavaScript

| JavaScript adapter | Lua |
|---|---|
| `on('id', obj => {...})` (fires only when the value changes) | `on({ id = "id", change = "ne", q = 0 }, function(event) ... end)` |
| `on({ id, change: 'ne', ack: false }, ...)` | `on({ id = "...", change = "ne", ack = false, q = 0 }, ...)` |
| `on({ id: [a, b] }, ...)` | `on({ id = { a, b } }, ...)` |
| `valGt: 5`, `oldVal: 1`, `channelName: 'x'` | `val_gt = 5`, `old_val = 1`, `channel_name = "x"` (snake_case) |
| `on({ enumName: 'Kitchen' }, ...)` | `on({ enum_name = "Kitchen" }, ...)` |
| `obj.state.val`, `obj.oldState.val` | `event.state.val`, `event.old_state.val` (`old_state` may be `nil`) |
| `obj.common.name`, `obj.channelName`, `obj.enumNames` | `event.name`, `event.channel_name`, `event.enum_names` |
| `schedule('0 7 * * *', fn)` | `schedule("0 7 * * *", fn)` |
| `schedule({ astro: 'sunset', shift: 15 }, fn)` | `schedule({ astro = "sunset", shift = 15 }, fn)` |
| `getAstroDate('sunset')`, `getAstroDate('sunset', date)` | `get_astro("sunset")`, `get_astro("sunset", 0, days)` (seconds) |
| `const s = schedule(...)`; `clearSchedule(s)` | `local s = schedule(...)`; `clear_schedule(s)` |
| `JSON.parse(text)`, `JSON.stringify(v)` | `json.decode(text)`, `json.encode(v)` |
| `compareTime(...)`, `isAstroDay()` | `os.time() > get_astro("sunset")` |
| `getState(id).val` | `get_state(id).val` (`nil` if it does not exist; check before `.val`) |
| `existsState(id)` | `get_state(id) ~= nil` |
| `setState(id, val, ack)` | `set_state(id, val, ack)` |
| `createState(id, initial, common)` | `create_state(id, initial, common)` (only below `0_userdata.0` or this instance) |
| `getObject(id)` | `get_object(id)` (`type` and `common` only) |
| `sendTo(instance, command, message)` | `send_to(instance, command, message)` |
| `sendTo(instance, command, message, reply => {...})` | `local reply = send_to_wait(instance, command, message)` |
| `httpGet(url, (err, res) => {...})` | `local r = http.get(url)` (hosts on the allow list only) |
| `setTimeout(fn, ms)` / `clearTimeout(t)` | `set_timeout(fn, ms)` / `clear_timer(t)` |
| `setInterval(fn, ms)` / `clearInterval(t)` | `set_interval(fn, ms)` / `clear_timer(t)` |
| `onStop(fn)` | `on_stop(fn)` |
| `log(msg)`, `log(msg, 'warn')` | `log.info(msg)`, `log.warn(msg)` |
| `SECRETS.Name.field` | `SECRETS.Name.field` (switched off unless the instance setting allows it) |
| `` `${a} is ${b}` `` | `a .. " is " .. tostring(b)` or `string.format("%s is %s", a, b)` |
| `arr.length`, `arr[0]` | `#arr`, `arr[1]` (tables count from 1) |
| `a === b`, `a !== b`, `!a`, `a && b` | `a == b`, `a ~= b`, `not a`, `a and b` |
| `null`, `undefined` | `nil` (and only `nil` and `false` count as false: `0` and `""` are true) |

Things to watch for:

- **Lua's `on("id", fn)` fires on every write.** The javascript adapter's `on('id', fn)` fires only when the
  value changes, and every javascript trigger also skips writes with a bad quality (`q: 0` unless you say
  otherwise). Add `change = "ne"` and `q = 0` to get the same behaviour.
- **Only `nil` and `false` are false.** `if state.val then` is true for `0` and `""`, unlike JavaScript.
- **Lists start at 1.** `for i, v in ipairs(list)` walks a list; `for k, v in pairs(t)` walks any table.
- **Concatenate with `..`**, and call `tostring()` on numbers, booleans and `nil` first: `"x=" .. nil` is an error.
- **`local` everywhere.** A variable without `local` is global to the script (not to other scripts).
- **A function cannot see its own `local` while it is being defined:** declare first (`local t`), then assign
  (`t = set_interval(...)`) when a timer needs to clear itself.
- **No `$()` selectors, files, `exec` or `require`.** Use an enum trigger instead of `$()`. HTTP only
  reaches the hosts on the instance's allow list.

## What is not available

The sandbox has no `io`, `os.execute`, `require`, `debug`, `dofile`, `loadfile` or precompiled
bytecode. `os` offers only `time`, `clock`, `date` and `difftime`. `load` accepts text only.

## Limits

| Setting | Default | Range |
|---|---|---|
| CPU time per run | 200 ms | 10–10000 ms |
| Memory per script | 8 MB | 1–256 MB |

"Per run" is one handler call, or one stretch between two waits (`get_state`, `http`,
`send_to_wait` ...). A handler that waits longer than 60 s in total is stopped as well.
