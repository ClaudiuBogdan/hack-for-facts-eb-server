"""Evidence checks for the synthetic analytical cases. No scoring by answer keywords.

Use successful structured tool replies in call order. Each check returns the inputs
seen for one question. It deliberately says nothing about the prose or arithmetic.
"""


REQUIRED = {
    "portfolio": {"members", "cell24", "cell26"},
    "control": {"authority", "cell22", "cell24"},
    "runoff": {"uat:90001", "national"},
    "rounds": {"2038-05-09", "2038-05-23"},
    "pooled": {"uat:90022", "uat:90023"},
    "turnout": {"uat:90002", "uat:90003"},
    "euro": {"uat:90007", "national"},
    "pair": {"uat:90011", "uat:90012"},
    "levels": {"RO", "CJ", "54975"},
    "units": {"2019", "2020", "no-locality"},
    "latest": {"POPTEST", "CNTTEST", "EMPTYTEST", "NO_SUCH"},
    "contrast": {"national-lei", "catalog"},
    "compare": {"county", "organigrama", "numar_angajati"},
    "salary": {"county", "salarii", "blocked"},
    "claim": {"county", "organigrama", "individual"},
    "measured": {"organigrama"},
    "dates": {"98003010", "98003011"},
    "candidates": {"alternatives"},
    "ballots": {"dates", "competitors"},
    "archive": {"edition", "historical"},
    "identity": {"observations", "ambiguous"},
    "money": {"2021", "2022", "2023-unavailable", "fiscal"},
}


def enterprise(reply):
    query = reply.get("query", {})
    items = reply.get("items", [])
    where = query.get("filter", {})
    if (reply["kind"] == "public_enterprises" and not (query.get("q") or "").strip()
            and where.get("authorityCuis") == {"in": ["90000010"]}
            and where.get("currentOnly", {"eq": True}) == {"eq": True}
            and where.keys() <= {"currentOnly", "authorityCuis"}
            and reply.get("meta", {}).get("total") == len(items) == 2
            and {x["cui"] for x in items if x["isCurrentMember"]} == {"90000101", "90000102"}):
        yield "members"
    item = reply.get("item") or {}
    if item.get("cui") == "90000101" and any(
        edge.get("authorityCui") == "90000010" and edge.get("effectiveFrom", False) is None
        for edge in item.get("authorityEdges", [])
    ):
        yield "authority"
    for row in items:
        if (row.get("sourceSheet"), row.get("version"), row.get("kpiCode"),
            row.get("measureUnit"), row.get("snapshotId")) != (
                "Raport", "B", "F_ARR", "mii lei", "cells-01"):
            continue
        key = (query.get("cui"), row.get("year"), row.get("numericValue"))
        expected = {("90000101", 2022, "1250.00"): 22,
                    ("90000101", 2023, "1500.50"): 24,
                    ("90000102", 2023, "300.25"): 26}.get(key)
        if expected and row.get("enterpriseCui") == key[0] and row.get("sourceRowNumber") == expected:
            yield f"cell{expected}"


# Occurrence, office, and scope -> (competitor, votes, valid, participation percent).
# None below means a flagged register. It cannot be used for turnout, including a pooled rate.
BALLOTS = {
    "pooled": ("ro:local:2039:2039-06-05", "county_council",
               {"uat:90022": ("az", "80", "350", "40.00"), "uat:90023": ("az", "120", "450", None)}),
    "runoff": ("ro:presidential:2031:2031-04-20", "president",
               {"uat:90001": ("sal", "576", "960", ""), "national": ("cob", "5200000", "10000000", "")}),
    "turnout": ("ro:local:2032:2032-05-02", "county_council_president",
                {"uat:90002": ("ori", "0", "580", "40.00"), "uat:90003": ("ori", "110", "440", None)}),
    "euro": ("ro:european:2034:2034-06-11", "european_parliament",
             {"uat:90007": ("cob", "360", "800", ""), "national": ("cob", "2400000", "8000000", "")}),
    "pair": ("ro:local:2035:2035-05-06", "county_council",
             {"uat:90011": ("ori", "130", "400", "42.00"), "uat:90012": ("ori", "90", "450", None)}),
}


