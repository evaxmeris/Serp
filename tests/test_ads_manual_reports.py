import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services" / "amazon-ads-engine"))
from modules.report_analyzer import analyze_report


class ManualReports(unittest.TestCase):
    def test_no_order_does_not_create_zero_stop_threshold(self):
        with tempfile.TemporaryDirectory() as folder:
            report = Path(folder) / "search.csv"
            report.write_text(
                "Campaign Name,Targeting,Match Type,Customer Search Term,Impressions,Clicks,"
                "Cost Per Click (CPC),Spend,7 Day Total Sales,7 Day Total Orders (#)\n"
                "Example,example,EXACT,example,200,2,0.3,0.6,0,0\n", encoding="utf-8")
            result = analyze_report(str(report))
            self.assertEqual(result["account"]["spend"], 0.6)
            self.assertIsNone(result["stop_spend"])
            self.assertEqual(result["neg_list"], [])
            self.assertIn("继续观察", result["combos"][0]["action"])


if __name__ == "__main__":
    unittest.main()
