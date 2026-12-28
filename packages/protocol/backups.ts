export type BackupSchedule = {
  enabled: boolean;
  mode: 'replace' | 'keep';
  frequency: 'days' | 'weekly';
  days: number;
  start: string;
  weekday: number;
  time: string;
  timezone: string;
};

export type BackupScheduleStatus = {
  schedule: BackupSchedule | null;
  blocked?: string;
  next?: number;
  last?: number;
  error?: string;
  running?: boolean;
};
