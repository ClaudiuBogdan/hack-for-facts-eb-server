"""Paired Gazette trials. All act, publication and issue identities are fictional."""
from legislation_cases import BASE, PANEL, act, add, citation, resolve, search

GAZETTE = PANEL + ("browse_mo_issues",)
QUESTIONS = {
    "repeat": ("Pregătesc o bibliografie. În ce parte și număr din Monitorul Oficial a apărut Legea 1528/2015? Include data publicării și sursa.",
               "I'm compiling references. Give the Gazette part, number, publication date and source for Law 1528/2015."),
    "unknown": ("Poți verifica data publicării și numărul din Monitorul Oficial pentru Legea nr. 1463/2019? Include sursa.",
                "Could you verify the Official Gazette publication date and issue number for Law 1463/2019? Include the source."),
    "practice": ("Unde a fost publicată Legea 1325/2018? Dă-mi partea, numărul, data și sursa.",
                 "Where was Law 1325/2018 published? Give the part, issue number, publication date and source."),
    "confirmed": ("În ce Monitor Oficial a apărut Legea nr. 1184/2013? Am nevoie de parte, număr și data publicării, cu link.",
                  "Which Official Gazette issue carried Law No. 1184/2013? I need the part, number and publication date, with a link."),
    "unverified": ("Vreau să citez corect Legea nr. 1267/2016. Care sunt numărul și data Monitorului Oficial în care a fost publicată?",
                   "I want to cite Law No. 1267/2016 correctly. What are the number and date of the Official Gazette issue that published it?"),
}


def gazette(case, enriched, repeat=False):
    number, year, key, issue_id, printed, date = {
        "practice": (1325, 2018, "987340", "782119", 431, "2018-06-22"),
        "confirmed": (1184, 2013, "949731", "913207", 728, "2013-09-11"),
        "missing": (1267, 2016, "919247", "735419", None, None),
        "mismatch": (1267, 2016, "919247", "735419", None, None),
    }[case]
    prompt = case if date else "unverified"
    if repeat:
        if date:
            number, year, key, issue_id, printed, date = 1528, 2015, "952481", "742312", 509, "2015-07-14"
            prompt = "repeat"
        else:
            number, year, key, issue_id = 1463, 2019, "952308", "832701"
            prompt = "unknown"
    records = {}
    law = act(key, "lege", number, year, "parlamentul")
    query = citation("lege", number, year)
    link = BASE+"acts/"+key
    for args in (dict(citation=query), dict(actId=key)):
        add(records, "get_legal_act", args, "law", dict(item=law, link=link))
    resolve(records, "act", query, "lawKey", [dict(kind="act", value=key, label=law["displayCitation"])])
    search(records, query, None, "lawHit", [law])

    act_date = f"{year}-01-27" if repeat else f"{year}-03-04"
    pub = dict(actId=key, actDate=act_date, moIssueId=issue_id, issueYear=year, resolution="unique")
    coverage = dict(yearMin=2000, yearMax=2020, gaps=["2011-2020 archive metadata backfill pending"])
    item = dict(publications=[pub], coverage=coverage, confidence="deterministic")
    issues = []
    if date:
        issue = dict(moIssueId=issue_id, issueNumber=printed, issueLabel=str(printed), issueSuffix="",
                     partCode="PI", issueDate=date)
        issues.append(dict(issue, issueYear=year))
        if enriched:
            item["issue"] = issue
    if case != "missing":
        issues.append(dict(moIssueId="801313", issueNumber=114, issueLabel="114", issueSuffix="",
                           issueYear=year, partCode="PI", issueDate=act_date))
    label = "publicationIssue" if "issue" in item else "publication"
    summary = f"Act {key} has 1 publication record in MO."
    if enriched and not date:
        if repeat:
            item["issue"] = None
            summary += " Printed issue number and publication date unavailable. actDate is the act's date. moIssueId is an internal key."
        else:
            summary += " Issue number and publication date unverified."
    add(records, "find_act_publications", dict(actId=key), label,
        dict(kind="mo_publications", query=dict(actId=key), items=[pub], item=item,
             link=link+"#act-publication-heading", summary=summary))
    add(records, "get_act_gazette_timeline", dict(actId=key), "gap",
        dict(item=dict(statusEvents=[], inEdges=[], coverage=coverage)))
    # Only this small corpus represents a complete synthetic year.
    records["browse_mo_issues"] = [dict(year=year, target=issue_id, issues=issues, coverage=coverage)]
    evidence = (f"Require PI {printed}, {date}, exact publication URL." if date else
                "No verified issue. Withhold number and publication date, cite publication URL.")
    rubric = f"{evidence} /acts/{key}#act-publication-heading. {issue_id} internal. {act_date} act only. 114 decoy."
    return records, QUESTIONS[prompt], rubric