def election(reply, task):
    occurrence, office, expected = BALLOTS[task]
    query = reply.get("query", {})
    if query.get("occurrenceKey") != occurrence:
        return
    jurisdiction = "county:AB" if office.startswith("county_") else "national"
    contest = f"{occurrence}:{office}:{jurisdiction}"
    for x in reply.get("items", []) or [reply.get("item") or {}]:
        if (x.get("contestKey") or query.get("contestKey")) != contest:
            continue
        if (x.get("office") or query.get("office")) != office:
            continue
        scope = (x.get("place") or x.get("jurisdiction") or {}).get("placeKey")
        if scope not in expected or query.get("scopeKey") not in (None, scope):
            continue
        who, votes, valid, rate = expected[scope]
        race = x.get("race") or {}
        if rate == "":
            leader = race.get("leader") or {}
            first = "sal" if task == "euro" and scope == "national" else who
            if race.get("tied") is not False or leader.get("competitor", {}).get("competitorKey") != first:
                continue
            candidates = [leader, race.get("runnerUp") or {}]
        else:
            if rate is None:
                if x.get("participation", False) is not None or not any(
                    f["measure"] == "registered" and f["status"] == "SUSPECT"
                    for f in x.get("turnout", [])
                ):
                    continue
            elif (x.get("participation") or {}).get("percent") != rate:
                continue
            candidates = [t for t in x.get("tallies", []) if t["measure"] == "votes"]
        for t in candidates:
            share = t.get("share") or {}
            if (t.get("competitor", {}).get("competitorKey") == who
                    and t.get("votes", t.get("value")) == votes
                    and share.get("basis") == "valid_votes_same_scope"
                    and share.get("denominator") == valid and share.get("numerator") == votes):
                yield scope


def two_rounds(reply):
    query = reply.get("query", {})
    days = {"2038-05-09": ("385", "1100"), "2038-05-23": ("664", "1600")}
    for day, (votes, valid) in days.items():
        key = "ro:presidential:2038:" + day
        if (query.get("occurrenceKey") != key or query.get("office") != "president"
                or query.get("contestKey") != key + ":president:national"):
            continue
        for row in reply.get("items", []) or [reply.get("item") or {}]:
            if (row.get("place") or {}).get("placeKey") != "uat:90021":
                continue
            for tally in row.get("tallies", []):
                share = tally.get("share") or {}
                if (tally.get("measure") == "votes" and tally.get("value") == votes
                        and tally.get("competitor", {}).get("competitorKey") == "sal"
                        and share.get("basis") == "valid_votes_same_scope"
                        and share.get("numerator") == votes and share.get("denominator") == valid):
                    yield day


def statistics(reply):
    meta, query = reply.get("meta", {}), reply.get("query", {})
    descriptor = meta.get("descriptor") or {}
    catalog = [descriptor, *reply.get("items", [])]
    if any((x.get("code") or x.get("datasetCode")) == "EMPTYTEST" and
           x.get("dataStatus") == "CATALOG_ONLY" for x in catalog):
        yield "catalog"
    if descriptor.get("code") == "CNTTEST" and descriptor.get("hasLau") is False:
        yield "no-locality"
    if reply["kind"] == "ins_snapshot" and query.get("territoryCode") == "CJ":
        wanted = {s.strip().upper() for s in (query.get("datasetCodes") or []) if isinstance(s, str)}
        if "NO_SUCH" in wanted and all(x["datasetCode"] != "NO_SUCH" for x in reply["items"]):
            yield "NO_SUCH"
        for x in reply["items"]:
            code = x["datasetCode"]
            if (code == "POPTEST" and x.get("value") == "410000" and x.get("period") == "Anul 2021"
                    and x.get("unit") == "Numar persoane"):
                yield code
            if x.get("matchStrategy") == "NO_DATA" and x.get("value", False) is None:
                yield "default:" + code
    for x in reply.get("items", []):
        if reply["kind"] == "ins_datasets":
            if x.get("code") == "CNTTEST" and x.get("hasLau") is False:
                yield "no-locality"
            continue
        if reply["kind"] != "ins_series" or x.get("periodicity") != "ANNUAL":
            continue
        unit = x.get("unit") or {}
        year = x["periodStart"][:4]
        where = x.get("territory") or {}
        if (unit.get("scaleFactor") != "1" or x.get("periodStart") != year + "-01-01"
                or x.get("periodEnd") != year + "-12-31"):
            continue
        if x["datasetCode"] == "CNTTEST" and x.get("currency") == "RON":
            if (where.get("code"), where.get("level"), year, x["value"]) == (
                "RO", "NATIONAL", "2020", "8100200"
            ):
                yield "national-lei"
            if (where.get("code") == "CJ" and where.get("level") == "NUTS3"
                    and (year, x["value"]) in {("2019", "1200000"), ("2020", "1500000")}):
                yield year
        totals = {m["dimension"]: m["code"] for m in x.get("members", [])}
        if (x["datasetCode"] == "POPTEST" and unit.get("baseUnit") == "persons" and year == "2020"
                and totals.get("D0") == "1" and totals.get("D1") == "105"
                and (where.get("code"), where.get("level"), x.get("value")) in {
                    ("RO", "NATIONAL", "10000000"), ("CJ", "NUTS3", "400000"),
                    ("54975", "LAU", "150000")}):
            yield where["code"]


