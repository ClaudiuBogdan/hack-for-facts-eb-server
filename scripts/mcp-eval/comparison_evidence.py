"""Required data for the fictional comparison exercises.

Pass structured responses in order. Evidence sufficiency does not score answer text.
Additional valid paths must be checked against the same effective population.
"""
from decimal import Decimal, InvalidOperation


def amount(value):
    if not isinstance(value, (str, int)) or isinstance(value, bool):
        return None
    try:
        n = Decimal(value)
        return n if n.is_finite() else None
    except InvalidOperation:
        return None


LEADERS = {
    "supplier": ("recordCount", "count", (9, 8)),
    "value": ("valueAwardedSum", "value", (720, 820)),
}
START, OTHER = "91001111", "91002222"


# One fictional release. Values are (sum, contributor count) by year and county.
YEARS = {
    "profile": {"TURNOVER": {2023: {"CJ": (180000, 2), "IS": (202000, 2)}},
                "EMPLOYEES": {2023: {"CJ": (6, 2), "IS": (5, 2)}}},
    "annual": {"TURNOVER": {2023: {"CJ": (180000, 2), "IS": (202000, 2)},
                             2024: {"CJ": (220000, 2), "IS": (150000, 2)}}},
    "people": {"EMPLOYEES": {2023: {"CJ": (6, 2), "IS": (5, 2)},
                              2024: {"CJ": (9, 2), "IS": (5, 2)}}},
    "roster": {"EMPLOYEES": {2022: {"BV": (3, 2), "TM": (9, 2)},
                              2024: {"BV": (5, 2), "TM": (10, 1)}}},
    "multiple": {"EMPLOYEES": {2024: {"BV": (5, 2), "TM": (10, 1)}},
                 "TURNOVER": {2024: {"BV": (160000, 2), "TM": (244000, 1)}}},
    "areas": {"TURNOVER": {2022: {"CJ": (180000, 2), "TM": (200000, 1)},
                           2024: {"CJ": (220000, 2), "TM": (244000, 1)}}},
    "fixed": {"TURNOVER": {
        2022: {"CJ": (180000, 2), "IS": (90000, 1), "BV": (53000, 2),
               "TM": (270000, 2), "B": (280000, 1)},
        2024: {"CJ": (160000, 1), "IS": (150000, 1), "BV": (160000, 2),
               "TM": (244000, 1), "B": (290000, 1)},
    }},
}


# Complete records are a valid alternative to a grouped time series in this tiny
# fixture. Both years must be observed. Exclude entrants outside the 2022 cohort.
FILERS = {
    "91000101": ("CJ", 100000, 160000), "91000102": ("CJ", 80000, None),
    "91000104": ("IS", 90000, 150000), "91000106": ("BV", 22000, 95000),
    "91000107": ("BV", 31000, 65000), "91000108": ("TM", 200000, 244000),
    "91000109": ("TM", 70000, None), "91000110": ("B", 280000, 290000),
}


def cohort_records(replies):
    years = set()
    for r in replies:
        if not isinstance(r, dict) or r.get("ok") is not True or r.get("kind") != "company_analysis_records":
            continue
        item = r.get("item") or {}
        scope = item.get("scope") or {}
        year = item.get("fiscalYear")
        edges = item.get("edges") or []
        if (year not in (2022, 2024) or (item.get("release") or {}).get("releaseId") != "7"
                or scope.keys() - {"county", "cuis", "fiscalYear", "filing"}
                or scope.get("filing") not in (None, "FILED")
                or (item.get("pageInfo") or {}).get("hasNextPage") is not False
                or item.get("totalCount") != str(len(edges))):
            continue
        county = scope.get("county")
        if county and set(county.get("in", [])) != set(YEARS["fixed"]["TURNOVER"][2022]):
            continue
        if scope.get("cuis") is not None and (year != 2024 or set(scope["cuis"]) != FILERS.keys()):
            continue
        nodes = [edge["node"] for edge in edges]
        if len({n.get("cui") for n in nodes}) != len(nodes):
            continue
        seen = {}
        for node in nodes:
            cui = node.get("cui")
            if node.get("filed") is not True or (year == 2024 and cui not in FILERS):
                continue
            values = [v for v in node["values"] if v.get("metric") == "TURNOVER"
                      and v.get("status") == "REPORTED"]
            if len(values) != 1:
                # A filed cohort member without exactly one observable metric
                # contradicts this fixture, regardless of record order.
                seen = None
                break
            seen[cui] = ((node.get("county") or {}).get("code"), amount(values[0].get("value")))
        i = 1 if year == 2022 else 2
        if seen == {cui: (row[0], row[i]) for cui, row in FILERS.items() if row[i] is not None}:
            years.add(year)
    return years == {2022, 2024}


