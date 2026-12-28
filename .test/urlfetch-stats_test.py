import importlib.util, io, json, pathlib, tempfile, unittest
from datetime import datetime, timezone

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
        self.assertEqual(r["missing"], ["bad"])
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

class PacificDate(unittest.TestCase):
    def test_winter_boundary(self):
        # 07:59Z is 23:59 PST on the previous day; 08:00Z is midnight PST.
        self.assertEqual(mod.pacific_today(datetime(2026, 12, 28, 7, 59, tzinfo=timezone.utc)), "2026-12-27")
        self.assertEqual(mod.pacific_today(datetime(2026, 12, 28, 8, 0, tzinfo=timezone.utc)), "2026-12-28")
    def test_summer_boundary(self):
        # PDT is UTC-7: 06:59Z is still the previous day.
        self.assertEqual(mod.pacific_today(datetime(2026, 7, 1, 6, 59, tzinfo=timezone.utc)), "2026-06-30")
        self.assertEqual(mod.pacific_today(datetime(2026, 7, 1, 7, 0, tzinfo=timezone.utc)), "2026-07-01")
    def test_fallback_matches_zoneinfo(self):
        from zoneinfo import ZoneInfo
        for day in ("2026-01-15", "2026-03-08", "2026-07-04", "2026-11-01", "2026-12-28"):
            d = datetime.strptime(day, "%Y-%m-%d").date()
            expected = -7 if mod._nth_sunday(d.year, 3, 2) <= d < mod._nth_sunday(d.year, 11, 1) else -8
            self.assertEqual(mod._pacific_offset(d).total_seconds() / 3600, expected)
        self.assertEqual(mod.pacific_today(datetime(2026, 3, 8, 10, 0, tzinfo=timezone.utc)),
                         datetime(2026, 3, 8, 10, 0, tzinfo=timezone.utc).astimezone(ZoneInfo("America/Los_Angeles")).strftime("%Y-%m-%d"))

class Thresholds(unittest.TestCase):
    def test_boundaries(self):
        self.assertIsNone(mod.threshold_for(9999))
        self.assertEqual(mod.threshold_for(10000), (10000, 50))
        self.assertEqual(mod.threshold_for(13999), (10000, 50))
        self.assertEqual(mod.threshold_for(14000), (14000, 70))
        self.assertEqual(mod.threshold_for(17000), (17000, 85))
        self.assertEqual(mod.threshold_for(20000), (17000, 85))

class Missing(unittest.TestCase):
    def test_missing_is_a_lower_bound(self):
        def fake(e):
            if e["name"] == "bad": raise RuntimeError("x")
            return {"counts": {"2026-12-22": 5}}
        entries = [{"name": "a"}, {"name": "bad"}]
        r = mod.aggregate(entries, fake)
        self.assertEqual(r["missing"], ["bad"])
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"; p.write_text(json.dumps(entries))
            rc = mod.main(config_path=p, fetch_fn=fake, out=out)
        text = out.getvalue()
        self.assertIn("TOTAL 2026-12-22>=5", text)
        self.assertIn("lower bound", text)
        self.assertEqual(rc, 1)

