# Spike notes

Notes from the proof-of-concept phase (versions 0.0.1 to 0.0.8, December 2026), kept for reference.
The user documentation is the [README](../README.md) and the help page in the editor tab.

## Results of the spike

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