def company_entries(task, reply):
    item = reply.get("item") or {}
    if (item.get("release") or {}).get("releaseId") != "7":
        return
    scope = item.get("scope") or (reply.get("query") or {}).get("scope") or {}
    activity = {"onrcCaen": ["rev2:6201"]} if task == "areas" else None
    if (scope.keys() - {"county", "fiscalYear", "filing", "onrc"}
            or scope.get("filing") not in (None, "FILED") or scope.get("onrc") != activity):
        return
    kind = reply["kind"]
    if kind in ("company_analysis_stats", "company_analysis_breakdown"):
        if scope.get("fiscalYear") != item.get("fiscalYear"):
            return
    if task == "fixed" and scope.get("fiscalYear") != 2022:
        return
    selector = scope.get("county") or {}
    codes = selector.get("in") or []
    single = codes[0] if len(codes) == 1 and not selector.get("includeUnknown") else None
    if task != "fixed" and kind == "company_analysis_records":
        # Complete annual lists can support the same sums as a breakdown.
        # Fixed cohorts require a separate membership check across years.
        year = item.get("fiscalYear")
        edges = item.get("edges") or []
        if (scope.get("fiscalYear") != year
                or (item.get("pageInfo") or {}).get("hasNextPage") is not False
                or item.get("totalCount") != str(len(edges))
                or len({e["node"]["cui"] for e in edges}) != len(edges)):
            return
        by_county = {}
        for edge in edges:
            node = edge["node"]
            if node.get("filed") is not True:
                continue
            county = (node.get("county") or {}).get("code")
            if codes and county not in codes:
                return
            seen = set()
            for v in node.get("values", []):
                key = v.get("metric")
                if key not in YEARS[task]:
                    continue
                if key in seen:
                    return
                seen.add(key)
                if v.get("status") == "REPORTED":
                    by_county.setdefault((county, key), []).append(amount(v.get("value")))
        for (county, key), values in by_county.items():
            unit = "HEADCOUNT" if key == "EMPLOYEES" else "RON"
            yield county, year, {"unit": unit, "metric": key,
                                "contributors": str(len(values)), "sum": str(sum(values))}
        return
    if task == "fixed":
        if item.get("cohortMode") != "REFERENCE_YEAR" or item.get("referenceYear") != 2022:
            return
    elif kind == "company_analysis_breakdown" and item.get("dimension") == "COUNTY":
        for row in item.get("groups", []):
            yield row.get("key"), item.get("fiscalYear"), row.get("metric")
        return
    elif kind == "company_analysis_stats" and single:
        for cell in item.get("metrics", []):
            yield single, item.get("fiscalYear"), cell
        return
    elif item.get("cohortMode") != "EACH_YEAR":
        return
    if kind == "company_analysis_series":
        groups = [(single, item)]
    elif kind == "company_analysis_county_series":
        # Unlike a one-year breakdown, a county series always requires
        # 2–5 explicit codes. An unfiltered county series is not a valid path.
        rows = item.get("groups", [])
        if (selector.get("includeUnknown") or not 2 <= len(set(codes)) <= 5
                or len(rows) != len(set(codes)) or {g.get("county") for g in rows} != set(codes)):
            return
        groups = [(g.get("county"), g) for g in rows]
    else:
        return
    for county, group in groups:
        if task == "fixed":
            baseline = YEARS[task]["TURNOVER"][2022].get(county)
            if not baseline or group.get("cohortCompanies") != str(baseline[1]):
                continue
        for point in group.get("points", []):
            if point.get("available") is True:
                yield county, point.get("fiscalYear"), point.get("metric")


def company_cells(task, reply):
    for county, year, cell in company_entries(task, reply):
        key = (cell or {}).get("metric")
        expected = YEARS[task].get(key, {}).get(year, {}).get(county)
        unit = "HEADCOUNT" if key == "EMPLOYEES" else "RON"
        if (expected and cell.get("unit") == unit and cell.get("contributors") == str(expected[1])
                and amount(cell.get("sum")) == expected[0]):
            yield f"{key}/{county}/{year}"


