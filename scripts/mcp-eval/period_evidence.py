"""Check returned execution links independently of answer quality. No network."""
import re
from urllib.parse import parse_qs, urlsplit

REPORTS = {"EXECUTION_DETAILED": "DETAILED", "EXECUTION_AGG_PRINCIPAL": "PRINCIPAL_AGGREGATED",
           "EXECUTION_AGG_SECONDARY": "SECONDARY_AGGREGATED"}
MODES = {"TOTAL": ("total", "RON"), "TOTAL_EURO": ("total", "EUR"),
         "PER_CAPITA": ("per_capita", "RON"), "PER_CAPITA_EURO": ("per_capita", "EUR")}


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9]{1,10}", value) is not None


def reported_amount(value):
    # Decimal() alone accepts underscores and whitespace absent from the returned money text.
    return type(value) is int or (isinstance(value, str) and re.fullmatch(r"-?[0-9]+(?:[.][0-9]+)?", value) is not None)


def cited_periods(reply, answer, site):
    """Labels with a reported amount and a literal citation to the same selection.

    Use a single successful structured timeseries result at a time. Compare its
    metric and scope to the question separately. A URL is a navigation check,
    never proof of the page's content or of a full calendar interval.
    """
    if not isinstance(reply, dict) or reply.get("ok") is not True or reply.get("kind") != "timeseries":
        return set()
    q, meta, points = reply.get("query"), reply.get("meta"), reply.get("items")
    if meta is None:
        meta = {}
    if not isinstance(q, dict) or not isinstance(meta, dict) or not isinstance(points, list) or not points:
        return set()
    if any(not isinstance(p, dict) or not isinstance(p.get("period"), dict) for p in points):
        return set()
    cui, creditor = q.get("cui"), q.get("mainCreditorCui")
    if not identifier(cui) or (creditor is not None and not identifier(creditor)):
        return set()
    mode = MODES.get(q.get("normalization")) if isinstance(q.get("normalization"), str) else None
    report = REPORTS.get(q.get("reportType")) if isinstance(q.get("reportType"), str) else None
    if not mode or not report or (q.get("period") is not None and len(points) != 1):
        return set()
    start, end = q.get("yearFrom"), q.get("yearTo")
    if any(v is not None and type(v) is not int for v in (start, end)):
        return set()

    # General HTML entity decoding would turn the start of "&currency" into a currency sign.
    urls = {s.rstrip(".,;:!?'*_") for s in re.findall(
        r'https?://[^\s\])<>"\x60]+', answer.replace("&amp;", "&"))}
    links = [(reply.get("link"), points[-1], meta.get("linkPeriod"))]
    last_year = points[-1]["period"].get("year")
    if (q.get("frequency") == "YEAR" and len(points) > 1 and start is not None and end is not None
            and type(last_year) is int and start < end and end == last_year):
        links.append((meta.get("fromLink"), points[0], str(start)))
    hits = set()
    for link, point, declared in links:
        if not isinstance(link, str) or link not in urls or not reported_amount(point.get("amount")):
            continue
        try:
            u = urlsplit(link)
            params = parse_qs(u.query, keep_blank_values=True, strict_parsing=True)
        except ValueError:
            continue
        if "#" in link or u.scheme + "://" + u.netloc != site or u.path != "/entities/" + (cui.lstrip("0") or "0"):
            continue
        frequency = q.get("frequency")
        period = point["period"]
        year = period.get("year")
        if type(year) is not int or not 1000 <= year <= 9999:
            continue
        if (start is not None and year < start) or (end is not None and year > end):
            continue
        label = str(year)
        required = {"period": [frequency], "year": [label], "report_type": [report],
                    "currency": [mode[1]], "normalization": [mode[0]],
                    "inflation_adjusted": ["false"], "show_period_growth": ["false"]}
        if creditor is not None:
            required["main_creditor_cui"] = [creditor]
        month, quarter = period.get("month"), period.get("quarter")
        if frequency == "MONTH" and quarter is None and type(month) is int and 1 <= month <= 12:
            required["month"] = [f"{month:02}"]
            label += "-" + required["month"][0]
        elif frequency == "QUARTER" and month is None and type(quarter) is int and 1 <= quarter <= 4:
            required["quarter"] = [f"Q{quarter}"]
            label += "-" + required["quarter"][0]
        elif frequency != "YEAR" or month is not None or quarter is not None:
            continue
        if (params == required and point.get("periodLabel") == label and
                declared in (None, label) and q.get("period") in (None, label)):
            hits.add(label)
    return hits
