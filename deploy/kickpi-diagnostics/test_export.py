#!/usr/bin/python3
import importlib.util
import io
import json
import os
import pathlib
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ts_export", pathlib.Path(__file__).with_name("export.py"))
exp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exp)
NOW = "2026-12-10T19:44:00.000Z"
SECRET = "SECRET-NEVER-EXPORTED-PRIVATE-IDENTIFIER"
SHA = "a"*40
IMAGE = "sha256:"+"b"*64
CONTAINER = "c"*64
UUID = "0"*8+"-"+"0000-"*3+"1"*12
LOG = "2026-12-10-1540-"+UUID+".json"
INTENT = "2026-12-10-1540-SPY-buy"


def archive(name, content, kind=tarfile.REGTYPE):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        member = tarfile.TarInfo(name)
        member.type = kind
        if kind == tarfile.REGTYPE:
            member.size = len(content)
        else:
            member.linkname = "/run/secrets"
        tar.addfile(member, io.BytesIO(content))
    return out.getvalue()


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.root.chmod(0o750)
        for directory in ("health", "logs", "intents", "providers"):
            (self.root/directory).mkdir()

    def dump(self, path, value):
        (self.root/path).write_text(json.dumps(value))

    def export(self):
        with exp.directory(None, *self.root.parts[1:]) as fd:
            return exp.export_state(fd, NOW)

    def test_strict_wake_window_and_filter_fields(self):
        self.dump("health/1540.json", {"date":"2026-12-10","slot":"15:40","scheduledTime":"16:02",
            "startedAt":"2026-12-10T15:02:21Z","at":"2026-12-10T15:02:39Z","code":0,
            "outcome":{"reasons":["Nessun ingresso autorizzato: "+SECRET], "alerts":[SECRET]}})
        self.dump("logs/"+LOG, {"run":"2026-12-10-1540","recordedAt":"2026-12-10T15:02:36Z",
            "diagnostics":[{"symbol":"SPY","strategy":"orb","status":"rejected","reason":SECRET,
                "filter":{"code":"rvol_low","actual":0.84,"required":SECRET,"reason":SECRET}},
                {"symbol":"QQQ","strategy":"resistance","status":"rejected",
                 "filter":{"code":"breakout_under","actual":700,"required":"> 709.33"}},
                {"symbol":"TLT","strategy":"orb","status":"rejected","filter":{"code":SECRET, "actual":SECRET}},
                {"symbol":SECRET,"strategy":"orb","status":"signal"}], "entryBlocks":[SECRET]})
        self.dump("logs/"+LOG.replace("111111","222222"), {"run":"2026-12-10-1540","recordedAt":"2026-12-10T15:20:36Z"})
        wake = self.export()["wakes"][2]
        self.assertEqual(wake["scheduled_rome"], "16:02")
        self.assertEqual(wake["started_at"], "2026-12-10T15:02:21.000Z")
        self.assertEqual(wake["finished_at"], "2026-12-10T15:02:39.000Z")
        self.assertEqual(wake["log_correlation"], "wake_time_window")
        self.assertEqual(wake["reason_categories"], ["no_eligible_entry"])
        self.assertEqual(wake["filters"][0], {"symbol":"SPY", "strategy":"orb","status":"rejected","filter":"rvol_low",
            "actual":0.84,"threshold":1.5,"unit":"ratio","operator":">=","at":None})
        self.assertEqual(wake["filters"][1]["threshold"],709.33)
        self.assertNotIn("filter", wake["filters"][2])
        self.assertNotIn(SECRET, json.dumps(wake))

    def test_unknown_legacy_filter_and_ambiguous_retry(self):
        self.dump("health/1540.json", {"date":"2026-12-10","slot":"15:40","at":"2026-12-10T15:02:39Z","code":0})
        self.dump("logs/"+LOG, {"run":"2026-12-10-1540", "diagnostics":[{"symbol":"SPY", "strategy":"orb", "reason":SECRET}]})
        wake = self.export()["wakes"][2]
        self.assertIsNone(wake["started_at"])
        self.assertEqual(wake["log_correlation"], "slot_only")
        self.assertEqual(wake["filters"][0]["status"], "legacy_unknown")
        self.dump("logs/"+LOG.replace("111111","222222"), {"run":"2026-12-10-1540"})
        self.assertEqual(self.export()["wakes"][2]["log_correlation"],"ambiguous")

    def test_unsafe_paths_links_fifos_and_large_records(self):
        self.dump("private.json", {"at": "2026-12-10T18:50:00Z","secret": SECRET})
        (self.root/"health/cycle.json").symlink_to(self.root/"private.json")
        os.mkfifo(self.root/"health/0900.json")
        os.link(self.root/"private.json", self.root/"health/1230.json")
        (self.root/"health/1540.json").write_text(" "*40000)
        data = self.export()
        self.assertEqual(data["cycle_coverage"],"invalid")
        self.assertEqual([wake["coverage"] for wake in data["wakes"]][:3],["invalid"]*3)
        self.assertNotIn(SECRET, json.dumps(data))
        with exp.directory(None,*self.root.parts[1:]) as fd:
            self.assertEqual(exp.read_record(fd,"../private.json")[0],"invalid")
            (self.root/"symlink").symlink_to("health",target_is_directory=True)
            with self.assertRaises(OSError):
                with exp.directory(fd,"symlink"):
                    pass

    def test_provider_safe_status_and_no_unattributed_pnl(self):
        self.dump("providers/twelve.json", {"pause":1796933000000,"calls":11,"errors":2,"day":"2026-12-10","daily":12,"private":SECRET})
        self.dump("news.json", {"lastSuccess":"2026-12-10T19:40:00Z","error":SECRET,"articles":[SECRET]})
        order={"id":INTENT,"attemptedAt":"2026-12-10T15:02:36Z","order":{"symbol":"SPY","side":"buy","qty":3,"reason":SECRET},
               "observed":{"id":UUID,"symbol":"SPY","side":"buy","client_order_id":INTENT,"status":"partially_filled","qty":"3","filled_qty":"2"}}
        self.dump("intents/"+INTENT+".json",order)
        data = self.export()
        self.assertEqual(data["news_cache"]["status"],"error_reported")
        self.assertEqual(data["providers"]["twelve"]["daily_units_utc"],12)
        orders = data["orders"]
        self.assertEqual(orders["records"][0]["status"],"partially_filled")
        self.assertEqual(orders["records"][0]["order_filled_qty"],2)
        self.assertIn("unavailable",orders["per_fill_coverage"])
        self.assertIn("unavailable",orders["closed_trades_coverage"])
        self.assertNotIn(SECRET,json.dumps(data))
        self.assertNotIn(UUID,json.dumps(orders))
        self.assertNotIn(INTENT,json.dumps(orders))
        order["observed"]["client_order_id"] = "other"
        self.dump("intents/"+INTENT+".json",order)
        self.assertIsNone(self.export()["orders"]["records"][0]["order_filled_qty"])

    def test_output_atomic_and_private(self):
        target = self.root/"telemetry.json"
        other = self.root/"private"
        other.write_text(SECRET)
        target.symlink_to(other)
        exp.publish({"schema":1,"checked_at":NOW},self.root,os.geteuid())
        self.assertFalse(target.is_symlink())
        self.assertEqual(target.stat().st_mode & 0o777, 0o640)
        self.assertEqual(json.loads(target.read_text())["checked_at"],NOW)
        self.assertEqual(other.read_text(),SECRET)

    def test_directory_entry_cap_returns_no_partial_orders(self):
        for i in range(5):
            (self.root/"intents"/str(i)).touch()
        with patch.object(exp,"MAX_SCAN",4):
            self.assertEqual(self.export()["orders"]["coverage"],"scan_limit")
            self.assertFalse(self.export()["orders"]["records"])