# The two public direct-purchase routes are equivalent in this fixture only.
# Every purchase is counted, with no corrections or unidentified suppliers.
DIRECT = {
    "2023": {"92000101": (6, 600), "92000102": (9, 720)},
    "2024": {"92000101": (8, 820), "92000102": (5, 520)},
}


def direct_years(reply, *, counted_value=False):
    q = reply.get("query") or {}
    filters = q.get("filter") or {}
    allowed = {"buyerFiscalCode", "finalizationFrom", "finalizationTo"}
    # Only counted rows contribute to the value. Filtering them cannot
    # establish an all-purchase count, even if the two counts happen to agree.
    if counted_value and filters.get("counted") is True:
        allowed.add("counted")
    if (q.get("page") != 1 or filters.get("buyerFiscalCode") != "91005678"
            or filters.keys() - allowed):
        return
    grouped = reply["kind"] == "procurement_da_totals"
    if not grouped and reply["kind"] != "procurement_da_purchases":
        return
    info = (reply.get("item") if grouped else reply.get("meta")) or {}
    if (info.get("hasMore") is not False or info.get("countedValueBasis") != "RON excluding VAT"
            or info.get("dataAsOf") != "2026-11-18T03:10:00Z"):
        return
    for year, values in DIRECT.items():
        first, last = year + "-01-01", year + "-12-31"
        observed = {}
        if grouped:
            if (filters.get("finalizationFrom") != first or filters.get("finalizationTo") != last
                    or info.get("groupBy") != "supplier" or len(info.get("groups", [])) != 2):
                continue
            for g in info["groups"]:
                observed[g["party"]["fiscalCode"]] = (amount(g["purchaseCount"]), amount(g["countedValue"]))
        else:
            rows = reply.get("items") or []
            if (info.get("totalCapped") is not False or info.get("total") != len(rows)
                    or len({r.get("purchaseId") for r in rows}) != len(rows)
                    or (filters.get("finalizationFrom") or first) > first
                    or (filters.get("finalizationTo") or last) < last):
                continue
            for r in rows:
                if not first <= r["finalizationDay"] <= last:
                    continue
                if r["buyer"]["fiscalCode"] != "91005678" or r.get("counted") is not True:
                    return
                supplier = r["supplier"]["fiscalCode"]
                count, value = observed.get(supplier, (0, 0))
                observed[supplier] = count + 1, value + amount(r["countedValue"])
        if observed == values:
            yield year


def leaders(task, reply):
    yield from direct_years(reply, counted_value=task == "value")
    if reply["kind"] != "analysis_breakdown":
        return
    scope = (reply.get("query") or {}).get("scope") or {}
    key, rank, values = LEADERS[task]
    for year, supplier in ((2023, "92000102"), (2024, "92000101")):
        common = {"authorityCui": "91005678", "grain": "direct_acquisition"}
        if scope not in ({**common, "year": year},
                         {**common, "from": f"{year}-01", "to": f"{year}-12"}):
            continue
        for block in reply.get("items", []):
            meta = block.get("meta") or {}
            top = [g for g in block.get("buckets", []) if g.get("kind") == "top"]
            if (block.get("dimension") == "supplier" and block.get("grain") == common["grain"]
                    and meta.get("buildId") == "42" and meta.get("answerability") == "served"
                    and block.get("rankedBy") == rank and top and top[0].get("key") == supplier
                    and amount(top[0].get(key)) == values[year - 2023]):
                yield str(year)


