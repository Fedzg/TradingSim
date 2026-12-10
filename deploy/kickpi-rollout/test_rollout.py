from pathlib import Path
import datetime as dt
import hashlib
import io
import os
import unittest
import tempfile
import tarfile
import sys
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).parent))
import rollout

def archive(fields):
    b = io.BytesIO()
    with tarfile.open(fileobj=b, mode="w") as t:
        for path, content in fields.items():
            f = content.encode()
            h = tarfile.TarInfo(path)
            h.size = len(f)
            t.addfile(h, io.BytesIO(f))
    return b.getvalue()

class TestRollout(unittest.TestCase):
    def test_paper_window(self):
        for stamp in ("2026-12-10T18:35:00+00:00", "2026-12-13T08:03:00+00:00"):
            self.assertFalse(rollout.market_safe(dt.datetime.fromisoformat(stamp)))
        for stamp in ("2026-12-10T02:35:00+00:00", "2026-12-13T16:35:00+00:00"):
            self.assertTrue(rollout.market_safe(dt.datetime.fromisoformat(stamp)))

    def test_verified_bundle(self):
        b = archive({"src/cli.ts":"// mock", "src/build-identity.json":'{"commit":null,"version":"2.0"}'})
        with tempfile.TemporaryDirectory() as p:
            rollout.prepare_archive(b, "2"*40, Path(p))
            m = (Path(p)/"src/build-identity.json").read_text()
            self.assertIn("2"*40,m)
            self.assertIn("builtAt",m)

    def test_tar_escape_and_file_type(self):
        for name in ("src/../other", "/src/a.ts", "config.txt"):
            with tempfile.TemporaryDirectory() as p, self.assertRaises(rollout.Failure):
                rollout.prepare_archive(archive({name:"x"}), "2"*40, Path(p))
        b = io.BytesIO()
        with tarfile.open(fileobj=b, mode="w") as t:
            h = tarfile.TarInfo("src/a.ts")
            h.type = tarfile.SYMTYPE
            h.linkname = "/etc/passwd"
            t.addfile(h)
        with tempfile.TemporaryDirectory() as p, self.assertRaises(rollout.Failure):
            rollout.prepare_archive(b.getvalue(), "2"*40, Path(p))

    def test_override_and_only_image_compare(self):
        for valid in ('services:\n  worker:\n    image: tradingsim-kickpi:x\n',
                      'services:\n  worker:\n    image: "tradingsim-kickpi:x"\n'):
            self.assertEqual(rollout.OVERRIDE.fullmatch(valid)[2],"tradingsim-kickpi:x")
        self.assertIsNone(rollout.OVERRIDE.fullmatch("services:\n  worker:\n    image: foo\n    privileged: true\n"))
        a = {"services":{"worker":{"image":"old","environment":{"hidden":"redacted"}}}}
        b = {"services":{"worker":{"image":"new","environment":{"hidden":"redacted"}}}}
        self.assertEqual(rollout.model_except_image(a),rollout.model_except_image(b))
        b["services"]["worker"]["environment"]["hidden"]="changed"
        self.assertNotEqual(rollout.model_except_image(a),rollout.model_except_image(b))

    def test_atomic_override_and_no_follow(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d)/"override.yaml"
            rollout.stage_release(base,b"old")
            rollout.stage_release(base,b"new")
            self.assertEqual(rollout.read_limited(base,100),b"new")
            link=Path(d)/"link"
            link.symlink_to(base)
            with self.assertRaises(OSError): rollout.read_limited(link,100)

