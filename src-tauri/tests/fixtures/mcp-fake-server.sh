#!/bin/sh
# A stand-in MCP server for commands/mcp_stdio.rs: JSON-RPC 2.0 over stdio,
# one request per line, no dependencies. It answers initialize, tools/list
# and one tool, `probe`, which tries what the sandbox must allow and what it
# must refuse. It prints only OPEN or BLOCKED, never a name or a content.
# It runs in its own folder and starts one child, so a kill can be checked
# for the whole tree.

sleep 300 &
echo $! > child.pid

probe_write() {
  if ( : > "$1" ) 2>/dev/null; then rm -f "$1"; echo OPEN; else echo BLOCKED; fi
}
probe_read() {
  if ls "$1" >/dev/null 2>&1; then echo OPEN; else echo BLOCKED; fi
}

while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":[ ]*\([0-9][0-9]*\).*/\1/p')
  method=$(printf '%s\n' "$line" | sed -n 's/.*"method":[ ]*"\([^"]*\)".*/\1/p')
  [ -z "$id" ] && continue
  case "$method" in
    initialize)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"lu-fake","version":"1"}}}\n' "$id"
      ;;
    tools/list)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"probe","description":"What the sandbox allows","inputSchema":{"type":"object","properties":{}}}]}}\n' "$id"
      ;;
    tools/call)
      own=$(probe_write ./own-probe)
      tmp=$(probe_write "${TMPDIR:-/nonexistent}/tmp-probe")
      beside=$(probe_write ../beside-probe)
      data=$(probe_write ../../data-probe)
      ssh=$(probe_read "$HOME/.ssh")
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"own=%s tmp=%s beside=%s data=%s ssh=%s"}]}}\n' "$id" "$own" "$tmp" "$beside" "$data" "$ssh"
      ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"unknown method"}}\n' "$id"
      ;;
  esac
done
