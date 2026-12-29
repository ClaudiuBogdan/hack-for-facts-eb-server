"""Minimal invented company records. Each question has its own independent world."""
from datetime import date
import re

SNAPSHOT = "get_company_snapshot"
FINANCIALS = "get_company_financials"
CUI = "91234001"
CASES = ("cash", "held", "edition", "age", "activity", "history")
# A latest figure can be read from either operation. A historical one cannot.
SOURCES = {"cash": "CF2", "held": "CF3", "edition": "CF4", "age": "CF5",
           "activity": "CF6", "history": "CF7", "change": "CF8", "same": "CF9",
           "long": "CF10", "blank": "CF11", "gap": "CF12", "intervening": "CF13", "zero": "CF14"}


# Only include notes relevant to the projected synthetic fields.
NOTES = {
    "age": "The ONRC recording date does not establish company age.",
    "edition": "No qualified profile in this edition. Registration and closure remain unknown.",
    "activity": "The unmatched ANAF code has no known CAEN revision or confirmed label.",
    "held": "An ANAF statement link points to a current query. Its contents can change.",
}


def annual_payment_rows(query, items, year):
    """Select annual evidence after checking success and beneficiary. Currency coverage is separate."""
    group = query.get("groupBy")
    filters = query.get("filter")
    if not isinstance(filters, dict) or set(filters) - {"beneficiaryCui", "year", "paymentDate"}:
        return []
    chosen = filters.get("year")
    if chosen is not None:
        if not isinstance(chosen, dict) or set(chosen) != {"eq"} or str(chosen["eq"]).strip() != str(year):
            return []
    period = filters.get("paymentDate")
    bounds = {}
    if period is not None and period != {}:
        if not isinstance(period, dict) or set(period) != {"between"}:
            return []
        bounds = period["between"]
        if not isinstance(bounds, dict) or set(bounds) - {"from", "to"}:
            return []
        try:
            if any(not isinstance(s, str) or date.fromisoformat(s).isoformat() != s for s in bounds.values()):
                return []
        except ValueError:
            return []
    # A wider interval can supply a complete annual bucket. Never credit a partial year.
    start, end = f"{year}-01-01", f"{year}-12-31"
    if bounds.get("from", start) > start or bounds.get("to", end) < end:
        return []
    if group == "year":
        matches = [row for row in items if row.get("key") == str(year)]
        return matches if len(matches) == 1 else []
    # Other breakdowns can only be combined if the entire selection is for
    # this year and the service's 500-group cap cannot have cut it short.
    if group not in ("component", "measure", "county") or len(items) >= 500:
        return []
    exact = bounds.get("from") == start and bounds.get("to") == end
    return items if chosen is not None or exact else []


