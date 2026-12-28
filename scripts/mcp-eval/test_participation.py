import unittest

from participation import distinct_purchases


A, B = "81001", "81002"


def rank(where, size=2, total=5):
    rows = [{"contractorCui": A, "participantRelationCount": 8, "distinctAcquisitionCount": 4}]
    return {"ok": True, "kind": "ranking", "query": {"filter": where}, "items": rows if size else [],
            "meta": {"selection": {"contractorCount": size, "distinctAcquisitionCount": total}}}


class ParticipationEvidence(unittest.TestCase):
    def test_selection_precedes_limit(self):
        pair = {"contractorCui": {"in": [B, A, B]}}
        self.assertEqual(distinct_purchases(rank(pair), [A, B]), 5)
        self.assertIsNone(distinct_purchases(rank(pair), [A]))
        self.assertIsNone(distinct_purchases(rank({}), [A, B]))
        self.assertIsNone(distinct_purchases(rank(pair, size=3), [A, B]))
        self.assertIsNone(distinct_purchases(rank({"contractorCui": {"eq": A}}, 1, 4), [A, B]))
        self.assertEqual(distinct_purchases(rank({}, 1, 4), [A]), 4)
        self.assertIsNone(distinct_purchases(rank({}, 1, 5), [A]))
        self.assertIsNone(distinct_purchases(rank(pair, 2, 3), [A, B]))

    def test_filter_must_answer_the_question(self):
        pair = {"contractorCui": {"in": [A, B]}}
        sub = rank({**pair, "role": {"eq": "subcontractor"}})
        self.assertEqual(distinct_purchases(sub, [A, B], role="subcontractor"), 5)
        self.assertIsNone(distinct_purchases(sub, [A, B]))
        self.assertIsNone(distinct_purchases(rank(pair), [A, B], role="subcontractor"))
        self.assertIsNone(distinct_purchases(rank({**pair, "confidence": {"eq": "high"}}), [A, B]))

    def test_unknown_does_not_mean_zero(self):
        empty = rank({"contractorCui": {"eq": A}}, 0, 0)
        self.assertEqual(distinct_purchases(empty, [A]), 0)
        for reply in (None, {**empty, "ok": False}, {**empty, "meta": {}}, rank({}, 1, False)):
            self.assertIsNone(distinct_purchases(reply, [A]))

    def test_one_capture_does_not_establish_overlap_or_role_counts(self):
        answer = {"ok": True, "kind": "participation", "query": {"cui": A},
                  "meta": {"source": "pnrrFirmContracts", "excludesSelf": True},
                  "item": {"participantRelationCount": 8, "distinctAcquisitionCount": 4}}
        self.assertEqual(distinct_purchases(answer, [A]), 4)
        self.assertIsNone(distinct_purchases(answer, [B]))
        self.assertIsNone(distinct_purchases(answer, [A, B]))
        self.assertIsNone(distinct_purchases(answer, [A], role="subcontractor"))
        self.assertIsNone(distinct_purchases({**answer, "kind": "entity"}, [A]))
        answer["item"]["participantRelationCount"] = 0
        self.assertIsNone(distinct_purchases(answer, [A]))
        answer["item"]["distinctAcquisitionCount"] = 0
        self.assertEqual(distinct_purchases(answer, [A]), 0)