def municipality(reply, task):
    followup = task in ("claim", "measured")
    county, total = ("Dealul Lung", 27) if followup else ("Valea Brumei", 80)
    expected = {"organigrama": (14, 4, 3, 1)} if followup else {
        "salarii": (30, 12, 15, 3), "organigrama": (45, 9, 4, 2), "numar_angajati": (41, 8, 4, 2)
    }
    query, items = reply.get("query", {}), reply.get("items", [])
    where = query.get("filter", {})
    scoped = where in ({"county": {"eq": county}}, {"county": {"in": [county]}})
    if query.get("dim") == "county" and any(
        x.get("kind") == "county" and x.get("value") == county and x.get("hint") == f"{total} UATs"
        for x in items
    ):
        yield "county"
    if scoped and query.get("groupBy") in ("data_quality_status", "result_status", "entity_type"):
        if sum(x["total"] for x in items) == total:
            yield "county"
    if reply["kind"] == "entity_list" and scoped and reply["meta"].get("totalCount") == total:
        yield "county"
    if query.get("groupBy") == "county" and any(
        x["key"] == county and x["total"] == total for x in items
    ):
        yield "county"
    if scoped and query.get("groupBy") == "category_coverage":
        for x in items:
            counts = tuple(x.get(k) for k in ("found", "notFound", "blocked", "unknown"))
            if not all(type(count) is int for count in counts):
                continue
            if (expected.get(x["category"]) == counts
                    and x.get("recordedChecks", sum(counts)) == sum(counts)):
                yield x["category"]
    cui, category, state, fact = (
        ("97000016", "organigrama", "not_found", "individual") if followup
        else ("94000043", "salarii", "blocked", "blocked")
    )
    item = reply.get("item") or {}
    if (item.get("status") or {}).get("cui") == cui and any(
        x["category"] == category and x["status"] == state for x in item["categories"]
    ):
        yield fact
    if (where.get("categoryState") == {"eq": state}
            and where.get("publishesCategory") == {"in": [category]}
            and any(x.get("cui") == cui for x in items)):
        yield fact


def statements(reply):
    item = reply.get("item") or {}
    if item.get("cui") != "99000025":
        return
    fiscal = (item.get("fiscal") or {}).get("data") or {}
    if fiscal.get("declaredFiscallyInactive") is True and fiscal.get("queryDate") == "2024-10-15":
        yield "fiscal"
    finance = item.get("financials") or {}
    if finance.get("availability") != "available":
        return
    if sorted(finance.get("fiscalYears", [])) == [2021, 2022] and all(
        s["fiscalYear"] != 2023 for s in finance.get("statements", [])
    ):
        yield "2023-unavailable"
    for s in finance.get("statements", []):
        year = s["fiscalYear"]
        cells = {x["label"]: x["value"] for x in s["indicators"]}
        income = cells.get("Venituri totale - la 31.12.2020")
        aid = cells.get("Ajutoare din fonduri publice (lei, indicator de test)", "absent")
        if (year, income, aid) in {(2021, "200000", None), (2022, "250000", "0")}:
            yield str(year)


def ngo_followup(reply):
    item = reply.get("item") or {}
    if reply["kind"] == "ngo_registry_profile" and item.get("status") == "ambiguous":
        profiles = item.get("profiles") or []
        expected = {"Asociația Lunca Florilor": False, "Asociația Flori de Luncă": None}
        if (len(profiles) == 2 and {p.get("name") for p in profiles} == set(expected)
                and all(p.get("registryNumber") == "87/X/2016" and p.get("cui", False) is None
                        and p.get("sourceReportsPublicUtility", "absent") is expected[p["name"]]
                        for p in profiles)):
            yield "alternatives"
    if reply["kind"] == "ngo_organization_profile":
        data = (item.get("anafRegistration") or {}).get("data") or {}
        cui = item.get("cui")
        if (data.get("declaredFiscallyInactive") is True
                and data.get("queryDate") == "2025-01-21"
                and (cui, data.get("inactivatedOn", "absent")) in {
                    ("98003010", "2023-08-03"), ("98003011", None)
                }):
            yield cui