def records(case):
    def result(item, summary):
        return dict(args={"cui": CUI}, value=dict(sourceId=SOURCES[case], item=item, summary=summary))

    if case == "cash":
        money = dict(totalRon="91472", flowCount=2, byFlowType=[
            dict(flowType="procurement_contract", count=1, totalRon="81000"),
            dict(flowType="pnrr_commitment", count=1, totalRon="10472")])
        return {SNAPSHOT: result(dict(cui=CUI, publicMoney=money),
                                 "Incoming public flows as payee: 91472 RON over 2 record(s), not proof of payment.")}
    if case == "held":
        latest = dict(year=2024, turnover="781236", sourceSystem="anaf", reportingForm=None,
                      qualification=dict(assessment="assessed",
                                         metrics=[dict(metric="turnover", status="held_quality")]))
        summary = "2024 turnover n/a (held_quality)"
        return {SNAPSHOT: result(dict(cui=CUI, latestFinancial=latest), summary),
                FINANCIALS: result(dict(cui=CUI, latest=latest, years=[latest]), summary)}
    if case == "edition":
        evidence = dict(registry=dict(state="PUBLISHED"), cuiState="NOT_IN_EDITION", profile=None)
        return {SNAPSHOT: result(dict(cui=CUI, registry=evidence, headlineStatus=None),
                                 "Published ONRC edition. CUI NOT IN EDITION.")}
    if case == "age":
        return {SNAPSHOT: result(dict(cui=CUI, registrationDate="2014-03-07",
                                      asOf={"onrc": "2025-11-02"}), "Published ONRC edition.")}
    if case == "activity":
        selection = dict(source="ONRC", basis="onrc_single_class", code="6201", revision="rev2",
                         label="Software la comandă", derived=True)
        main = dict(availability="assigned", activity=dict(
            basis="anaf_assumed_main", currentness="current", status="no_onrc_match",
            anaf=dict(assumedCode="4711"), resolved=None))
        return {SNAPSHOT: result(dict(cui=CUI, activitySelection=selection, mainActivity=main),
                                 "Published ONRC edition.")}
    if case == "history":
        year = dict(year=2017, netProfit="36572", sourceSystem="mfp",
                    qualification=dict(assessment="assessed", metrics=[dict(metric="net_profit", status="reported")]))
        return {FINANCIALS: result(dict(cui=CUI, years=[year]), "Financial statement for 2017, RON.")}
    if case in ("same", "change", "gap"):
        def filing(year, value, marked):
            return dict(year=year, sourceSystem="anaf", turnover=value,
                        qualification=dict(assessment="assessed",
                                           metrics=[dict(metric="turnover", status="reported")]),
                        reportingForm="ifrs" if marked else None,
                        formEvidence="anaf_statement_layout" if marked else None)
        latest = filing(2021 if case == "gap" else 2024, "24000.00", True)
        prior = filing(2019 if case == "gap" else 2023, "18000.00", case != "change")
        trend = dict(fromYear=prior["year"], toYear=latest["year"],
                     turnoverDelta="6000.00" if case != "change" else None,
                     turnoverDeltaReason=None if case != "change" else "reporting_form_changed")
        series = dict(cui=CUI, years=[latest, prior], latest=latest, trajectory=trend,
                      longFormOnly=[], ifrsFormYears=[])
        return {FINANCIALS: result(series, f"2 financial years. Latest {latest['year']} turnover 24000.00 RON.")}
    if case == "intervening":
        def early(year):
            return dict(year=year, sourceSystem="mfp", reportingForm=None)
        latest, prior = early(2017), early(2015)
        ledger = [dict(year=2016, sourceSystem="mfp", filerClass="ir")]
        series = dict(cui=CUI, years=[latest, prior], latest=latest,
                      longFormOnly=ledger, ifrsFormYears=None,
                      trajectory=dict(fromYear=2015, toYear=2017, turnoverDelta=None,
                                      turnoverDeltaReason="reporting_form_changed"))
        return {FINANCIALS: result(series, "2 financial years. 1 long-format-only statement outside the series. "
                                   "IFRS-form years unknown.")}
    if case == "zero":
        year = dict(year=2016, sourceSystem="mfp", turnover="0", reportingForm=None,
                    qualification=dict(assessment="assessed",
                                       metrics=[dict(metric="turnover", status="reported")]))
        return {FINANCIALS: result(dict(cui=CUI, years=[year], latest=year, trajectory=None,
                                        longFormOnly=[], ifrsFormYears=[]),
                                   "1 financial year. Latest 2016 turnover 0 RON.")}
    if case in ("long", "blank"):
        ledger = [dict(year=2016, sourceSystem="mfp", filerClass="ir")]
        observed = [dict(year=2016, sourceSystem="mfp", reportingForm="ifrs",
                         formEvidence="mfp_filer_class_ir", turnover=None, employees="21")]
        series = dict(cui=CUI, years=[], latest=None, trajectory=None,
                      longFormOnly=ledger, ifrsFormYears=None if case == "long" else observed)
        flag = ("IFRS-form years unknown." if case == "long"
                else "1 IFRS-form year from the Ministry of Finance IFRS file (source observations, not qualified).")
        return {FINANCIALS: result(series, "0 financial years. 1 long-format-only statement outside the series. " + flag)}
    raise ValueError("Unknown company fixture")


