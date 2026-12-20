const minute = 60_000;
const day = 1440 * minute;

function field(text: string, min: number, max: number) {
  const values = new Set<number>();
  for (const item of text.split(',')) {
    const parts = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
    if (!parts) throw new Error('Invalid cron field');
    const [, start, end, every] = parts;
    const first = start === '*' ? min : Number(start);
    const last = start === '*' ? max : end === undefined ? first : Number(end);
    const step = every === undefined ? 1 : Number(every);
    if (first < min || first > last || last > max || !Number.isSafeInteger(step) || step < 1 ||
      (start === '*' && end !== undefined) || (start !== '*' && end === undefined && every !== undefined)) {
      throw new Error('Invalid cron field');
    }
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression: string, timezone: string) {
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) throw new Error('Use a five-field numeric cron schedule');
  const minutes = field(fields[0], 0, 59);
  const hours = field(fields[1], 0, 23);
  const dates = field(fields[2], 1, 31);
  const months = field(fields[3], 1, 12);
  const weekdays = field(fields[4], 0, 7);
  if (weekdays.has(7)) weekdays.add(0);
  const eitherDay = !fields[2].startsWith('*') && !fields[4].startsWith('*');
  const times = [...hours].flatMap(hour => [...minutes].map(value => hour * 60 + value)).sort((a, b) => a - b);

  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timezone)) throw new Error('Use an IANA time zone');
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en', {
      timeZone: timezone, calendar: 'gregory', hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    });
  } catch {
    throw new Error('Use an IANA time zone');
  }
  function wall(time: number) {
    const parts = Object.fromEntries(format.formatToParts(time).map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }

  return (after: number): number | undefined => {
    let time = Math.floor(after / minute) * minute + minute;
    let local = wall(time);
    // Nine years covers the longest leap-day gap in the Gregorian calendar.
    const limit = time + 9 * 366 * day;
    while (time < limit) {
      const date = new Date(local);
      const clock = date.getUTCHours() * 60 + date.getUTCMinutes();
      const monthDay = dates.has(date.getUTCDate());
      const weekDay = weekdays.has(date.getUTCDay());
      const matches = months.has(date.getUTCMonth() + 1) && (eitherDay ? monthDay || weekDay : monthDay && weekDay);
      const next = matches ? times.find(value => value >= clock) : undefined;
      if (next === clock) return time;
      let steps = (next ?? 1440) - clock;
      let target = wall(time + steps * minute);
      if (target !== local + steps * minute) {
        // Re-evaluate at an offset change before jumping to the next wall-clock time.
        let low = 0;
        while (low + 1 < steps) {
          const mid = (low + steps) >> 1;
          if (wall(time + mid * minute) === local + mid * minute) low = mid;
          else steps = mid;
        }
        target = wall(time + steps * minute);
      }
      time += steps * minute;
      local = target;
    }
  };
}
