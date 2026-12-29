import type { BitableSyncService } from '../bitable-sync/bitable-sync.service';
import type { TodayOperationsKpiService } from '../bitable-sync/today-operations-kpi.service';
import type { DutyScheduleService } from './duty-schedule.service';
import type { DailyOperationsPatrolGateway } from './daily-operations-patrol.gateway';
import { DailyOperationsPatrolService } from './daily-operations-patrol.service';
import type { DailyOperationsPatrolStore } from './daily-operations-patrol.store';
import { buildAttendanceMorningBrief } from './attendance-morning-brief.card';
import { buildDailyOperationsPatrolCard } from './daily-operations-patrol.card';

describe('DailyOperationsPatrolService', () => {
  const previousEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...previousEnv };
    jest.restoreAllMocks();
  });

  it.each([true, false])('updates the morning card only with confirmed PUE correction (confirmed=%s)', async (confirmed) => {
    const fixture = createFixture();
    const history = [
      { date: '2026-11-19', rows: [{ building: 'A楼', value: 0.056 }] },
      { date: '2026-11-18', rows: [{ building: 'A楼', value: 1.125 }] },
      { date: '2026-11-17', rows: [{ building: 'A楼', value: 1.129 }] },
    ];
    const power = history.map((day, index) => ({ date: day.date, rows: [
      { building: 'A楼', value: index === 0 ? 1000 : 100 },
      { building: 'B楼', value: index === 0 ? 1000 : 100 },
    ] }));
    fixture.kpi.getKpisForAnomalyScan.mockResolvedValueOnce({
      details: { buildingMetrics: { averagePue: { history }, electricityKwh: { history: power }, waterTons: {} } },
    });
    if (!confirmed) fixture.kpi.correctPatrolFacility.mockRejectedValueOnce(new Error('unconfirmed'));
    fixture.overview.getPatrolInspectionTitles.mockResolvedValue(new Map([
      ['building_a', ['A楼直流输出电压过低报警检修', 'A楼第二项检修']], ['building_b', ['B楼其它检修']],
    ]));
    const report = await createService(fixture).collectReport('2026-11-20');
    const brief = buildAttendanceMorningBrief({ reportDate: '2026-11-20', fetchedAt: '2026-11-20 09:30',
      sections: [], patrol: report, scheduleUrl: 'https://example.test/schedule', dashboardUrl: 'https://example.test/dashboard',
    });
    for (const card of [brief, buildDailyOperationsPatrolCard(report)]) {
      const markdown: string[] = [];
      const panels: unknown[] = [];
      JSON.stringify(card, (_key, element) => {
        if (element?.tag === 'markdown') markdown.push(element.content);
        if (element?.tag === 'collapsible_panel') panels.push(element);
        return element;
      });
      const content = markdown.join('\n');
      expect(content).not.toContain('B楼其它检修');
      expect(content).toContain('B楼 用电 上升 900%');
      expect(panels).toContainEqual(expect.objectContaining({ element_id: 'pue_A', expanded: false }));
      if (confirmed) {
        expect(content).toContain('已修正 1 项');
        expect(content).toContain('0.056 → </font><font color="green">**1.125**');
        expect(content).toContain('2026-11-19 · A楼 PUE 已修正为 1.125');
        expect(content).toContain('沿用 2026-11-18');
        expect(content).not.toMatch(/1\.127|A楼 PUE 下降|A楼直流输出电压过低报警检修|A楼第二项检修|A楼 用电 上升 900%/u);
      } else {
        expect(content).toMatch(/\n *原始读数 0\.056，正常范围 1～1\.5\n *整栋能耗数据修正未确认/u);
        expect(content).toMatch(/\n *当日以下检修可能导致数据异常：\n *A楼直流输出电压过低报警检修\n *A楼第二项检修/u);
        expect(content).toContain('已修正 0 项');
        expect(content).toContain('<text_tag color="red">待核对</text_tag>');
        expect(content).not.toContain('PUE 已修正为');
        expect(content).toContain('A楼 用电 上升 900%');
      }
    }
    expect(fixture.kpi.correctPatrolFacility).toHaveBeenCalledWith('2026-11-19', 'A楼', 0.056);
    expect(fixture.overview.getPatrolInspectionTitles).toHaveBeenCalledWith('2026-11-19');
  });

  it('corrects D only, keeps the E warning and does not hide missing readings in other buildings', async () => {
    const fixture = createFixture();
    const averagePue = {
      includedBuildings: ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'],
      history: [
        { date: '2026-12-12', rows: [{ building: 'D楼', value: 1.6 }, { building: 'E楼', value: 1.05 }] },
        { date: '2026-12-11', rows: [{ building: 'D楼', value: 1.3 }, { building: 'E楼', value: 1.05 }] },
        { date: '2026-12-10', rows: [{ building: 'E楼', value: 1.2 }] },
      ],
    };
    const history = averagePue.history.map(({ date }) => ({ date, rows: [{ building: 'D楼', value: 100 }] }));
    fixture.kpi.getKpisForAnomalyScan.mockResolvedValueOnce({
      details: { buildingMetrics: { averagePue, electricityKwh: { history }, waterTons: { history } } },
    });
    fixture.kpi.correctPatrolFacility.mockResolvedValueOnce(1.3);
    const report = await createService(fixture).collectReport('2026-12-13');
    expect(fixture.kpi.correctPatrolFacility).toHaveBeenCalledTimes(1);
    expect(fixture.kpi.correctPatrolFacility).toHaveBeenCalledWith('2026-12-12', 'D楼', 1.6);
    const brief = buildAttendanceMorningBrief({
      reportDate: '2026-12-13', fetchedAt: '2026-12-13 09:35', sections: [], patrol: report,
      scheduleUrl: 'https://example.test/schedule', dashboardUrl: 'https://example.test/dashboard',
    });
    for (const card of [brief, buildDailyOperationsPatrolCard(report)]) {
      const text = JSON.stringify(card);
      expect(text).toContain('D楼 PUE 已修正为 1.3');
      expect(text).toContain('E楼 PUE 低于 1.1');
      expect(text).toContain('未自动修正');
      expect(text).toContain('A楼 PUE日数据缺失');
      expect(text).not.toContain('E楼 PUE 已修正');
      expect(text.match(/"element_id":"pue_[A-E]","expanded":false/g)).toHaveLength(5);
      expect(text).toContain('已修正 1 项');
      expect(text).toContain(`待处理 ${report.totalIssues - 1} 项`);
    }
  });

  it('collects all four checks and sends exactly one normal card', async () => {
    const fixture = createFixture();
    const service = createService(fixture);

    const result = await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    expect(result).toMatchObject({ sent: true, skipped: false });
    expect(fixture.gateway.sendCard).toHaveBeenCalledTimes(1);
    const card = fixture.gateway.sendCard.mock.calls[0][0];
    expect(JSON.stringify(card)).toContain('南通每日运维巡视同步 · 正常');
    expect(JSON.stringify(card)).toContain('A–D 楼 1～1.5，E 楼 1.1～1.7');
    expect(JSON.stringify(card)).not.toContain('PUE 较前');
    expect(fixture.kpi.getKpisForAnomalyScan).toHaveBeenCalledWith('2026-09-07');
    expect(fixture.schedule.getSchedulesForRiskScan).toHaveBeenCalledWith(
      '2026-09-06',
      '2026-09-14',
    );
    expect(fixture.schedule.getYearlyChangeInfo).toHaveBeenCalledWith(
      2026,
      true,
    );
    expect(fixture.schedule.getYearlySealingInfo).toHaveBeenCalledWith(
      2026,
      true,
    );
    expect(fixture.bitable.getWeatherWarningFetchResult).toHaveBeenCalledWith(
      true,
    );
    expect(fixture.store.markSent).toHaveBeenCalledWith(
      '2026-09-07',
      'om_patrol',
    );
    expect(fixture.followUpCards.prepare).toHaveBeenCalledWith(['recPatrol'], '2026-09-07');
    expect(fixture.followUpCards.bindMessage).toHaveBeenCalledWith('b'.repeat(32), 'om_patrol', card);
    expect(fixture.followUpCards.prepare.mock.invocationCallOrder[0]).toBeLessThan(fixture.gateway.sendCard.mock.invocationCallOrder[0]);
    expect(fixture.gateway.sendCard.mock.invocationCallOrder[0]).toBeLessThan(fixture.followUpCards.bindMessage.mock.invocationCallOrder[0]);
    expect(fixture.followUpCards.bindMessage.mock.invocationCallOrder[0]).toBeLessThan(fixture.store.markSent.mock.invocationCallOrder[0]);
    expect(JSON.stringify(card)).toContain('today_operations_followup');
    expect(JSON.stringify(card)).not.toContain('attendance-anomaly-follow-up');
  });

  it('keeps unavailable local schedule data pending verification rather than reporting no risk', async () => {
    const fixture = createFixture();
    fixture.schedule.getSchedulesForRiskScan.mockRejectedValue(new Error('本地排班缓存尚未准备完成，请稍后重试'));
    const report = await createService(fixture).collectReport('2026-10-31');
    const check = report.checks.find(row => row.key === 'schedule');
    expect(JSON.stringify(check)).toContain('本地排班缓存尚未准备完成');
    expect(fixture.schedule.getSchedulesForRiskScan).toHaveBeenCalledWith('2026-10-30', '2026-11-07');
    expect(fixture.gateway.sendCard).not.toHaveBeenCalled();
  });

  it.each([undefined, '   '])('keeps the configured host and port when PUBLIC_BASE_URL is %p', async (publicUrl) => {
    process.env.NANTONG_DAILY_PATROL_PUBLIC_BASE_URL =
      '  https://www.sm.sjhl.online:3001/  ';
    if (publicUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = publicUrl;
    const fixture = createFixture();
    const service = createService(fixture);

    await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    const card = JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0]);
    expect(card).toContain(
      'https://www.sm.sjhl.online:3001/today-operations-panorama',
    );
    expect(card).toContain('https://www.sm.sjhl.online:3001/monthly-schedule');
    expect(card).not.toContain('https://sm.sjhl.online:3001');
  });

  it('prefers PUBLIC_BASE_URL over the patrol fallback for card navigation links', async () => {
    process.env.PUBLIC_BASE_URL = '  https://www.sm.sjhl.online:3001/portal/  ';
    process.env.NANTONG_DAILY_PATROL_PUBLIC_BASE_URL =
      'https://patrol.example.test/';
    const fixture = createFixture();
    const service = createService(fixture);

    await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    const card = JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0]);
    expect(card).toContain(
      'https://www.sm.sjhl.online:3001/portal/today-operations-panorama',
    );
    expect(card).toContain(
      'https://www.sm.sjhl.online:3001/portal/monthly-schedule',
    );
    expect(card).not.toContain('https://patrol.example.test');
  });

  it('omits card navigation links when no public base URL is configured', async () => {
    delete process.env.PUBLIC_BASE_URL;
    delete process.env.NANTONG_DAILY_PATROL_PUBLIC_BASE_URL;
    const fixture = createFixture();
    const service = createService(fixture);

    await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    const card = JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0]);
    expect(card).not.toContain('/today-operations-panorama');
    expect(card).not.toContain('/monthly-schedule');
  });

  it('includes CLIENT_BASE_PATH after the public path for both patrol navigation links', async () => {
    process.env.PUBLIC_BASE_URL = 'https://www.sm.sjhl.online:3001/gateway/';
    process.env.CLIENT_BASE_PATH = '/app/';
    process.env.NANTONG_DAILY_PATROL_PUBLIC_BASE_URL = 'https://old.example.test/app';
    const fixture = createFixture();

    await createService(fixture).runForBusinessDate(
      '2026-09-07', new Date('2026-09-07T01:30:00.000Z'),
    );

    const card = JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0]);
    expect(card).toContain('https://www.sm.sjhl.online:3001/gateway/app/today-operations-panorama');
    expect(card).toContain('https://www.sm.sjhl.online:3001/gateway/app/monthly-schedule');
  });

  it('does not evaluate data dated on the patrol day', async () => {
    const fixture = createFixture();
    const priorPeriods = [
      { date: '2026-09-06', rows: [{ building: 'A楼', value: 10 }] },
      { date: '2026-09-05', rows: [{ building: 'A楼', value: 10 }] },
      { date: '2026-09-04', rows: [{ building: 'A楼', value: 10 }] },
    ];
    const history = [
      { date: '2026-09-07', rows: [{ building: 'A楼', value: 100 }] },
      ...priorPeriods,
    ];
    fixture.kpi.getKpisForAnomalyScan.mockResolvedValueOnce({
      details: {
        buildingMetrics: {
          averagePue: { history: history.map(({ date }) => ({
            date, rows: [{ building: 'A楼', value: date === '2026-09-07' ? 10 : 1.25 }],
          })) },
          electricityKwh: { history },
          waterTons: { history },
        },
      },
    });
    const service = createService(fixture);

    const report = await service.collectReport(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    expect(report.checks[0].status).toBe('normal');
  });

  it('shows the affected date and metric in the patrol card when source data is incomplete', async () => {
    const fixture = createFixture();
    const history = [
      { date: '2026-09-06', rows: [{ building: 'A楼', value: 10 }] },
      { date: '2026-09-05', rows: [{ building: 'A楼', value: 10 }] },
      { date: '2026-09-04', rows: [{ building: 'A楼', value: 10 }] },
    ];
    fixture.kpi.getKpisForAnomalyScan.mockResolvedValueOnce({
      details: {
        buildingMetrics: {
          averagePue: { history: history.map(({ date }) => ({
            date, rows: [{ building: 'A楼', value: date === '2026-09-07' ? 10 : 1.25 }],
          })) },
          electricityKwh: { history },
          waterTons: { history: history.slice(0, 1) },
        },
      },
    });
    const service = createService(fixture);

    await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    const card = JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0]);
    expect(card).toContain('2026-09-05 水耗未取得完整有效日数据');
    expect(card).toContain('2026-09-04 水耗未取得完整有效日数据');
  });

  it('sends a single alert card when one source is unavailable', async () => {
    const fixture = createFixture();
    fixture.kpi.getKpisForAnomalyScan.mockRejectedValueOnce(
      new Error('KPI source unavailable'),
    );
    const service = createService(fixture);

    await service.runForBusinessDate(
      '2026-09-07',
      new Date('2026-09-07T01:30:00.000Z'),
    );

    expect(fixture.gateway.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0])).toContain(
      'KPI source unavailable',
    );
    expect(fixture.followUp.syncMorningFollowUps).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fixture.gateway.sendCard.mock.calls[0][0])).toContain(
      '异常跟进',
    );
    expect(
      fixture.followUp.syncMorningFollowUps.mock.invocationCallOrder[0],
    ).toBeLessThan(fixture.gateway.sendCard.mock.invocationCallOrder[0]);
  });

  it('skips a business date already marked as sent', async () => {
    const fixture = createFixture();
    fixture.store.isSent.mockResolvedValueOnce(true);
    const service = createService(fixture);

    const result = await service.runForBusinessDate('2026-09-07');

    expect(result).toEqual({ sent: false, skipped: true });
    expect(fixture.gateway.sendCard).not.toHaveBeenCalled();
    expect(fixture.kpi.getKpisForAnomalyScan).not.toHaveBeenCalled();
  });

  it('records a failed delivery after preparing the durable entry', async () => {
    const fixture = createFixture();
    fixture.gateway.sendCard.mockRejectedValueOnce(new Error('Feishu down'));
    const service = createService(fixture);

    await expect(service.runForBusinessDate('2026-09-07')).rejects.toThrow(
      'Feishu down',
    );

    expect(fixture.store.prepare).toHaveBeenCalledTimes(1);
    expect(fixture.store.markFailed).toHaveBeenCalledWith(
      '2026-09-07',
      expect.objectContaining({ message: 'Feishu down' }),
    );
    expect(fixture.store.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.gateway.sendCard.mock.invocationCallOrder[0],
    );
    expect(fixture.store.markSent).not.toHaveBeenCalled();
  });

  it('shares one active run for concurrent calls on the same business date', async () => {
    const fixture = createFixture();
    let release!: (messageId: string) => void;
    fixture.gateway.sendCard.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    );
    const service = createService(fixture);

    const first = service.runForBusinessDate('2026-09-07');
    const second = service.runForBusinessDate('2026-09-07');

    expect(second).toBe(first);
    await new Promise<void>(resolve => setImmediate(resolve));
    release('om_patrol');
    await Promise.all([first, second]);
    expect(fixture.gateway.sendCard).toHaveBeenCalledTimes(1);
  });

  it('forwards the unified morning brief to the configured group gateway', async () => {
    const fixture = createFixture();
    const service = createService(fixture);
    const card = { schema: '2.0', header: { title: '统一早报' } };

    const messageId = await (
      service as unknown as {
        sendMorningBriefCard: (
          payload: Record<string, unknown>,
          businessDate: string,
        ) => Promise<string>;
      }
    ).sendMorningBriefCard(card, '2026-09-08');

    expect(messageId).toBe('om_patrol');
    expect(fixture.gateway.sendCard).toHaveBeenCalledWith(card, '2026-09-08');
    expect(fixture.store.prepare).toHaveBeenCalledTimes(1);
    expect(fixture.store.markSent).toHaveBeenCalledWith(
      '2026-09-08',
      'om_patrol',
    );
  });

  it('updates the existing morning brief instead of posting a duplicate after recovery', async () => {
    const fixture = createFixture();
    fixture.store.getDelivery.mockResolvedValueOnce({
      businessDate: '2026-09-08',
      status: 'sent',
      digest: 'degraded-digest',
      messageId: 'om_existing_patrol',
      attempts: 1,
      lastError: '',
      createdAt: '2026-09-08T01:30:00.000Z',
      updatedAt: '2026-09-08T01:30:00.000Z',
      sentAt: '2026-09-08T01:30:00.000Z',
    });
    const service = createService(fixture);
    const recoveredCard = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '已恢复' } },
    };

    const messageId = await service.sendMorningBriefCard(
      recoveredCard,
      '2026-09-08',
      undefined,
      'b'.repeat(32),
    );

    expect(messageId).toBe('om_existing_patrol');
    expect(fixture.gateway.updateCard).toHaveBeenCalledWith(
      'om_existing_patrol',
      recoveredCard,
    );
    expect(fixture.gateway.sendCard).not.toHaveBeenCalled();
    expect(fixture.store.prepare).not.toHaveBeenCalled();
    expect(fixture.followUpCards.bindMessage).toHaveBeenCalledWith('b'.repeat(32), 'om_existing_patrol', recoveredCard);
  });

  it('posts the versioned complete brief beside a legacy degraded card and then reuses it', async () => {
    const fixture = createFixture();
    const deliveries = new Map<string, Record<string, unknown>>([
      [
        '2026-09-11',
        {
          businessDate: '2026-09-11',
          status: 'sent',
          digest: 'legacy-degraded-digest',
          messageId: 'om_legacy_degraded',
        },
      ],
    ]);
    fixture.store.getDelivery.mockImplementation(
      async (businessDate: string, deliveryIdentity?: string) =>
        deliveries.get(
          deliveryIdentity
            ? `${businessDate}:${deliveryIdentity}`
            : businessDate,
        ) || null,
    );
    fixture.store.markSent.mockImplementation(
      async (
        businessDate: string,
        messageId: string,
        deliveryIdentity?: string,
      ) => {
        deliveries.set(`${businessDate}:${deliveryIdentity}`, {
          businessDate,
          status: 'sent',
          messageId,
        });
      },
    );
    const service = createService(fixture);
    const card = { schema: '2.0', header: { title: '完整统一巡视' } };

    await service.sendMorningBriefCard(card, '2026-09-11', 'unified-full-v4');
    await service.sendMorningBriefCard(card, '2026-09-11', 'unified-full-v4');

    expect(fixture.gateway.sendCard).toHaveBeenCalledTimes(1);
    expect(fixture.gateway.sendCard).toHaveBeenCalledWith(
      card,
      '2026-09-11',
      'unified-full-v4',
    );
    expect(fixture.gateway.updateCard).toHaveBeenCalledTimes(1);
    expect(fixture.gateway.updateCard).toHaveBeenCalledWith('om_patrol', card);
    expect(fixture.store.prepare).toHaveBeenCalledWith(
      '2026-09-11',
      expect.any(String),
      'unified-full-v4',
    );
    expect(fixture.store.markSent).toHaveBeenCalledWith(
      '2026-09-11',
      'om_patrol',
      'unified-full-v4',
    );
  });

  it('does not mark the morning card sent until its record scope is durably bound, and retries the same delivery identity', async () => {
    const fixture = createFixture(), service = createService(fixture);
    const card = { schema: '2.0', header: { title: '合成巡视卡片' } };
    fixture.followUpCards.bindMessage.mockRejectedValueOnce(new Error('synthetic binding failed'));
    await expect(service.sendMorningBriefCard(card, '2026-09-11', 'unified-full-v4', 'b'.repeat(32))).rejects.toThrow('binding failed');
    expect(fixture.store.markSent).not.toHaveBeenCalled();
    expect(fixture.store.markFailed).toHaveBeenCalledWith('2026-09-11', expect.objectContaining({ message: 'synthetic binding failed' }), 'unified-full-v4');
    await expect(service.sendMorningBriefCard(card, '2026-09-11', 'unified-full-v4', 'b'.repeat(32))).resolves.toBe('om_patrol');
    expect(fixture.gateway.sendCard.mock.calls).toEqual([[card, '2026-09-11', 'unified-full-v4'], [card, '2026-09-11', 'unified-full-v4']]);
    expect(fixture.followUpCards.bindMessage).toHaveBeenNthCalledWith(2, 'b'.repeat(32), 'om_patrol', card);
    expect(fixture.store.markSent).toHaveBeenCalledTimes(1);
    expect(fixture.followUpCards.bindMessage.mock.invocationCallOrder[1]).toBeLessThan(fixture.store.markSent.mock.invocationCallOrder[0]);
  });

  it('does not send the standalone patrol card when the native record scope cannot be prepared', async () => {
    const fixture = createFixture();
    fixture.followUpCards.prepare.mockRejectedValueOnce(new Error('synthetic scope unavailable'));
    await expect(createService(fixture).runForBusinessDate('2026-09-07')).rejects.toThrow('scope unavailable');
    expect(fixture.gateway.sendCard).not.toHaveBeenCalled();
    expect(fixture.store.prepare).not.toHaveBeenCalled();
    expect(fixture.store.markSent).not.toHaveBeenCalled();
  });

  it('keeps an empty normal-day scope as an in-card list instead of creating a web ticket', async () => {
    const fixture = createFixture();
    fixture.followUp.syncMorningFollowUps.mockResolvedValueOnce({ recordIds: [] });
    await expect(createService(fixture).prepareMorningFollowUps({ patrol: null, sections: [], detectedAt: '2026-09-07T01:30:00Z' }))
      .resolves.toEqual({ recordIds: [], followUpCardId: 'b'.repeat(32) });
    expect(fixture.followUpCards.prepare).toHaveBeenCalledWith([], '2026-09-07');
    expect(fixture.gateway.sendCard).not.toHaveBeenCalled();
  });
});

