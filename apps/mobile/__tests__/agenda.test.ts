import {
  addDays,
  addMonths,
  dateHeading,
  dayStartIso,
  monthGrid,
  rangeIso,
  relativeDayLabel,
  todayString,
  weekDates,
  weekStart,
  weekTitle,
} from '../src/domain/agenda';

describe('calendar helpers', () => {
  test('addDays crosses month and year ends', () => {
    expect(addDays('2030-01-31', 1)).toBe('2030-02-01');
    expect(addDays('2030-12-31', 1)).toBe('2031-01-01');
    expect(addDays('2030-03-01', -1)).toBe('2030-02-28');
    expect(addDays('2032-03-01', -1)).toBe('2032-02-29');
  });

  test('addMonths clamps to the last day of a shorter month', () => {
    expect(addMonths('2030-01-31', 1)).toBe('2030-02-28');
    expect(addMonths('2030-03-31', -1)).toBe('2030-02-28');
    expect(addMonths('2030-11-15', 3)).toBe('2031-02-15');
  });

  test('weeks start on Monday', () => {
    expect(weekStart('2030-01-20')).toBe('2030-01-14'); // Sunday -> previous Monday
    expect(weekStart('2030-01-14')).toBe('2030-01-14');
    expect(weekDates('2030-01-16')).toHaveLength(7);
    expect(weekDates('2030-01-16')[6]).toBe('2030-01-20');
  });

  test('month grid is six Monday-first weeks that contain the month', () => {
    const g = monthGrid('2030-02-10');
    expect(g).toHaveLength(6);
    expect(g.every((w) => w.length === 7)).toBe(true);
    expect(g[0][0]).toBe('2030-01-28'); // 1 Feb 2030 is a Friday
    const flat = g.flat();
    expect(flat).toContain('2030-02-01');
    expect(flat).toContain('2030-02-28');
  });

  test('day boundaries respect the zone (DST day is 23h long)', () => {
    const { from, to } = rangeIso('2030-03-10', '2030-03-10', 'America/New_York');
    expect(from).toBe('2030-03-10T05:00:00.000Z');
    expect(to).toBe('2030-03-11T04:00:00.000Z');
    expect((Date.parse(to) - Date.parse(from)) / 3600_000).toBe(23);
  });

  test('todayString uses the given zone, not UTC', () => {
    const at = Date.parse('2030-01-20T22:30:00Z');
    expect(todayString(at, 'Asia/Kolkata')).toBe('2030-01-21');
    expect(todayString(at, 'UTC')).toBe('2030-01-20');
    expect(dayStartIso('2030-01-21', 'Asia/Kolkata')).toBe('2030-01-20T18:30:00.000Z');
  });

  test('labels', () => {
    expect(dateHeading('2030-01-20')).toEqual({
      weekday: 'Sunday',
      day: 20,
      month: 'January',
      year: 2030,
    });
    expect(relativeDayLabel('2030-01-20', '2030-01-20')).toBe('Today · Sun, Jan 20');
    expect(relativeDayLabel('2030-01-21', '2030-01-20')).toBe('Tomorrow · Mon, Jan 21');
    expect(relativeDayLabel('2030-01-25', '2030-01-20')).toBe('Fri, Jan 25');
    expect(weekTitle('2030-01-30')).toBe('Jan 28 – Feb 3, 2030');
  });
});