class Warn(unittest.TestCase):
    NOW = datetime(2026, 12, 28, 20, 0, tzinfo=timezone.utc)  # 12:00 PST on 12-28

    def _run(self, d, totals, warn=True, missing=(), command="cat >/dev/null", now=None):
        entries = [{"name": n} for n in totals] + [{"name": n} for n in missing]
        cfg = pathlib.Path(d) / "config.json"
        cfg.write_text(json.dumps(entries))
        def fake(e):
            if e["name"] in missing: raise RuntimeError("x")
            return {"counts": {"2026-12-28": totals[e["name"]]}}
        out = io.StringIO()
        rc = mod.main(config_path=cfg, fetch_fn=fake, out=out, now=now or self.NOW,
                      state_path=pathlib.Path(d) / "alerts.json", warn=warn,
                      alert_command=command)
        return rc, out.getvalue(), pathlib.Path(d) / "alerts.json"

    def test_alerts_once_per_threshold(self):
        with tempfile.TemporaryDirectory() as d:
            rc, text, state = self._run(d, {"a": 9000, "b": 1500})
            self.assertEqual(rc, 0)
            self.assertIn("ALERT 2026-12-28 50% sent", text)
            self.assertEqual(json.loads(state.read_text())["alerts"]["2026-12-28"], [50])
            rc, text, state = self._run(d, {"a": 9000, "b": 1500})
            self.assertNotIn("ALERT", text)
            rc, text, state = self._run(d, {"a": 13000, "b": 1500})
            self.assertIn("ALERT 2026-12-28 70% sent", text)
            self.assertEqual(json.loads(state.read_text())["alerts"]["2026-12-28"], [50, 70])
    def test_below_threshold_is_silent(self):
        with tempfile.TemporaryDirectory() as d:
            rc, text, state = self._run(d, {"a": 5000})
            self.assertEqual(rc, 0); self.assertNotIn("ALERT", text); self.assertFalse(state.exists())
    def test_missing_entry_does_not_hide_a_crossing(self):
        with tempfile.TemporaryDirectory() as d:
            rc, text, state = self._run(d, {"a": 17000}, missing=("social-gas",))
            self.assertEqual(rc, 1)
            self.assertIn("ALERT 2026-12-28 85% sent", text)
            self.assertIn("未取得: social-gas", text)
            self.assertIn("下限", text)
    def test_delivery_failure_is_not_recorded(self):
        with tempfile.TemporaryDirectory() as d:
            rc, text, state = self._run(d, {"a": 10500}, command="false")
            self.assertEqual(rc, 3); self.assertIn("not delivered", text); self.assertFalse(state.exists())
    def test_dry_run_sends_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            entries = [{"name": "a"}]
            cfg = pathlib.Path(d) / "config.json"; cfg.write_text(json.dumps(entries))
            out = io.StringIO()
            rc = mod.main(config_path=cfg, fetch_fn=lambda e: {"counts": {"2026-12-28": 12000}},
                          out=out, now=self.NOW, state_path=pathlib.Path(d) / "alerts.json",
                          warn=True, alert_command="cat >/dev/null", dry_run=True)
            self.assertIn("[dry-run]", out.getvalue())
            self.assertFalse((pathlib.Path(d) / "alerts.json").exists())
    def test_uses_pacific_date_not_utc(self):
        # 07:00Z on 12-28 is still 12-27 in Pacific time, so a 12-27 crossing is
        # evaluated against that date and the 12-28 key is not alerted.
        with tempfile.TemporaryDirectory() as d:
            entries = [{"name": "a"}]
            cfg = pathlib.Path(d) / "config.json"; cfg.write_text(json.dumps(entries))
            out = io.StringIO()
            mod.main(config_path=cfg, fetch_fn=lambda e: {"counts": {"2026-12-27": 12000}},
                     out=out, now=datetime(2026, 12, 28, 7, 0, tzinfo=timezone.utc),
                     state_path=pathlib.Path(d) / "alerts.json", warn=True,
                     alert_command="cat >/dev/null")
            self.assertIn("ALERT 2026-12-27 50% sent", out.getvalue())

class AlertText(unittest.TestCase):
    def test_format(self):
        result = {"rows": [{"name": "ai-gas", "counts": {"2026-12-28": 9000}, "error": None},
                           {"name": "reader-gas", "counts": {"2026-12-28": 1200}, "error": None}],
                  "totals": {"2026-12-28": 10200}, "missing": []}
        text = mod.format_alert("2026-12-28", 10200, 10000, 50, result)
        self.assertIn("2026-12-28", text); self.assertIn("10,200", text)
        self.assertIn("50%", text); self.assertIn("ai-gas", text)
    def test_format_with_missing(self):
        result = {"rows": [{"name": "ai-gas", "counts": {"2026-12-28": 10200}, "error": None}],
                  "totals": {"2026-12-28": 10200}, "missing": ["social-gas"]}
        text = mod.format_alert("2026-12-28", 10200, 10000, 50, result)
        self.assertIn("未取得: social-gas", text); self.assertIn("下限", text)

