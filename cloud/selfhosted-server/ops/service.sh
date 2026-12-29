#!/bin/sh
set -eu
umask 077
base=${WB_SYNC_HOME:-"$HOME/workbench-sync"}
cd "$base"
mkdir -p run logs data backups
exec 9>run/control.lock
flock 9
export WB_CONTROL_LOCK_HELD=1

read_pid() {
    [ -s run/node.pid ] || return 1
    pid=$(cat run/node.pid)
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ -r "/proc/$pid/cmdline" ] && tr '\000' '\n' < "/proc/$pid/cmdline" | grep -Fqx "$base/current/serve.mjs"
}

gateway() {
    if [ -f gateway/known_hosts ] && [ -f gateway/identity ]; then
        "$base/current/ops/gateway.sh" "$1"
    fi
}

start_node() {
    if read_pid >/dev/null; then return 0; fi
    set -a
    . "$base/service.env"
    set +a
    export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=256}"
    if [ -f logs/service.log ] && [ "$(wc -c < logs/service.log)" -ge 2097152 ]; then
        mv -f logs/service.log logs/service.previous.log
    fi
    nohup /usr/bin/node "$base/current/serve.mjs" </dev/null >>logs/service.log 2>&1 9>&- &
    echo "$!" >run/node.pid.new
    mv -f run/node.pid.new run/node.pid
    sleep 1
    if ! read_pid >/dev/null; then
        echo "Node failed to start; last log lines:" >&2
        tail -n 20 logs/service.log >&2 || true
        return 1
    fi
}

stop_node() {
    if read_pid >/dev/null; then
        pid=$(cat run/node.pid)
        kill -TERM "$pid" 2>/dev/null || true
        i=0
        while read_pid >/dev/null; do
            [ "$i" -lt 20 ] || { kill -KILL "$pid" 2>/dev/null || true; break; }
            sleep 1
            i=$((i + 1))
        done
    fi
    rm -f run/node.pid
}

case "${1:-status}" in
    ensure)  [ -e run/paused ] || { start_node; gateway ensure; } ;;
    start)   rm -f run/paused; start_node; gateway ensure ;;
    stop)    touch run/paused; gateway stop; stop_node ;;
    restart) touch run/paused; gateway stop; stop_node; rm -f run/paused; start_node; gateway ensure ;;
    status)
        if read_pid >/dev/null; then
            echo "node running pid $(cat run/node.pid)"
            gateway status
        else
            echo "node stopped"
            exit 1
        fi
        ;;
    *) echo "Usage: $0 ensure|start|stop|restart|status" >&2; exit 2 ;;
esac
