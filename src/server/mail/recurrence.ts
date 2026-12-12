import { z } from 'zod';
import { zonedToUtc } from '../../shared/ics.js';

/** The first local time anchors every occurrence even across DST and short months. */
export const recurrenceSchema = z.object({
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  timeZone: z.string().min(1).max(100).refine((zone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, 'Choose a valid time zone'),
});

export type Recurrence = z.infer<typeof recurrenceSchema>;
export type RepeatRule = Recurrence & { anchor: number };

const day = 86_400_000;

/** First occurrence after the cutoff. Missed slots never turn into a burst of sends. */
export function nextOccurrence(rule: RepeatRule, after: number): number {
  const { timeZone, anchor, frequency } = rule;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  });
  const local = (ts: number) => {
    const p = Object.fromEntries(fmt.formatToParts(ts).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  const start = new Date(local(anchor));
  const cutoff = new Date(local(after));
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const days = frequency === 'weekly' ? 7 : 1;
  const n = frequency === 'monthly'
    ? (cutoff.getUTCFullYear() - year) * 12 + cutoff.getUTCMonth() - month
    : Math.floor((cutoff.getTime() - start.getTime()) / (days * day));
  for (let i = Math.max(1, n); ; i++) {
    const date = new Date(start);
    if (frequency === 'monthly') {
      const last = new Date(Date.UTC(year, month + i + 1, 0)).getUTCDate();
      date.setUTCMonth(month + i, Math.min(start.getUTCDate(), last));
    } else {
      date.setUTCDate(start.getUTCDate() + days * i);
    }
    let ts = zonedToUtc(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(),
      date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), timeZone);
    // For a missing wall time on spring-forward day, move forward by the gap.
    ts += Math.max(0, date.getTime() - local(ts));
    if (ts > after) return ts;
  }
}
