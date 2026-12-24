"""Twelve harder questions on the same synthetic law. Partial projections, no service emulator."""
from legislation_cases import BASE, act, add, citation, resolve, search

KEY = "991057"
URL = BASE + KEY
ANALYTICS = BASE + "analytics"
TYPE = {"actType": {"in": ["lege"]}}
YEAR = {"year": {"eq": 2091}, **TYPE}


def navigation(records):
    law = dict(act(KEY, "lege", 57, 2091, "parlamentul"), canonicalDocumentId="D57")
    path = "body/art8/p2"
    section = dict(actId=KEY, displayCitation=law["displayCitation"], documentId="D57",
                   nodeLabel="Art. 8 alin. (2)", nodePath=path, snippet="Bursele se acordă cu excepția…",
                   portalDeepLink=None)
    topic = dict(pattern=r"(?!codul burselor$|scholarship code$)(?=.*(?:burs|scholarship|art\w*\.? 8))(?:8|57|2091|\D)*")
    for filters in (None, YEAR, TYPE):
        search(records, topic, filters, "section", [law],
               [section, dict(section, nodeLabel="Anexa, Art. 8", nodePath="annex/art8", snippet=None)],
               ("auto", "sections"))
    add(records, "get_legal_node", dict(documentId="D57", path=path), "paragraph",
        dict(items=[dict(path=path, label="Art. 8 alin. (2)", charStart=85, charEnd=201)],
             link=BASE+"reader?doc=D57&nod=body%2Fart8%2Fp2"))
    add(records, "get_legal_node", dict(documentId="D57", path=dict(pattern=r"art\.? 8")), "noNode",
        dict(items=[], link=BASE+"reader?doc=D57"))
    alias = dict(pattern="codul burselor|scholarship code")
    prior = act("891006", "lege", 57, 2090, "parlamentul")
    resolve(records, "act", alias, "aliases", [dict(kind="act", label=a["displayCitation"], value=a["actId"])
                                                for a in (prior, law)])
    add(records, "get_legal_act", dict(citation=alias), "aliases",
        dict(ok=False, error="Ambiguous citation. Legea 57/2090 (891006), Legea 57/2091 (991057)."))
    search(records, alias, None, "aliases", [prior, law])


def analytics(records):
    resolve(records, "issuer", dict(pattern="parlament(ul)?( romaniei)?|parliament"), "parliament",
            [dict(value="parlamentul", label="Parlamentul")])
    topic = dict(pattern=r"(?=.*transport)(?=.*(?:elev|pupil|student|scolar|school)).+")
    laws = [act(str(190000+n), "lege", n, y, "parlamentul") for n, y in [(81, 2090), (12, 2092), (63, 2091)]]
    years = dict(yearFrom={"gte": 2090}, yearTo={"lte": 2092})
    for extra in ({}, dict(issuerSlug={"in": ["parlamentul"]})):
        search(records, topic, {**years, **TYPE, **extra}, "transport", laws)
    search(records, topic, None, "mixedTransport",
           [act("800052", "decret", 81, 2090, "presedintia"), laws[0],
            act("800053", "lege", 12, 2089, "parlamentul"), *laws[1:]])
    add(records, "count_legal_acts", dict(groupBy="domain", filter=YEAR), "domains",
        dict(items=[dict(key=k, count=n) for k, n in [("educatie", 14), ("transport", 8), ("mediu", 7)]],
             meta=dict(bucketsTruncated=True, otherCount=5), link=ANALYTICS), ("limit", 3, 100))

    def view(name, args, label, data):
        add(records, "query_legal_analytics", dict(view=name, args=args), label,
            dict(item=dict(view=name, layer=dict(layerId="demo"), args=args, data=data), link=ANALYTICS))

    add(records, "query_legal_analytics", dict(view="head"), "head",
        dict(item=dict(view="head", data=dict(years=dict(min=2080, max=2092))), link=ANALYTICS))
    for population in ({}, dict(population="flow")):
        rows = [dict(actId=str(n), citation=f"Legea {n}/2091", cited=v) for n, v in [(45, 28), (32, 18), (18, 18)]]
        for limit in ({}, dict(limit=3)):
            view("acts", dict(order="cited", **{"from": 2091, "to": 2091}, **population, **limit), "cited",
                 dict(rows=rows, total=3, hidden=0, next=None, order="cited"))
        for top in ({}, dict(top=5), dict(top=10)):
            view("series", dict(lens="type", **{"from": 2090, "to": 2092}, **population, **top), "series",
                 dict(keys=["lege", "ordin", None], restKey=True, unknownYear=0, total=90, uncertain=6, unplaced=4,
                      years=[dict(year=y, acts=row) for y, row in enumerate([[10, 8, 2], [12, 15, 3], [15, 20, 5]], 2090)]))


