---
name: verify
description: Verify grocery-shopping-mcp by running the Worker locally and calling its real MCP tools (stores, product search, shopping lists, households, meal plans, cart) against a stubbed Kroger, then driving the MCP App views in a browser. Use before shipping a change to tools, cart safety, auth, storage or views; skip for docs-only or test-only changes.
---

# Verify grocery-shopping-mcp

`pnpm check` covers the suites. This drives the real Worker over MCP with an empty local D1. `test/verify/` supplies fake tokens and stubs Kroger, Auth's signing key and Auth's Kroger tokens, so no cart is real and no secrets are needed.

Run everything from the repository root in one zsh or bash shell. Needs `pnpm`, `npm`, `jq`, `lsof` and Google Chrome.

## Launch

The run builds a copy of your working tree, without ignored files, `.dev.vars` or `.env*`, in a folder of its own, with an empty home folder and none of your shell's variables. Runs use separate ports, storage and Worker registries. Only this step uses the network, for packages.

```sh
REPO=$PWD NAME=verify.grocery-shopping-mcp URL= VIEWS= CHECKED= PROXY_PORT= SUMS= SHOPPERS=0 SHOPPER= ZIP=10000 EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}
RUN=$(mktemp -d) && RUN=$(cd "$RUN" && pwd -P) || RUN=
COPY=$RUN/app
clean_env() { [ -n "$RUN" ] && env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 HUSKY=0 WRANGLER_SEND_METRICS=false CF_SEND_TELEMETRY=false CLOUDFLARE_CF_FETCH_ENABLED=false CLOUDFLARE_DEV_REGISTRY_PATH="$RUN/registry" MCP_STORAGE_DIR="$RUN/inspector" PORTLESS_STATE_DIR="$RUN/portless" PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT="$PROXY_PORT" "$@" < /dev/null; }
list_sources() { (cd "${REPO:?}" && comm -23 <(git -c core.quotePath=false ls-files -co --exclude-standard | sort -u) <(git -c core.quotePath=false ls-files -d | sort -u) | grep -vE '(^|/)(\.env|\.dev\.vars)[^/]*$|^\.agents/skills/e2e$'); }
sum_sources() { list_sources | grep -vxF '.claude/skills/verify' | (cd "${1:?}" && [ "$(readlink .claude/skills/verify)" = ../../.agents/skills/verify ] && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
unused_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
run_portless() { clean_env "$COPY/node_modules/.bin/portless" "$@"; }
serve_copy() { cd "$COPY" && run_portless run --no-worktree --name "$1" node_modules/.bin/vite --config "$2"; }
wait_for() { local i; for i in $(seq 240); do sleep 0.5; clean_env curl -q -sf -m 10 -o /dev/null "$1" && return 0; kill -0 "$2" || return 1; done; return 1; }
launch() {
  [ -n "$RUN" ] && [ -n "$EVIDENCE" ] && grep -qs '"name": "ai-shopping-mcp"' "$REPO/package.json" || { echo "STOP: not in the repository root, or no temporary folder"; return 1; }
  mkdir -p "$EVIDENCE" || return 1
  printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" > "$RUN/.verify-run" && : > "$RUN/ports" && mkdir "$RUN/home" "$COPY" || return 1
  SUMS=$(sum_sources "$REPO") && [ -n "$SUMS" ] && list_sources | tar -C "$REPO" -cf "$RUN/copy.tar" -T - && tar -xf "$RUN/copy.tar" -C "$COPY" || return 1
  (cd "$COPY" && clean_env pnpm install --frozen-lockfile && clean_env pnpm build:views && clean_env pnpm db:migrate:local && clean_env npm install --silent --prefix "$RUN/cli" @modelcontextprotocol/inspector@2.20.0 @playwright/cli@0.1.27) > "$EVIDENCE/build.log" 2>&1 || return 1
  PROXY_PORT=$(unused_port) && [ -n "$PROXY_PORT" ] || return 1
  echo "$PROXY_PORT" > "$RUN/ports" || return 1
  URL=http://$NAME.localhost:$PROXY_PORT VIEWS=http://views.$NAME.localhost:$PROXY_PORT
  serve_copy $NAME test/verify/vite.config.ts > "$EVIDENCE/worker.log" 2>&1 & local worker=$!
  wait_for "$URL/" $worker || return 1
  serve_copy views.$NAME vite.views.config.ts > "$EVIDENCE/views.log" 2>&1 & local views=$!
  wait_for "$VIEWS/preview.html" $views
}
printf 'RUN=%q REPO=%q EVIDENCE=%q\n' "$RUN" "$REPO" "$EVIDENCE"; launch; echo "launch $?"
```

