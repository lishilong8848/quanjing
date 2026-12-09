import unittest
from datetime import date

from nantong_weekly_report import summarize_h_maintenance


def record(record_id, **fields):
    return {"record_id": record_id, "fields": {
        "楼栋": "H楼",
        "计划开始维护时间": "2026-12-08 09:00",
        "实际开始时间": "2026-12-08 09:00",
        "实际结束时间": "2026-12-08 12:00",
        "维护实施状态": "正常结束",
        "维护实施状态（新）": "工程师确认中",
        **fields,
    }}


class WeeklyHMaintenanceTests(unittest.TestCase):
    def test_scope_and_planned_start_month_not_actual_month(self):
        previous = record("rec1", 计划开始维护时间="2026-11-30 19:00")
        current = record("rec2", 计划开始维护时间="2026-12-31 09:00", 实际开始时间=None,
                         实际结束时间=None, 维护实施状态="未开始")
        rows = [
            previous, previous, current,
            record("rec3", 楼栋="E楼"),
            record("rec4", **{"维护实施状态（新）": "已取消"}),
            record("rec5", 计划开始维护时间=None),
        ]
        cutoff = date(2026, 12, 9)
        self.assertEqual(summarize_h_maintenance(rows, "2026-11", cutoff), (1, 1))
        self.assertEqual(summarize_h_maintenance(rows, "2026-12", cutoff), (1, 0))

    def test_cutoff_is_beijing_date_and_requires_valid_completion_evidence(self):
        rows = [
            record("rec1", 实际结束时间="2026-12-09T16:00:00Z"),
            record("rec2", 实际结束时间="2026-12-09T15:59:59Z"),
            record("rec3", 实际结束时间="2026-12-08 08:00"),
            record("rec4", 维护实施状态="进行中", 是否结束=True),
            record("rec5", 实际结束时间=None, 是否结束=True),
            record("rec6", 实际开始时间="错误时间"),
            record("rec7", 实际开始时间=None, 是否结束=True, 维护实施状态=""),
            record("rec8", 维护实施状态=""),
        ]
        self.assertEqual(summarize_h_maintenance(rows, "2026-12", date(2026, 12, 9)), (8, 3))


if __name__ == "__main__":
    unittest.main()
