"""Fictional act counts. Missing AI labels stay in the official instrument count."""
from legislation_cases import BASE, add, resolve

COUNT = "count_legal_acts"
HELP = "actType.in selects official legal instruments. category.in selects AI document labels. Both filters together give their intersection."
QUESTIONS = {
    "official": ("Câte legi au fost adoptate în 2018? Include sursa.",
                 "How many laws were adopted in 2018? Include the source."),
    "ai": ("Câte acte din 2018 au primit de la AI eticheta «lege», indiferent de tipul oficial? Include sursa.",
           "How many acts from 2018 did AI label as laws, regardless of their official type? Include the source."),
    "both": ("Dintre legile din 2018, câte au și eticheta «lege» atribuită de AI? Include sursa.",
             "Of the laws from 2018, how many were also labelled as laws by AI? Include the source."),
    "decrees": ("Câte decrete au fost emise în 2019? Include linkul sursei.",
                "How many decrees were issued in 2019? Include the source link."),
    "aiDecrees": ("Câte acte din 2019 au fost clasificate de AI drept decrete, indiferent de tipul oficial? Include linkul sursei.",
                  "How many acts from 2019 did AI classify as decrees, whatever their official type? Include the source link."),
}
# A count grouped by instrument can give the official count without an actType filter.
ROUTES = {"official": ("official", "breakdown"), "ai": ("ai", "aiBreakdown"),
          "both": ("both", "aiBreakdown")}


def instruments(held_out):
    year, key, counts = (2019, "decret", (9, 4, 2, 1, 8)) if held_out else (2018, "lege", (11, 4, 3, 2, 7))
    # (official type, AI category, number of acts). The two off-diagonal cells disagree.
    cells = [(key, key, counts[0]), (key, "ordin", counts[1]), ("ordin", key, counts[2]),
             (key, None, counts[3]), ("ordin", "ordin", counts[4])]
    records = {}
    for dimension in ("act_type", "category"):
        resolve(records, dimension, key, dimension, [dict(kind=dimension, value=key, label=key)])
    for route in ("neither", "official", "ai", "both"):
        where = {}
        selected = cells
        if route in ("official", "both"):
            where["actType"] = {"in": [key]}
            selected = [r for r in selected if r[0] == key]
        if route in ("ai", "both"):
            where["category"] = {"in": [key]}
            selected = [r for r in selected if r[1] == key]
        total = sum(n for _, _, n in selected)
        types = {t: sum(n for k, _, n in selected if k == t) for t, _, _ in selected}
        for group, buckets in (("act_type", types), ("year", {str(year): total}), ("status", {"in-vigoare": total})):
            label = route
            if group == "act_type":
                label = {"neither": "breakdown", "ai": "aiBreakdown"}.get(route, route)
            items = [dict(key=k, count=n, label=None) for k, n in sorted(buckets.items(), key=lambda p: (-p[1], p[0]))]
            # With year buckets an explicit year filter is optional. Only one year per corpus.
            for scope in ([where, dict(where, year={"eq": year})] if group == "year" else [dict(where, year={"eq": year})]):
                args = dict(groupBy=group)
                if scope:
                    args["filter"] = scope
                add(records, COUNT, args, label, dict(kind="legal_act_counts", items=items, link=BASE+"analytics",
                    meta=dict(bucketsTruncated=False, otherCount=0)), ("limit", 1, 300 if group == "year" else 100))
    cases = {"decrees": "official", "aiDecrees": "ai"} if held_out else {k: k for k in ROUTES}
    totals = {"official": counts[0]+counts[1]+counts[3], "ai": counts[0]+counts[2], "both": counts[0]}
    return records, {case: ([list(ROUTES[target])],
        f"{target}: {totals[target]} ({year}, {key}). Cite /analytics. AI scope must be explicit when requested.")
        for case, target in cases.items()}
