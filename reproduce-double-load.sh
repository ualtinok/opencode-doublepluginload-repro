#!/usr/bin/env bash
set -euo pipefail

rm -f /tmp/dup-plugin-repro.log /tmp/opencode-double-load.stdout /tmp/opencode-double-load.stderr

printf '%s\n' '=== OpenCode version ==='
opencode --version

printf '%s\n' '=== Minimal OpenCode config ==='
cat /root/.config/opencode/opencode.jsonc

printf '%s\n' '=== Starting OpenCode TUI briefly ==='
printf '%s\n' 'The process is stopped after the duplicate module loads are observed.'
opencode /work/project --print-logs \
  > /tmp/opencode-double-load.stdout \
  2> /tmp/opencode-double-load.stderr &
opencode_pid=$!

for _ in $(seq 1 80); do
  if [ -s /tmp/dup-plugin-repro.log ] && [ "$(grep -c 'MODULE LOAD' /tmp/dup-plugin-repro.log || true)" -ge 2 ]; then
    break
  fi
  if ! kill -0 "$opencode_pid" 2>/dev/null; then
    break
  fi
  sleep 0.25
done

kill "$opencode_pid" 2>/dev/null || true
sleep 1
kill -9 "$opencode_pid" 2>/dev/null || true
set +e
wait "$opencode_pid" 2>/dev/null
status=$?
set -e
printf 'opencode exit status: %s\n' "$status"

printf '%s\n' '=== OpenCode startup/plugin lines ==='
grep -E 'version=|process_role=|creating instance|bootstrapping|loading plugin|loading tui plugin' \
  /tmp/opencode-double-load.stderr || true

printf '%s\n' '=== Reproducer plugin log ==='
if [ ! -s /tmp/dup-plugin-repro.log ]; then
  printf '%s\n' 'ERROR: /tmp/dup-plugin-repro.log was not created.'
  printf '%s\n' '--- opencode stderr tail ---'
  tail -80 /tmp/opencode-double-load.stderr || true
  exit 1
fi
cat /tmp/dup-plugin-repro.log

module_count=$(grep -c 'MODULE LOAD' /tmp/dup-plugin-repro.log || true)
invocation_count=$(grep -c 'plugin() invocation' /tmp/dup-plugin-repro.log || true)
unique_mod_count=$(grep 'MODULE LOAD' /tmp/dup-plugin-repro.log \
  | sed -n 's/.*mod_nonce=\([^ ]*\).*/\1/p' \
  | sort -u \
  | wc -l \
  | tr -d ' ')

printf '%s\n' '=== Summary ==='
printf 'MODULE LOAD lines: %s\n' "$module_count"
printf 'plugin() invocation lines: %s\n' "$invocation_count"
printf 'unique module nonces: %s\n' "$unique_mod_count"

if [ "$module_count" -ge 2 ] && [ "$unique_mod_count" -ge 2 ]; then
  printf '%s\n' 'REPRODUCED: one configured server plugin was loaded in multiple isolated module graphs.'
  exit 0
fi

printf '%s\n' 'NOT REPRODUCED: expected at least two MODULE LOAD lines with different mod_nonce values.'
exit 1
