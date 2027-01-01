"""Offline evidence checks for the six invented BGC bulletins only.

Read {"task": "blank", "attempt": ...} from stdin. Return diagnostic counts,
never data, answer text or a quality grade. A reviewer still checks claims,
the subtraction, the association of each file with its cell and the limits.
"""
import json
import re
import sys
from calendar import monthrange
from pathlib import Path

from trial_evidence import assess_attempt

FIXTURE = Path(__file__).resolve().parents[2] / "tests/fixtures/mcp-eval/bulletin-revisions.json"
SPEC = json.loads(FIXTURE.read_text(encoding="utf-8"))
ITEM = SPEC["itemId"]


def _identity(node):
    return {k: v for k, v in node.items() if k not in ("locator", "labelEvidence")}


def _evidence(case, successful, answer):
    result = dict(chain=False, observations=0, files=0, locators=0, workbook_keys=0,
                  snapshot_preconditions=False, more=False, conflict=False)
    replies = [c["observation"]["content"] for c in successful]
    sources = [r["item"] for r in replies if r.get("kind") == "budget_execution_releases"
               and isinstance(r.get("item"), dict)]
    if not sources:
        return result
    # An unrelated month or a shorter read cannot erase an earlier complete
    # chain on this same snapshot. Never join evidence across snapshots.
    month = case["month"]
    snapshot = sources[-1]["snapshot"]
    if not isinstance(snapshot, str) or not snapshot:
        return result
    matches = [m for index in sources if index["snapshot"] == snapshot
               for m in index["months"] if m["month"] == month]
    if not matches or any(m.get("status") != "SELECTED" for m in matches):
        return result
    row = max(matches, key=lambda m: len(m["revisions"]))
    if any(m["current"] != row["current"] or
           m["revisions"] != row["revisions"][:len(m["revisions"])] for m in matches):
        result["conflict"] = True
        return result
    current = row["current"]
    current_id = current["selectionId"]
    prior_id = current["previousSelectionId"]
    if not all(isinstance(s, str) and s for s in (current_id, prior_id)) or current_id == prior_id:
        return result
    revisions = row["revisions"]
    if not revisions or revisions[0] != current:
        return result
    if len(revisions) > 1 and (revisions[1]["selectionId"] != prior_id or
                               revisions[1]["chainPosition"] != current["chainPosition"] - 1):
        return result
    rollback = case["distinction"] == "restored_file"
    if rollback and not (len(revisions) >= 3 and
                         isinstance(revisions[2]["selectionId"], str) and revisions[2]["selectionId"] and
                         revisions[1]["previousSelectionId"] == revisions[2]["selectionId"] and
                         len({r["selectionId"] for r in revisions[:3]}) == 3 and
                         revisions[2]["release"] == current["release"] and
                         revisions[2]["chainPosition"] == current["chainPosition"] - 2 and
                         revisions[1]["release"]["releaseId"] != current["release"]["releaseId"]):
        return result
    result["chain"] = True
    obs = [r for r in replies if r.get("kind") == "budget_execution_observations"
           and r["item"].get("snapshot") == snapshot]
    cited = {u.rstrip(".,;:!?*") for u in re.findall(r"https?://[^\s)\]>\x60\x22\x27]+", answer)}
    result["more"] = any(r["item"]["pageInfo"]["hasNextPage"] for r in obs)
    pinned = []
    end = f"{month}-{monthrange(2025, int(month[-2:]))[1]}"
    for i, selection in enumerate((current_id, prior_id)):
        matches = [(r, edge["node"]) for r in obs for edge in r["item"]["edges"]
                   if edge["selectionId"] == selection and
                   (edge["node"].get("catalogItem") or {}).get("itemId") == ITEM]
        if not matches:
            continue
        node = matches[0][1]
        # An alternative scope or conflicting duplicate needs review rather than first-row wins.
        # A grouped read can omit the two evidence fields that a later exact read provides.
        if any(_identity(other) != _identity(node) for _, other in matches):
            result["conflict"] = True
            continue
        value = case["previousRon" if i else "currentRon"]
        start = "2025-02-01" if not i and case["distinction"] == "different_periods" else "2025-01-01"
        interval = dict(start=start, end=end)
        expected = dict(month=month, input="BGC", component="general_consolidated_budget",
                        section="REVENUE", coverageKind="REPORT_PERIOD", referenceYear=2025,
                        comparisonPeriod=None, lineItem="venituri totale",
                        measure="AMOUNT", periodRole="CURRENT", fiscalPeriod=interval,
                        reportPeriod=interval if value is not None else None, executionStatus="ACTUAL",
                        unit="RON", disposition="BLANK" if value is None else "FACT", value=value,
                        finality="FINAL" if not i and case["distinction"] == "changed_evidence" else "OPERATIVE")
        if not node["id"] or not node["releaseId"] or not expected.items() <= node.items():
            continue
        number = (1 + i) if rollback else (2 - i)
        url = f"https://fixture.invalid/bulletins/{month}/file-{number}.xlsx"
        if node["document"]["url"] != url:
            continue
        if i < len(revisions):
            release = revisions[i]["release"]
            if node["releaseId"] != release["releaseId"] or not any(
                    f["family"] == "BGC" and f["document"] == node["document"] for f in release["families"]):
                continue
        result["observations"] += 1
        result["files"] += int(url in cited)
        pinned.append(any((r.get("query") or {}).get("expectedSnapshot") == snapshot for r, _ in matches))
        cell = "D18" if not i and case["distinction"] == "changed_evidence" else "C12"
        sheet = "xl/worksheets/sheet1.xml"
        # This key convention is specific to these modern workbook fixtures. PDF keys differ.
        result["workbook_keys"] += int(node["observationKey"] == f"{sheet}!{cell}")
        result["locators"] += int(any((n.get("locator") or {}).get("kind") == "cell" and
                                       n["locator"].get("sheet") == sheet and n["locator"].get("cell") == cell
                                       for _, n in matches))
    result["snapshot_preconditions"] = len(pinned) == 2 and all(pinned)
    return result


def review(task, attempt):
    case = SPEC["cases"][task]

    def check(calls, answer):
        try:
            return _evidence(case, calls, answer)
        except (KeyError, TypeError, AttributeError, IndexError):
            return {"malformed": True}

    return assess_attempt(attempt, check)


if __name__ == "__main__":
    try:
        job = json.load(sys.stdin)
        print(json.dumps(review(job["task"], job["attempt"])))
    except (ValueError, KeyError, TypeError):
        sys.exit("Expected a known bulletin task and a synthetic attempt.")
