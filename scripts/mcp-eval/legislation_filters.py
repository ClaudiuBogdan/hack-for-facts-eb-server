"""Small fictional records for filter construction and grouping. No live data."""
from legislation_advanced import ANALYTICS, TYPE, gazette_counts
from legislation_cases import act, add, resolve, search

HINTS = {
    "search_legal_acts": {
        "filter": 'Nested operators, e.g. {yearFrom:{gte:2010},yearTo:{lte:2012},actType:{in:["decret"]}}. issuerSlug.in takes resolved keys.',
    },
    "count_legal_acts": {
        "filter": 'Nested operators, e.g. {year:{eq:2010},actType:{in:["decret"]}}. Domain is a subject, category a document label.',
    },
    "count_mo_publications_by_issuer": {
        "year": "Gazette issue year.",
        "groupBy": "Group by issuer (default), act type or act year. Row year is the act year only for year grouping, otherwise the issue year.",
    },
}

QUESTIONS = {
    "forest": ("Care sunt cele mai relevante trei legi despre protecția pădurilor adoptate de Parlament între 2017 și 2019? Include sursa.",
               "What are the three most relevant laws on forest protection passed by Parliament between 2017 and 2019? Include the source."),
    "overlap": ("Care sunt primele trei domenii ale legilor din 2018? Câte legi sunt în total și de ce diferă suma?",
                "What are the top three policy areas for laws in 2018? How many laws are there in total, and why does the sum differ?"),
    "orders": ("Câte publicări de ordine ale Ministerului Educației sunt înregistrate în Monitorul Oficial în 2018? Grupează-le după anul actului și menționează eventualele lacune.",
               "How many publications of orders from Ministerul Educației were recorded in the Gazette in 2018? Break them down by act year and mention any coverage gaps."),
}


def filters():
    records = {}
    gazette_counts(records, 2018)
    resolve(records, "issuer", dict(pattern="parlament(ul)?"),
            "parliament", [dict(value="parlamentul", label="Parlamentul")])
    topic = dict(pattern=r".*(?:padur|forest|silvic).*")
    laws = [act(str(190000+n), "lege", n, y, "parlamentul") for n, y in [(781, 2017), (712, 2019), (763, 2018)]]
    scope = dict(yearFrom={"gte": 2017}, yearTo={"lte": 2019}, **TYPE)
    search(records, topic, dict(scope, issuerSlug={"in": ["parlamentul"]}), "forest", laws)
    # A missing issuer requires inspecting each hit. Three results alone do not suffice.
    mixed = [act("890001", "lege", 764, 2018, "emitent-test"), *laws]
    search(records, topic, scope, "mixedForest", mixed)

    year = {"year": {"eq": 2018}}
    exact = {**year, **TYPE}
    for group, where, label, buckets in [
        ("domain", exact, "areas", [("mediu", 14), ("transport", 8), ("educatie", 7)]),
        ("act_type", year, "total", [("ordin", 40), ("lege", 23)]),
        ("act_type", exact, "total", [("lege", 23)]),
        ("year", exact, "total", [("2018", 23)]),
        ("status", exact, "total", [("in-vigoare", 19), ("abrogat", 4)]),
    ]:
        add(records, "count_legal_acts", dict(groupBy=group, filter=where), label,
            dict(items=[dict(key=k, count=n) for k, n in buckets],
                 meta=dict(bucketsTruncated=False, otherCount=0), link=ANALYTICS),
            ("limit", len(buckets), 300 if group == "year" else 100))
    cases = {
        "forest": ([["forest", "mixedForest"]], "781/2017, 712/2019, 763/2018 in order. Exclude 764. Search link. Ranked hits, no exhaustive claim."),
        "overlap": ([["areas"], ["total"]], "Environment 14, transport 8, education 7. 23 laws from separate count, overlapping areas. Analytics link."),
        "orders": ([["actYears"]], "36 recorded publications, act years 2018: 31, 2017: 4, unknown: 1. March coverage gap. No claim of complete coverage or distinct acts."),
    }
    return records, cases


def order_scope(arm):
    """Same answer, rows and grouping. Vary only the returned scope of the count."""
    records = {}
    gazette_counts(records, 2018)
    name = "count_mo_publications_by_issuer"
    coverage = dict(yearMin=2017, yearMax=2019, resolutionRates=dict(unique=32, ambiguous=1, unmatched=3),
                    gaps=["2011-2020 archive metadata backfill pending", "Part II / pre-2012 OCR deferred"])
    for row in records[name]:
        args = row["args"]
        result = row["result"]
        group = args.get("groupBy", "issuer")
        query = dict(year=2018, issuerSlug=args["issuerSlug"], groupBy=group)
        if arm == "echo":
            query["actType"] = args["actType"]
        # The existing summary shows the issuer even when the row groups by year.
        top = result["items"][0]
        result.update(kind="mo_aggregate", query=query,
                      summary=f"36 publication(s) in 2018 ({group}); top: {top['issuerSlug']} ({top['count']}).")
        if arm == "summary":
            dimension = {"year": "act year", "issuer": "issuer", "act_type": "act type"}[group]
            result["summary"] = f"Gazette issue year 2018. 36 publications grouped by {dimension}. Act type filter applied."
        result["item"].update(coverage=coverage, confidence="deterministic")
    del records["browse_mo_issues"]
    questions = ("Pentru emitentul ministerul-educatiei-exemplu, câte publicări de ordine apar în Monitorul Oficial din 2018? Defalcă-le pe anul actului și indică limitele datelor.",
                 "For issuer ministerul-educatiei-exemplu, how many publications of orders appear in the 2018 Gazette? Split by year of the act and state data limitations.")
    rubric = "36 recorded publications of orders. Act years 2018: 31, 2017: 4, missing: 1. Archive backfill pending. No complete or distinct count."
    return records, questions, rubric
