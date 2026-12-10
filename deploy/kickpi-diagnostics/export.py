#!/usr/bin/python3
"""Root-only, local read-only TradingSim snapshot. No user-supplied arguments."""
import contextlib
import datetime as dt
import heapq
import io
import json
import math
import os
import pathlib
import re
import selectors
import stat
import subprocess
import tarfile
import tempfile
import time
from zoneinfo import ZoneInfo

WORKER = "/tradingsim-worker-1"
PROJECT = "tradingsim"
LEGACY_STATE_VOLUME = "tradingsim_state_windows_02c55c1"
DOCKER_DATA = pathlib.Path("/var/lib/docker/volumes")
OUTPUT = pathlib.Path("/run/tradingsim-diagnostics")
STAMPS = ("0900", "1230", "1540", "1830", "2140")
SYMBOLS = frozenset(("SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "GLD", "TLT"))
STRATEGIES = frozenset(("orb", "resistance"))
ORDER_STATUS = frozenset(("new", "accepted", "pending_new", "filled", "partially_filled",
                          "canceled", "expired", "rejected", "done_for_day", "pending_cancel",
                          "replaced", "accepted_for_bidding", "stopped", "suspended",
                          "calculated", "pending_replace"))
FILTERS = frozenset((
    "session_date", "universe", "feed_source", "feed_error", "feed_15m", "feed_daily",
    "entry_early", "entry_late", "invalid_bar", "bar_order", "intraday_count", "intraday_gap",
    "daily_count", "daily_old", "candle_old", "rvol_history", "rvol_latest", "rvol_low",
    "turnover_low", "price_low", "atr_invalid", "atr_high", "already_above", "breakout_under",
    "body_not_bullish", "opening_gap", "stop_too_close", "stop_too_far"))
FILTER_REQUIRED = {
    "entry_early": ("min_since_open", ">=", 30), "entry_late": ("min_before_close", ">", 15),
    "intraday_count": ("bars", ">=", 2), "daily_count": ("bars", ">=", 20),
    "daily_old": ("days", "<=", 5), "candle_old": ("min", "<=", 5),
    "rvol_history": ("bars", ">=", 10), "rvol_latest": ("volume", ">", 0),
    "rvol_low": ("ratio", ">=", 1.5), "turnover_low": ("USD", ">=", 100000),
    "price_low": ("USD", ">=", 1), "atr_invalid": ("USD", ">", 0),
    "atr_high": ("percent", "<=", 8), "opening_gap": ("percent", "<=", 2),
    "stop_too_close": ("percent", ">=", 0.2), "stop_too_far": ("percent", "<=", 3.1),
}
FILTER_DYNAMIC = {"breakout_under": ">", "already_above": "<=", "body_not_bullish": ">"}
FEEDS = frozenset(("Alpaca IEX", "Yahoo", "Twelve Data", "goldApi.dev", "FRED"))
SENSOR_STATES = frozenset(("signal", "rejected", "not_evaluated"))
PROVIDERS = ("alpaca", "twelve", "gold", "yahoo", "fred", "sec")
SCHEDULES = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]")
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
CONTAINER_ID = re.compile(r"[0-9a-f]{64}")
VOLUME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,80}")
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
TS = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})")
NUM = re.compile(r"-?(?:0|[1-9][0-9]{0,10})(?:\.[0-9]{1,12})?")
UUID = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
WAKE_KEY = r"([0-9]{4}-[0-9]{2}-[0-9]{2})-(0900|1230|1540|1830|2140)"
LOG_NAME = re.compile(WAKE_KEY + "-" + UUID + r"\.json")
INTENT_NAME = re.compile(WAKE_KEY + r"-([A-Z]{2,5})-(buy|sell)\.json")
DIR = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
MAX_SCAN = 8192
MAX_RECORD_BYTES = 192 * 1024
MAX_SNAPSHOT_BYTES = 96 * 1024

CONTAINER_FORMAT = ('{{json .Name}}\n{{json .Id}}\n{{json .Image}}\n'
                    '{{json (index .Config.Labels "com.docker.compose.project")}}\n'
                    '{{json (index .Config.Labels "com.docker.compose.service")}}\n'
                    '{{json .State.Status}}\n{{json .State.StartedAt}}\n{{json .RestartCount}}\n'
                    '{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}\n'
                    '{{range .Mounts}}{{if eq .Destination "/var/lib/tradingsim"}}'
                    '{{json .Type}}\n{{json .Name}}\n{{end}}{{end}}')
