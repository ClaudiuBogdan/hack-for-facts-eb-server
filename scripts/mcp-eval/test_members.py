"""Offline checks for the same two tools and evidence exposed to both models."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from members import TOOLS, command

RESOLVE, ACTIVITY = TOOLS


def call(*pairs, speeches=False):
    with tempfile.TemporaryDirectory() as work:
        messages = [dict(jsonrpc="2.0", id=i, method="tools/call", params=dict(name=name, arguments=args))
                    for i, (name, args) in enumerate(pairs, 1)]
        wire = "".join(json.dumps(message) + "\n" for message in messages)
        stdout = subprocess.check_output(command(Path(work), speeches), cwd=work, input=wire, text=True)
        return [json.loads(line)["result"] for line in stdout.splitlines()]


class MemberTests(unittest.TestCase):
    def test_candidate_list_is_not_a_winner(self):
        names, limited, folded, missing = [
            row["structuredContent"] for row in call(*[
                (RESOLVE, dict(dim="person", q=q, limit=n)) for q, n in (
                    ("Ana Miron", 10), ("Miron", 1), ("STEFAN TURCANU", 10), ("Absent", 10))])]
        self.assertEqual([x["value"] for x in names["items"]], ["701", "702"])
        self.assertEqual(len(limited["items"]), 1)
        for record in (names, limited):
            self.assertNotIn("Resolved", record["summary"])
        self.assertEqual(folded["items"][0]["value"], "703")
        self.assertEqual(missing["items"], [])

    def test_dated_vote_uses_its_own_mandate(self):
        row, = call((ACTIVITY, dict(personId="705", kinds=["votes"])))
        item = row["structuredContent"]["item"]
        self.assertEqual([(v["voteDate"], v["voteKey"], v["choice"], v["mandateKey"]) for v in item["votes"]],
                         [("2025-05-10", "V105", "pentru", "2:2024:39"),
                          ("2022-05-10", "V103", "impotriva", "2:2020:49")])

    def test_silent_widening_is_rejected(self):
        rows = call((RESOLVE, dict(dim="person", q="Miron", legislature="2024")),
                    (ACTIVITY, dict(personId="703", mandateKey="2:2020:78")),
                    (ACTIVITY, {}), (ACTIVITY, dict(personId="703", legislature="2020")))
        self.assertEqual(len(rows), 4)
        for row in rows:
            self.assertTrue(row.get("isError") or row["structuredContent"]["ok"] is False)
        self.assertIn("group", rows[0]["structuredContent"]["error"])
        self.assertIn("exactly one", rows[1]["structuredContent"]["error"])

    def test_older_mandate_is_discoverable_even_when_limit_fills(self):
        sample, older, full, absent = [
            r["structuredContent"] for r in call(
                (ACTIVITY, dict(personId="703", limit=1, kinds=["votes"])),
                (ACTIVITY, dict(mandateKey="2:2020:78")),
                (ACTIVITY, dict(personId="703")),
                (ACTIVITY, dict(mandateKey="missing")))]
        self.assertEqual(sample["meta"], {"sampled": True})
        self.assertEqual([v["voteKey"] for v in sample["item"]["votes"]], ["V81"])
        self.assertEqual(sample["item"]["control"], [])
        term = sample["item"]["mandates"][1]
        self.assertEqual(term["legislature"], "2020")
        self.assertEqual(term["link"], "https://example.test/parlament/membri/2%3A2020%3A78")
        self.assertEqual(older["link"], term["link"])
        self.assertEqual([c["itemKey"] for c in older["item"]["control"]], ["Q31"])
        self.assertEqual([(v["voteKey"], v["mandateKey"]) for v in full["item"]["votes"]],
                         [("V81", "2:2024:35"), ("V80", "2:2024:35"), ("V44", "2:2020:78")])
        self.assertNotIn("item", absent)
