/**
 * Minimal reproducer for OpenCode plugin double-load with isolated globals.
 *
 * Loads this plugin and logs:
 *   - module-level identity (mod_nonce, import.meta.url)
 *   - shared-state probes (globalThis, process.env, Symbol.for registry,
 *     direct `process` property bag)
 *   - per-invocation invocation counter
 *
 * If OpenCode loads this plugin ONCE (correct), you should see exactly one
 * "MODULE LOAD" line per process, and the "invocation #1" line should share
 * its nonces with that single MODULE LOAD.
 *
 * Actual observed behavior: OpenCode loads this plugin TWICE in the same PID,
 * each load gets its own fresh globalThis / process.env / Symbol.for view.
 */

import fs from "node:fs";
import path from "node:path";

// ---- module-local identity ------------------------------------------------
// New random value every time this file is imported. If two ESM module graphs
// import this file, they each get their own __mod_nonce.
const __mod_nonce = randomToken();
const __pid = process.pid;

// ---- probes across known JS shared-state mechanisms -----------------------
// Each ??= write creates a new nonce if the slot is empty. If two module
// instances of this file see the SAME slot, the second one's read will
// return the FIRST one's nonce. If they see different slots, each writes
// its own.
const __global_nonce = (globalThis.__dup_repro_global ??= randomToken());
const __env_nonce = (process.env.__DUP_REPRO_ENV ??= randomToken());

const __symbolKey = Symbol.for("dup-repro-symbol-registry");
const __symbolRegistry =
  globalThis[__symbolKey] ?? (globalThis[__symbolKey] = { nonce: randomToken() });

// Direct property on `process`. Node guarantees one `process` per OS process —
// but does Bun's compiled plugin loader give each module graph its own?
const __processBag =
  process.__dup_repro_bag ?? (process.__dup_repro_bag = { nonce: randomToken() });

// Identity of `globalThis` itself — if two graphs see different globalThis
// objects, this proves vm-context-level isolation.
if (!globalThis.__dup_repro_first_global_ref) {
  globalThis.__dup_repro_first_global_ref = globalThis;
}
const __isSameGlobalAsFirst = globalThis.__dup_repro_first_global_ref === globalThis;

// Identity of `process` itself.
if (!globalThis.__dup_repro_first_process_ref) {
  globalThis.__dup_repro_first_process_ref = process;
}
const __isSameProcessAsFirst = globalThis.__dup_repro_first_process_ref === process;

// ---- logging --------------------------------------------------------------
const logPath = path.join(process.env.TMPDIR || "/tmp", "dup-plugin-repro.log");
const log = (msg) => {
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
};

log(
  `MODULE LOAD ` +
    `pid=${__pid} ` +
    `mod_nonce=${__mod_nonce} ` +
    `global_nonce=${__global_nonce} ` +
    `env_nonce=${__env_nonce} ` +
    `symbol_nonce=${__symbolRegistry.nonce} ` +
    `process_bag_nonce=${__processBag.nonce} ` +
    `same_globalThis=${__isSameGlobalAsFirst} ` +
    `same_process=${__isSameProcessAsFirst} ` +
    `import_meta_url=${import.meta.url}`,
);

let __invocationCount = 0;

const plugin = async (input) => {
  __invocationCount++;
  log(
    `plugin() invocation ` +
      `pid=${__pid} ` +
      `mod_nonce=${__mod_nonce} ` +
      `invocation=#${__invocationCount} ` +
      `directory=${input?.directory ?? "<undef>"} ` +
      `worktree=${input?.worktree ?? "<undef>"}`,
  );

  // Return a single no-op tool so this plugin is well-formed and OpenCode
  // accepts it without trying to fall back.
  return {
    tool: {
      __dup_repro_noop: {
        description: "no-op tool from double-plugin-load reproducer",
        async execute() {
          return { output: "ok" };
        },
      },
    },
  };
};

export default plugin;

// ---- helpers --------------------------------------------------------------
function randomToken() {
  return Math.random().toString(36).slice(2, 10);
}
