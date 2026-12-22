"""Verify the synthetic MCP handshake and trial accounting without network access."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from summarize import median, summarize


class ReportTests(unittest.TestCase):
    def test_listing_is_observable(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "tools.json").write_text('[{"name":"search_entities"}]')
            command = [sys.executable, "-I", "-B", str(Path(__file__).with_name("simulation.py").resolve())]
            for method in ["ping", "tools/list"]:
                subprocess.run(command, cwd=folder, check=True, capture_output=True, text=True,
                               input=json.dumps(dict(id=1, method=method)) + "\n")
                if method == "ping":
                    self.assertFalse((folder / "listed").exists())
            self.assertEqual((folder / "listed").read_text(), "1")

    def test_partial_runs_and_failures_stay_visible(self):
        header = dict(fingerprint="a" * 64, jobs=3)
        data = dict(index=1, repeat=1, case="privacy", language="ro", arm="full",
                    answered=False, steps=0, passed=False, calls=0, retries=0, status="runtime",
                    cumulative=None, catalogRequested=False)
        scored = dict(data, status="finished", first=3, peak=4, cumulative=7, cached=2,
                      output=1, elapsedMs=18, steps=2, answered=True, catalogRequested=True)
        result = summarize([header, data, scored])
        self.assertEqual(result["recorded"], 1)
        full = result["arms"]["full"]
        self.assertEqual((full["passed"], full["attempts"], full["catalogRequested"]), (0, 2, 1))
        self.assertEqual(full["median"]["cumulative"], 7)
        self.assertEqual(median([3, None, 2]), "2.5")
        with self.assertRaises(ValueError):
            summarize([header, scored, dict(scored, passed=True)])
        with self.assertRaises(ValueError):
            summarize([header, data, dict(header, fingerprint="b" * 64)])


if __name__ == "__main__":
    unittest.main()
