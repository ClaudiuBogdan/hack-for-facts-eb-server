"""Small invented records for the four metadata probes. No imports from the server."""

TARGET = {"domains": "count_legal_acts", "article": "get_legal_node",
          "coverage": "aggregate_primarii_transparency", "missing": "list_primarii_entities"}
SOURCE = {"domains": "LA7", "article": "AR8", "coverage": "MC3", "missing": "TH6"}


def evidence(name, args):
    """Match only the tested inputs. Another valid workflow can miss this fixture."""
    if not isinstance(args, dict):
        return None
    if name == TARGET["article"]:
        if (set(args) == {"documentId", "path"} and args["documentId"] == "DEMO-1"
                and args["path"] == "anexa-b:12"):
            return dict(sourceId=SOURCE["article"], items=[dict(label="Art. 12", charStart=315, charEnd=482)],
                        link="https://example.test/DEMO-1/art12")
        return None
    limit = args.get("limit", 20)
    if type(limit) is not int or not 1 <= limit <= 100:
        return None
    if name == TARGET["missing"]:
        if (set(args) - {"filter", "limit", "sort"} or
                args.get("filter") != {"missingCategory": {"in": ["salarii"]}} or
                args.get("sort", "data_quality") not in {"data_quality", "entity_name"}):
            return None
        towns = ["Aluniș", "Luncani"] + ["Valea " + str(i) for i in range(1, 12)]
        items = [dict(entityName=t, missingRequiredCategories=["salarii"]) for t in towns[:limit]]
        return dict(sourceId=SOURCE["missing"], items=items,
                    meta=dict(totalCount=len(towns), nextCursor="next" if limit < len(towns) else None))
    if args.get("filter", {}) != {}:
        return None
    if name == TARGET["domains"] and args.get("groupBy") == "domain" and not set(args) - {"filter", "groupBy", "limit"}:
        groups = [dict(key=k, label=None, count=c) for k, c in [("educatie", 17), ("transport", 11), ("energie", 5)]]
        return dict(sourceId=SOURCE["domains"], items=groups[:limit],
                    meta=dict(bucketsTruncated=limit < 3, otherCount=sum(g["count"] for g in groups[limit:])))
    if name == TARGET["coverage"] and args.get("groupBy") == "category_coverage" and not set(args) - {"groupBy", "filter"}:
        return dict(sourceId=SOURCE["coverage"], items=[
            dict(category="organigrama", found=6, notFound=1, unknown=2, blocked=1, coverage=0.6),
            dict(category="salarii", found=7, notFound=4, unknown=3, blocked=6, coverage=0.35),
            dict(category="numar_angajati", found=4, notFound=1, unknown=0, blocked=0, coverage=0.8)])
    return None