class MockDockerTest(unittest.TestCase):
    def test_preflight_apply_and_rollback(self):
        for mode in ("preflight", "apply", "rollback"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d:
                p=Path(d)
                root=p/"admin"; root.mkdir()
                main=p/"compose.yaml"; main.write_text("test")
                old_release=root/"release.yaml"; old_release.write_text("services:\n  worker:\n    image: original\n")
                state=root/"state.yaml"; state.write_text("test")
                env=root/"worker.env"; env.write_text("test")
                inputs=p/"source.tar"
                inputs.write_bytes(archive({"src/cli.ts":"// mock","src/build-identity.json":'{"commit":null,"version":"2.0"}'}))
                base_id="sha256:"+"1"*64
                candidate_id="sha256:"+"2"*64
                revision="3"*40
                new_tag="tradingsim-kickpi:release-"+revision
                tags={"original":base_id}
                callback_calls=[]
                state_now={"image":base_id,"id":"old-container"}
                def model(paths=None):
                    override=(paths or (None,None,old_release))[2]
                    model={"services":{"worker":{"image":rollout.OVERRIDE.fullmatch(override.read_text())[2],"environment":{"token":"never print this"}}}}
                    return model
                def inspect():
                    return {
                        "Config":{"Env":["ALPACA_PAPER_TRADE=true","TRADINGSIM_EXECUTION_MODE=paper-auto","TRADINGSIM_STRATEGIES=orb,resistance","SAFE_TEST=neverprint"],
                                "Entrypoint":["start"],"User":"","WorkingDir":"/app","Cmd":["schedule"],
                                "Labels":{"com.docker.compose.project":"tradingsim","com.docker.compose.service":"worker",
                                          "com.docker.compose.project.config_files":",".join(map(str,(main,state,old_release))),
                                          "com.docker.compose.project.working_dir":str(p)}},
                        "Mounts":[{"Destination":k,"Type":"volume","Name":n,"Source":"/v/"+n,"RW":True} for k,n in
                                  (("/var/lib/tradingsim","state"),("/home/tradingsim-agent/.codex","codex"))],
                        "State":{"Running":True,"Health":{"Status":"healthy"}},
                        "Id":state_now["id"],"Image":state_now["image"],"HostConfig":{"RestartPolicy":{"Name":"unless-stopped"}}}
                def docker(*a, **k):
                    callback_calls.append(a)
                    if a[0]=="tag":
                        tags[a[2]]=a[1]
                    elif a[0]=="build":
                        self.assertIn("none",a); self.assertIn("--pull=false",a)
                        tags[new_tag]=candidate_id
                    elif a[:2]==("image","inspect"):
                        return revision.encode()
                    elif a[0]=="run":
                        self.assertIn("none",a); self.assertNotIn("-v",a)
                        return ('["'+revision+'","Versione '+revision[:7]+'"]').encode()
                    elif a[0]=="compose" and "up" in a:
                        ref=model()["services"]["worker"]["image"]
                        state_now.update(image=tags[ref],id=ref+"-container")
                        if mode=="rollback" and ref==new_tag:
                            raise rollout.Failure("mock unhealthy")
                    else:
                        raise AssertionError(a)
                plain_read=rollout.read_limited
                args=SimpleNamespace(archive=inputs, archive_sha256=rollout.sha256(inputs.read_bytes()), revision=revision,
                                     base_image=base_id, apply=mode!="preflight")
                with patch.multiple(rollout, ROOT=root, MAIN=main, RELEASE=old_release, STATE=state, ENV_FILE=env,
                                    admin_check=lambda:None, operation_window=lambda:None, compose_model=model, inspect=inspect,
                                    COMPOSE_DIR=None, only_worker=lambda x:None, image_id=lambda ref:tags[ref],
                                    BASE_COMPOSE_SHA256=rollout.sha256(main.read_bytes()),
                                    read_limited=lambda path, limit, root_owned=False:plain_read(path,limit),docker=docker):
                    if mode=="rollback":
                        with self.assertRaisesRegex(rollout.Failure,"ripristinato"):
                            rollout.run(args)
                    else:
                        rollout.run(args)
                if mode=="preflight":
                    self.assertFalse(callback_calls)
                self.assertEqual(state_now["image"],candidate_id if mode=="apply" else base_id)
                self.assertEqual(model()["services"]["worker"]["image"],new_tag if mode=="apply" else "original")
                if mode!="preflight":
                    self.assertEqual((root/("compose.entry-times.rollback-"+revision[:12]+".yaml")).read_text(),
                                     "services:\n  worker:\n    image: original\n")

if __name__ == "__main__":
    unittest.main()
