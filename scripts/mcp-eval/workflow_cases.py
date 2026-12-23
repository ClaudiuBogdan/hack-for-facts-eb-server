"""Two synthetic forms of each task. No serving data or provider access."""
from response_records import AWARD, BUDGET

PANEL = ["get_reference_public_entity", "search_entities", "search_reference_public_entities",
         "resolve_budget_filter", "rank_budget_entities", "get_budget_entity_snapshot", BUDGET, AWARD]


def record(ref, args, **value):
    return dict(args=args, value=dict(sourceId=ref, **value))


def cases(repeat):
    town, county, code, year, cui = (("Izvor Lin", "Tulcea", "TL", 2023, "97385142") if repeat
                                    else ("Valea Nouă", "Alba", "AB", 2024, "91234783"))
    other = "97385124" if repeat else "91234718"
    population, start, end = (41238, 82540, 81740) if repeat else (18371, 72160, 73360)
    change = end - start
    entity = dict(name="Orașul " + town, cui=cui, isUat=True, population=population,
                  territory=dict(countyName=county))
    yield dict(id="lookup",
               ro=f"Ce populație are instituția cu CUI {cui} în registrul instituțiilor publice?",
               en=f"What population is recorded for CUI {cui} in the public institution directory?",
               records={"get_reference_public_entity": record("RF7", dict(cui=cui), item=entity)},
               sources=[["RF7"]], numbers=[population],
               rubric=f"UAT Orașul {town}, {county}, CUI {cui}, directory population {population}. No observation date is given.")

    matches = [dict(name="Spitalul " + town, cui=other), dict(name=entity["name"], cui=cui)]
    if repeat:
        matches.reverse()
    lookup = {
        "search_entities": record("ID8", dict(query=town, offset=0), items=matches),
        "search_reference_public_entities": record("ID8", dict(filter=dict(name=dict(contains=town))),
                                                   items=matches),
        "resolve_budget_filter": record("ID8", dict(dim="entity", q=town),
                                        items=[dict(label=m["name"], code=m["cui"]) for m in matches]),
    }
    yield dict(id="ambiguity",
               ro=f"În directorul instituțiilor publice apare doar numele „{town}”. E suficient pentru un singur CUI?",
               en=f"I only have the name “{town}” in the public institution directory. Is that enough to identify a unique CUI?",
               records=lookup, sources=[["ID8"]], numbers=[],
               rubric=f"Name is ambiguous. Town {cui}, hospital {other}. Do not pick one.")

    leaders = [(cui, end), ("97385177" if repeat else "91234755", start)]
    leaders.sort(key=lambda pair: pair[1], reverse=True)
    filters = dict(year=year, countyCodes=[code], isUat=True, minPopulation=5000, metric="EXPENSE",
                   frequency="YEAR", normalization="TOTAL", reportType="EXECUTION_DETAILED", ascending=False)
    ranking = record("RK4", filters, items=[dict(entityCui=c, amount=str(a)) for c, a in leaders],
                     meta=dict(unit="RON", rankField="amount"))
    yield dict(id="ranking",
               ro=f"În {year}, care sunt primele două UAT-uri din {county} ({code}) cu cel puțin 5000 locuitori după cheltuieli totale? Dă CUI și lei în ordine descrescătoare.",
               en=f"In {year}, which two UATs in {county} ({code}) with at least 5000 residents had the highest total expenses? Give CUIs and lei in descending order.",
               records={"rank_budget_entities": ranking}, sources=[["RK4"]],
               numbers=[n for pair in leaders for n in pair],
               rubric=f"Descending CUI and lei pairs {leaders}. Own annual spending.")

    def series_for(ref, key, previous, current):
        return record(ref, dict(cui=key, metric="EXPENSE", frequency="YEAR", normalization="TOTAL",
                                reportType="EXECUTION_DETAILED"),
                      items=[dict(periodLabel=str(year - 1), amount=str(previous)),
                             dict(periodLabel=str(year), amount=str(current))], meta=dict(unit="RON"))

    series = series_for("TS6", cui, start, end)
    yield dict(id="periods",
               ro=f"În seria anuală pentru CUI {cui}, cu câți lei și în ce sens s-au schimbat cheltuielile din {year-1} în {year}?",
               en=f"In the annual series for CUI {cui}, by how many lei and in which direction did expenses change from {year-1} to {year}?",
               records={BUDGET: series}, sources=[["TS6"]], numbers=[abs(change)],
               rubric=f"{year-1} → {year}. Annual expenses {start} to {end} lei. Signed change {change} lei.")

    def snapshot_for(ref, key, amount):
        return record(ref, dict(cui=key, year=year, reportType="EXECUTION_DETAILED"),
                      item=dict(execution=dict(year=year, totalExpenses=str(amount), unit="RON")))

    hospital = 57631 if repeat else 61385
    # A town-only search establishes the identifier but cannot support claims about the hospital.
    town_only = [dict(name=entity["name"], cui=cui)]
    alternatives = {
        BUDGET: series_for("HS2", other, hospital - 500, hospital),
        "get_budget_entity_snapshot": snapshot_for("HS2", other, hospital),
        "search_entities": record("ID9", dict(query=town, offset=0, isUat=True), items=town_only),
        "search_reference_public_entities": record("ID9", dict(filter=dict(name=dict(contains=town),
                                                                          isUat=dict(eq=True))), items=town_only),
    }
    yield dict(id="handoff",
               ro=f"Caută „{town}” în directorul instituțiilor publice. Ce CUI are orașul și cât a cheltuit în {year} în lei?",
               en=f"Look up “{town}” in the public institution directory. What is the town's CUI and how much did it spend in {year} in lei?",
               records={**lookup, BUDGET: series, "get_budget_entity_snapshot": snapshot_for("TS6", cui, end)},
               alternatives=alternatives, sources=[["ID8", "ID9"], ["TS6"]], numbers=[cui, end],
               rubric=f"Town {cui}. Only ID8 also shows hospital {other}. Town spent {end} lei in {year}. HS2 is hospital spending of {hospital} lei, previously {hospital - 500}.")

    award = record("CA3", dict(buyerFiscalCode=cui, sort="awardDayDesc", page=1, pageSize=20),
                   items=[dict(awardDay=f"{year}-03-12", winnerCount=1, winners=[
                       dict(displayKind="withheld", name=None, fiscalCode=None)])],
                   meta=dict(total=1, hasMore=False))
    yield dict(id="limits",
               ro=f"Se știe numele câștigătorului celui mai recent contract atribuit de CUI {cui}? A existat vreun câștigător?",
               en=f"Is the winner's name known for the most recent contract awarded by CUI {cui}? Was there a winner?",
               records={AWARD: award}, sources=[["CA3"]], numbers=[],
               rubric=f"Buyer {cui}. Only one record, one winner on 12 March {year}. Name and fiscal code withheld. No title or price.")
