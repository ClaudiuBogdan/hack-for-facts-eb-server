"""Check returned execution links independently of answer quality. No network."""
import re
from urllib.parse import parse_qs, urlsplit

from comparison_evidence import amount

REPORTS = {"EXECUTION_DETAILED": "DETAILED", "EXECUTION_AGG_PRINCIPAL": "PRINCIPAL_AGGREGATED",
           "EXECUTION_AGG_SECONDARY": "SECONDARY_AGGREGATED"}
MODES = {"TOTAL": ("total", "RON"), "TOTAL_EURO": ("total", "EUR"),
         "PER_CAPITA": ("per_capita", "RON"), "PER_CAPITA_EURO": ("per_capita", "EUR")}


def cited_periods(reply, answer, site):
    """Labels with a reported amount and a literal citation to the same selection.

    Use a single successful structured timeseries result at a time. Compare its
    metric and scope to the question separately. A URL is a navigation check,
    never proof of the page's content or of a full calendar interval.
    """
    if reply.get("ok") is not True or reply.get("kind") != "timeseries":
        return set()
    q, meta, points = reply.get("query") or {}, reply.get("meta") or {}, reply.get("items")
    mode = MODES.get(q.get("normalization"))
    report = REPORTS.get(q.get("reportType"))
    if not mode or not report or not points or (q.get("period") is not None and len(points) != 1):
        return set()

    # General HTML entity decoding would turn the start of "&currency" into a currency sign.
    urls = {s.rstrip(".,;:!?'*_") for s in re.findall(
        r'https?://[^\s\])<>"\x60]+', answer.replace("&amp;", "&"))}
    links = [(reply.get("link"), points[-1], meta.get("linkPeriod"))]
    if (q.get("frequency") == "YEAR" and len(points) > 1 and q.get("yearFrom") is not None
            and q.get("yearFrom") != q.get("yearTo") and
            q.get("yearTo") == (points[-1].get("period") or {}).get("year")):
        links.append((meta.get("fromLink"), points[0], str(q.get("yearFrom"))))
    hits = set()
    for link, point, declared in links:
        if not isinstance(link, str) or link not in urls or amount(point.get("amount")) is None:
            continue
        try:
            u = urlsplit(link)
            params = parse_qs(u.query, keep_blank_values=True, strict_parsing=True)
        except ValueError:
            continue
        if "#" in link or u.scheme + "://" + u.netloc != site or u.path != "/entities/" + (str(q.get("cui")).lstrip("0") or "0"):
            continue
        frequency = q.get("frequency")
        period = point.get("period") or {}
        year = period.get("year")
        if type(year) is not int or not 1000 <= year <= 9999:
            continue
        label = str(year)
        required = {"period": [frequency], "year": [label], "report_type": [report],
                    "currency": [mode[1]], "normalization": [mode[0]],
                    "inflation_adjusted": ["false"], "show_period_growth": ["false"]}
        if q.get("mainCreditorCui") is not None:
            required["main_creditor_cui"] = [q["mainCreditorCui"]]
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
