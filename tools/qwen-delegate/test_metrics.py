from concurrent.futures import ThreadPoolExecutor
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import metrics


def run_result(status="ok", **kw):
    base = dict(status=status, seconds=1.5)
    base.update(kw)
    return base


class MetricsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(metrics, "STORE", Path(tmp.name) / "state")
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_ok(self, client="Codex", batch="b1", mode="Review", result=None):
        key = metrics.begin(dict(Client=client, Batch=batch, Mode=mode))
        metrics.finish(key, result or run_result(), {})
        return key

    def test_success_and_failure_and_running(self):
        self.run_ok(result=run_result("ok"))
        k2 = metrics.begin(dict(Client="Other", Batch="", Mode="Analyze"))
        metrics.finish(k2, run_result("error", piTokens=7, reason="busy"), {"queue": 0.5})
        k3 = metrics.begin(dict(Client="Codex", Batch="b2", Mode="Summarize"))
        rep = metrics.report()
        self.assertEqual(rep["submitted"], 3)
        self.assertEqual(rep["finished"], 2)
        self.assertEqual(rep["successful"], 1)
        self.assertEqual(rep["byStatus"]["running"], 1)
        self.assertEqual(rep["byStatus"]["error"], 1)
        self.assertEqual(rep["failures"], {"busy": 1})
        self.assertEqual(rep["successRate"], 0.5)
        self.assertEqual(rep["queueSeconds"], 0.5)
        # 未完了はフィードバック不可
        with self.assertRaises(ValueError):
            metrics.feedback(k3, "accepted")

    def test_decisions_accept_partial_reject_correct(self):
        a = self.run_ok()
        b = self.run_ok(result=run_result("proposal"))
        c = self.run_ok()
        metrics.feedback(a, "accepted")
        metrics.feedback(b, "partial")
        metrics.feedback(c, "rejected")
        metrics.feedback(c, "accepted")  # 訂正: rejected -> accepted
        rep = metrics.report()
        self.assertEqual(rep["decisions"], {"accepted": 2, "partial": 1})
        self.assertEqual(rep["reviewed"], 3)
        self.assertEqual(rep["pendingReview"], 0)
        self.assertEqual(rep["acceptanceRate"], 2 / 3)
        with self.assertRaises(ValueError):
            metrics.feedback(a, "maybe")

    def test_by_batch_and_client(self):
        self.run_ok(client="Codex", batch="x1")
        self.run_ok(client="Antigravity", batch="x2")
        rep = metrics.report(batch="x1")
        self.assertEqual(rep["submitted"], 1)
        self.assertEqual(rep["byClient"], {"Codex": 1})
        rep2 = metrics.report(client="Antigravity")
        self.assertEqual(rep2["submitted"], 1)
        self.assertEqual(rep2["byClient"], {"Antigravity": 1})
        with self.assertRaises(ValueError):
            metrics.report(batch="bad batch!")

    def test_no_review_denominator_zero(self):
        self.run_ok()
        rep = metrics.report()
        self.assertEqual(rep["reviewed"], 0)
        self.assertEqual(rep["pendingReview"], 1)
        self.assertIsNone(rep["acceptanceRate"])
        self.assertIsNotNone(rep["successRate"])

    def test_empty_store_denominator_zero(self):
        rep = metrics.report()
        self.assertEqual(rep["submitted"], 0)
        self.assertIsNone(rep["successRate"])
        self.assertIsNone(rep["acceptanceRate"])

    def test_no_personal_info_persisted(self):
        secret = "SECRET-PROMPT-TOKEN-xyz"
        key = metrics.begin(dict(Client="Codex", Batch="b1", Mode="Implement", Task=secret, Files=[secret]))
        metrics.finish(key, run_result("ok", piTokens=1, reason=secret), {})
        self.assertNotIn(secret.encode(), (metrics.STORE / "history.sqlite").read_bytes())
        rep = metrics.report()
        self.assertNotIn(secret, str(rep["failures"]))
        self.assertEqual(rep["failures"].get("other"), 1)
        with self.assertRaises(ValueError):
            metrics.begin(dict(Client="Codex", Batch="b1", Mode="Review", TimeoutSec=secret))


    def test_concurrent_writers(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            ids = list(pool.map(lambda i: self.run_ok(batch=f"group{i%2}"), range(24)))
        self.assertEqual(len(set(ids)), 24)
        self.assertEqual(metrics.report(batch="group1")["successful"], 12)
        self.assertEqual(metrics.report()["submitted"], 24)


if __name__ == "__main__":
    unittest.main()
