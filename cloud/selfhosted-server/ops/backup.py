"""DB-ONLY backup: creates a consistent online SQLite backup (7 daily copies). Does NOT include gateway/identity, known_hosts, or service.env; see ops/RECOVERY.md."""
import os
import sqlite3
import shutil
from contextlib import closing
from datetime import datetime
from pathlib import Path

os.umask(0o077)
base = Path(os.environ.get("WB_SYNC_HOME", Path.home() / "workbench-sync"))
source = base / "data" / "workbench-sync.sqlite3"
backups = base / "backups"
backups.mkdir(mode=0o700, exist_ok=True)
if not source.exists():
    raise RuntimeError(f"Database file not found: {source}")
if shutil.disk_usage(backups).free < source.stat().st_size + 2 * 1024**3:
    raise RuntimeError("Insufficient disk space for backup (<2 GiB free)")
day = datetime.now().strftime("%Y-%m-%d")
target = backups / f"workbench-sync-{day}.sqlite3"
temp = backups / f".backup-{os.getpid()}.tmp"
try:
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src:
        with closing(sqlite3.connect(temp)) as dest:
            src.backup(dest, pages=128, sleep=0.05)
            if dest.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise RuntimeError("SQLite backup quick_check failed")
    temp.replace(target)
    for old in sorted(backups.glob("workbench-sync-????-??-??.sqlite3"))[:-7]:
        old.unlink()
    print(f"OK backup={target} size={target.stat().st_size}")
finally:
    temp.unlink(missing_ok=True)
