#!/usr/bin/env python3
"""Synthetic tests; no Google account or network required."""
import contextlib
import datetime as dt
import io
import json
import os
import pathlib
import tempfile
import unittest
from dataclasses import replace
from decimal import Decimal
from unittest.mock import patch
from zoneinfo import ZoneInfo

import importlib.machinery
import importlib.util
_loader = importlib.machinery.SourceFileLoader(
    "reel_import", str(pathlib.Path(__file__).parent.parent / ".bin" / "reel-import"))
_spec = importlib.util.spec_from_loader("reel_import", _loader)
run = importlib.util.module_from_spec(_spec)
_loader.exec_module(run)

DATA = json.loads(pathlib.Path(__file__).with_name('reel-import_fixture.json').read_text())
DAY = dt.date(2026, 12, 10)
JST = ZoneInfo('Asia/Tokyo')
FOLDER = 'fixture-reel'
VIDEO = b'\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isomiso2'


class FakeGog:
    def __init__(self, ambiguous=False, bad_readback=False, existing=False):
        self.ambiguous = ambiguous
        self.bad_readback = bad_readback
        self.existing = existing
        self.calls = []
        self.uploads = []
        self.closed = False

    def call(self, *args, **kw):
        self.calls.append(args)
        if args[:3] == ('photos', 'picker', 'create'):
            return {'session': {'id': 'fixture-session', 'pickerUri': 'https://photos.google.com/picker/fixture-session'}}
        if args[:3] == ('photos', 'picker', 'wait'):
            return {'session': {'id': 'fixture-session', 'mediaItemsSet': True}}
        if args[:3] == ('photos', 'picker', 'list'):
            return DATA
        if args[:3] == ('photos', 'picker', 'delete'):
            self.closed = True
            return
        if args[:3] == ('photos', 'picker', 'download'):
            assert args[3] == 'fixture-session'
            pathlib.Path(args[-1]).write_bytes(VIDEO)
            return
        if args[:2] == ('drive', 'ls'):
            loc = args[args.index('--parent')+1]
            if loc == 'root':
                return {'files': [{'id': 'Downloads-fixture'}, {'id': 'duplicate'}] if self.ambiguous else [{'id': 'Downloads-fixture'}]}
            if loc == 'Downloads-fixture':
                return {'files': [{'id': FOLDER}]}
            assert loc == FOLDER
            return {'files': [{'id': 'prior'}] if self.existing else None}
        if args[:2] == ('drive', 'get'):
            if args[2] == FOLDER:
                return {'file': {'id': FOLDER, 'name': 'Reel', 'mimeType': run.FOLDER,
                                 'parents': ['Downloads-fixture'], 'trashed': False, 'shared': False,
                                 'capabilities': {'canAddChildren': True}}}
            return {'file': {'id': 'fixture-upload', 'name': self.uploads[-1][0],
                             'parents': ['wrong'] if self.bad_readback else [FOLDER],
                             'size': str(len(VIDEO)), 'mimeType': 'video/mp4', 'trashed': False}}
        if args[:2] == ('drive', 'upload'):
            path = pathlib.Path(args[2])
            assert path.read_bytes() == VIDEO
            assert args[args.index('--parent')+1] == FOLDER
            assert args[args.index('--mime-type')+1] == 'video/mp4'
            assert '--replace' not in args
            name = args[args.index('--name')+1]
            self.uploads.append((name, path))
            return {'file': {'id': 'fixture-upload'}}
        raise AssertionError(args)