function createService(fixture: ReturnType<typeof createFixture>) {
  return new DailyOperationsPatrolService(
    fixture.kpi as unknown as TodayOperationsKpiService,
    fixture.schedule as unknown as DutyScheduleService,
    fixture.bitable as unknown as BitableSyncService,
    fixture.store as unknown as DailyOperationsPatrolStore,
    fixture.gateway as unknown as DailyOperationsPatrolGateway,
    fixture.followUp as never,
    fixture.followUpCards as never,
    fixture.overview as never,
  );
}

function createFixture() {
  const periods = [
    { date: '2026-09-06', rows: [{ building: 'A楼', value: 10 }] },
    { date: '2026-09-05', rows: [{ building: 'A楼', value: 10 }] },
    { date: '2026-09-04', rows: [{ building: 'A楼', value: 10 }] },
  ];
  return {
    kpi: {
      correctPatrolFacility: jest.fn().mockResolvedValue(1.125),
      getKpisForAnomalyScan: jest.fn().mockResolvedValue({
        details: {
          buildingMetrics: {
            averagePue: { history: [{ date: '2026-09-06', rows: [{ building: 'A楼', value: 1.25 }] }] },
            electricityKwh: { history: periods },
            waterTons: { history: periods },
          },
        },
      }),
    },
    overview: { getPatrolInspectionTitles: jest.fn().mockResolvedValue(new Map()) },
    schedule: {
      getSchedulesForRiskScan: jest.fn().mockResolvedValue([]),
      getYearlyChangeInfo: jest
        .fn()
        .mockResolvedValue({ changes: [], total: 0, keyTotal: 0 }),
      getYearlySealingInfo: jest
        .fn()
        .mockResolvedValue({ sealings: [], total: 0 }),
    },
    bitable: {
      getWeatherWarningFetchResult: jest.fn().mockResolvedValue({
        state: 'fresh',
        data: { code: '200', warning: [] },
        fetchedAt: '2026-09-07T01:30:00.000Z',
        warningCount: 0,
        isStale: false,
      }),
    },
    store: {
      isSent: jest.fn().mockResolvedValue(false),
      getDelivery: jest.fn().mockResolvedValue(null),
      prepare: jest.fn().mockResolvedValue(undefined),
      markSent: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
    },
    gateway: {
      sendCard: jest.fn().mockResolvedValue('om_patrol'),
      updateCard: jest.fn().mockResolvedValue(undefined),
    },
    followUp: {
      syncMorningFollowUps: jest.fn().mockResolvedValue({
        recordIds: ['recPatrol'],
      }),
    },
    followUpCards: {
      prepare: jest.fn().mockResolvedValue('b'.repeat(32)),
      bindMessage: jest.fn().mockResolvedValue(undefined),
    },
  };
}
