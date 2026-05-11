# OpenCode plugin double-load reproducer

A ~100-line reproducer showing that **OpenCode loads a single server plugin
twice in the same process**, with each load receiving its own isolated
`globalThis`, `process.env`, and `Symbol.for` registry. This breaks any
plugin that needs to be a singleton inside an OpenCode process (e.g. plugins
that spawn a long-lived child process, bind a local TCP port, or keep
in-memory state shared across tool calls).

The reproducer is a trivially small plugin — it does not import OpenCode
APIs, does not register tools, does not call anything async during init.
The duplicate load reproduces anyway.

> Originally surfaced while debugging duplicate `aft` subprocesses spawned by
> [`@cortexkit/aft-opencode`](https://github.com/cortexkit/aft).

## TL;DR

- OpenCode calls the plugin's `plugin(input)` function **twice** per process,
  not once.
- The two calls run in **two separate ESM module graphs** (verified via
  fresh module-local consts each time).
- The two graphs **do not share any JS-land state**: `globalThis`,
  `process.env`, `globalThis[Symbol.for(...)]`, and direct property
  installation on `process` are **all isolated** between them.
- Bun's compiled-binary OpenCode runtime appears to load each plugin into its
  own VM context (similar to `vm.Module` or worker-thread isolates).
- This affects **every plugin author**, not just one specific plugin. It is
  reproducible with the smallest possible plugin function (`async () => ({ tool: {} })`).

## Why this matters

Many real-world OpenCode plugins keep singletons in their module scope or on
`globalThis`:

- a connection pool to an external service
- a child-process worker (`spawn(...)`)
- a local HTTP/TCP server (port file written to disk)
- a cache of expensive computations
- timers / debouncers

When OpenCode loads the same plugin twice with isolated globals, every one of
these patterns silently breaks:

- two child processes are spawned instead of one
- two servers race for the same port file
- caches do not hit each other
- every hook callback (`tool.execute.after`, `event`, etc.) fires twice
- two timers / debouncers compete

There is no in-process synchronization primitive in JS land that survives
this isolation — see [Evidence](#evidence) below. Plugin authors are forced
to reach for **filesystem locks** or accept the duplication. This is bad
ergonomics for what should be a single-process plugin contract.

## How to reproduce

### Docker one-command repro

The Dockerfile builds an isolated image with OpenCode and this repository copied
to `/repro`. It writes a minimal config containing exactly one plugin:

```jsonc
{
  "plugin": [
    "file:///repro"
  ]
}
```

Run:

```bash
docker build -t opencode-doublepluginload-repro .
docker run --rm opencode-doublepluginload-repro
```

The container starts OpenCode briefly, prints `/tmp/dup-plugin-repro.log`, and
exits successfully only when it sees at least two `MODULE LOAD` lines with
different `mod_nonce` values.

### Manual repro

#### 1. Add this plugin to your OpenCode config

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugin": [
    "file:///absolute/path/to/opencode-doublepluginload-repro"
  ]
}
```

(Adjust path to wherever you cloned this repo.)

#### 2. Clear the log

```bash
rm -f "${TMPDIR:-/tmp}/dup-plugin-repro.log"
# or
bun run clean-log
```

#### 3. Start OpenCode

Open OpenCode in any project. No additional commands required — duplicate
load happens at plugin init.

#### 4. Read the log

```bash
cat "${TMPDIR:-/tmp}/dup-plugin-repro.log"
# or
bun run show-log
```

## Expected vs actual output

### ✅ Expected (single load)

One `MODULE LOAD` line, one `plugin() invocation` line:

```
[<timestamp>] MODULE LOAD pid=12345 mod_nonce=abcd1234 global_nonce=xy global_nonce=xy ...
[<timestamp>] plugin() invocation pid=12345 mod_nonce=abcd1234 invocation=#1 directory=/path/to/project ...
```

Or, if OpenCode reasonably calls `plugin(input)` once per project workspace
in a multi-project view, multiple `plugin() invocation` lines but all
sharing the **same `mod_nonce`** (because the module is loaded once and the
exported function is reused):

```
[t0] MODULE LOAD       pid=12345 mod_nonce=abcd1234 ...
[t1] plugin() invocation pid=12345 mod_nonce=abcd1234 invocation=#1 directory=/proj-a ...
[t2] plugin() invocation pid=12345 mod_nonce=abcd1234 invocation=#2 directory=/proj-b ...
```

### ❌ Actual (observed double load)

Two `MODULE LOAD` lines in the same PID with **different module nonces**,
**different global nonces**, **different env nonces**, **different symbol
nonces**, and `same_globalThis=false` / `same_process=false`:

Sample observed against OpenCode 1.14.x:

```
[2026-05-11T11:55:55.249Z] MODULE LOAD pid=73147 mod_nonce=xh24o2 global_nonce=aupbx0 env_nonce=dr2lsk symbol_nonce=0mwqu3 process_bag_nonce=... same_globalThis=... same_process=... import_meta_url=file:///.../src/index.js
[2026-05-11T11:55:55.310Z] plugin() invocation pid=73147 mod_nonce=xh24o2 invocation=#1 directory=/Users/me/proj ...
[2026-05-11T11:56:01.053Z] MODULE LOAD pid=73147 mod_nonce=1t5vmi global_nonce=vcnhp9 env_nonce=7ab9jm symbol_nonce=odehth process_bag_nonce=... same_globalThis=... same_process=... import_meta_url=file:///.../src/index.js
[2026-05-11T11:56:01.108Z] plugin() invocation pid=73147 mod_nonce=1t5vmi invocation=#1 directory=/Users/me/proj ...
```

Things to notice:

| Field | First load | Second load | Conclusion |
| --- | --- | --- | --- |
| `pid` | 73147 | 73147 | Same OS process |
| `mod_nonce` | `xh24o2` | `1t5vmi` | Module re-evaluated — **two ESM graphs** |
| `global_nonce` | `aupbx0` | `vcnhp9` | `globalThis.xxx ??= ...` ran twice — globals **NOT shared** |
| `env_nonce` | `dr2lsk` | `7ab9jm` | `process.env.XXX ??= ...` ran twice — env **NOT shared** |
| `symbol_nonce` | `0mwqu3` | `odehth` | `globalThis[Symbol.for(...)] ??= ...` ran twice — Symbol-keyed registry **NOT shared** |
| `import_meta_url` | same | same | Bun resolves to the same file URL, then loads it as two separate modules |
| `invocation` | `#1` | `#1` | Each module has its own invocation counter starting at 1 |