class ReelTests(unittest.TestCase):
    def burst(self, gap=5):
        return run.select_burst(DATA, JST, DAY, Decimal(gap))

    def live(self, gog, args, choices=()):
        class FixedDay(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, 10, 21, 0, tzinfo=tz)
        output, errors = io.StringIO(), io.StringIO()
        with patch.object(run, 'Gog', return_value=gog), patch.object(run.dt, 'datetime', FixedDay), \
             patch.object(run.sys.stdin, 'isatty', return_value=True), patch('builtins.input', side_effect=list(choices)), \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            result = run.main(['--account', 'fixture@example.test', *args])
        return result, output.getvalue(), errors.getvalue()

    def test_jst_day_video_only_sort_and_exact_gap(self):
        got, invalid = self.burst()
        self.assertEqual(['newest', 'small-gap'], [c.id for c in got])
        self.assertEqual(1, invalid)
        self.assertEqual(dt.time(21, 2), got[0].local_time.time())

    def test_gap_is_adjustable(self):
        self.assertEqual(['newest'], [c.id for c in self.burst(4)[0]])
        self.assertEqual(['newest', 'small-gap', 'exact-boundary'], [c.id for c in self.burst(6)[0]])

    def test_select_ids_exact_and_missing(self):
        got, _ = run.select_ids(DATA, JST, ['newest', 'previous-local-day'])
        self.assertEqual(['previous-local-day', 'newest'], [c.id for c in got])
        with self.assertRaises(run.Stop):
            run.select_ids(DATA, JST, ['newest', 'absent'])

    def test_no_incomplete_lists(self):
        with self.assertRaises(run.Stop):
            run.select_burst({**DATA, 'nextPageToken': 'more'}, JST, DAY, Decimal(5))

    def test_processing_filter(self):
        got, _ = self.burst()
        with patch('builtins.input', side_effect=['1', '2']):
            self.assertEqual([got[1]], run.choose([replace(got[0], status='PROCESSING'), got[1]], True))

    def test_default_preview_stays_in_photos(self):
        gog = FakeGog()
        status, out, _ = self.live(gog, [])
        self.assertEqual(status, 0)
        self.assertIn('Preview only', out)
        self.assertTrue(gog.closed)
        self.assertFalse(any(c[0] == 'drive' or c[:3] == ('photos', 'picker', 'download') for c in gog.calls))

    def test_one_clip_upload_verified_and_temp_removed(self):
        gog = FakeGog()
        status, out, _ = self.live(gog, ['--test-one'], ('1,2', '2', 'YES'))
        self.assertEqual(status, 0)
        self.assertIn('1 uploaded and verified', out)
        self.assertTrue(gog.closed)
        self.assertEqual(1, len(gog.uploads))
        self.assertIn('IMG_201_', gog.uploads[0][0])
        self.assertFalse(gog.uploads[0][1].exists())

    def test_not_confirmed_never_downloads_or_uploads(self):
        gog = FakeGog()
        self.assertEqual(self.live(gog, ['--save'], ('all', 'no'))[0], 0)
        self.assertFalse(gog.uploads)
        self.assertFalse(any(c[:3] == ('photos', 'picker', 'download') for c in gog.calls))
        self.assertTrue(gog.closed)

    def test_ambiguous_or_wrong_pinned_folder_stops_before_picker(self):
        for gog, args in [(FakeGog(ambiguous=True), []), (FakeGog(), ['--folder-id', 'wrong'])]:
            self.assertEqual(self.live(gog, ['--test-one', *args])[0], 1)
            self.assertFalse(any(c[0] == 'photos' for c in gog.calls))

    def test_existing_named_clip_skipped(self):
        gog = FakeGog(existing=True)
        status, out, _ = self.live(gog, ['--test-one'], ('1', 'YES'))
        self.assertEqual(status, 0)
        self.assertIn('1 already present', out)
        self.assertFalse(gog.uploads)

    def test_bad_drive_readback_not_reported_as_success(self):
        gog = FakeGog(bad_readback=True)
        status, out, err = self.live(gog, ['--save'], ('all', 'YES'))
        self.assertEqual(status, 1)
        self.assertNotIn('Verified in Drive', out)
        self.assertIn('uncertain', err)
        self.assertTrue(gog.closed)
        self.assertEqual(len(gog.uploads), 1)

    def test_malformed_or_unexpected_container_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = pathlib.Path(tmp) / 'media.bin'
            file.write_bytes(b'<html>Error page</html>')
            with self.assertRaises(run.Stop):
                run.video_format(file)

    def test_subprocess_uses_argv_account_client_and_json(self):
        mock = unittest.mock.Mock(returncode=0, stdout='{"file":{}}')
        with patch.dict(os.environ, {'GOG_ACCESS_TOKEN': 'not-used'}), \
             patch.object(run.subprocess, 'run', return_value=mock) as invoke:
            assert run.Gog('fixture@example.test', 'named').call('drive', 'get', 'some-id') == {'file': {}}
        argv = invoke.call_args.args[0]
        self.assertEqual(argv, ['gog', '--account', 'fixture@example.test', '--no-input', '--color=never',
                                '--client', 'named', '--json', 'drive', 'get', 'some-id'])
        self.assertNotIn('shell', invoke.call_args.kwargs)
        self.assertNotIn('GOG_ACCESS_TOKEN', invoke.call_args.kwargs['env'])


if __name__ == '__main__':
    unittest.main()