class DockerFixture(unittest.TestCase):
    def test_validate_only_fixed_metadata_commands(self):
        named = "tradingsim_state"
        state = "/var/lib/docker/volumes/"+named+"/_data"
        replies = iter([
            (exp.WORKER,CONTAINER,IMAGE,"tradingsim","worker","running","2026-12-10T15:02:00Z",0,"healthy","volume",named),
            (named,"local",state,"tradingsim","state",0),
            (SHA,),
            archive("build-identity.json", json.dumps({"commit":SHA,"credential":SECRET}).encode()),
        ])
        def result(*_, **_opts):
            value = next(replies)
            return value if isinstance(value, bytes) else b"\n".join(json.dumps(item).encode() for item in value)
        with patch.object(exp,"docker",side_effect=result) as mocked:
            worker, path = exp.docker_snapshot()
        self.assertEqual(str(path),state+"/state")
        self.assertTrue(worker["revision_match"])
        self.assertNotIn(SECRET,json.dumps(worker))
        self.assertEqual([c.args[0:2] for c in mocked.call_args_list],
                         [("container","inspect"),("volume","inspect"),("image","inspect"),("cp",CONTAINER+":/app/src/build-identity.json")])
        self.assertEqual(mocked.call_args_list[0].args[-1],"/tradingsim-worker-1")

    def test_wrong_volume_rejected_before_app_read(self):
        named="tradingsim_state"
        args = [
            (exp.WORKER,CONTAINER,IMAGE,"tradingsim","worker","running",None,0,"healthy","volume",named),
            (named,"local","/etc","tradingsim","state",0),
        ]
        data=[b"\n".join(json.dumps(item).encode() for item in fields) for fields in args]
        with patch.object(exp,"docker",side_effect=data) as mocks:
            with self.assertRaisesRegex(exp.ExportError,"state_volume_mismatch"): exp.docker_snapshot()
        self.assertEqual(mocks.call_count,2)

    def test_only_exact_legacy_external_volume_may_lack_labels(self):
        def probe(name, labels, driver="local", opts=0, mount=None):
            location = "/var/lib/docker/volumes/"+name+"/_data"
            fields = [
                (exp.WORKER,CONTAINER,IMAGE,"tradingsim","worker","running",None,0,"healthy","volume",name),
                (name,driver,mount or location,*labels,opts),
                (SHA,),
                archive("build-identity.json", json.dumps({"commit":SHA}).encode()),
            ]
            payloads = [data if isinstance(data,bytes) else b"\n".join(json.dumps(item).encode() for item in data)
                        for data in fields]
            with patch.object(exp,"docker",side_effect=payloads):
                worker, path = exp.docker_snapshot()
            self.assertTrue(worker["revision_match"])
            self.assertEqual(str(path),location+"/state")

        legacy = exp.LEGACY_STATE_VOLUME
        for labels in ((None,None), ("",""), ("tradingsim", ""), (None,"state")):
            with self.subTest(labels=labels): probe(legacy,labels)
        for kwargs in (
            {"name":"some_unrelated_state","labels":("","")},
            {"name":legacy+"x","labels":(None,None)},
            {"name":legacy,"labels":("different_project","")},
            {"name":legacy,"labels":("","different_volume")},
            {"name":legacy,"labels":("",""),"driver":"remote"},
            {"name":legacy,"labels":("",""),"opts":1},
            {"name":legacy,"labels":("",""),"mount":"/other"},
        ):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(exp.ExportError,"state_volume_mismatch"):
                probe(**kwargs)

    def test_archive_and_untrusted_marker_are_limited(self):
        self.assertIsNone(exp.image_identity(archive("build-identity.json",b"",tarfile.SYMTYPE)))
        self.assertIsNone(exp.image_identity(archive("../build-identity.json",b"{}")))
        self.assertIsNone(exp.image_identity(archive("build-identity.json",b"x"*4097)))
        self.assertIsNone(exp.image_identity(archive("build-identity.json",json.dumps({"commit":SECRET}).encode())))
        self.assertEqual(exp.image_identity(archive("build-identity.json",json.dumps({"commit":SHA}).encode())),SHA)


if __name__ == "__main__":
    unittest.main()