The `same_globalThis` / `same_process` fields in newer log lines report
whether the current module's `globalThis`/`process` reference equals the
reference that any previously-loaded instance wrote into its own
`globalThis.__dup_repro_first_*_ref`. Interpretation:

- If the two slots are isolated (as observed), each module sees its own
  `globalThis` for the first time, so each one writes its own reference
  and then reads it back — both rows independently report `true`. This is
  not a sign of sharing; it is a consequence of the isolation itself.
- If the two slots WERE shared, the second load would see the first's
  reference and compare it against its own — in which case `false` here
  would directly prove different `globalThis` objects.

## Evidence

See `src/index.js` for the probe code. It tests:

- `globalThis.__dup_repro_global` via `??=`
- `process.env.__DUP_REPRO_ENV` via `??=`
- `globalThis[Symbol.for("dup-repro-symbol-registry")]` via `??=`
- direct `process.__dup_repro_bag` property
- `globalThis === <stored-first-globalThis>` reference identity
- `process === <stored-first-process>` reference identity

**All of `globalThis`, `process.env`, and `Symbol.for`-keyed registry slots
are isolated** between the two module graphs. There is no in-process state
that the second load can see from the first.

This was verified against:

- OpenCode `~1.14.x` (Bun-compiled binary, macOS arm64)
- a 5-plugin config (so this is not a "first plugin in list" or "alone"
  artifact; the trivial reproducer here loads twice exactly the same way
  alongside other plugins that also load twice)

## What we'd like

Either:

1. **Single-load semantics**: load the plugin once per OpenCode process and
   call `plugin(input)` once with the right context. If you need per-project
   `tool`/`hook` registrations, pass project info as input to a single
   `plugin()` call, or expose a separate `plugin.forDirectory(input)` API
   the plugin can implement.
2. **Documented multi-load semantics** + a **shared-state API** the plugin
   can opt into. For example, an `api.global` namespace that survives plugin
   isolation, or an explicit `api.singleton(key, factory)` helper that
   returns the same instance to every load in the same process.

Either is fine. The current state — multiple loads with no shared-state
escape hatch — forces plugin authors to use filesystem locks just to spawn
one subprocess per project, which is not great.

## Files

- `src/index.js` — the reproducer plugin (one file, ~100 lines)
- `package.json` — declares `oc-plugin: ["server"]`
- `README.md` — this document

## Cleanup after reproducing

Remove the plugin entry from your OpenCode config:

```jsonc
{
  "plugin": [
    // remove this line:
    // "file:///absolute/path/to/opencode-doublepluginload-repro"
  ]
}
```

Optionally remove the log file:

```bash
rm -f "${TMPDIR:-/tmp}/dup-plugin-repro.log"
```
