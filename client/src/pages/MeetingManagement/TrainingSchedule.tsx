import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Clock, MapPin, UserRound } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { MeetingSummary } from '../../../../shared/meeting-management.interface';
import { meetingPage } from './model';
import { TrainingPager } from './TrainingSharingPanels';
import { isTrainingBuilding, upcomingTraining } from './training-model';

type Session = ReturnType<typeof upcomingTraining>[number];

function ScheduleCard({ session, featured = false, onOpen }: {
  session: Session;
  featured?: boolean;
  onOpen: (id: string) => void;
}) {
  const { meeting, date, time, weekday, daysUntil } = session;
  const [year, month, day] = date.split('-');
  const specialties = meeting.specialties || [];
  const buildings = specialties.filter(isTrainingBuilding).join('、');
  const people = [meeting.presenters?.map(person => person.name).join('、'),
    specialties.filter(label => !isTrainingBuilding(label)).join('、')].filter(Boolean).join(' · ');
  return (
    <article className={`training-schedule-card${featured ? ' training-schedule-featured' : ''}`}>
      <time className="training-schedule-date" dateTime={meeting.startAt || date}>
        {featured ? <><strong>{day}</strong><span>{year}-{month}</span></> : <strong>{year}年{Number(month)}月{Number(day)}日</strong>}
        <span>{weekday}</span>
      </time>
      <div className="training-schedule-content">
        {featured && meeting.subtype && <Badge variant="secondary">{meeting.subtype}</Badge>}
        <h3>{meeting.title}</h3>
        <div className="training-schedule-meta">
          {people && <span><UserRound aria-hidden="true" />{people}</span>}
          <span><Clock aria-hidden="true" />{time || '时间待定'}</span>
          {buildings && <span><MapPin aria-hidden="true" />{buildings}</span>}
        </div>
      </div>
      <div className="training-schedule-action">
        {featured && <span className="training-schedule-countdown">
          {daysUntil === 0 ? '今天开讲' : daysUntil === 1 ? '明天开讲' : `距开讲还有 ${daysUntil} 天`}
        </span>}
        <Button type="button" variant={featured ? 'default' : 'ghost'} size="sm"
          aria-label={`查看详情：${meeting.title}`} onClick={() => onOpen(meeting.id)}>
          查看详情 <ArrowRight aria-hidden="true" />
        </Button>
      </div>
    </article>
  );
}

export function TrainingSchedule({ rows, busy, unavailable, activeFilters, page, onPageChange, onOpenRecord }: {
  rows: MeetingSummary[];
  busy: boolean;
  unavailable: boolean;
  activeFilters: boolean;
  page: number;
  onPageChange: (page: number) => void;
  onOpenRecord: (id: string) => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const updateTime = () => setNow(Date.now());
    const interval = window.setInterval(updateTime, 30_000);
    window.addEventListener('focus', updateTime);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', updateTime);
    };
  }, []);

  const sessions = useMemo(() => upcomingTraining(rows, now), [rows, now]);
  const featured = sessions[0];
  const rest = meetingPage(sessions.slice(1), page, 3);
  const message = busy ? '正在读取分享会排期…' : unavailable ? '暂时无法读取分享会排期' :
    activeFilters ? '没有符合当前筛选条件的待开讲分享会' : '暂无待开讲的分享会';

  return (
    <Card className="meeting-analysis-panel training-schedule-panel" role="region" aria-labelledby="training-schedule-title">
      <div className="meeting-panel-heading">
        <div className="training-schedule-heading">
          <h2 id="training-schedule-title"><Clock aria-hidden="true" />分享会排期预告</h2>
          {!busy && !unavailable && sessions.length > 0 && (
            <Badge className="training-schedule-count" variant="outline">{sessions.length} 场待开讲</Badge>
          )}
        </div>
      </div>
      {busy || unavailable || !featured ? (
        <p className="meeting-empty training-schedule-empty" role={busy ? 'status' : undefined}>{message}</p>
      ) : (
        <div className="training-schedule-body">
          <ScheduleCard session={featured} featured onOpen={onOpenRecord} />
          {rest.records.length > 0 && <div className="training-schedule-grid">
            {rest.records.map(session => <ScheduleCard key={session.meeting.id} session={session} onOpen={onOpenRecord} />)}
          </div>}
          {rest.pages > 1 && <TrainingPager current={rest.page} total={rest.pages} change={onPageChange} />}
        </div>
      )}
    </Card>
  );
}