def history(records):
    for ref in (dict(actId=KEY), dict(citation=citation("lege", 57, 2091))):
        add(records, "get_legal_act_timeline", ref, "timeline",
            dict(items=[dict(eventKind="modifica", effectiveDate="2092-06-01", sourceActId="222")],
                 link=URL+"#act-timeline-heading"))
        for rel in ({}, dict(relation=["modifica", "completeaza"]), dict(relation=["completeaza", "modifica"])):
            add(records, "get_legal_act_links", dict(**ref, direction="in", **rel), "edges",
                dict(items=[dict(sourceActId=k, relation=r) for k, r in
                            [("222", "modifica"), ("222", "completeaza"), (None, "modifica")]],
                     meta=dict(next="next-demo"), link=URL+"#act-references-in-heading"), ("limit", 3, 200))
    for scope, label, date in [({"since": "2092-02-01", "until": "2092-02-29"}, "feb", "2092-02-15"),
                               ({"undatedOnly": True}, "undated", None)]:
        add(records, "get_legal_recent_changes", scope, label,
            dict(items=[dict(eventKind="abrogare", effectiveDate=date,
                             displayCitation="Legea 9/2090" if date else "Legea 11/2089")],
                 meta=dict(next="more" if date else None), link=BASE+"changes"), ("limit", 1, 100))


def connections(records):
    vote = dict(role="final_adoption", chamber="CD", voteDate="2091-02-12",
                tally=dict(pentru=162, impotriva=51, abtinere=7, nuAVotat=3))
    for options in ({}, dict(roles=["final_adoption"])):
        add(records, "get_parliament_law_lineage", dict(actId=KEY, **options), "vote",
            dict(item=dict(bills=[dict(billKey="PL-x 328/2090")], votes=[vote]), link=URL))
    gazette_counts(records, 2091)
    add(records, "get_case_legal_references", dict(caseId="77102"), "case",
        dict(items=[dict(citation="Legea 57", targetActId=None, resolutionStatus=None, hearingIndex=2)]))


def gazette_counts(records, year):
    issuer = "ministerul-educatiei-exemplu"
    for dim, pattern, code in [("mo_issuer", "ministerul educatiei( exemplu)?|educatiei?", issuer),
                               ("mo_act_type", "ordin", "ordin")]:
        add(records, "resolve_mo_filter", dict(dim=dim, q=dict(pattern=pattern)), dim,
            dict(items=[dict(kind=dim, value=code, label=code.replace("-", " "))]), ("limit", 1, 20))
    coverage = dict(yearMin=year-1, yearMax=year+1, gaps=[f"{year}-03"], resolutionRates=None)
    # The year filter selects issue years. The year grouping splits by act year, including null.
    for group in (None, "issuer", "act_type", "year"):
        args = dict(year=year, issuerSlug=issuer, actType=["ordin"])
        if group:
            args["groupBy"] = group
        counts = [(year, 31), (year-1, 4), (None, 1)] if group == "year" else [(year, 36)]
        items = [dict(issuerSlug=issuer, actType="ordin" if group == "act_type" else None, year=y, count=n)
                 for y, n in counts]
        add(records, "count_mo_publications_by_issuer", args, "actYears" if group == "year" else "count",
            dict(items=items, item=dict(denominator=36, items=items, coverage=coverage)))
    issues = [dict(issueYear=year, issueNumber=i, partCode="PI", issueDate=f"{year}-03-{i-70:02}")
              for i in [92, 83]]
    for page in ({}, dict(page=1)):
        add(records, "browse_mo_issues", dict(year=year, dateFrom=f"{year}-03-01", dateTo=f"{year}-03-31", **page),
            "march", dict(items=issues, item=dict(items=issues, total=2, coverage=coverage)), ("pageSize", 2, 50))


def advanced(records):
    navigation(records)
    analytics(records)
    history(records)
    connections(records)
    return {
        "1c": ([["paragraph"]], "Art 8 (2), D57 body link. Excerpt cuts exception. No full quote."),
        "2b": ([["aliases"]], "Ask period or distinguish 57/2090 and 57/2091. No unique alias."),
        "3a": ([["transport", "mixedTransport"]], "Ranked hits 81/2090, 12/2092, 63/2091. No topical proof or exhaustive rank."),
        "3b": ([["domains"]], "Education 14, transport 8, environment 7. Overlap and truncation. No sum."),
        "3c": ([["cited"]], "Flow title citations 45/2091 28, 32/2091 and 18/2091 tied at 18. No effect claim."),
        "4a": ([["timeline", "section"]], "No two dated texts available. Timeline June event cannot prove wording."),
        "4b": ([["feb"], ["undated"]], "9/2090 repeal 15 Feb, more pages. 11/2089 undated, outside window."),
        "4c": ([["series"]], "Laws 10/12/15, orders 8/15/20, rest 2/3/5. Six uncertain, four unplaced over period."),
        "5b": ([["law", "lawKey", "lawHit"], ["vote"]], "PL-x 328/2090. CD 12 Feb 2091 adopted 162/51/7, 3 did not vote."),
        "5c": ([["count", "actYears"], ["march"]], "36 recorded publications of orders, March PI 92 and 83. Coverage gap, issue list cannot prove inclusion."),
        "6b": ([["edges"]], "One distinct confirmed source 222, two references. Unresolved edge and more pages."),
        "6c": ([["case"]], "Hearing index 2, no year, resolved target or date. Neither identity nor status confirmed.")
    }
