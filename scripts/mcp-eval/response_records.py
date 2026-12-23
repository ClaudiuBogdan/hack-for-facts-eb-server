"""Synthetic response projections. Only the inputs exercised by this pilot are simulated."""
INS = "get_ins_series"
BUDGET = "get_budget_timeseries"
AWARD = "list_procurement_contract_awards"
COUNTIES = {"latest": ("VS", "Vaslui"), "gap": ("GJ", "Gorj"),
            "pair": ("OT", "Olt"), "history": ("BR", "Brăila")}
LINK = {INS: "https://example.test/ins/seturi/POP107D",
        BUDGET: "https://example.test/entities/91234001?year=2025",
        AWARD: "https://example.test/awards/73"}
BUDGET_LINK = ("https://example.test/entities/91234001?period=YEAR&report_type=DETAILED"
               "&normalization=total&currency=RON&inflation_adjusted=false&show_period_growth=false&year=2025")
PIN = dict(revisionId="1", custodySha256="a" * 64, transformContractSha256="b" * 64)
YEARS = range(2025, 1991, -1)


def observation(case, year):
    code, county = COUNTIES[case]
    area = dict(code=code, level="NUTS3", nameRo=county)
    value = str(330000 - (year - 1992) * 723)
    if case == "gap" and year == 2025:
        value = None
    labels = ["Total", "Total", county, "TOTAL"]
    keys = [1, 105, 3002, 112]
    return dict(id=f"v1:POP107D:1:105:3002:{keys[3]}:{year}:9685", datasetCode="POP107D",
                period=f"Anul {year}", periodStart=f"{year}-01-01", periodEnd=f"{year}-12-31",
                periodicity="ANNUAL", territory=area, value=value,
                valueStatus="missing" if value is None else None,
                unit=dict(code="9685", label="Număr persoane", baseUnit="persons", scaleFactor="1"),
                currency=None, geography=dict(pairs=[[2, 3002], [3, keys[3]]], resolution="EXACT", flags=[],
                    resolvedTerritory=dict(**area, territoryId=12, sirutaCode=None, parentId=6,
                                           parentCode="RO21", parentNameRo="Regiune", coreTerritoryId=53),
                    contextTerritory=None, applicableRules=[], qualified=False),
                members=[dict(dimension=f"D{i}", code=str(k), label=labels[i]) for i, k in enumerate(keys)])


def series(case, query):
    code, county = COUNTIES[case]
    args = query.copy()
    offset, limit = args.pop("offset"), args.pop("limit")
    start, end = args.pop("periodStart", "0000"), args.pop("periodEnd", "9999")
    if "hasValue" in args and type(args["hasValue"]) != bool:
        return None
    numeric = args.pop("hasValue", None)
    if (type(offset) != int or not 0 <= offset <= 2147483647 or type(limit) != int or not 1 <= limit <= 1000
            or args.pop("expectedPublication", None if offset else PIN) != PIN
            or args.pop("periodicity", "ANNUAL") != "ANNUAL"
            or args.pop("territoryLevels", ["NUTS3"]) != ["NUTS3"]
            or args != dict(datasetCode="POP107D", territoryCodes=[code], classificationValueCodes=["TOTAL"])
            or not all(isinstance(s, str) and len(s) == 4 and s.isdigit() for s in (start, end))):
        return None
    rows = [observation(case, y) for y in YEARS if start <= str(y) <= end]
    if numeric is not None:
        rows = [r for r in rows if (r["value"] is not None) is numeric]
    items = rows[offset:offset + limit]
    more = offset + len(items) < len(rows)
    # Approximate the measured 12 KB fixed descriptor cost without copying a live publication.
    notes = "\n".join(f"{y}: {county}. Synthetic annual series, persons by domicile on 1 January. "
                      "Geographic coverage reflects that year's administrative boundaries. "
                      "A missing observation does not indicate zero." for y in YEARS)
    descriptor = dict(code="POP107D", nameRo="Populația după domiciliu la 1 ianuarie",
                      methodologyEn=notes, observationsRo="\n".join(
                          f"{y}: Date simulate pentru {county}. Observațiile se referă la domiciliu, "
                          "indiferent de reședința efectivă. Valorile lipsă nu sunt estimări. "
                          "Sursa este o serie anuală de test." for y in YEARS))
    return dict(kind="ins_series", query=query, link=LINK[INS], items=items,
                meta=dict(descriptor=descriptor, publication=PIN, returned=len(items), hasMore=more,
                          offset=offset, limit=limit, totalCount=len(rows), hasNextPage=more,
                          hasPreviousPage=offset > 0, nextOffset=offset + len(items) if more else None))


def replay(case, name, args, explain=False):
    if case in COUNTIES and name == INS:
        return series(case, args)
    if case in ("budget", "rise", "peak") and name == BUDGET and args == dict(
            cui="91234001", metric="EXPENSE", frequency="YEAR", reportType="EXECUTION_DETAILED",
            normalization="TOTAL"):
        extra = {}
        if case != "budget":
            extra["summary"] = "11 point(s) of EXPENSE (TOTAL) for 91234001; 2015=77148 … 2025=82208."
            if explain:
                extra["summary"] += " The link opens 2025, the latest period returned."
        return dict(kind="timeseries", query=args, link=LINK[BUDGET] if case == "budget" else BUDGET_LINK,
                    **extra,
                    items=[dict(period=dict(year=y, month=None, quarter=None),
                                periodLabel=str(y), amount=str(73100 + (y - 2019)**2 * 253))
                           for y in range(2015, 2026)],
                    meta=dict(unit="RON", linkScope="latest_returned_period"))
    if case == "award" and name == AWARD:
        size = args.get("pageSize")
        if type(args.get("page")) == int and type(size) == int and 1 <= size <= 50 and args == dict(
                buyerFiscalCode="91234001", page=1, pageSize=size, sort="awardDayDesc"):
            return dict(kind="procurement_contract_awards", query=args,
                        items=[dict(awardDay="2025-03-16", sourceUrl=LINK[AWARD], winnerCount=1,
                                    winners=[dict(order=1, displayKind="withheld", name=None,
                                                  fiscalCode=None, disclosed=None)])],
                        meta=dict(page=1, pageSize=size, total=1, hasMore=False))
    return None
