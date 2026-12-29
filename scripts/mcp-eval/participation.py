"""Evidence checks for synthetic PNRR answers. None means the requested count is unproved."""


def count(value):
    return value if type(value) is int and value >= 0 else None


def firm_count(item):
    rows = count(item.get("participantRelationCount"))
    purchases = count(item.get("distinctAcquisitionCount"))
    if rows is None or purchases is None or purchases > rows or (rows == 0) != (purchases == 0):
        return None
    return purchases


def distinct_purchases(answer, cuis, *, role=None):
    """Read a combined count for these firms from ONE result. Never sum per-firm counts.

    Supply canonical CUIs. A ranking's selection spans all matching firms before the limit.
    The separate buyer capture covers only one firm, across all roles.
    """
    wanted = set(cuis)
    if not wanted or not isinstance(answer, dict) or answer.get("ok") is not True:
        return None
    query, meta = answer.get("query"), answer.get("meta")
    if not isinstance(query, dict) or not isinstance(meta, dict):
        return None
    if answer.get("kind") == "participation":
        item = answer.get("item")
        if (role is None and len(wanted) == 1 and query == {"cui": next(iter(wanted))}
                and meta.get("source") == "pnrrFirmContracts" and meta.get("excludesSelf") is True
                and isinstance(item, dict)):
            return firm_count(item)
        return None
    where = query.get("filter")
    if answer.get("kind") != "ranking" or not isinstance(where, dict):
        return None
    if set(where) - {"contractorCui", "role"}:
        return None
    if role is None:
        if "role" in where:
            return None
    elif where.get("role") not in ({"eq": role}, {"in": [role]}):
        return None

    selection = meta.get("selection")
    rows = answer.get("items")
    if not isinstance(selection, dict) or not isinstance(rows, list):
        return None
    size = count(selection.get("contractorCount"))
    total = count(selection.get("distinctAcquisitionCount"))
    if (size is None or total is None or (size == 0) != (total == 0)
            or len(rows) > size or (size > 0 and not rows)):
        return None
    if any(not isinstance(row, dict) or not isinstance(row.get("contractorCui"), str) for row in rows):
        return None
    visible = {row["contractorCui"] for row in rows}
    if len(visible) != len(rows) or not visible <= wanted:
        return None

    counts = [firm_count(row) for row in rows]
    if any(n is None or n == 0 or n > total for n in counts):
        return None
    if len(visible) == size and total > sum(counts):
        return None

    # A complete result containing precisely the requested firms proves its own scope.
    if "contractorCui" not in where:
        return total if size == len(visible) and visible == wanted else None
    # A limit can hide firms, so match the actual selection, not just the first rows.
    scope = where["contractorCui"]
    if not isinstance(scope, dict) or set(scope) not in ({"eq"}, {"in"}):
        return None
    values = scope["in"] if "in" in scope else [scope["eq"]]
    if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
        return None
    return total if set(values) == wanted and size <= len(wanted) else None
