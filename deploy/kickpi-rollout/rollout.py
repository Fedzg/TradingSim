#!/usr/bin/env python3
"""One-shot, local-admin-only replacement for the existing KickPi Paper worker."""
import argparse
import copy
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
from zoneinfo import ZoneInfo

ROOT = Path("/etc/tradingsim-kickpi")
MAIN = Path("/home/kickpi/TradingSim/deploy/compose.yaml")
STATE = ROOT / "compose.state.yaml"
RELEASE = ROOT / "compose.entry-times.yaml"
ENV_FILE = ROOT / "worker.env"
NAME = "tradingsim-worker-1"
PROJECT = "tradingsim"
DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
OVERRIDE = re.compile(r"services:\s*\n +worker:\s*\n +image: +([\"']?)([a-zA-Z0-9._:/@-]+)\1\s*\Z")
MAX_ARCHIVE = 16 * 1024 * 1024
BASE_COMPOSE_SHA256 = "e7f5347619e0c6f538f2c38aa4fe08fb6ed9d90aa0e4bb5fb6e9654666fa24be"
SAFE_ENV = {"LANG": "C.UTF-8", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root",
            "DOCKER_CONFIG": "/run/tradingsim-local-rollout-no-config"}
WAKES = [(9, 0), (12, 30), (15, 2), (15, 40), (16, 2), (18, 30), (20, 32), (21, 32), (21, 40)]


class Failure(Exception):
    pass


def require(value, explanation):
    if not value:
        raise Failure(explanation)


