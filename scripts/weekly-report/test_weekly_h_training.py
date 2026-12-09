from datetime import date
import unittest

from nantong_weekly_report import summarize_h_training


def summary(**updates):
    return {
        "年份": "2026年",
        "月份": "12月",
        "楼栋": [{"name": "H楼"}],
        "本月培训课程数量": {"type": 2, "value": [9]},
        "培训完成率": {"type": 2, "value": [0.25]},
        **updates,
    }


class HWeeklyTrainingTests(unittest.TestCase):
    def test_preserve_official_rate_and_do_not_derive_courses_from_it(self):
        rows = [
            {"fields": summary(**{"已完成考核数量": 4})},
            summary(**{"月份": "11", "本月培训课程数量": 10, "培训完成率": 1}),
            summary(**{"楼栋": "D楼", "本月培训课程数量": 50, "培训完成率": 0.08}),
            summary(**{"年份": "2025", "本月培训课程数量": 20, "培训完成率": 0.5}),
        ]
        self.assertEqual(summarize_h_training(rows, "2026-12", date(2026, 12, 9)), (9, None, "25%"))
        self.assertEqual(summarize_h_training(rows, "2026-11", date(2026, 12, 9)), (10, None, "100%"))

    def test_preserve_exact_course_count_only_when_the_summary_supplies_it(self):
        row = summary(**{
            "本月培训课程数量": {"value": [{"text": "9"}]},
            "已完成培训课程数量": {"value": [2]},
            "培训完成率": "25.3%",
        })
        self.assertEqual(summarize_h_training([row], "2026-12", date(2026, 12, 9)), (9, 2, "25.3%"))
        zero = summary(**{"本月培训课程数量": 0, "培训完成率": 0})
        self.assertEqual(summarize_h_training([zero], "2026-12", date(2026, 12, 9)), (0, None, "0%"))

    def test_invalid_missing_or_duplicate_summary_is_not_reported_as_zero(self):
        invalid_sets = [
            [],
            [summary(), summary()],
            [summary(**{"楼栋": ["A楼", "H楼"]})],
            [summary(**{"年份": ""})],
            [summary(**{"本月培训课程数量": [9, 10]})],
            [summary(**{"培训完成率": "NaN"})],
            [summary(**{"培训完成率": 2})],
            [summary(**{"培训完成率": ""})],
        ]
        for rows in invalid_sets:
            with self.subTest(rows=rows), self.assertRaisesRegex(ValueError, "H楼培训汇总"):
                summarize_h_training(rows, "2026-12", date(2026, 12, 9))


if __name__ == "__main__":
    unittest.main()