`launch 0` means that both servers answer; Doctor proves that they are this app. Otherwise read the logs in `$EVIDENCE`, clean up and stop. After an edit: Clean up, then Launch, Helpers and Doctor again.

## Helpers

Paste [the shared helpers](features/README.md#helpers) in the same shell before Doctor.

## Doctor

```sh
server_is_ours() {
  local route server
  route=$(run_portless list --json | jq -er --arg h "$1.localhost" '.routes[] | select(.hostname == $h) | "\(.pid) \(.port)"') && ps -ww -o command= -p "${route% *}" | grep -qF "$RUN/" &&
    echo "${route#* }" >> "$RUN/ports" && server=$(lsof -nP -t -iTCP:"${route#* }" -sTCP:LISTEN) && [ -n "$server" ] && [ "$(lsof -nP -a -p "$server" -d cwd -Fn | grep '^n')" = "n$COPY" ] &&
    [ "$(lsof -nP -iTCP:"${route#* },$PROXY_PORT" -sTCP:LISTEN -Fn | grep '^n' | sort -u | grep -vE '^n(127\.0\.0\.1|\[::1\]):' | wc -l | tr -d ' ')" = 0 ] && echo "$1 is ours, on this machine only"
}
checks() {
  local proxy
  run_portless doctor > "$EVIDENCE/portless.txt" && grep -q "PID file points to the responding proxy" "$EVIDENCE/portless.txt" && proxy=$(lsof -nP -t -iTCP:"$PROXY_PORT" -sTCP:LISTEN | sort -u) && [ -n "$proxy" ] && [ "$proxy" = "$(cat "$RUN/portless/proxy.pid")" ] && echo "proxy is ours" &&
    server_is_ours "$NAME" && server_is_ours "views.$NAME" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sum_sources "$REPO")" ] && [ "$SUMS" = "$(sum_sources "$COPY")" ] && echo "build is current" &&
    [ "$(clean_env curl -q -sf -m 10 "$URL/.well-known/oauth-protected-resource/mcp" | jq -r .resource)" = "https://$NAME.localhost:$PROXY_PORT/mcp" ] && echo "Worker names this run" &&
    [ -s "$COPY/dist/views/mcp-app.html" ] && clean_env curl -q -sf -m 10 "$URL/mcp-app.html" | cmp - "$COPY/dist/views/mcp-app.html" && echo "Worker has this view" &&
    [ "$(as_shopper shopper-0 --method tools/call --tool-name get_recipes --tool-args-json "$NOTHING" | jq -c .result.structuredContent)" = '{"recipes":[]}' ] && echo "sign-in and empty database work" &&
    printf '{"browser":{"isolated":true,"launchOptions":{"args":["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE *.localhost"]}}}' > "$RUN/browser.json" &&
    raw_browser open --config="$RUN/browser.json" "$VIEWS/preview.html" > /dev/null && [ "$(raw_browser --raw eval '() => location.origin + " " + document.title')" = "\"$VIEWS Shopping app preview\"" ] && echo "browser shows the preview"
}
doctor() { CHECKED=; checks > "$EVIDENCE/doctor.txt" 2>&1 && CHECKED=1; cat "$EVIDENCE/doctor.txt"; [ -n "$CHECKED" ] || { echo "STOP: Doctor failed after the last line above"; return 1; }; }
doctor
```

Expect eight lines. The checks stop at the first that fails, and every later step refuses to run until all have passed. The tokens last an hour; launch again for new ones.

## Drive

[features/README.md](features/README.md) lists each feature. Run the files your change touches, or all five for a change to the Worker entry point, auth, D1, dependencies or shared code.

## Evidence

Everything goes in `$EVIDENCE`, outside the repository. `tools.log` has each call and answer, `worker.log` each request to the Kroger stub. Open every screenshot.

## Clean up

In a new shell, paste the RUN, REPO and EVIDENCE line from Launch first.

```sh
list_ours() {
  local processes folders
  processes=$(cd / && ps -axww -o pid=,ppid=,command=) && folders=$(cd / && lsof -a -u "$(id -u)" -d cwd -Fpn 2> /dev/null) || { echo "STOP: process listing failed" >&2; return 1; }
  printf '%s\n' "$processes" "== folders" "$folders" | (cd / && RUN=${RUN:?} ME=$$ awk '
    /^== folders$/ { folders = 1; next }
    !folders { pid = $1; parent[pid] = $2; sub(/^ *[0-9]+ +[0-9]+ /, ""); command[pid] = $0; if (index($0, ENVIRON["RUN"] "/")) hit[pid] = 1; next }
    /^p/ { pid = substr($0, 2); folder[pid] = 1 }
    /^n/ && index(substr($0, 2) "/", ENVIRON["RUN"] "/") == 1 { hit[pid] = 1 }
    END { me = ENVIRON["ME"]; if ((me in command) + (me in folder) < 2) exit 1; for (pid in hit) mine[pid] = command[pid] != command[me] || parent[pid] == 1 || ((me in hit) == 0 && command[parent[pid]] == command[me]); for (p = me; p > 1; p = parent[p]) mine[p] = 0; for (pid in mine) if (mine[pid]) print pid }')
}
own_run() {
  [ -n "$RUN" ] && [ "$RUN" != / ] && [ "$RUN" = "$(cd "$RUN" && pwd -P)" ] && [ -n "$EVIDENCE" ] && [ -d "$EVIDENCE" ] && [ -f "$RUN/.verify-run" ] && [ ! -L "$RUN/.verify-run" ] &&
    printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" | cmp -s - "$RUN/.verify-run" || { echo "STOP: wrong run or evidence folder"; return 1; }
}
clean_up() {
  local left i ports listeners
  own_run && left=$(list_ours) || return 1
  if [ -n "$left" ]; then
    printf '%s\n' "$left" | xargs kill 2> /dev/null
    for i in $(seq 20); do left=$(list_ours) || return 1; [ -z "$left" ] && break; sleep 0.5; done
    if [ -n "$left" ]; then printf '%s\n' "$left" | xargs kill -9 2> /dev/null; sleep 0.5; fi
  fi
  left=$(list_ours) && [ -z "$left" ] || { echo "STOP: cannot confirm shutdown" "$left"; return 1; }
  ports=$(sort -un "$RUN/ports") || return 1
  listeners=$(lsof -nP -p "$$" -iTCP -sTCP:LISTEN -Fn 2> /dev/null) || return 1
  if [ -n "$ports" ] && printf '%s\n' "$listeners" | awk -F: '/^n.*:[0-9]+$/ {print $NF}' | grep -Fx "$ports"; then echo "Port still in use"; return 1; fi
  own_run && echo "all processes stopped" || return 1
  rm -rf "${RUN:?}" && CHECKED= && echo "run folder removed" || { echo "STILL THERE: $RUN"; return 1; }
  [ -d "$EVIDENCE" ] && ls "$EVIDENCE" || return 1; echo "evidence: $EVIDENCE"; git -C "${REPO:?}" --no-pager status --short
}
clean_up
```

## Report

Give each step you ran, the line that proves it, the screenshot paths and the evidence path. Kroger and Auth were stubbed, the weekly ad was unavailable, and the views ran on sample data. Not covered: real sign-in, live Kroger data, the deployed Worker, and the views inside a real MCP client. Against a real account, `add_shopping_list_to_cart` changes the user's Kroger cart and needs their explicit go-ahead.