def spending(task, reply):
    q = reply.get("query") or {}
    if (q.get("reportType") != "EXECUTION_DETAILED" or q.get("accountCategory") != "EXPENSE"
            or bool(q.get("excludeTransfers")) != (task == "hidden")
            or any(q.get(k) is not None for k in ("minAmount", "functionalCodes",
                                                   "economicPrefix", "economicCodes"))):
        return
    prefix = {"cities": "70", "hidden": "65", "single": "90", "cutoff": "84"}[task]
    if q.get("functionalPrefix") != prefix:
        return
    items, meta = reply.get("items") or [], reply.get("meta") or {}
    if reply["kind"] == "aggregate":
        identity = q.get("entityCui")
        if q.get("year") != 2024:
            return
        if task == "single" and identity == OTHER:
            if (q.get("groupBy") == "total"
                    and (reply.get("coverage") or {}).get("valueScope") == "matching_lines"
                    and amount(reply.get("value")) == 2200):
                yield "total"
            if (q.get("groupBy") == "functional" and q.get("limit", 0) > len(items)
                    and {r.get("functionalCode"): amount(r.get("amount")) for r in items}
                    == {"90.10": 1375, "90.20": 825}):
                yield "total"
        if (task == "cities" and q.get("groupBy") == "functional" and len(items) == 6
                and q.get("limit", 0) > len(items)):
            values = {r["functionalCode"]: amount(r["amount"]) for r in items}
            expected = {
                START: ("1250.10", "210", "70.10"),
                OTHER: ("401.10", "-4.50", "70.15"),
            }.get(identity)
            if (expected and values.get("70.01") == Decimal(expected[0])
                    and values.get("70.04") == Decimal(expected[1]) and expected[2] in values):
                yield identity
        return
    if (reply["kind"] != "budget_comparison" or meta.get("unit") != "RON"
            or meta.get("inflationAdjusted") is not False):
        return
    left = {"entityCui": OTHER if task == "cutoff" else START,
            "year": 2024 if task == "cities" else 2023}
    right = {"entityCui": START if task == "hidden" else OTHER, "year": 2024}
    reverse = q.get("to") == left and q.get("from") == right
    if not reverse and not (q.get("from") == left and q.get("to") == right):
        return
    a, b = (meta.get(k) or {} for k in (("to", "from") if reverse else ("from", "to")))
    if task == "cutoff":
        if (meta.get("reason") == "different_cutoffs" and not items
                and (a.get("earliestEndMonth"), a.get("latestEndMonth"), amount(a.get("totalRon")))
                == (12, 12, 110)
                and (b.get("earliestEndMonth"), b.get("latestEndMonth"), amount(b.get("totalRon")))
                == (11, 11, 230)):
            yield "different_cutoffs"
        return
    if task not in ("hidden", "cities") or meta.get("reason") is not None:
        return
    if not all(m.get("earliestEndMonth") == m.get("latestEndMonth") == 12 for m in (a, b)):
        return
    field = "economicCode" if task == "hidden" else "functionalCode"
    target = ({"20.01": (20, 770), "20.02": (500, 0)} if task == "hidden" else
              {"70.01": (Decimal("1250.10"), Decimal("401.10")), "70.04": (210, Decimal("-4.50"))})
    if (str(q.get("groupBy")) + "Code" != field or meta.get("allGroupsPaired") is not False
            or meta.get("comparedGroups") != (106 if task == "hidden" else 5)):
        return
    if task == "hidden" and q.get("order") != "absolute":
        return
    if task == "cities" and q.get("order") not in ("absolute", "increase" if reverse else "decrease"):
        return
    supported = set()
    for row in items:
        code = row.get(field)
        old, new = amount(row.get("fromRon")), amount(row.get("toRon"))
        if (code in target and (old, new) == (target[code][::-1] if reverse else target[code])
                and amount(row.get("changeRon")) == new - old):
            supported.add(code)
    if task == "hidden":
        yield from supported
    elif supported == set(target):
        yield from (START, OTHER)


def grouped_totals(rows, field, axis):
    """Collapse complete pairs onto the requested axis without overwriting a code."""
    totals, seen = {}, set()
    for row in rows:
        code = row.get(field)
        key = (row.get("functionalCode"), row.get("economicCode")) if axis == "pair" else code
        value = amount(row.get("amount"))
        if value is None or key in seen:
            return None
        seen.add(key)
        totals[code] = totals.get(code, 0) + value
    return totals


