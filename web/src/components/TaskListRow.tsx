import type { ReactNode } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';
import { divButton } from './a11y';
import { InactiveStatusActions, StatusQuickButton, StatusSwitcher } from './StatusSwitcher';
import { isDoneStatus } from '@shared/status';

/** 我的任务 / 个人空间共用的任务行：统一状态切换、完成态、副文案与截止日 */
export function TaskListRow({ status, statuses, title, subtitle, dueDate, overdue = false,
  tag, actions, onOpen, onChangeStatus, onInactiveStatus, statusDisabled = false, className = '' }: {
  status: TaskStatus;
  statuses?: StatusConfig[];
  title: string;
  subtitle?: string;
  dueDate: string | null;
  overdue?: boolean;
  tag?: string;
  actions?: ReactNode;
  onOpen?: () => void;
  onChangeStatus: (next: TaskStatus) => void;
  onInactiveStatus?: (next: TaskStatus, reason?: string) => void;
  statusDisabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`task-list-row${isDoneStatus(status, statuses) ? ' done' : ''}${className ? ` ${className}` : ''}`}>
      <StatusSwitcher status={status} statuses={statuses} title={title} disabled={statusDisabled} onChange={onChangeStatus} />
      <StatusQuickButton status={status} statuses={statuses} title={title} disabled={statusDisabled} onChange={onChangeStatus} />
      {onInactiveStatus && <InactiveStatusActions status={status} statuses={statuses} title={title}
        disabled={statusDisabled} onChange={onInactiveStatus} />}
      <div className={`task-list-main${onOpen ? ' clickable-row' : ''}`}
        {...(onOpen ? divButton(onOpen, `打开任务 ${title}`) : { onClick: onOpen })}>
        <strong>{title}</strong>
        {subtitle && <small>{subtitle}</small>}
      </div>
      {tag && <span className="tag-chip mini">{tag}</span>}
      <time className={overdue ? 'overdue' : ''}>{dueDate || '无截止日期'}</time>
      {actions}
    </div>
  );
}
