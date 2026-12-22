import importlib.util, io, json, pathlib, tempfile, unittest

spec = importlib.util.spec_from_file_location(
    "urlfetch_stats", pathlib.Path(__file__).parent.parent / ".bin/urlfetch-stats.py")
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)

class FakeRes:
    def __init__(self, payload): self.payload = payload
    def read(self): return json.dumps(self.payload).encode()
    def __enter__(self): return self
    def __exit__(self, *a): return False

class T(unittest.TestCase):
    def test_fetch_get_token(self):
        seen = {}
        def opener(req, timeout): seen["url"] = req.full_url; return FakeRes({"counts": {"2026-12-22": 3}})
        out = mod.fetch({"name": "a", "url": "https://x/exec", "token": "t"}, opener)
        self.assertIn("action=urlfetch_stats&token=t", seen["url"]); self.assertEqual(out["counts"]["2026-12-22"], 3)
    def test_fetch_session_and_idtoken(self):
        urls = []
        def opener(req, timeout): urls.append(req.full_url); return FakeRes({})
        mod.fetch({"name": "a", "url": "https://x/exec", "token": "s", "auth": "session"}, opener)
        mod.fetch({"name": "a", "url": "https://x/exec", "token": "i", "auth": "idToken"}, opener)
        self.assertIn("sessionToken=s", urls[0]); self.assertIn("idToken=i", urls[1])
    def test_fetch_post(self):
        seen = {}
        def opener(req, timeout): seen["data"] = json.loads(req.data); return FakeRes({})
        mod.fetch({"name": "a", "url": "https://x/exec", "token": "t", "method": "POST"}, opener)
        self.assertEqual(seen["data"], {"token": "t", "action": "urlfetch_stats"})
    def test_counts_variants(self):
        self.assertEqual(mod.counts_of({"counts": {"d": 1, "x": "no"}}), {"d": 1})
        self.assertEqual(mod.counts_of({"days": {"d": 2}}), {"d": 2})
        self.assertEqual(mod.counts_of({"stats": {"d": 3}}), {"d": 3})
        self.assertEqual(mod.counts_of({"2026-12-22": 4, "ok": True}), {"2026-12-22": 4})
        self.assertEqual(mod.counts_of([1]), {})
        self.assertEqual(mod.counts_of({"counts": "no"}), {})
    def test_aggregate_and_error(self):
        def fake(e):
            if e["name"] == "bad": raise RuntimeError("x")
            return {"counts": {"2026-12-22": 5}}
        r = mod.aggregate([{"name": "a"}, {"name": "bad"}], fake)
        self.assertEqual(r["totals"], {"2026-12-22": 5})
        self.assertEqual(r["rows"][1]["error"], "RuntimeError")
    def test_main(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"
            p.write_text(json.dumps([{"name": "a", "url": "https://x/exec", "token": "t"}]))
            out = io.StringIO()
            rc = mod.main(config_path=p, fetch_fn=lambda e: {"counts": {"2026-12-22": 7}}, out=out)
            self.assertEqual(rc, 0); self.assertIn("TOTAL 2026-12-22=7", out.getvalue())
            out = io.StringIO()
            def boom(e): raise ValueError()
            rc = mod.main(config_path=p, fetch_fn=boom, out=out)
            self.assertEqual(rc, 1); self.assertIn("error=ValueError", out.getvalue())

if __name__ == "__main__":
    unittest.main()
