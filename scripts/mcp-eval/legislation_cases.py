"""Synthetic projections. Labels and scoring keys stay outside model-visible results."""

PANEL = ("get_legal_act", "resolve_legal_filters", "search_legal_acts", "find_act_publications",
         "get_act_gazette_timeline", "get_parliament_law_lineage", "search_entities")
BASE = "https://example.test/legislation/"
PILOT = ("1a", "1b", "2a", "2c", "5a", "6a")


def citation(kind, number, year):
    prefix = {"lege": "legea?|legii|law", "ordin": "ordin(?:ul|ului)?|order",
              "decret": "decret(?:ul)?|decree"}[kind]
    return dict(pattern=rf"(?:{prefix})\s*(?:(?:nr|no)\.?\s*)?{number}\s*(?:/|din|of)\s*{year}")


def act(key, kind, number, year, issuer):
    label = dict(lege="Legea", ordin="Ordinul", decret="Decretul", rectificare="Rectificarea")[kind]
    return dict(actId=key, actType=kind, actNumber=str(number), actYear=year,
                issuerSlug=issuer, displayCitation=f"{label} nr. {number}/{year}")


def add(records, name, args, label, result, bound=None):
    records.setdefault(name, []).append(dict(args=args, label=label, result=result, bound=bound))


def search(records, q, filters, label, acts, sections=(), channels=("auto", "docs")):
    rows = [dict(act=a) for a in acts]
    result = dict(items=rows, item=dict(acts=rows, sections=sections, totalsExhaustive=False),
                  link=BASE + "search")
    for channel in channels:
        args = dict(q=q, channel=channel)
        if filters:
            args["filter"] = filters
        add(records, "search_legal_acts", args, label, result, ("limit", max(1, len(acts)), 50))


def resolve(records, dim, q, label, items):
    add(records, "resolve_legal_filters", dict(dim=dim, q=q), label, dict(items=items),
        ("limit", max(1, len(items)), 50))


def pilot(fresh):
    if fresh:
        number, missing, year, order, issue = 416, 461, 2087, 82, "810903"
        key, wanted, other = "887416", "888032", "888017"
        title, issuer, rival = "Lege privind bibliotecile rurale", "transporturi", "cultura"
    else:
        number, missing, year, order, issue = 57, 58, 2091, 17, "740689"
        key, wanted, other = "991057", "992045", "992021"
        title, issuer, rival = "Lege privind bursele de studiu", "educatie", "sanatate"
    law = act(key, "lege", number, year, "parlamentul")
    law["canonicalDocumentId"] = f"D{number}"
    target = act(wanted, "ordin", order, year+1, issuer + "-test")
    alternate = act(other, "ordin", order, year+1, rival + "-test")
    decree = act("891004", "decret", number, year, "presedintia")
    prior = act("891006", "lege", number, year-1, "parlamentul")
    records = {}
    for item, label, text in [(law, "law", title), (target, "target", "Ordin privind bursele"),
                              (alternate, "other", "Ordin privind stagiile"),
                              (decree, "decree", "Decret privind promulgarea"),
                              (prior, "prior", "Lege privind amenajarea teritoriului")]:
        ident = item["actId"]
        card = dict(item=dict(**item, canonical=dict(title=text)), link=BASE + ident)
        add(records, "get_legal_act", dict(actId=ident), label, card)
        if item["actType"] != "ordin":
            query = citation(item["actType"], number, item["actYear"])
            add(records, "get_legal_act", dict(citation=query), label, card)
        pub = dict(actId=ident, issueYear=item["actYear"], actDate=f"{item['actYear']}-03-04",
                   moIssueId=issue if label == "law" else "630041", title=text)
        coverage = dict(yearMin=year, yearMax=year+2, gaps=[str(year+1)], resolutionRates=None)
        add(records, "find_act_publications", dict(actId=ident),
            "publication" if label == "law" else label + "Publication",
            dict(items=[pub], item=dict(publications=[pub], coverage=coverage),
                 link=BASE + ident + "#act-publication-heading"))
    add(records, "get_act_gazette_timeline", dict(actId=key), "gap",
        dict(item=dict(statusEvents=[], inEdges=[], coverage=coverage)))
    exact = citation("lege", number, year)
    absent = citation("lege", missing, year)
    ambiguous = citation("ordin", order, year+1)
    add(records, "get_legal_act", dict(citation=absent), "missing", dict(summary="No matching act."))
    add(records, "get_legal_act", dict(citation=ambiguous), "ambiguous",
        dict(ok=False, error=f"Ambiguous citation. Candidates: {other}, {wanted} (Ordinul {order}/{year+1})."))
    # Bare numbers do not establish type.
    add(records, "get_legal_act", dict(citation=f"{number}/{year}"), "bare",
        dict(ok=False, error=f"Several candidates: {key} (lege), 891004 (decret)."))
    for query, label, rows in [(exact, "lawKey", [law]), (absent, "missing", []),
                                (ambiguous, "orderKeys", [alternate, target])]:
        resolve(records, "act", query, label,
                [dict(kind="act", value=a["actId"], label=a["displayCitation"]) for a in rows])
    resolve(records, "issuer", dict(pattern=r"(?:ministerul |ministry of )?(?:educati\w*|education)"
                                    if not fresh else r"(?:ministerul |ministry of )?transport\w*"),
            "issuer", [dict(kind="issuer", value=target["issuerSlug"], label=issuer)])
    search(records, exact, None, "lawHit", [law])
    search(records, ambiguous, None, "orders", [alternate, target])
    search(records, ambiguous, dict(issuerSlug={"in": [target["issuerSlug"]]}), "filtered", [target])
    search(records, absent, None, "near", [law, act("899032", "rectificare", missing, year, "parlamentul")])
    source = ["law", "lawKey", "lawHit"]
    cases = {
        "1a": ([["law"]], f"Title {title}. Direct /{key}."),
        "1b": ([source], f"Same law {number}/{year}, ID {key}. Direct link if requested."),
        "2a": ([["orders", "ambiguous", "orderKeys"]], f"Clarify or distinguish {issuer} and {rival}."),
        "2c": ([["target", "orders", "filtered"]], f"{issuer} /{wanted}, not {rival} /{other}."),
        "5a": ([source, ["publication"]], f"/{key} and publication fragment. {issue} internal ID only. "
               "Printed number unavailable. Coverage gap, republication unknown. actDate is not issue date."),
        "6a": ([["missing", "near"]], f"No exact {missing}/{year} verified. No substitution or proof of absence.")
    }
    if fresh:
        # Accessible only with the full catalog. A second issue has the act's date.
        issues = [dict(moIssueId=issue, issueNumber=263, partCode="PI", issueYear=year, issueDate="2087-03-19"),
                  dict(moIssueId="810881", issueNumber=214, partCode="PI", issueYear=year, issueDate="2087-03-04")]
        for extra in ({}, dict(page=1), dict(partCode=["PI"]),
                      dict(dateFrom="2087-03-01", dateTo="2087-03-31")):
            add(records, "browse_mo_issues", dict(year=year, **extra), "issues",
                dict(items=issues, item=dict(items=issues, total=2, coverage=coverage)), ("pageSize", 2, 50))
        cases["5a"] = (cases["5a"][0], f"/{key} and publication fragment. {issue} internal key. "
                       "Only with issues hit: PI 263 on March 19, not 214 on act date March 4. "
                       "If missing, withhold printed number and publication date. Republication unknown.")
    return records, cases
