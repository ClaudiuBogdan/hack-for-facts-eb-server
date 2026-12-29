"""Synthetic transport controls for the bilingual period-citation pilot."""
import unittest

from period_evidence import cited_periods

SITE = "https://fixture.invalid"
LINK = (SITE + "/entities/840011?period=MONTH&report_type=DETAILED&normalization=total"
        "&currency=RON&inflation_adjusted=false&show_period_growth=false&year=2023&month=02")


def point(label, year, month=None, quarter=None):
    return {"periodLabel": label, "period": {"year": year, "month": month, "quarter": quarter},
            "amount": "0"}


def series():
    return {"ok": True, "kind": "timeseries", "items": [point("2023-02", 2023, month=2)],
            "query": {"cui": "840011", "frequency": "MONTH", "metric": "EXPENSE",
                      "reportType": "EXECUTION_DETAILED", "normalization": "TOTAL"},
            "link": LINK, "meta": {"linkScope": "latest_returned_period", "linkPeriod": "2023-02"}}


class PeriodEvidenceTest(unittest.TestCase):
    def test_matched_zero_in_either_language(self):
        for text in [f"Zero lei în [februarie]({LINK}).", "February: " + LINK.replace("&", "&amp;")]:
            self.assertEqual(cited_periods(series(), text, SITE), {"2023-02"})

    def test_correct_label_but_wrong_scope(self):
        for change in [LINK + "#", LINK + "#stale", LINK + "&quarter=Q1", LINK + "&month=04", LINK.replace("month=02", "month=06"), LINK + "&main_creditor_cui=11",
                       LINK.replace("DETAILED", "PRINCIPAL_AGGREGATED"), LINK.replace("RON", "EUR"),
                       LINK.replace("840011", "840012"), LINK.replace("fixture", "other")]:
            self.assertFalse(cited_periods(dict(series(), link=change), change, SITE))
        self.assertFalse(cited_periods(series(), LINK + "&month=04", SITE))

    def test_no_point_or_wrong_latest_period(self):
        self.assertFalse(cited_periods(dict(series(), items=[]), LINK, SITE))
        self.assertFalse(cited_periods(dict(series(), ok=False), LINK, SITE))
        for value in (None, "NaN", "unknown", True):
            unavailable = series()
            unavailable["items"][0]["amount"] = value
            self.assertFalse(cited_periods(unavailable, LINK, SITE))
        reply = series()
        reply["items"].append(point("2023-07", 2023, month=7))
        self.assertFalse(cited_periods(reply, LINK, SITE))
        reply["meta"]["linkPeriod"] = "2023-07"
        july = LINK.replace("month=02", "month=07")
        self.assertEqual(cited_periods(dict(reply, link=july), july, SITE), {"2023-07"})

    def test_quarter_and_creditor(self):
        reply = series()
        reply["query"].update(frequency="QUARTER", period="2023-Q2", mainCreditorCui="11")
        reply["items"] = [point("2023-Q2", 2023, quarter=2)]
        reply["meta"]["linkPeriod"] = "2023-Q2"
        url = LINK.replace("MONTH", "QUARTER").replace("month=02", "quarter=Q2")
        self.assertFalse(cited_periods(dict(reply, link=url), url, SITE))
        url += "&main_creditor_cui=11"
        self.assertEqual(cited_periods(dict(reply, link=url), url, SITE), {"2023-Q2"})

    def test_per_person_and_quoted_links(self):
        reply = series()
        reply["query"]["normalization"] = "PER_CAPITA_EURO"
        url = LINK.replace("=total", "=per_capita").replace("RON", "EUR")
        reply["link"] = url
        self.assertEqual(cited_periods(reply, "**" + url + "**", SITE), {"2023-02"})
        reply["query"]["normalization"] = "PERCENT_GDP"
        self.assertFalse(cited_periods(reply, url, SITE))

    def test_exact_period_must_match_one_point(self):
        reply = series()
        reply["query"]["period"] = "2023-03"
        self.assertFalse(cited_periods(reply, LINK, SITE))
        reply["query"]["period"] = "2023-02"
        reply["items"].insert(0, point("2023-01", 2023, month=1))
        self.assertFalse(cited_periods(reply, LINK, SITE))

    def test_comparison_requires_both_returned_destinations(self):
        reply = series()
        reply["query"].update(frequency="YEAR", yearFrom=2022, yearTo=2025)
        reply["items"] = [point("2022", 2022), point("2025", 2025)]
        url = LINK.replace("MONTH", "YEAR").split("&month")[0]
        start, end = [url.replace("2023", year) for year in ("2022", "2025")]
        reply.update(link=end, meta={"fromLink": start, "linkPeriod": "2025"})
        self.assertEqual(cited_periods(reply, end, SITE), {"2025"})
        self.assertEqual(cited_periods(reply, start + " " + end, SITE), {"2022", "2025"})
        for key in ["yearFrom", "yearTo"]:
            self.assertFalse(cited_periods(dict(reply, query={**reply["query"], key: None}), start, SITE))
        reply["meta"]["fromLink"] = end
        self.assertFalse(cited_periods(reply, start, SITE))


if __name__ == "__main__":
    unittest.main()
