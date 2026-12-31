import { addCalendarDays } from '@shared/datePhrase';
import { api } from '../api';

export const SNOOZE_DAYS = [1, 2, 3] as const;

/** 逾期任务「N 天后处理」：把截止日期改到业务今天 + N 天，项目任务与个人空间共用 */
export async function postponeOverdueTask(
  target: { id: string; source?: 'project' | 'personal' }, days: number, today: string,
): Promise<string> {
  const dueDate = addCalendarDays(today, days);
  const path = target.source === 'personal' ? `/personal/tasks/${target.id}` : `/tasks/${target.id}`;
  await api.patch(path, { dueDate });
  return dueDate;
}

export function OverdueSnoozeActions({ today, busy = false, onPostpone }: {
  today: string;
  busy?: boolean;
  onPostpone: (days: number, dueDate: string) => void;
}) {
  return (
    <div className="overdue-snooze" onClick={(e) => e.stopPropagation()}>
      {SNOOZE_DAYS.map((days) => {
        const date = addCalendarDays(today, days);
        return (
          <button key={days} type="button" className="snooze-btn" disabled={busy}
            title={`将截止日期改为 ${date}（${days} 天后处理）`}
            aria-label={`${days} 天后处理，改期至 ${date}`}
            onClick={(e) => { e.stopPropagation(); onPostpone(days, date); }}>
            {days}天后处理
          </button>
        );
      })}
    </div>
  );
}