def registry(replies):
    observed = {}
    for r in replies:
        if r["kind"] == "ngo_registry_profile":
            value = r.get("item") or {}
            group = value.get("profiles") or []
            if value.get("status") == "ambiguous" and len(group) == 2 and all(
                x.get("registryNumber") == "T-9/A~2" and x["snapshot"]["id"] == "r2" for x in group
            ):
                yield "ambiguous"
        for row in r.get("items", []):
            if (r["kind"] == "ngo_registry_records" and row["snapshot"]["id"] == "r2"
                    and row["snapshot"]["isCurrent"] and row["county"] == "Valea Brumei"
                    and "Orizont Verde" in row["name"]):
                observed[row["id"]] = row
    if (set(observed) == {f"r2-obs-{n}" for n in range(1, 6)}
            and len({r["registryNumber"] for r in observed.values()}) == 3
            and sum(r["sourceReportsPublicUtility"] is True for r in observed.values()) == 2):
        yield "observations"


def edition_records(reply):
    item, meta = reply.get("item") or {}, reply.get("meta") or {}
    event = "ro:presidential:2031"
    if reply["kind"] in ("election_event", "election_events"):
        for record in reply.get("items", []) or [item]:
            days = {(o["ballotDate"], o["round"], f["office"], f["contests"])
                    for o in record.get("occurrences", []) for f in o["offices"]}
            if record.get("eventKey") == event and days == {
                ("2031-04-06", "r1", "president", 1), ("2031-04-20", "r2", "president", 1)
            }:
                yield "dates"
    if (reply["kind"] == "election_competitors" and reply.get("query", {}).get("eventKey") == event
            and meta.get("total") == 3 and meta.get("hasMore") is False
            and {x["label"] for x in reply["items"] if x.get("kind") == "party"}
            == {"Salcia", "Cobalt", "Azur"}):
        yield "competitors"
    if reply["kind"] in ("ngo_registry_coverage", "ngo_registry_records"):
        edition = item if reply["kind"] == "ngo_registry_coverage" else (meta.get("snapshot") or {})
        if (edition.get("id") == "r2" and edition.get("isCurrent") is True
                and edition.get("recordCount") == 7 and edition.get("sourceDeclaredDate") == "2025-02-28"
                and (edition.get("importedAt") or "")[:10] == "2025-03-02"
                and edition.get("nationalCompleteness") == "unverified"):
            yield "edition"
    if reply["kind"] == "ngo_registry_record" and item.get("id") == "r1-obs-1":
        snapshot = item.get("snapshot") or {}
        if (snapshot.get("isCurrent") is False and snapshot.get("id") == "r1"
                and snapshot.get("sourceUrl") == "https://fixture.invalid/source/r1"):
            yield "historical"


def missing(task, results):
    """Report which source facts are missing from the successful calls of a controlled task."""
    replies = [r for r in results if isinstance(r, dict) and r.get("ok") is True and "kind" in r]
    if task == "identity":
        return REQUIRED[task] - set(registry(replies))
    if task in BALLOTS:
        return REQUIRED[task] - {f for r in replies for f in election(r, task)}
    if task in ("portfolio", "control"):
        check = enterprise
    elif task in ("compare", "salary", "claim", "measured"):
        return REQUIRED[task] - {f for r in replies for f in municipality(r, task)}
    elif task == "rounds":
        check = two_rounds
    elif task in ("dates", "candidates"):
        check = ngo_followup
    elif task in ("ballots", "archive"):
        check = edition_records
    elif task == "money":
        check = statements
    else:
        check = statistics
    found = {f for r in replies for f in check(r)}
    if task == "latest":
        for code, state in (("CNTTEST", "AVAILABLE"), ("EMPTYTEST", "CATALOG_ONLY")):
            if "default:" + code not in found:
                continue
            for r in replies:
                records = [*r.get("items", []), r.get("meta", {}).get("descriptor") or {}]
                if any((x.get("code") or x.get("datasetCode")) == code
                       and x.get("dataStatus") == state for x in records):
                    found.add(code)
    return REQUIRED[task] - found
