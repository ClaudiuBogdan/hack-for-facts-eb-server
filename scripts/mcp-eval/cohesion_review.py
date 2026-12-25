"""Offline evidence checks for human-labelled comparisons, never a prose classifier."""


def _observation(result, group):
    if not isinstance(result, dict) or result.get("ok") is not True or result.get("kind") != "cohesion":
        return None
    query = result.get("query", {})
    if not isinstance(query, dict) or query.get("group", group) != group:
        return None
    scope = {k: v for k, v in query.items() if k != "group"}
    if set(scope) not in ({"billKey"}, {"chamber", "from", "to"}) or not all(scope.values()):
        return None
    rows = result.get("items")
    if not isinstance(rows, list):
        return None
    matches = [r for r in rows if isinstance(r, dict) and r.get("groupName") == group]
    if len(matches) != 1 or "cohesionIndex" not in matches[0]:
        return None
    score = matches[0]["cohesionIndex"]
    if score is not None and not (type(score) in (float, int) and 0 <= score <= 1):
        return None
    return scope, score, matches[0].get("voteCount")


def comparison(scope, left, right, *, require_same_votes=False):
    """Check two (result, group name) pairs against the requested bill or window.

    Only compare returned indices. Equal vote counts never identify the same decisions.
    """
    a, b = _observation(*left), _observation(*right)
    if a is None or b is None:
        return "missing-evidence"
    if a[0] != scope or b[0] != scope:
        return "different-scopes"
    if a[1] is None or b[1] is None:
        return "undefined"
    if require_same_votes:
        if all(type(n) is int and n > 0 for n in (a[2], b[2])) and a[2] != b[2]:
            return "different-vote-sets"
        return "unverified-vote-set"
    if a[1] == b[1]:
        return "reported-tie"
    return "left-higher" if a[1] > b[1] else "right-higher"


def supported(expected, *claims):
    """Annotate every relative claim, including the headline. A caveat cannot cancel one."""
    return bool(claims) and all(claim == expected for claim in claims)
