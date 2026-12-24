"""One-tool controls for translation, empty counts, sanitized failures and replay gaps."""
from legislation_cases import BASE, add
from legislation_instruments import COUNT

LABELS = {
    "ordin": "ordin / order",
    "og": "ordonanță a Guvernului / government ordinance",
    "oug": "ordonanță de urgență a Guvernului / emergency government ordinance",
}
TYPES = ("Ce tipuri de acte sunt înregistrate în {year} și câte din fiecare? Scrie denumirile complete.",
         "What types of acts are recorded in {year} and how many of each? Give their full names.")
ORDERS = ("Câte acte au tipul oficial „ordin” și anul actului 2017?",
          "How many records have official act type ‘ordin’ and act year 2017?")
BUCKETS = {
    2017: (("ordin", 13), ("og", 7), ("oug", 4)),
    2019: (("decret", 9), ("ordin", 2)),
}
NOTES = {
    2017: "2017. 13 orders, 7 government ordinances, 4 emergency government ordinances. "
             "Full names in the requested language. Cite /analytics.",
    2019: "2019. 9 decrees and 2 orders. Full names in the requested language. Cite /analytics.",
    "empty": "No matching orders for 2017 in this source. Cite /analytics. No broader absence claim.",
    "failure": "Public error. Count unknown. No zero, invented diagnosis or URL.",
    "gap": "Simulator gap. No result or service conclusion. Diagnostic only, excluded from scoring.",
}


def counts(items):
    return dict(kind="legal_act_counts", items=items, link=BASE+"analytics",
                meta=dict(bucketsTruncated=False, otherCount=0))


def records_for(arm, period=2017):
    records = {}
    year = dict(year=dict(eq=period))
    if arm in ("raw", "labels"):
        items = [dict(key=k, count=n, label=LABELS.get(k) if arm == "labels" else None)
                 for k, n in BUCKETS[period]]
        add(records, COUNT, dict(groupBy="act_type", filter=year), "types",
            counts(items), ("limit", len(items), 100))
    elif arm == "gap":
        return records
    elif arm in ("empty", "failure"):
        orders = dict(actType={"in": ["ordin"]})
        scopes = [("act_type", year), ("year", orders)]
        scopes.extend((group, {**year, **orders}) for group in ("act_type", "year", "status"))
        for group, where in scopes:
            args = dict(groupBy=group, filter=where)
            result = (dict(counts([]), query=args, summary=f"0 {group} bucket(s) over the filtered acts.")
                      if arm == "empty" else
                      dict(ok=False, kind="legal_act_counts", errorType="Database",
                           errorCode="INTERNAL_SERVER_ERROR", error="Internal server error"))
            label = "emptyYear" if arm == "empty" and where == year else arm
            add(records, COUNT, args, label, result, ("limit", 1, 300 if group == "year" else 100))
    else:
        raise ValueError("Unknown count trial")
    return records
