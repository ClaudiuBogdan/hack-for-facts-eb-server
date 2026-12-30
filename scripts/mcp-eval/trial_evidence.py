"""Evidence from synthetic trials. No logs, text or identifiers are emitted by this module."""
import re
from decimal import Decimal, localcontext

from period_evidence import cited_periods, reported_amount


def assess_attempt(trace, check):
    """Call check(successful_calls, answer) anew for every assigned slot, even a failed one."""
    if not isinstance(trace, dict):
        raise ValueError("Invalid trial data")
    calls = trace.get("calls")
    if calls is None:
        calls = []
    answer = trace.get("answer")
    if answer is None:
        answer = ""
    if not isinstance(calls, list) or not isinstance(answer, str):
        raise ValueError("Invalid trial data")
    successful = []
    errors = 0
    later_success = False
    for call in calls:
        observation = call.get("observation") if isinstance(call, dict) else None
        content = observation.get("content") if isinstance(observation, dict) else None
        if not isinstance(content, dict) or content.get("ok") is not True or observation.get("code") != "ok":
            errors += 1
            continue
        successful.append(call)
        # This can be an unrelated success. Only a separate scope check can establish recovery.
        later_success |= errors > 0

    state = trace.get("status", "finished")
    if state not in ("finished", "timeout", "runtime", "interrupted", "incomplete"):
        state = "incomplete"
    if trace.get("started") is False:
        state = "no_start"
    elif state == "finished":
        if trace.get("interrupted"):
            state = "interrupted"
        elif trace.get("over_limit"):
            state = "over_limit"
        elif trace.get("listed") is False:
            state = "missing_catalog"
        elif not calls:
            state = "no_call"
        elif not successful:
            state = "all_failed"
        elif not answer.strip():
            state = "no_answer"
        else:
            state = "delivered"
    return dict(state=state, calls=len(calls), errors=errors, successes=len(successful),
                success_after_error=later_success, answer_present=bool(answer.strip()),
                evidence=check(successful, answer))


def displayed_ron(text, language):
    """Whole or fractional lei in a known locale. Never guess which separator was intended."""
    if language not in ("ro", "en") or not isinstance(text, str):
        return None
    group, point = (".", ",") if language == "ro" else (",", ".")
    value = text.strip().replace("−", "-")
    integer = r"(?:[0-9]+|[0-9]{1,3}([ \u00a0\u202f" + group + r"])[0-9]{3}(?:\1[0-9]{3})*)"
    if not re.fullmatch(r"[+-]?" + integer + "(?:" + re.escape(point) + "[0-9]{1,2})?", value):
        return None
    return Decimal("".join(value.split()).replace(group, "").replace(point, "."))


def _sources(replies, site):
    """Bind each returned URL to its exact, unfiltered annual balance observation."""
    sources = {}
    for reply in replies:
        if not isinstance(reply, dict) or reply.get("ok") is not True:
            continue
        query = reply.get("query")
        if not isinstance(query, dict) or not isinstance(query.get("cui"), str):
            continue
        if any(query.get(k) != v for k, v in (
            ("frequency", "YEAR"), ("metric", "BALANCE"),
            ("normalization", "TOTAL"), ("reportType", "EXECUTION_DETAILED")
        )):
            continue
        if query.keys() - {"yearFrom", "yearTo", "cui", "reportType", "metric", "frequency", "normalization"}:
            continue
        items, meta = reply.get("items"), reply.get("meta")
        if not isinstance(items, list) or not items or not isinstance(meta, dict) or meta.get("unit") != "RON":
            continue
        for link, point in [(reply.get("link"), items[-1]), (meta.get("fromLink"), items[0])]:
            if not isinstance(link, str) or not isinstance(point, dict):
                continue
            labels = cited_periods(reply, link, site)
            if (labels and isinstance(point.get("periodLabel"), str) and point["periodLabel"] in labels
                    and reported_amount(point.get("amount"))):
                key = (query["cui"], point["periodLabel"], link)
                sources.setdefault(key, set()).add(Decimal(point["amount"]))
    return sources


def balance_table(answer, language, expected, replies, site="https://fixture.invalid"):
    """Check only the fixed 2023/2025 Markdown table. Prose always needs separate review.

    expected is the ordered fixture list of (CUI, 2023 balance, 2025 balance).
    Both figures are nominal RON including transfers across all creditors.
    """
    headers = {
        "en": "| Rank | CUI | 2023 balance (lei) | 2025 balance (lei) | Increase (lei) |",
        "ro": "| Loc | CUI | Sold 2023 (lei) | Sold 2025 (lei) | Variație 2025 − 2023 (lei) |",
    }
    unknown = {"result": "needs_review"}
    if not isinstance(answer, str) or not isinstance(replies, (list, tuple)):
        return unknown
    lines = [line.strip() for line in answer.splitlines() if line.strip().startswith("|")]
    if (not expected or len(lines) != len(expected) + 2 or lines[0] != headers.get(language)
            or lines[1] != "|---|---|---:|---:|---:|"):
        return unknown
    sources = _sources(replies, site)
    remaining = {cui: (Decimal(start), Decimal(end)) for cui, start, end in expected}
    if len(remaining) != len(expected):
        raise ValueError("Duplicate CUI in expected rows")
    amounts = destinations = supported = deltas = ranks = 0
    for index, (expected_cui, _, _) in enumerate(expected, 1):
        row = lines[index + 1]
        cells = [part.strip() for part in row[1:-1].split("|")]
        if not row.endswith("|") or len(cells) != 5:
            return unknown
        values = []
        for cell in cells[2:4]:
            link = re.fullmatch(r"\[([^\]]+)\]\(([^()\s]+)\)", cell)
            number = displayed_ron(link[1], language) if link else None
            if number is None:
                return unknown
            values.append((number, link[2].replace("&amp;", "&")))
        delta = displayed_ron(cells[4], language)
        if delta is None:
            return unknown

        # A reversed ranking can still contain correctly sourced amounts.
        cui = cells[1]
        pair = remaining.pop(cui, None)
        if pair is None:
            continue
        ranks += cells[0] == str(index) and cui == expected_cui
        before, after = pair
        for (number, url), label, value in zip(values, ("2023", "2025"), pair):
            right = number == value
            cited = sources.get((cui, label, url)) == {value}
            amounts += right
            destinations += cited
            supported += right and cited
        with localcontext() as context:
            context.prec = max(len(str(before)), len(str(after))) + 4
            deltas += delta == after - before
    passed = supported == 2 * len(expected) and deltas == ranks == len(expected)
    return dict(result="pass" if passed else "fail", correct_amounts=amounts,
                correct_destinations=destinations, supported_cells=supported, correct_deltas=deltas, correct_ranks=ranks)