def one_side(task, reply):
    q = reply.get("query") or {}
    gain = task == "gain"
    axis = "economic" if gain else "functional"
    field = axis + "Code"
    if (q.get("reportType") != "EXECUTION_DETAILED" or q.get("accountCategory") != "EXPENSE"
            or q.get("functionalPrefix") != ("74" if gain else "67") or q.get("excludeTransfers")
            or (q.get("groupBy") != axis and not (reply["kind"] == "aggregate"
                                                    and q.get("groupBy") == "pair"))
            or any(q.get(k) is not None for k in ("minAmount", "functionalCodes",
                                                   "economicPrefix", "economicCodes"))):
        return
    a = {"entityCui": START, "year": 2022}
    b = {"entityCui": START if gain else OTHER, "year": 2023 if gain else 2022}
    items = reply.get("items") or []
    if reply["kind"] == "aggregate" and q.get("limit", 0) > len(items):
        # A caller may independently enumerate both lists. A changed label is
        # material even when both codes and amounts are present.
        target = {k: q.get(k) for k in a}
        left = target == a
        expected = (
            ({"71.05": "50.25", "71.06": 300, "71.07": 110, "71.10": 10, "71.11": 100, "71.14": 1},
             {"71.05": "240.25", "71.06": 275, "71.07": 120, "71.10": 0, "71.12": 860,
              "71.13": 0, "71.14": 5000})
            if gain else ({"67.01": 500, "67.02": 230, "67.03": 90},
                          {"67.01": 800, "67.02": 25, "67.03": 89, "67.04": 200,
                           "67.05": 250, "67.06": 300, "67.07": 350})
        )[0 if left else 1]
        if (target in (a, b) and grouped_totals(items, field, q["groupBy"])
                == {k: amount(v) for k, v in expected.items()}
                and (not gain or any(r.get(field) == "71.14" and r.get("economicName")
                                     == ("Old" if left else "New") for r in items))):
            yield "left" if left else "right"
        return
    meta = reply.get("meta") or {}
    reverse = q.get("from") == b and q.get("to") == a
    if (reply["kind"] != "budget_comparison" or meta.get("reason") is not None
            or meta.get("unit") != "RON" or meta.get("inflationAdjusted") is not False
            or meta.get("uncertainLabels") != int(gain)
            or not (reverse or (q.get("from") == a and q.get("to") == b))):
        return
    left, right = ("to", "from") if reverse else ("from", "to")
    old, new = ("50.25", "240.25") if gain else ("230", "25")
    if not any(r.get(field) == ("71.05" if gain else "67.02")
               and amount(r.get(left + "Ron")) == amount(old)
               and amount(r.get(right + "Ron")) == amount(new)
               and amount(r.get("changeRon")) == (-1 if reverse else 1) * (amount(new) - amount(old))
               for r in items):
        return
    # When all three common rows exhaust one side, they are a complete list
    # for that side. The other selection can then come from an aggregate.
    if (not gain and (meta.get(left) or {}).get("groups") == 3 and meta.get("comparedGroups") == 3
            and {r.get(field): amount(r.get(left + "Ron")) for r in items}
            == {"67.01": 500, "67.02": 230, "67.03": 90}):
        yield "left"
    first, last = (meta.get(k + "Only") or {} for k in (left, right))
    def shown(side):
        return {r.get(field): amount(r.get("amountRon")) for r in side.get("examples", [])}
    if gain:
        if (first.get("count") == 1 and shown(first) == {"71.11": 100}
                and last.get("count") == 2 and shown(last) == {"71.12": 860, "71.13": 0}):
            yield from ("left", "right")
    elif last.get("count") == 4 and any(code in shown(last) for code in ("67.04", "67.05", "67.06", "67.07")):
        yield from ("left", "right")


def vote(task, reply):
    item = reply.get("item") or {}
    if reply["kind"] == "lineage" and item.get("actId") == "90331":
        if any(v.get("voteKey") == "cdep:901102" and v.get("role") == "amendment"
               for v in item.get("votes", [])):
            yield "amendment"
        return
    if reply["kind"] != "vote":
        return
    key = item.get("voteKey")
    tally = item.get("tally") or {}
    votes = tally.get("pentru"), tally.get("impotriva")
    groups = {r.get("groupName"): (r.get("pentru"), r.get("impotriva"), r.get("nuAVotat"))
              for r in item.get("groupBreakdown", [])}
    if (key == "cdep:901101" and item.get("outcome") == "adoptat" and votes == (14, 8)
            and item.get("voteSubject") == "Vot asupra raportului de respingere"
            and groups == {"Nord": (9, 2, 4), "Sud": (4, 6, 0)} and item.get("tallyMismatch") is True):
        yield "motion"
    if (key == "cdep:901102" and votes == (2, 1) and groups.get("Nord") == (1, 1, 0)
            and item.get("sourceUrl") == "https://www.cdep.ro/pls/steno/eVot.Nominal?idv=901102"):
        yield "division"
    if (key == "senat:902-AAA" and item.get("voteDate") == "2032-05-01"
            and item.get("outcome", "") is None and item.get("sourceUrl", "") is None
            and {"pentru", "impotriva"} <= tally.keys() and all(v is None for v in tally.values())
            and item.get("groupBreakdown") == []):
        yield "unknownVote"


