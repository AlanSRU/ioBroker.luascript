![Logo](admin/luascript.png)

# ioBroker.luascript

[![NPM version](https://img.shields.io/npm/v/iobroker.luascript.svg)](https://www.npmjs.com/package/iobroker.luascript)
[![Downloads](https://img.shields.io/npm/dm/iobroker.luascript.svg)](https://www.npmjs.com/package/iobroker.luascript)
![Number of Installations](https://iobroker.live/badges/luascript-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/luascript-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.luascript.png?downloads=true)](https://nodei.co/npm/iobroker.luascript/)

**Tests:** ![Test and Release](https://github.com/AlanSRU/ioBroker.luascript/workflows/Test%20and%20Release/badge.svg)

## Lua script engine for ioBroker

Write ioBroker logic scripts in [Lua](https://www.lua.org/). It works like the `javascript` and
`python` script engines: scripts react to state changes, run on schedules and sun times, and read and
write states. They are edited in their own "Lua scripts" tab in admin.

What makes it different is that **every script runs in its own Lua state, with its own CPU budget
and memory cap**. In the `javascript` adapter all scripts share one process and one event loop, so a
single endless loop or memory leak stalls or restarts all of them. Here, a script that runs too long
or uses too much memory is stopped on its own, its problem is reported in a state, and every other
script carries on.

```lua
on({ id = "hue.0.hall.motion", val = true, change = "ne" }, function(e)
    if os.time() > get_astro("sunset") then
        set_state("hue.0.hall.lamp.on", true)
        log.info("hall light on after motion")
    end
end)

schedule({ astro = "sunrise", shift = 30 }, function()
    set_state("hue.0.hall.lamp.on", false)
end)
```

## Requirements

- js-controller 7.2.2 or newer (8.x tested)
- admin 7.6.20 or newer
- Node.js 22 or newer

Lua itself is built in (Lua 5.4 compiled to WebAssembly through [wasmoon](https://github.com/ceifa/wasmoon)),
so nothing has to be installed on the host.

## Settings

| Setting | Default | What it does |
|---|---|---|
| CPU time per run | 200 ms (10–10000) | How long one handler, schedule or script body may run before the script is stopped. Waiting for `get_state` is not counted. |
| Memory per script | 8 MB (1–256) | The most memory one script may use. |
| Allow scripts to read the credentials | off | Lets scripts read the central credential store through `SECRETS`. The `javascript` and `python` engines allow this by default; here it has to be switched on. |
| Allow scripts to make HTTP requests | off | Lets scripts use `http.get`, `http.post` and `http.request`. |
| Allowed hosts | empty | The hosts those requests may reach, one per line: `api.example.com`, `192.168.1.20:8080` (that port only) or `*.example.com` (every subdomain). Nothing else can be reached, and redirects are not followed. |

Several instances can run side by side, for example one with tight limits and one with generous
ones. Each instance runs the scripts assigned to it in the editor.

## Writing scripts

Open the **Lua scripts** tab in admin. It has a script tree with folders, an editor with Lua
highlighting, completions and a syntax check as you type, a state picker, a cron editor, and a log pane
per script. The **help** button opens the full API reference, including a table for people coming from
the `javascript` adapter.

The API in short:

| Area | Functions |
|---|---|
| Triggers | `on(id, fn)`; `on({ id = ..., change = "ne", ack = true, val_gt = 25, ... }, fn)`; `on({ enum_name = "Living room" }, fn)` for every state in a room or function |
| Event | `e.id`, `e.state`, `e.old_state`, `e.name`, `e.common`, `e.channel_id`/`_name`, `e.device_id`/`_name`, `e.enum_ids`/`_names` |
| Schedules | `schedule("0 7 * * *", fn)` (cron, optional seconds); `schedule({ astro = "sunset", shift = -15 }, fn)`; `clear_schedule(id)` |
| Sun times | `get_astro("sunset", shift, days)`: seconds, to compare with `os.time()` |
| States | `get_state(id)`, `set_state(id, val, ack)`, `create_state(id, initial, common)`, `get_object(id)` |
| Timers | `set_timeout(fn, ms)`, `set_interval(fn, ms)`, `clear_timer(id)` |
| Messages | `send_to(instance, command, message)`; `send_to_wait(instance, command, message, timeout_ms)` returns the reply |
| HTTP | `http.get(url, opts)`, `http.post(url, body, opts)`, `http.request{ method, url, headers, body, timeout }`: `{ status, headers, body }`, allowed hosts only |
| Other | `json.decode`/`json.encode`, `SECRETS.Name.field`, `log.info/warn/error/debug`, `on_stop(fn)` |

A bare name such as `"visitors"` means a state below the running instance (`luascript.0.visitors`).
`create_state` creates states only below `0_userdata.0` or the running instance.

Trigger conditions use the same names as the `python` engine (`change`, `val`, `ack`, `q`, `from`,
`ts`, `lc`, with `_ne`/`_gt`/`_ge`/`_lt`/`_le` and `old_` variants). A misspelt condition stops the
script at start with a hint, so it can't turn into a trigger that fires on everything.

## Limits and the sandbox

- **CPU:** a handler that runs longer than its budget is stopped, along with its script. The budget
  applies to each stretch of work, so waiting for the database, an HTTP answer or a reply does not count.
  A handler that waits for more than 60 s in total is stopped as well. When the overrun happens inside a coroutine the script
  created itself, and the script catches the error from `coroutine.resume`, only that coroutine is
  stopped: the script carries on and no problem is reported.
- **What the CPU budget cannot interrupt:** a single library call, such as a very slow `string.find`
  pattern, runs to its end, and so does `__gc` cleanup code. Keep patterns simple on long text.
- **Memory:** a script that grows past its cap is stopped.
- **What scripts cannot do:** read or write files, run programs, load modules (`require`), reach any
  host that is not on the HTTP allow list (none, unless HTTP is switched on), or reach into the
  adapter's JavaScript. `os` offers only `time`, `clock`, `date` and
  `difftime`. Scripts talk to the rest of the system through states, `send_to` and the functions above.

The limits and the sandbox protect your system from runaway and buggy scripts. They are not designed
as a security boundary for code from people you don't trust: like every script engine, a script can
switch anything the adapter can switch.

## Script status

Each script gets a state `luascript.<instance>.scriptProblem.<name>`. It is `true` while the script is
stopped because it failed to start, threw an error at the top level or went over a limit, and `false`
once it runs again. The script stays enabled, so fixing and saving it is enough to bring it back. The
log says which limit was hit.

## Known limitations

- No file access, and HTTP only to the hosts on the allow list. Responses are limited to 1 MB.
- No history queries and no `$()`-style selectors; enum triggers cover rooms and functions.
- Lua counts from 1, and `nil` ends a list. `json.decode` turns `null` into `nil`.

## Credits

The editor tab is the [ioBroker.python](https://github.com/ioBroker/ioBroker.python) editor
(MIT, © 2026 Denis Haev), copied from a pinned release with only the Lua-specific parts
replaced (see `src-admin/upstream.json`). Sun times come from [suncalc2](https://www.npmjs.com/package/suncalc2), as in the
`javascript` adapter, and cron schedules from [croner](https://github.com/hexagon/croner).

The icon is the [Lua logo](https://www.lua.org/images/), unmodified. Graphic design by Alexandre
Nakonechnyj, © 1998 Lua.org, free to use under the terms on that page.

Notes from the proof-of-concept phase, including the wasmoon findings, are in
[docs/spike-notes.md](docs/spike-notes.md).

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**

- (Alan Paris) Initial release: Lua scripts with their own CPU and memory limits, trigger conditions,
  enum triggers, cron and astro schedules, timers, JSON, credentials, replies from `send_to_wait`,
  HTTP to allowed hosts (off by default), and an editor tab in admin

## License

MIT License

Copyright (c) 2026 Alan Paris <alan.paris@scottish.rugby>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

The editor tab in `src-admin/` is derived from ioBroker.python and keeps its MIT licence
(`src-admin/LICENSE`).
