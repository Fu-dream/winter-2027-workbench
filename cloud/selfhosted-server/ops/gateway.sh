#!/bin/sh
set -eu
umask 077
base=${WB_SYNC_HOME:-"$HOME/workbench-sync"}
cd "$base"
mkdir -p run logs

# S03: Share service.sh control lock without double-locking when invoked by service.sh
if [ "${WB_CONTROL_LOCK_HELD:-0}" != "1" ]; then
    exec 9>run/control.lock
    flock 9
    export WB_CONTROL_LOCK_HELD=1
fi

read_verified_pid() {
    [ -s run/gateway.pid ] || return 1
    pid=$(cat run/gateway.pid)
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ -r "/proc/$pid/cmdline" ] || return 1
    tr '\000' '\n' < "/proc/$pid/cmdline" | grep -Fqx "$base/gateway/identity" || return 1
    printf '%s\n' "$pid"
}

is_running() {
    read_verified_pid >/dev/null
}

case "${1:-status}" in
    ensure)
        [ ! -e run/paused ] || exit 0
        if is_running; then exit 0; fi
        test -s gateway/identity && test -s gateway/known_hosts
        . "$base/service.env"
        nohup /usr/bin/ssh -4 -T -i "$base/gateway/identity" \
            -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
            -o "UserKnownHostsFile=$base/gateway/known_hosts" -o ConnectTimeout=15 \
            -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 \
            -R "1:127.0.0.1:${PORT:-8890}" nomatch@srv.us \
            </dev/null >logs/gateway.log 2>&1 9>&- &
        new_pid="$!"
        printf '%s\n' "$new_pid" >run/gateway.pid.new
        mv -f run/gateway.pid.new run/gateway.pid
        ;;
    stop)
        if pid=$(read_verified_pid); then
            kill -TERM "$pid" 2>/dev/null || true
            i=0
            while [ "$i" -lt 20 ]; do
                if ! is_running; then
                    rm -f run/gateway.pid
                    exit 0
                fi
                sleep 1
                i=$((i + 1))
            done
            # S03: Timeout waiting for verified gateway process -> preserve PID file & fail loudly to block duplicate spawn
            echo "ERR: gateway pid $pid did not stop within 20s; PID file preserved" >&2
            exit 1
        fi
        # Stale or reused PID that no longer matches gateway/identity: clean PID file without killing unrelated process
        rm -f run/gateway.pid
        ;;
    status)
        if pid=$(read_verified_pid); then
            echo "gateway running pid $pid"
        else
            echo "gateway stopped"
            exit 1
        fi
        ;;
    *) echo "Usage: $0 ensure|stop|status" >&2; exit 2 ;;
esac