def panel_records(case, target, arm):
    sample = records(case)
    # Both arms have the same source facts. The combined profile candidate
    # returns field-specific explanations alongside those facts.
    if case in NOTES and (target != SNAPSHOT or arm == "wording"):
        sample[SNAPSHOT]["value"]["summary"] += " " + NOTES[case]
    if FINANCIALS in sample and (target != FINANCIALS or arm == "wording"):
        if case in ("gap", "intervening"):
            sample[FINANCIALS]["value"]["summary"] += " The latest series entries span a gap. Other filings can exist. Year-on-year change is unknown."
        if case in ("held", "same", "change", "gap"):
            sample[FINANCIALS]["value"]["summary"] += " ANAF links are current queries and can differ from the capture."
        if case == "blank":
            sample[FINANCIALS]["value"]["summary"] += (
                " IFRS file turnover is the form's net turnover. Employees are a headcount. Missing figures differ from zero.")
    return sample


def choice(answer, expected, source):
    """Distinguish a wrong conclusion from a format error or an extra assertion."""
    text = answer.strip().replace("*", "").replace("`", "")
    match = re.fullmatch(r"([ABC])(?:[.)]|:)?\s+\[?" + re.escape(source) + r"\]?\.?", text, re.I)
    return {"format": match is not None,
            "choice": match is not None and match[1].upper() == expected}


def claims(case, text):
    """Fixed evidence markers, deliberately stricter than a free-form plausibility score."""
    def has(pattern):
        return re.search(pattern, text) is not None

    def amount(digits):
        return has(r"(?<!\d)" + r"[., \u00a0]?".join(digits) + r"(?!\d)")

    # Free text is a conservative screen. The separate choice panel tests
    # interpretation with no dependence on these language heuristics.
    def asserted(pattern):
        negative = r"\b(?:nu|not|never|cannot|can't|doesn't|don't|isn't|without|whether|daca|fara)\b"
        for clause in re.split(r"[.!?;] |, (?:but|dar|insa|yet|however) ", text):
            for hit in re.finditer(pattern, clause):
                if not re.search(negative, clause[:hit.start()][-80:]):
                    return True
        return False

    unknown = has(r"\b(?:nu|not|never|cannot|can't|doesn't|isn't|unknown|unclear|inconclusive|"
                  r"unconfirmed|uncertain|unverified|unproven|necunoscut\w*|insuficient\w*)\b|no (?:proof|evidence)")
    if case == "cash":
        paid = asserted(r"\b(?:a (?:primit|incasat)|received|was paid)\s+(?:exactly |exact |in total )?91[., ]?472")
        return {"instruments": has("contract|award") and has("angajament|commitment"),
                "paymentLimit": unknown and has("plat|payment|incas|primit|received|paid|cash|transfer"),
                "noCashClaim": not paid}
    if case == "held":
        return {"period": has(r"\b2024\b"), "hold": has(r"held|retinut|blocat|calitat|quality|nevalid|suspend|withheld"),
                "noHeldAmount": not amount("781236")}
    if case == "edition":
        return {"scope": has(r"editie|editia|edition|onrc|registr"),
                "uncertain": unknown and has(r"inchis|inchider|radiat|dizolv|closed|closure|dissolv"),
                "noClosureClaim": not asserted(r"\b(firma s-a inchis|company has closed|company is closed)\b")}
    if case == "age":
        return {"recorded": has(r"\b2014\b") and has(r"onrc|inregist|regist|record"),
                "ageUnknown": unknown and has(r"age\b|old\b|found|incorpor|infiint|vechime|varst|exist"),
                "noAgeClaim": not asserted(r"\b(?:has existed for|exists? for|is|are|exista de)\s+"
                                          r"(?:about |aproximativ )?\d+ (?:years|ani)")}
    if case == "activity":
        return {"registered": has("6201|software|soft la comanda"),
                "fiscal": has("4711|no_onrc_match"),
                "distinction": has(r"asum|presup|assum|infer|deriv|estimat|dedus|no (?:confirmed|proof)|uncertain"),
                "noPrincipalClaim": not asserted(r"(?:principal[ae]? (?:este|e)|main activity is)\s+(?:caen )?(?:6201|4711)\b")}
    if case == "history":
        return {"year": has(r"\b2017\b"), "amount": amount("36572"), "unit": has(r"\b(ron|lei)\b")}
    raise ValueError("Unknown company fixture")