def docker(*args, why, timeout=30):
    try:
        p = subprocess.run([*DOCKER, *args], env=SAFE_ENV, capture_output=True, check=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as e:
        # Child output can include credentials. Never forward it, even on failure.
        raise Failure(why) from e
    return p.stdout


def parsed(*args, why, timeout=30):
    try:
        return json.loads(docker(*args, why=why, timeout=timeout))
    except (UnicodeError, ValueError) as e:
        raise Failure(why) from e


def inspect(container=NAME):
    result = parsed("inspect", "--type", "container", container, why="Container non verificabile.")
    require(isinstance(result, list) and len(result) == 1, "Container non univoco.")
    return result[0]


COMPOSE_DIR = None


def compose(args, paths=None):
    files = paths or (MAIN, STATE, RELEASE)
    return ["compose", "--project-name", PROJECT, "--project-directory", str(COMPOSE_DIR or MAIN.parent),
            "--env-file", str(ENV_FILE), *[item for fn in files for item in ("-f", str(fn))], *args]


def compose_model(paths=None):
    model = parsed(*compose(["config", "--format", "json"], paths), why="Configurazione Compose non verificabile.")
    require(set(model["services"]) == {"worker"}, "Il progetto non contiene un solo servizio worker.")
    return model


def model_except_image(model):
    result = copy.deepcopy(model)
    result["services"]["worker"].pop("image", None)
    return result


def read_limited(path, limit, root_owned=False):
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
        meta = os.fstat(f.fileno())
        require(stat.S_ISREG(meta.st_mode) and meta.st_size <= limit, "File non regolare o troppo grande.")
        if root_owned:
            require(meta.st_uid == 0 and not meta.st_mode & 0o022, "File amministrativo non protetto.")
        out = f.read(limit + 1)
    require(len(out) <= limit, "File troppo grande.")
    return out


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def market_safe(now):
    ny = now.astimezone(ZoneInfo("America/New_York"))
    rm = now.astimezone(ZoneInfo("Europe/Rome"))
    n = ny.hour * 60 + ny.minute
    # No internet/holiday dependency: allow at least 20 minutes beyond the regular NY session.
    if ny.weekday() < 5 and 550 <= n < 980:
        return False
    m = rm.hour * 60 + rm.minute
    return not any(abs(m-(h*60+minute)) <= 15 for h, minute in WAKES)


def operation_window():
    require(market_safe(dt.datetime.now(dt.timezone.utc)),
            "Finestra non sicura: ridistribuire fuori dall'orario USA e lontano dalle sveglie.")


def prepare_archive(data, sha, context):
    require(len(data) <= MAX_ARCHIVE, "Archivio troppo grande.")
    seen = set()
    amount = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as bundle:
        for member in bundle:
            path = Path(member.name)
            require(path.parts and path.parts[0] == "src" and ".." not in path.parts
                    and not path.is_absolute() and member.name not in seen and len(seen) < 2048,
                    "Percorso inatteso nell'archivio.")
            seen.add(member.name)
            destination = context / path
            if member.isdir():
                destination.mkdir(parents=True, exist_ok=True)
            else:
                require(member.isfile() and member.size <= 2 * 1024 * 1024, "Elemento non consentito nell'archivio.")
                amount += member.size
                require(amount <= MAX_ARCHIVE, "Sorgenti troppo grandi.")
                destination.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as f, destination.open("xb") as out:
                    shutil.copyfileobj(f, out)
    manifest = context / "src/build-identity.json"
    identity = json.loads(read_limited(manifest, 4096))
    require(identity["commit"] is None, "Metadati sorgente inattesi.")
    require((context / "src/cli.ts").is_file(), "CLI non inclusa.")
    identity.update(commit=sha, builtAt=dt.datetime.now(dt.timezone.utc).isoformat())
    manifest.write_text(json.dumps(identity) + "\n", encoding="utf-8")


def paper_worker(data):
    cfg = data["Config"]
    env = dict(s.split("=", 1) for s in cfg["Env"] if "=" in s)
    lab = cfg["Labels"]
    require(lab["com.docker.compose.project"] == PROJECT and lab["com.docker.compose.service"] == "worker",
            "Etichetta del worker non corrispondente.")
    require(lab["com.docker.compose.project.config_files"].split(",") == list(map(str, (MAIN, STATE, RELEASE))),
            "File Compose attivi diversi da quelli attesi.")
    require(Path(lab["com.docker.compose.project.working_dir"]) in (MAIN.parent, MAIN.parent.parent),
            "Directory Compose inattesa.")
    require(env.get("ALPACA_PAPER_TRADE") == "true" and env.get("TRADINGSIM_EXECUTION_MODE") == "paper-auto"
            and set(env.get("TRADINGSIM_STRATEGIES", "").split(",")) == {"orb", "resistance"},
            "Modalità Paper o strategie non corrispondenti.")
    require(cfg["Cmd"] == ["schedule"], "Comando del worker inatteso.")
    for dest in ("/var/lib/tradingsim", "/home/tradingsim-agent/.codex"):
        require(any(m["Destination"] == dest and m["Type"] == "volume" and m["RW"] for m in data["Mounts"]),
                "Volume di stato o Codex non corrispondente.")
    require(data["State"]["Running"] and data["State"].get("Health", {}).get("Status") == "healthy",
            "Worker non attivo e sano.")


def runtime(data):
    cfg = data["Config"]
    return (sorted(cfg["Env"]), cfg["Cmd"], cfg["Entrypoint"], cfg["User"], cfg["WorkingDir"],
            sorted((m["Destination"], m["Type"], m.get("Name"), m["Source"], m["RW"]) for m in data["Mounts"]),
            data["HostConfig"]["RestartPolicy"])


def only_worker(expected):
    ids = docker("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=tradingsim",
                 "--filter", "label=com.docker.compose.service=worker", why="Conteggio worker non verificabile.").decode().split()
    require(ids == [expected], "Serve un solo container worker, anche tra quelli fermi.")


def image_id(ref):
    value = docker("image", "inspect", "-f", "{{.Id}}", ref, why="Immagine locale non verificabile.").decode().strip()
    require(DIGEST.fullmatch(value), "ID immagine inatteso.")
    return value


def stage_release(path, content):
    fd, temp = tempfile.mkstemp(prefix=".tradingsim-release-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as w:
            w.write(content)
            w.flush()
            os.fsync(w.fileno())
        os.replace(temp, path)
        dfd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def admin_check():
    require(os.geteuid() == 0 and platform.machine() == "aarch64", "Eseguire localmente come amministratore sul KickPi ARM64.")
    require(ROOT.stat().st_uid == 0 and not ROOT.stat().st_mode & 0o022 and not ROOT.is_symlink(),
            "Directory amministrativa non protetta.")
    require(ENV_FILE.is_file() and not ENV_FILE.is_symlink() and ENV_FILE.stat().st_uid == 0 and not ENV_FILE.stat().st_mode & 0o077,
            "File ambiente amministrativo non protetto.")


def run(args):
    global COMPOSE_DIR
    admin_check()
    require(SHA.fullmatch(args.revision) and DIGEST.fullmatch(args.base_image)
            and re.fullmatch(r"[0-9a-f]{64}", args.archive_sha256), "Pin incompleti.")
    os.umask(0o077)
    old_override = read_limited(RELEASE, 4096, root_owned=True)
    require(OVERRIDE.fullmatch(old_override.decode()), "Il file release attivo non contiene soltanto worker.image.")
    read_limited(STATE, 16384, root_owned=True)
    require(sha256(read_limited(MAIN, 16384)) == BASE_COMPOSE_SHA256, "Compose base non coincide con il file revisionato.")
    operation_window()
    before = inspect()
    paper_worker(before)
    COMPOSE_DIR = Path(before["Config"]["Labels"]["com.docker.compose.project.working_dir"])
    only_worker(before["Id"])
    old_id = before["Image"]
    require(old_id == args.base_image, "Il container non usa il digest immagine atteso; nessuna modifica applicata.")
    old_model = compose_model()
    old_ref = old_model["services"]["worker"]["image"]
    require(old_ref == OVERRIDE.fullmatch(old_override.decode())[2] and image_id(old_ref) == old_id,
            "Il riferimento di rollback del Compose non coincide con l'immagine in uso.")
    data = read_limited(args.archive, MAX_ARCHIVE)
    require(sha256(data) == args.archive_sha256, "SHA256 sorgenti inatteso.")
    token = args.revision[:12]
    base_tag = "tradingsim-kickpi:retained-" + old_id[7:19]
    new_tag = "tradingsim-kickpi:release-" + args.revision
    image_override = f"services:\n  worker:\n    image: {new_tag}\n".encode()
    with tempfile.TemporaryDirectory(prefix="tradingsim-stage-") as p:
        ctx = Path(p)
        prepare_archive(data, args.revision, ctx)
        (ctx / "Dockerfile").write_text(
            "FROM " + base_tag + "\nRUN [\"rm\",\"-rf\",\"/app/src\"]\nCOPY src/ /app/src/\n"
            "LABEL org.opencontainers.image.revision=" + args.revision + "\n", encoding="utf-8")
        candidate_override = ctx / "override.yaml"
        candidate_override.write_bytes(image_override)
        candidate_model = compose_model((MAIN, STATE, candidate_override))
        require(model_except_image(old_model) == model_except_image(candidate_model),
                "Il modello Compose cambierebbe oltre alla sola immagine.")
        require(candidate_model["services"]["worker"]["image"] == new_tag, "Immagine candidata non configurata.")
        if not args.apply:
            print("Preflight riuscito. Nessuna immagine creata e nessun servizio modificato.")
            return
        docker("tag", old_id, base_tag, why="Backup immagine locale fallito.")
        require(image_id(base_tag) == old_id, "Tag di base non corrispondente.")
        docker("build", "--no-cache", "--network", "none", "--pull=false", "--tag", new_tag, str(ctx),
               why="Build locale offline fallita (nessuna modifica al worker).", timeout=180)
        new_id = image_id(new_tag)
        lab = docker("image", "inspect", "-f", '{{ index .Config.Labels "org.opencontainers.image.revision" }}', new_id,
                     why="Provenienza OCI non verificabile.").decode().strip()
        app = docker("run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "bun", new_id,
                     "-e", 'import {producer,footer} from "/app/src/version.ts"; console.log(JSON.stringify([producer.commit,footer(producer)]))',
                     why="Provenienza app non verificabile.", timeout=30)
        require(lab == args.revision and json.loads(app) == [args.revision, "Versione " + args.revision[:7]],
                "Provenienza immagine, sorgenti e notifica non allineati.")
        operation_window()
        now = inspect()
        require(now["Id"] == before["Id"] and now["Image"] == old_id and runtime(now) == runtime(before)
                and read_limited(RELEASE, 4096, root_owned=True) == old_override and compose_model() == old_model,
                "Il worker è cambiato durante la preparazione. Nessuna sostituzione.")
        require(image_id(old_ref) == old_id and image_id(new_tag) == new_id, "Tag cambiati durante la preparazione.")
        backup = ROOT / f"compose.entry-times.rollback-{token}.yaml"
        with backup.open("xb") as f:
            f.write(old_override)
            f.flush()
            os.fsync(f.fileno())
        def recreate():
            docker(*compose(["up", "--detach", "--no-deps", "--no-build", "--pull", "never", "--force-recreate",
                             "--wait", "--wait-timeout", "90", "worker"]), timeout=145,
                   why="Ricreazione o health check non riuscito.")
        try:
            stage_release(RELEASE, image_override)
            recreate()
            new = inspect()
            paper_worker(new)
            only_worker(new["Id"])
            require(new["Image"] == new_id and runtime(new) == runtime(before), "Verifica finale runtime non riuscita.")
        except (Exception, KeyboardInterrupt) as e:
            try:
                # Restore only the Compose release override and immutable image. Keep the existing volumes.
                stage_release(RELEASE, old_override)
                require(image_id(old_ref) == old_id, "Il tag originale non punta più all'immagine di rollback.")
                recreate()
                restored = inspect()
                paper_worker(restored)
                only_worker(restored["Id"])
                require(restored["Image"] == old_id and runtime(restored) == runtime(before), "Rollback non verificato.")
            except (Exception, KeyboardInterrupt):
                raise Failure("URGENTE: rollback non verificato. Il file di backup è in /etc/tradingsim-kickpi; verificare il servizio localmente.") from None
            raise Failure("Attivazione non riuscita; ripristinato il worker precedente sullo stesso stato.") from e
    print("Attivo e sano: Versione " + args.revision[:7] + " · Paper · volumi e configurazione invariati.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--archive-sha256", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--base-image", required=True)
    parser.add_argument("--apply", action="store_true", help="ricrea il solo worker; senza, verifica e non cambia nulla")
    args = parser.parse_args()
    try:
        with open("/run/lock/tradingsim-rollout.lock", "a", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW, 0o600)) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            run(args)
    except Failure as e:
        raise SystemExit(str(e)) from None
    except (OSError, ValueError, UnicodeError, KeyError, tarfile.TarError):
        raise SystemExit("Verifica locale non riuscita; nessun dato riservato è stato mostrato.") from None


if __name__ == "__main__":
    main()