VOLUME_FORMAT = ('{{json .Name}}\n{{json .Driver}}\n{{json .Mountpoint}}\n'
                 '{{json (index .Labels "com.docker.compose.project")}}\n'
                 '{{json (index .Labels "com.docker.compose.volume")}}\n{{json (len .Options)}}')
BLOCK_PREFIXES = (
    ("Briefing programmato", "briefing"),
    ("Calendario Alpaca non verificato", "calendar_unverified"),
    ("Mercato chiuso", "market_closed"),
    ("Alpaca indica mercato chiuso", "market_closed"),
    ("Sessione di ingresso chiusa", "entry_session_closed"),
    ("Protezione automatica", "circuit_breaker"),
    ("Circuit breaker", "circuit_breaker"),
    ("Ingressi sospesi: notizie", "news_unverified"),
    ("Ingressi sospesi: verifica", "reconciliation_unverified"),
    ("Ingressi sospesi:", "prerequisite_unverified"),
    ("Conto, posizioni, ordini e orologio non verificati", "broker_snapshot_unavailable"),
    ("Analisi grafici mancante", "charts_analysis_unavailable"),
    ("Grafici indisponibili", "charts_unavailable"),
    ("Analisi notizie mancante", "news_analysis_unavailable"),
    ("Notizie indisponibili", "news_unavailable"),
    ("Decisione mancante", "decision_unavailable"),
    ("Nessun grafico ricevuto", "charts_unavailable"),
    ("Nessuna strategia di ingresso abilitata", "strategies_not_configured"),
    ("Nessun ingresso autorizzato", "no_eligible_entry"),
    ("Respinto dal revisore", "reviewer_rejected"),
    ("Revisione o esecuzione non completata", "review_or_execution_unavailable"),
    ("Respinto ", "blocked_before_submission"),
    ("Nessun reinvio", "duplicate_prevented"),
)


class ExportError(Exception):
    pass


def strict(rx, value):
    return value if type(value) is str and rx.fullmatch(value) else None


def one_of(value, allowed):
    return value if type(value) is str and value in allowed else None


def object_or_empty(value):
    return value if type(value) is dict else {}


def rows(value, cap):
    return value[:cap] if type(value) is list else []


def integer(value, cap=2**31 - 1):
    return value if type(value) is int and 0 <= value <= cap else None


def number(value):
    if strict(NUM, value):
        value = float(value)
    return value if type(value) in (float, int) and abs(value) <= 1e10 and math.isfinite(value) else None


def calendar_date(value):
    if strict(DATE, value):
        try:
            return dt.date.fromisoformat(value).isoformat()
        except ValueError:
            pass
    return None


