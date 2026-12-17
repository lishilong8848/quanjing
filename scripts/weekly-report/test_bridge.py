import unittest
import subprocess
import os
import json
from types import SimpleNamespace
from unittest.mock import patch
import bridge


class DocumentConfirmationTests(unittest.TestCase):
    def test_native_readiness_reports_safe_api_failure(self):
        from native_feishu import NativeFeishu, NativeError
        with patch.object(NativeFeishu, 'check', side_effect=NativeError('api-permission')):
            with self.assertRaises(NativeError) as raised:
                bridge.main({'action': 'check', '_nativeAccessToken': 'qa-token'})
            self.assertEqual(bridge.safe_failure_diagnostic(raised.exception)['category'], 'api-permission')

    def test_integrated_cli_candidates_include_app_tools_and_explicit_path_first(self):
        from pathlib import Path
        project = Path('C:/qa-app/scripts')
        with patch.object(bridge.report, 'PROJECT_ROOT', project), patch.dict(os.environ, {'LARK_CLI_BIN': 'C:/explicit/lark-cli.cmd'}):
            candidates = bridge.report.lark_cli_candidates()
            self.assertEqual(candidates[0], 'C:/explicit/lark-cli.cmd')
            self.assertIn(str(project.parent / 'tools' / 'lark-cli' / 'lark-cli.cmd'), candidates)

    def test_transient_read_timeout_recovers_without_restarting_generation(self):
        from unittest.mock import Mock
        run = Mock(side_effect=[RuntimeError('i/o timeout'), {'data': {'items': []}}])
        with patch.object(bridge.time, 'sleep'):
            self.assertEqual(bridge.run_stage_cli(run, ['base', '+record-list']), {'data': {'items': []}})
        self.assertEqual(run.call_count, 2)

    def test_reads_have_bounded_retry_and_permission_errors_do_not_retry(self):
        from unittest.mock import Mock
        for error, attempts in [(RuntimeError('i/o timeout'), 3), (RuntimeError('Permission denied'), 1)]:
            run = Mock(side_effect=error)
            with patch.object(bridge.time, 'sleep'):
                with self.assertRaises(RuntimeError):
                    bridge.run_stage_cli(run, ['docs', '+fetch'])
            self.assertEqual(run.call_count, attempts)
            self.assertFalse(run.call_args.kwargs['retry'])

    def test_write_timeout_never_retries_or_becomes_success(self):
        from unittest.mock import Mock
        for args in [['docs', '+create'], ['docs', '+update'], ['base', '+record-create']]:
            run = Mock(side_effect=subprocess.TimeoutExpired('cli', 30))
            with self.assertRaises(subprocess.TimeoutExpired):
                bridge.run_stage_cli(run, args)
            self.assertEqual(run.call_count, 1)
    def test_safe_failure_diagnostic_excludes_raw_content_and_classifies_known_errors(self):
        sensitive = 'PRIVATE_SENTINEL token=SECRET https://example.invalid/private'
        for error, category in [(TimeoutError(sensitive), 'timeout'),
                                (RuntimeError('飞书接口连接超时或网络异常 ' + sensitive), 'timeout'),
                                (RuntimeError('目标周报日期必须与生成结束日期一致 ' + sensitive), 'target-date'),
                                (RuntimeError('目标周报不存在或重复 ' + sensitive), 'target-missing'),
                                (RuntimeError('上一期继承内容读取失败 ' + sensitive), 'previous-content'),
                                (RuntimeError(sensitive), 'execution')]:
            diagnostic = bridge.safe_failure_diagnostic(error)
            self.assertEqual(diagnostic['category'], category)
            self.assertNotIn('PRIVATE_SENTINEL', str(diagnostic))
            self.assertNotIn('SECRET', str(diagnostic))
            self.assertNotIn('https://', str(diagnostic))
    def test_report_structure_matches_verified_template(self):
        data = bridge.report.NantongWeeklyData(
            title='验收周报', start_date='2026-10-01', end_date='2026-10-07', week_number=41,
            meeting_todos=['检查水泵（待办人：马进宇）'],
        )
        xml, _ = bridge.report.render_docx_xml(data)
        for heading in ['一、本周待办', '阿里周会待办', '上周内部周会待办', '二、本周周会内容',
                        '整体概况', '管理线：', '三、专业线', '四、运营线']:
            self.assertIn(heading, xml)
        self.assertEqual(xml.count('二、效率（变更、维护、演练）'), 6)
        self.assertNotIn('维护A类/类', xml)
        self.assertIn('待办人：马进宇', xml)

    def test_v3_numbered_styled_sections_remain_readable_next_week(self):
        source = '<h1><span text-color="purple">三、专业线</span></h1><h2>电气专业线</h2><p>检查母联开关</p><h1><span text-color="green">四、运营线</span></h1><p>成本支出：本月维保费用</p>'
        professional = bridge.report.extract_professional_section_xml(source)
        self.assertIn('检查母联开关', professional)
        self.assertNotIn('本月维保费用', professional)
        self.assertIn('本月维保费用', bridge.report.extract_operation_section_xml(source))
        self.assertTrue(bridge.report.extract_professional_section_xml('<h2>专业线：</h2><p>旧周报内容</p>'))

    def test_h_building_follows_110_with_native_heading_levels_and_editable_slots(self):
        from native_feishu import document_graph
        drill = dict(plans=2, company_ali=(1, 1), plan_total=8, plan_done=7,
                     surprise_total=2, surprise_done=1, scenes=['失电演练'], problems=['通告待完善'])
        data = bridge.report.NantongWeeklyData(
            title='验收', start_date='2026-11-26', end_date='2026-12-02', week_number=49,
            h_monthly={
                '2026-11': {'drills': drill, 'training': (10, None, '95%'), 'maintenance': (4, 3)},
                '2026-12': {'drills': drill, 'training': (9, None, '25%'), 'maintenance': (4, 0)},
            },
        )
        xml, _ = bridge.report.render_docx_xml(data)
        self.assertLess(xml.index('<h3>110站:</h3>'), xml.index('<h3>H楼:</h3>'))
        self.assertEqual(xml.count('<h3>H楼:</h3>'), 1)
        section, _ = xml.split('<h3>H楼:</h3>', 1)[1].split('<hr/>', 1)
        ids, blocks = document_graph('<h3>H楼:</h3>' + section)
        self.assertEqual(len(ids), len(blocks))
        headings = [(block['block_type'], ''.join(
            element['text_run']['content']
            for element in block[f"heading{block['block_type'] - 2}"]['elements']
        )) for block in blocks if block['block_type'] in (5, 6, 7, 8)]
        self.assertEqual(headings, [
            (5, 'H楼:'), (6, '一、演练'),
            (7, '上月（2026-11）'), (8, '突袭演练'), (8, '计划演练'),
            (7, '本月（2026-12）'), (8, '突袭演练'), (8, '计划演练'),
            (6, '二、培训'), (7, '上月（2026-11）'), (7, '本月（2026-12）'),
            (6, '三、维护'), (7, '上月（2026-11）'), (7, '本月（2026-12）'), (6, '四、其他'),
            (6, '五、本周交接的值班注意事项'), (6, '六、下周工作安排'),
        ])
        self.assertEqual(sum(block['block_type'] == 13 for block in blocks), 4)
        for text in ['演练场景：失电演练', '演练问题项：通告待完善', '覆盖 A–E 楼共8场',
                     '公司1个、阿里1个', '计划培训课程9个，培训完成率25%', '计划维护4项，已完成3项，完成率75%']:
            self.assertIn(text, section)

    def test_h_drill_rollup_counts_programs_and_site_occurrences_as_of_report_date(self):
        from datetime import date
        report = bridge.report
        def drill(key, plan, area, *, category='计划演练', actual='2026-12-02', month='Dec', state='完成'):
            return {'record_id': key, 'fields': {'计划ID': key, '计划编号': plan, '实施区域': area,
                '演练类别': category, '实际演练时间': actual, '演练月份': month, '演练年份': '2026',
                '演练状态': state, '执行状态': '已执行', '演练场景': '测试演练'}}
        rows = [
            drill('first', 'P1', ['A楼', 'B楼']), drill('first', 'P1', ['A楼', 'B楼']),
            drill('future', 'P1', 'C楼', actual='2026-12-10'),
            drill('surprise', 'S1', 'D楼、H楼', category='突袭演练-计划性'),
            drill('wrong-site', 'P2', 'H楼'), drill('stopped', 'P3', 'E楼', state='已取消'),
            drill('last-month', 'P4', 'A楼', month='Nov'),
        ]
        m = report.summarize_weekly_h_drills(rows, '2026-12', date(2026, 12, 9))
        self.assertEqual((m['plans'], m['plan_total'], m['plan_done']), (1, 3, 2))
        self.assertEqual((m['surprise_total'], m['surprise_done']), (1, 1))
        self.assertIsNone(m['company_ali'])
        self.assertEqual(report.weekly_report_months(date(2027, 1, 1)), ('2026-12', '2027-01'))
        self.assertEqual(report.weekly_business_date('2026-12-31T16:00:00Z'), date(2027, 1, 1))

    def test_h_epoch_completion_uses_business_day_even_with_utc_host_normalizer(self):
        from datetime import date, datetime, timezone
        report = bridge.report
        epoch_ms = int(datetime(2026, 12, 31, 16, tzinfo=timezone.utc).timestamp() * 1000)
        row = {'record_id': 'cutoff', 'fields': {'计划ID': 'one', '计划编号': 'program',
               '实施区域': 'A楼', '演练类别': '计划演练', '实际演练时间': epoch_ms,
               '演练月份': 'Dec', '演练年份': '2026', '演练状态': '完成'}}
        original = report.stringify_cell
        def host_utc(value):
            return '2026-12-31 16:00:00' if value == epoch_ms else original(value)
        with patch.object(report, 'stringify_cell', side_effect=host_utc):
            self.assertEqual(report.weekly_business_date({'value': [epoch_ms]}), date(2027, 1, 1))
            metrics = report.summarize_weekly_h_drills([row], '2026-12', date(2026, 12, 31))
        self.assertEqual((metrics['plan_total'], metrics['plan_done']), (1, 0))

    def test_unavailable_h_sources_are_not_rendered_as_zero_plans(self):
        data = bridge.report.NantongWeeklyData(
            title='验收', start_date='2026-11-26', end_date='2026-12-02', week_number=49,
            h_monthly={'2026-12': {'maintenance': (0, 0)}},
        )
        xml = bridge.report.render_h_building_section(data)
        maintenance = xml.split('<h4>三、维护</h4>', 1)[1].split('<h4>四、其他</h4>', 1)[0]
        self.assertIn('<h5>上月（2026-11）</h5><p>未取得可核对的源数据。</p>', maintenance)
        self.assertIn('<h5>本月（2026-12）</h5><p>计划维护0项，已完成0项，完成率不适用（无计划）', maintenance)

    def test_previous_report_h_building_is_not_inherited_as_110_tasks(self):
        from native_feishu import blocks_content, document_graph
        roots, blocks = document_graph(
            '<h3>110站:</h3><h4>四、下周重点工作</h4><ol><li>110站维护</li></ol>'
            '<h3>H楼：</h3><h4>六、下周工作安排</h4><ol><li>H楼测试任务</li></ol>'
            '<h1>三、专业线</h1><p>专业线事项</p>'
        )
        root = {'block_id': 'qa-report', 'block_type': 1, 'children': roots}
        markdown = blocks_content([root, *blocks], 'qa-report', markdown=True)
        _, tasks = bridge.report.extract_building_memory_from_markdown(markdown)
        self.assertEqual(tasks['110站'], ['110站维护'])

    def test_professional_sections_are_vertical_and_preserve_legacy_grid_items(self):
        from xml.etree import ElementTree as ET
        data = bridge.report.NantongWeeklyData(title='验收', start_date='2026-10-01', end_date='2026-10-07', week_number=41,
            professional_line_xml='<grid><column><h2>电气专业线</h2><ol><li>模拟：复核母联开关</li></ol></column>'
                '<column><h2>暖通专业线</h2><p>核对冷机水温</p></column></grid>'
                '<grid><column><h2>弱电专业线</h2><p>检查动环采集</p></column>'
                '<column><h2>EHS &amp; 消防专业线</h2><p>复核消防整改</p></column></grid>',
            operation_line='成本支出：本月维保费用\n跟进采购审批')
        xml = bridge.report.render_professional_section(data)
        blocks = list(ET.fromstring('<root>' + xml + '</root>'))
        self.assertEqual([block.tag for block in blocks], ['h1', 'h2', 'ol', 'h2', 'ol', 'h2', 'ol', 'h2', 'ol'])
        for heading, items, name, content in zip(blocks[1::2], blocks[2::2],
                ['电气专业线', '暖通专业线', '弱电专业线', 'EHS & 消防专业线'],
                ['模拟：复核母联开关', '核对冷机水温', '检查动环采集', '复核消防整改']):
            self.assertEqual(heading.text, name)
            self.assertEqual(''.join(items.itertext()), content)
        self.assertIn('<b>模拟：</b>', xml)
        operations = bridge.report.render_operation_section(data)
        self.assertIn('<h2>成本支出</h2>', operations)
        self.assertIn('本月维保费用', operations)
        self.assertIn('跟进采购审批', operations)

    def test_v3_drills_distinguish_monthly_plan_weekly_progress_and_conflicts(self):
        drills = [
            {'source_drill': True, 'building': 'A楼', 'scenario': '失电演练', 'in_month': True, 'in_week': True, 'completed': True, 'pending_approval': True},
            {'source_drill': True, 'building': 'A楼', 'scenario': '空调故障', 'in_month': True, 'in_week': True, 'started': True, 'status': '进行中'},
            {'source_drill': True, 'building': 'A楼', 'scenario': '月末计划', 'in_month': True, 'in_week': False},
            {'source_drill': True, 'building': 'A楼', 'scenario': '待核对', 'in_month': False, 'in_week': True, 'status_conflict': True, 'status': '待评估'},
        ]
        xml = bridge.report.render_drill_template(drills, source_drills=True)
        for value in ['本月已完成1/3项', '完成率33.3%', '进行中1项', '已完成1项', '其中待审批1项', '状态待核对1项', '场景简述']:
            self.assertIn(value, xml)
        self.assertNotIn('月末计划—', xml)

    def test_v3_unmapped_drills_are_not_guessed_into_buildings(self):
        data = bridge.report.NantongWeeklyData(title='验收', start_date='2026-10-01', end_date='2026-10-07', week_number=41,
            drills=[{'source_drill': True, 'building': '区域未明确', 'scenario': '应急演练', 'in_month': True, 'in_week': True}],
            sources={'drill_source_enabled': True})
        xml, _ = bridge.report.render_docx_xml(data)
        self.assertIn('演练楼栋待核对：1项', xml)
        self.assertIn('演练整体完成情况', xml)
        self.assertEqual(xml.count('应急演练'), 1)

    def test_partial_write_is_not_success(self):
        with self.assertRaises(RuntimeError):
            bridge.require_complete_write({'data': {'result': {'status': 'partial_success'}}})

    def test_changed_markup_with_same_text_is_confirmed(self):
        with patch.object(bridge.report, 'run_lark_cli', return_value={'data': {'document': {'content': '<h1 id="a">周报</h1><p><b>责任人</b>：马进宇</p>'}}}):
            bridge.verify_document('doc', '<h1>周报</h1><p>责任人：马进宇</p>', 'bot')

    def test_missing_content_fails_confirmation(self):
        with patch.object(bridge.report, 'run_lark_cli', return_value={'data': {'document': {'content': '<p>空文档</p>'}}}):
            with self.assertRaises(RuntimeError):
                bridge.verify_document('doc', '<p>周报内容</p>', 'bot')

    def test_title_metadata_is_not_compared_as_body(self):
        with patch.object(bridge.report, 'run_lark_cli', return_value={'data': {'document': {'content': '<h1>本周待办</h1><p>检查设备</p>'}}}):
            bridge.verify_document('doc', '<title>周报</title><h1>本周待办</h1><p>检查设备</p>', 'bot')


if __name__ == '__main__':
    unittest.main()
