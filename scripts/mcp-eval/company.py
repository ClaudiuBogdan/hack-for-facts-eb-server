"""Minimal invented company records. Each question has its own independent world."""
import re

SNAPSHOT = "get_company_snapshot"
FINANCIALS = "get_company_financials"
CUI = "91234001"
CASES = ("cash", "held", "edition", "age", "activity", "history")
# A latest figure can be read from either operation. A historical one cannot.
SOURCES = {"cash": "CF2", "held": "CF3", "edition": "CF4", "age": "CF5",
           "activity": "CF6", "history": "CF7"}


# Only include notes relevant to the projected synthetic fields.
NOTES = {
    "age": "The ONRC recording date does not establish company age.",
    "edition": "No qualified profile in this edition. Registration and closure remain unknown.",
    "activity": "The unmatched ANAF code has no known CAEN revision or confirmed label.",
    "held": "An ANAF statement link points to a current query. Its contents can change.",
}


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
    raise ValueError("Unknown company fixture")


def panel_records(case, target, arm):
    sample = records(case)
    # Both arms have the same source facts. The combined profile candidate
    # returns field-specific explanations alongside those facts.
    if case in NOTES and (target != SNAPSHOT or arm == "wording"):
        sample[SNAPSHOT]["value"]["summary"] += " " + NOTES[case]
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