def stamp(value):
    if strict(TS, value):
        try:
            d = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
            if 2000 <= d.year <= 2100 and d.utcoffset() is not None:
                return d.astimezone(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        except (ValueError, OverflowError):
            pass
    return None


def millis_stamp(value):
    if type(value) in (int, float) and 946684800000 <= value <= 4133980800000:
        return stamp(dt.datetime.fromtimestamp(value/1000, dt.timezone.utc).isoformat())
    return None


def decode(data):
    try:
        return json.loads(data, parse_constant=lambda _: None)
    except (UnicodeError, ValueError, RecursionError):
        return None


@contextlib.contextmanager
def directory(root, *children):
    """No following links in any component. Walk with directory descriptors."""
    with contextlib.ExitStack() as stack:
        fd = os.open("/", DIR) if root is None else os.dup(root)
        stack.callback(os.close, fd)
        for part in children:
            if part in ("", ".", "..") or "/" in part:
                raise ValueError("directory component")
            fd = os.open(part, DIR, dir_fd=fd)
            stack.callback(os.close, fd)
        yield fd


def read_record(fd, name, cap=MAX_RECORD_BYTES):
    if name in ("", ".", "..") or "/" in name:
        return "invalid", {}
    try:
        with os.fdopen(os.open(name, READ, dir_fd=fd), "rb") as stream:
            meta = os.fstat(stream.fileno())
            if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or meta.st_size > cap:
                return "invalid", {}
            raw = stream.read(cap + 1)
    except FileNotFoundError:
        return "missing", {}
    except OSError:
        return "invalid", {}
    value = decode(raw) if len(raw) <= cap else None
    return ("read", value) if type(value) is dict else ("invalid", {})


def docker(*args, output_cap=8192, timeout=5):
    """Fixed local Docker commands only, no shell/config/credential helpers."""
    argv = ["/usr/bin/docker", "--host=unix:///run/docker.sock", *args]
    env = {"HOME": "/nonexistent", "DOCKER_CONFIG": "/nonexistent", "PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    end = time.monotonic() + timeout
    with subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            buf = bytearray()
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remain = end - time.monotonic()
                    if remain <= 0 or not selector.select(remain):
                        raise ExportError("docker_timeout")
                    chunk = os.read(proc.stdout.fileno(), min(8192, output_cap + 1 - len(buf)))
                    if not chunk:
                        break
                    buf.extend(chunk)
                    if len(buf) > output_cap:
                        raise ExportError("docker_output_limit")
            if proc.wait(timeout=max(0.01, end-time.monotonic())) != 0:
                raise ExportError("docker_unavailable")
            return bytes(buf)
        except subprocess.TimeoutExpired as fault:
            raise ExportError("docker_timeout") from fault
        finally:
            if proc.poll() is None:
                proc.kill()


def docker_fields(payload, size):
    try:
        fields = [json.loads(row) for row in payload.splitlines() if row]
        if len(fields) != size:
            raise ValueError("shape")
        return fields
    except (ValueError, UnicodeError, RecursionError) as fault:
        raise ExportError("docker_metadata_invalid") from fault


def image_identity(data):
    """Inspect one tiny regular member from a stream, never extract it anywhere."""
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            parts = archive.getmembers()
            if len(parts) != 1:
                return None
            member = parts[0]
            if member.name not in ("build-identity.json", "./build-identity.json") or not member.isreg() or member.size > 4096:
                return None
            with archive.extractfile(member) as content:
                return strict(SHA, object_or_empty(decode(content.read(4097))).get("commit"))
    except (OSError, EOFError, ValueError, tarfile.TarError):
        return None


def docker_snapshot():
    fields = docker_fields(docker("container", "inspect", "--format", CONTAINER_FORMAT, WORKER), 11)
    name, ident, image, project, service, status, boot, restarts, health, mount_type, named = fields
    if name != WORKER or project != PROJECT or service != "worker" or not strict(CONTAINER_ID, ident) or not strict(DIGEST, image):
        raise ExportError("worker_identity_mismatch")
    if mount_type != "volume" or not strict(VOLUME, named) or named in (".", ".."):
        raise ExportError("state_volume_mismatch")
    vol_name, driver, location, project_label, volume_label, opts = docker_fields(
        docker("volume", "inspect", "--format", VOLUME_FORMAT, named), 6)
    expected_path = DOCKER_DATA / named / "_data"
    normal_labels = (project_label, volume_label) == (PROJECT, "state")
    # Only the single preexisting KickPi migration volume may lack Compose labels.
    # This still requires the fixed worker, exact mount, local Docker driver, no
    # options or custom mount path, and no contradictory label.
    pinned_legacy_labels = (named == LEGACY_STATE_VOLUME
        and project_label in (None, "", PROJECT) and volume_label in (None, "", "state"))
    if ((vol_name, driver, location, opts) != (named, "local", str(expected_path), 0)
            or not (normal_labels or pinned_legacy_labels)):
        raise ExportError("state_volume_mismatch")
    revision, app = None, None
    try:
        revision, = docker_fields(docker("image", "inspect", "--format",
            '{{json (index .Config.Labels "org.opencontainers.image.revision")}}', image), 1)
    except ExportError:
        pass
    try:
        app = image_identity(docker("cp", ident + ":/app/src/build-identity.json", "-", output_cap=32*1024))
    except ExportError:
        pass
    revision = strict(SHA, revision)
    out = {
        "container": one_of(status, ("created", "running", "paused", "restarting", "removing", "exited", "dead")),
        "health": one_of(health, ("healthy", "starting", "unhealthy")),
        "container_started_at": stamp(boot),
        "restarts": integer(restarts),
        "oci_revision": revision,
        "app_revision": app,
        "revision_match": (revision == app) if revision and app else None,
    }
    # Never accept a Docker-supplied filesystem path: only this computed, checked path.
    return out, expected_path / "state"


def reasons(texts):
    codes = set()
    for text in texts:
        # Match known prefixes only. No raw error body, headline, prompt or message is copied.
        if type(text) is str:
            codes.add(next((code for prefix, code in BLOCK_PREFIXES if text.startswith(prefix)), "other"))
    return sorted(codes)


def filter_check(raw):
    row = object_or_empty(raw)
    symbol = one_of(row.get("symbol"), SYMBOLS)
    strategy = one_of(row.get("strategy"), STRATEGIES)
    status = one_of(row.get("status"), SENSOR_STATES)
    if not symbol or not strategy:
        return None
    if not status:
        # Legacy run didn't record a trustworthy filter code; infer success only
        # from a plan pointing to that exact same pair, never from free text.
        plan = object_or_empty(row.get("plan"))
        status = "signal" if (plan.get("symbol"), plan.get("strategy")) == (symbol, strategy) else "legacy_unknown"
    out = {"symbol": symbol, "strategy": strategy, "status": status, "at": stamp(row.get("at"))}
    if status != "rejected":
        return out
    raw_filter = object_or_empty(row.get("filter"))
    code = one_of(raw_filter.get("code"), FILTERS)
    if not code:
        return out
    out["filter"] = code
    raw_actual = raw_filter.get("actual")
    if code in FILTER_REQUIRED or code in FILTER_DYNAMIC or code == "intraday_gap":
        actual = number(raw_actual)
    elif code == "feed_source":
        actual = one_of(raw_actual, FEEDS)
    elif code == "session_date":
        actual = calendar_date(raw_actual)
    elif code in ("invalid_bar", "bar_order"):
        actual = one_of(raw_actual, ("15 min", "giornaliere"))
    else:
        actual = None
    if actual is not None:
        out["actual"] = actual
    if code in FILTER_REQUIRED:
        out["unit"], out["operator"], out["threshold"] = FILTER_REQUIRED[code]
    elif code in FILTER_DYNAMIC:
        operator = FILTER_DYNAMIC[code]
        required = raw_filter.get("required")
        threshold = number(required[len(operator)+1:]) if type(required) is str and required.startswith(operator+" ") else None
        if threshold is not None:
            out.update(unit="USD", operator=operator, threshold=threshold)
    elif code == "feed_source":
        out["required_source"] = "Alpaca IEX"
    elif code == "session_date":
        out["required_date"] = calendar_date(raw_filter.get("required"))
    return out


def matching_logs(fd, wanted):
    found = {key: [] for key in wanted}
    status = "read"
    if not wanted:
        return found, status
    try:
        with directory(fd, "logs") as log_dir, os.scandir(log_dir) as entries:
            for i, entry in enumerate(entries):
                if i >= MAX_SCAN:
                    return {}, "scan_limit"
                match = LOG_NAME.fullmatch(entry.name)
                key = "-".join(match.groups()) if match else None
                if key not in wanted:
                    continue
                try:
                    meta = entry.stat(follow_symlinks=False)
                    if stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1 and meta.st_size <= MAX_RECORD_BYTES:
                        candidates = found[key]
                        heapq.heappush(candidates, (meta.st_mtime_ns, entry.name))
                        if len(candidates) > 4:
                            heapq.heappop(candidates)
                except OSError:
                    continue
            for key, candidates in found.items():
                found[key] = [row for _, name in sorted(candidates, reverse=True)
                              for health, row in [read_record(log_dir, name)]
                              if health == "read" and row.get("run") == key]
    except FileNotFoundError:
        status = "missing"
    except OSError:
        status = "invalid"
    return found, status


def slot_wakes(fd):
    result = []
    try:
        with directory(fd, "health") as health:
            cycle_state, cycle = read_record(health, "cycle.json", 32768)
            cycle_at = stamp(cycle.get("at"))
            for key in STAMPS:
                slot = key[:2]+":"+key[2:]
                source, row = read_record(health, key+".json", 32768)
                date = calendar_date(row.get("date"))
                if source == "read" and (row.get("slot") != slot or not date):
                    source, row, date = "invalid", {}, None
                end = stamp(row.get("at"))
                start = stamp(row.get("startedAt"))
                if start and end and start > end:
                    start = None
                outcome = object_or_empty(row.get("outcome"))
                result.append({"logical_slot": slot, "coverage": source, "date_rome": date,
                    "scheduled_rome": strict(SCHEDULES, row.get("scheduledTime")),
                    "started_at": start, "finished_at": end, "exit_code": integer(row.get("code"), 255),
                    "reason_categories": reasons(rows(outcome.get("reasons"), 32)),
                    "alert_categories": reasons(rows(outcome.get("alerts"), 32))})
            active_state, active = read_record(fd, "run.lock", 32768)
            wake = object_or_empty(active.get("wake"))
            active_date = calendar_date(wake.get("date"))
            active_slot = one_of(wake.get("slot"), [k[:2]+":"+k[2:] for k in STAMPS])
            pending = {"coverage": active_state, "date_rome": active_date, "logical_slot": active_slot,
                       "recorded_start_at": stamp(active.get("startedAt"))}
    except FileNotFoundError:
        return None, "missing", [], {}, "missing"
    except OSError:
        return None, "invalid", [], {}, "invalid"
    keys = {row["date_rome"]+"-"+row["logical_slot"].replace(":","") for row in result if row["date_rome"]}
    logs, log_coverage = matching_logs(fd, keys)
    for row in result:
        if not row["date_rome"]:
            continue
        key = row["date_rome"]+"-"+row["logical_slot"].replace(":","")
        candidates = logs.get(key, [])
        selected, certainty = {}, "no_matching_log"
        if row["started_at"] and row["finished_at"]:
            # Do not attribute a later manual run to an earlier automatic wake.
            matches = [log for log in candidates
                       if row["started_at"] <= (stamp(log.get("recordedAt")) or "") <= row["finished_at"]]
            if len(matches) == 1:
                selected, certainty = matches[0], "wake_time_window"
            elif len(matches) > 1:
                certainty = "ambiguous"
        elif len(candidates) == 1:
            selected, certainty = candidates[0], "slot_only"
        elif candidates:
            certainty = "ambiguous"
        row["log_correlation"] = certainty
        checks = {}
        for item in rows(selected.get("diagnostics"), 64):
            check = filter_check(item)
            if check:
                checks.setdefault((check["symbol"], check["strategy"]), check)
        row["filters"] = list(checks.values())
        row["filter_block_categories"] = reasons([selected.get("filterBlock")])
        row["order_block_categories"] = reasons(rows(selected.get("entryBlocks"), 24))
    return cycle_at, cycle_state, result, pending, log_coverage


def provider_snapshots(fd, now):
    current = calendar_date(now[:10])
    output = {}
    try:
        with directory(fd, "providers") as providers:
            for name in PROVIDERS:
                coverage, row = read_record(providers, name+".json", 32768)
                pause_at = millis_stamp(row.get("pause"))
                output[name] = {
                    "coverage": coverage,
                    "budget_status": ("unavailable" if coverage != "read" else
                        "paused_auth_or_rate" if pause_at and pause_at > now else "not_paused"),
                    "paused_until": pause_at if pause_at and pause_at > now else None,
                    "calls_since_start": integer(row.get("calls")),
                    "errors_since_start": integer(row.get("errors")),
                    "daily_units_utc": integer(row.get("daily")) if calendar_date(row.get("day")) == current else None,
                }
    except (OSError, ValueError):
        output = {"coverage": "unavailable"}
    news_coverage, news = read_record(fd, "news.json", 512*1024)
    last = stamp(news.get("lastSuccess"))
    lag = (dt.datetime.fromisoformat(now.replace("Z", "+00:00"))
           - dt.datetime.fromisoformat(last.replace("Z", "+00:00"))).total_seconds() if last else None
    return output, {"coverage": news_coverage, "last_success_at": last,
        "status": ("unavailable" if news_coverage != "read" or not last else
                   "error_reported" if bool(news.get("error")) else "recent" if 0 <= lag <= 1800 else "stale")}


def order_snapshot(fd, now):
    rome_date = dt.datetime.fromisoformat(now.replace("Z", "+00:00")).astimezone(ZoneInfo("Europe/Rome")).date()
    cutoff = (rome_date - dt.timedelta(days=7)).isoformat()
    result = {"coverage": "read", "since_rome_date": cutoff,
              "per_fill_coverage": "unavailable_no_local_ledger",
              "closed_trades_coverage": "unavailable_no_verified_entry_exit_attribution",
              "records": [], "invalid_rows": 0}
    try:
        with directory(fd, "intents") as orders, os.scandir(orders) as listing:
            scanned = []
            for i, entry in enumerate(listing):
                if i >= MAX_SCAN:
                    result["coverage"] = "scan_limit"
                    return result
                match = INTENT_NAME.fullmatch(entry.name)
                if match and (calendar_date(match[1]) or "") >= cutoff and match[3] in SYMBOLS:
                    scanned.append((entry.name, match.groups()))
            if len(scanned) > 96:
                result["coverage"] = "latest_96_only"
            for name, (date, slot, symbol, side) in sorted(scanned, reverse=True)[:96]:
                loaded, intent = read_record(orders, name, 64*1024)
                plan = object_or_empty(intent.get("plan"))
                order = object_or_empty(intent.get("order"))
                attempted = stamp(intent.get("attemptedAt"))
                qty = number(order.get("qty"))
                if (loaded != "read" or not attempted or intent.get("id") != name[:-5]
                        or (order.get("symbol"), order.get("side")) != (symbol, side) or qty is None or qty <= 0):
                    result["invalid_rows"] += 1
                    continue
                item = {"date_rome": date, "logical_slot": slot[:2]+":"+slot[2:],
                        "symbol": symbol, "side": side, "requested": qty, "attempted_at": attempted,
                        "strategy": one_of(plan.get("strategy"), STRATEGIES), "status": "intent_only",
                        "order_filled_qty": None}
                observed = object_or_empty(intent.get("observed"))
                confirmed_status = one_of(observed.get("status"), ORDER_STATUS)
                filled, confirmed_qty = number(observed.get("filled_qty")), number(observed.get("qty"))
                if (observed.get("client_order_id") == name[:-5] and observed.get("symbol") == symbol
                        and observed.get("side") == side and confirmed_qty == qty and confirmed_status
                        and filled is not None and 0 <= filled <= qty
                        and type(observed.get("id")) is str and re.fullmatch(UUID, observed["id"])):
                    item.update(status=confirmed_status, order_filled_qty=filled,
                                broker_submitted_at=stamp(observed.get("submitted_at")))
                elif type(intent.get("submissionRejection")) is str:
                    item["status"] = "submission_refused"
                elif observed:
                    item["status"] = "observed_unverified"
                result["records"].append(item)
    except FileNotFoundError:
        result["coverage"] = "missing"
    except OSError:
        result["coverage"] = "invalid"
    return result


def export_state(fd, now):
    cycle, coverage, wakes, active, logs = slot_wakes(fd)
    providers, news = provider_snapshots(fd, now)
    return {"cycle_at": cycle, "cycle_coverage": coverage, "wakes": wakes, "active_run_marker": active,
            "wake_logs_coverage": logs, "providers": providers, "news_cache": news,
            "orders": order_snapshot(fd, now)}


def publish(out, output=OUTPUT, expected_uid=0):
    data = (json.dumps(out, separators=(",", ":"), sort_keys=True, allow_nan=False)+"\n").encode()
    if len(data) > MAX_SNAPSHOT_BYTES:
        data = (json.dumps({"schema": 1, "checked_at": out["checked_at"],
                            "status": "snapshot_limit"}, separators=(",", ":"))+"\n").encode()
    with directory(None, *output.parts[1:]) as output_fd:
        st = os.fstat(output_fd)
        if st.st_uid != expected_uid or st.st_gid != os.getgid() or stat.S_IMODE(st.st_mode) != 0o750:
            raise OSError("unexpected output directory owner or permissions")
        final = "telemetry.json"
        # /run parent owned by root; private systemd RuntimeDirectory, not an app path.
        with tempfile.NamedTemporaryFile(dir=output, prefix=".export-", delete=False) as file:
            temp = pathlib.Path(file.name).name
            try:
                file.write(data)
                file.flush()
                os.fchmod(file.fileno(), 0o640)
                os.replace(temp, final, src_dir_fd=output_fd, dst_dir_fd=output_fd)
            finally:
                try:
                    os.unlink(temp, dir_fd=output_fd)
                except FileNotFoundError:
                    pass


def main():
    now = stamp(dt.datetime.now(dt.timezone.utc).isoformat())
    out = {"schema": 1, "checked_at": now, "status": "ok"}
    try:
        worker, state_path = docker_snapshot()
        out["worker"] = worker
        with directory(None, *state_path.parts[1:]) as state:
            out["state"] = export_state(state, now)
    except ExportError as fault:
        out["status"] = str(fault)
    except OSError:
        out["status"] = "state_unavailable"
    except (ValueError, RecursionError, OverflowError):
        out["status"] = "invalid_input"
    publish(out)


if __name__ == "__main__":
    main()