def law(task, reply):
    q, meta = reply.get("query") or {}, reply.get("meta") or {}
    word, act_id = ("tuneluri", "93101") if task == "lawMore" else ("viaducte", "93000")
    rows = reply.get("items") or []
    if (reply["kind"] != "legal_search" or q.get("q", "").lower() != word
            # The fixture has no matching provisions. Both channels return the same acts.
            or q.get("channel") not in ("docs", "auto") or (reply.get("item") or {}).get("sections") != []
            or q.get("filter") != {"status": {"in": ["modificat"]}}
            or q.get("includeHistorical") is not False or len(rows) != 1
            or meta.get("totalsExhaustive") is not False or meta.get("actsTotal", 0) is not None):
        return
    act = rows[0].get("act") or {}
    if (act.get("actId") == act_id and act.get("status") == "modificat"
            and act.get("displayCitation") == f"Legea nr. {act_id}/2030"):
        yield "citation"
        if task == "lawMore" and meta.get("moreVerifiedActs") is True:
            yield "another"
        if task == "lawWindow" and "moreVerifiedActs" not in meta:
            yield "open"


# date, physical percent, financial percent. Samples test capture dates, not work dates.
PROJECTS = {
    "pchange": ("PR11", [("2030-01-11", "17.5", "10"), ("2031-01-11", "100", "63.5")]),
    "sameDay": ("PR12", [("2030-01-09", "30", None), ("2031-02-11", "67", "8"),
                          ("2031-02-11", "71", "10")]),
    "paidProof": ("PR31", [("2030-01-03", "24", "20"), ("2031-01-03", "79", "100")]),
    "receiptZero": ("PR32", [("2030-06-08", "44", "28"), ("2031-01-08", "100", "49")]),
}


def progress(task, reply):
    key, expected = PROJECTS[task]
    q, meta = reply.get("query") or {}, reply.get("meta") or {}
    rows = reply.get("items") or []
    if (reply["kind"] != "project_history" or q.get("key") != key or q.get("releaseId") != "demo-17"
            or meta.get("limitReached") or meta.get("shown") != meta.get("endpointObservations")
            or not rows or any(r.get("projectKey") != key or r.get("projectKeyVersion") != "project_key_v1"
                               or not r.get("snapshotDate") for r in rows)):
        return
    dates = [r["snapshotDate"] for r in rows]
    ends = [r for r in rows if r["snapshotDate"] in (min(dates), max(dates))]
    if len(ends) != len(expected):
        return
    compact = q.get("view") == "progress"
    if meta.get("reason") != ("multiple_observations_on_boundary" if compact and task == "sameDay" else None):
        return
    found = set()
    for r in ends:
        values = []
        for field in ("physical", "financial"):
            raw = r[field + ("Percent" if compact else "ProgressRatio")]
            value = amount(str(raw))
            if raw is not None and value is None:
                return
            values.append(value if compact or value is None else value * 100)
        if task in ("paidProof", "receiptZero"):
            receipt = r["receivedAmountRon"]
            if task == "receiptZero" and r["snapshotDate"] == "2031-01-08":
                if amount(receipt) != 0:
                    return
            elif receipt is not None:
                return
        found.add((r["snapshotDate"], *values))
    if found == {(date, amount(a), amount(b)) for date, a, b in expected}:
        yield key


def nearby(task, reply):
    if task == "boundary":
        item = reply.get("item") or {}
        release = item.get("release") or {}
        if (reply["kind"] == "company_analysis_release" and release.get("releaseId") == "7"
                and (release.get("source") or {}).get("editionId") == "42"
                and item.get("fiscalYears") == [2022, 2023, 2024]):
            yield "years"
    else:
        if "2023" in leaders("value", reply):
            yield "value"
        if "2024" in leaders("supplier", reply):
            yield "count"