class State(unittest.TestCase):
    def test_prunes_old_days(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            mod.save_state({"alerts": {"2026-12-01": [50], "2026-12-27": [50, 70]}}, p, today="2026-12-28")
            data = json.loads(p.read_text())
            self.assertEqual(sorted(data["alerts"]), ["2026-12-27"])
            self.assertEqual(data["alerts"]["2026-12-27"], [50, 70])
    def test_corrupt_state_is_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"; p.write_text("{not json")
            self.assertEqual(mod.load_state(p), {"alerts": {}})

class UnexpectedShape(unittest.TestCase):
    """A 200 that carries no counters is not a confirmed zero."""

    def test_body_without_counters_counts_as_not_retrieved(self):
        entries = [{"name": "a"}, {"name": "odd"}]

        def fake(e):
            if e["name"] == "odd":
                return {"ok": True}
            return {"counts": {"2026-12-22": 5}}

        r = mod.aggregate(entries, fake)
        self.assertEqual(r["missing"], ["odd"])
        self.assertEqual(r["rows"][1]["error"], "NoCounts")
        self.assertEqual(r["rows"][1]["counts"], {})
        self.assertIsNone(r["rows"][0]["error"])

    def test_lower_bound_and_exit_code_follow(self):
        entries = [{"name": "a"}, {"name": "odd"}]

        def fake(e):
            if e["name"] == "odd":
                return {"ok": True}
            return {"counts": {"2026-12-22": 5}}

        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"; p.write_text(json.dumps(entries))
            out = io.StringIO()
            rc = mod.main(config_path=p, fetch_fn=fake, out=out)
        text = out.getvalue()
        self.assertIn("odd: -=0 error=NoCounts", text)
        self.assertIn("TOTAL 2026-12-22>=5", text)
        self.assertIn("lower bound", text)
        self.assertEqual(rc, 1)

    def test_empty_counts_is_still_a_confirmed_zero(self):
        entries = [{"name": "a"}]
        self.assertEqual(mod.aggregate(entries, lambda e: {"counts": {}})["missing"], [])
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"; p.write_text(json.dumps(entries))
            out = io.StringIO()
            rc = mod.main(config_path=p, fetch_fn=lambda e: {"counts": {}}, out=out)
        self.assertEqual(rc, 0)
        self.assertNotIn("lower bound", out.getvalue())

    def test_unexpected_shape_elsewhere_does_not_hide_a_crossing(self):
        entries = [{"name": "a"}, {"name": "odd"}]

        def fake(e):
            if e["name"] == "odd":
                return {"ok": True}
            return {"counts": {"2026-12-28": 17000}}

        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"; p.write_text(json.dumps(entries))
            out = io.StringIO()
            mod.main(config_path=p, fetch_fn=fake, out=out,
                     now=datetime(2026, 12, 28, 20, 0, tzinfo=timezone.utc),
                     state_path=pathlib.Path(d) / "alerts.json", warn=True,
                     alert_command="cat >/dev/null")
        text = out.getvalue()
        self.assertIn("ALERT 2026-12-28 85% sent", text)
        self.assertIn("\u672a\u53d6\u5f97: odd", text)


class LatestDay(unittest.TestCase):
    """A non-date key in counts must not win the latest slot."""

    def test_ignores_non_date_keys(self):
        self.assertEqual(mod.latest_day({"total": 999, "2026-12-27": 5, "2026-12-28": 7}),
                         ("2026-12-28", 7))

    def test_only_non_date_keys(self):
        self.assertEqual(mod.latest_day({"total": 999}), ("-", 0))

    def test_main_prints_the_newest_date(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "c.json"; p.write_text(json.dumps([{"name": "a"}]))
            out = io.StringIO()
            mod.main(config_path=p, out=out,
                     fetch_fn=lambda e: {"counts": {"2026-12-28": 7, "total": 999}})
        self.assertIn("a: 2026-12-28=7", out.getvalue())


class StateShapes(unittest.TestCase):
    """alerts.json that parses as JSON but has the wrong shape."""

    NOW = datetime(2026, 12, 28, 20, 0, tzinfo=timezone.utc)

    def test_bare_number_for_a_day(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            p.write_text(json.dumps({"alerts": {"2026-12-28": 50}}))
            self.assertEqual(mod.load_state(p), {"alerts": {"2026-12-28": [50]}})

    def test_unreadable_items_are_dropped_per_day(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            p.write_text(json.dumps({"alerts": {"2026-12-28": ["fifty"], "2026-12-27": 70}}))
            self.assertEqual(mod.load_state(p), {"alerts": {"2026-12-27": [70]}})

    def test_alerts_is_not_an_object(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            p.write_text(json.dumps({"alerts": ["fifty"]}))
            self.assertEqual(mod.load_state(p), {"alerts": {}})

    def test_warn_survives_a_day_given_as_a_number(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            p.write_text(json.dumps({"alerts": {"2026-12-28": 50}}))
            cfg = pathlib.Path(d) / "c.json"; cfg.write_text(json.dumps([{"name": "a"}]))
            out = io.StringIO()
            rc = mod.main(config_path=cfg, out=out,
                          fetch_fn=lambda e: {"counts": {"2026-12-28": 10200}},
                          now=self.NOW, state_path=p, warn=True,
                          alert_command="cat >/dev/null")
            self.assertEqual(rc, 0)
            self.assertNotIn("ALERT", out.getvalue())
            # nothing was sent, so the file keeps its original shape
            self.assertEqual(json.loads(p.read_text())["alerts"]["2026-12-28"], 50)

    def test_save_state_drops_unreadable_entries(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "alerts.json"
            mod.save_state({"alerts": {"2026-12-28": "fifty", "2026-12-27": [50, "x"]}}, p)
            self.assertEqual(json.loads(p.read_text()), {"alerts": {"2026-12-27": [50]}})


if __name__ == "__main__":
    unittest.main()