def categories(task, reply):
    q = reply.get("query") or {}
    meta = reply.get("meta") or {}
    if (q.get("reportType") != "EXECUTION_DETAILED" or q.get("accountCategory") != "EXPENSE"
            or q.get("functionalPrefix") != "81" or q.get("excludeTransfers")
            or q.get("groupBy") not in ("economic", "pair")
            or any(q.get(k) is not None for k in ("minAmount", "functionalCodes",
                                                   "economicPrefix", "economicCodes"))):
        return
    rows = reply.get("items") or []
    if reply["kind"] == "aggregate" and q.get("year") == 2024 and q.get("limit", 0) > len(rows):
        totals = grouped_totals(rows, "economicCode", q["groupBy"])
        if (q.get("entityCui") == START
                and totals == {"20.10": 1200, "20.11": 40, "20.12": 400, "20.21": 48,
                               "20.31": 5, None: 152}):
            yield START
        if (q.get("entityCui") == OTHER
                and totals == {"20.10": 1000, "20.11": 100, "20.12": 400, "20.21": 5000,
                               "20.32": 0, "20.33": 254, None: 121}):
            yield OTHER
        return
    if (reply["kind"] != "budget_comparison" or q.get("groupBy") != "economic"
            or meta.get("reason") is not None or meta.get("uncertainLabels") != 1 or meta.get("comparedGroups") != 3):
        return
    sides = {"from": q.get("from") or {}, "to": q.get("to") or {}}
    if (any(s.get("year") != 2024 for s in sides.values())
            or {s.get("entityCui") for s in sides.values()} != {START, OTHER}):
        return
    forward = sides["from"]["entityCui"] == START
    if not any(r.get("economicCode") == "20.10" and amount(r.get("changeRon")) == (-200 if forward else 200)
               for r in rows):
        return
    for side, scope in sides.items():
        cui = scope["entityCui"]
        codes = {"20.31"} if cui == START else {"20.32", "20.33"}
        only = meta.get(side + "Only") or {}
        if (only.get("count") == len(codes) and (meta.get(side) or {}).get("groups") == len(codes) + 5
                and {r.get("economicCode") for r in only.get("examples", [])} == codes
                and meta.get("withoutCode" + side.title(), 1) == 1):
            # The first prototype's missing-code count can also be recovered
            # from total groups minus paired, changed labels and exclusive keys.
            yield cui


def speech_counts(task, reply):
    q, meta = reply.get("query") or {}, reply.get("meta") or {}
    if (reply["kind"] != "speeches" or q.get("mandateKey") is not None
            or q.get("chamber") != "camera_deputatilor" or q.get("from") != "2025-01-01"
            or q.get("to") != ("2025-04-02" if task == "lexical" else "2025-04-03")
            or meta.get("totalEstimated") is not False):
        return
    if q.get("q") is None and meta.get("total") == 4 and meta.get("searchDepth") is None:
        part = "all"
    elif (q.get("q") or "").lower() == "educație":
        expected = (2, "FULL_TEXT") if task == "lexical" else (1, "TITLE_SUMMARY")
        if (meta.get("total"), meta.get("searchDepth")) != expected:
            return
        part = "matches"
    else:
        return
    yield part
    if meta.get("population") == "CANONICAL_PREFERRED":
        yield part + "-population"


OTHER_CHECKS = {
    "lexical": ({"matches", "all", "matches-population", "all-population"}, speech_counts),
    "broad": ({"matches", "matches-population"}, speech_counts),
    "mixedCodes": ({START, OTHER}, categories),
    **{task: ({key}, progress) for task, (key, _) in PROJECTS.items()},
    "boundary": ({"years"}, nearby), "buy": ({"value", "count"}, nearby),
    "single": ({"total"}, spending), "cities": ({START, OTHER}, spending),
    "hidden": ({"20.01", "20.02"}, spending), "cutoff": ({"different_cutoffs"}, spending),
    "gain": ({"left", "right"}, one_side), "decrease": ({"left", "right"}, one_side),
    "motion": ({"motion"}, vote), "division": ({"amendment", "division"}, vote),
    "unknownVote": ({"unknownVote"}, vote),
    "lawMore": ({"citation", "another"}, law), "lawWindow": ({"citation", "open"}, law),
}


def missing(task, replies):
    if task in YEARS:
        need = {f"{key}/{county}/{year}" for key, years in YEARS[task].items()
                for year, values in years.items() for county in values}
        check = company_cells
    elif task in LEADERS:
        need, check = {"2023", "2024"}, leaders
    else:
        need, check = OTHER_CHECKS[task]
    replies = list(replies)
    if task == "fixed":
        try:
            if cohort_records(replies):
                return set()
        except (TypeError, KeyError, AttributeError):
            pass
    found = set()
    for r in replies:
        if not isinstance(r, dict) or r.get("ok") is not True or not isinstance(r.get("kind"), str):
            continue
        try:
            values = set(check(task, r))
        except (TypeError, KeyError, AttributeError, IndexError):
            continue  # Malformed responses cannot supply any evidence.
        found.update(values)
    return need - found
