// A plain-language summary of one person's scheduled week, for the My week card: how much, the longest and lightest
// working day, and a heads-up when the week is heavy (overtime, close to a full week, a long day, many days in a row).
// Pure function of one person's buildWorkload() row (lib/workload.js), so it uses the same hours and thresholds as
// Workload and the overtime warning. Only ever built for the signed-in person's own row.
const dayName = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const NEAR_FULL = 36; // hours; a week at or above this (and not over the limit) is called close to full

// tech: one entry of buildWorkload().techs; thresholds: buildWorkload().thresholds -> summary
function summarize(tech, thresholds) {
  const days = (tech && tech.days) || [];
  const T = thresholds;
  const worked = days.filter((d) => d.hours > 0);
  const total = Math.round(days.reduce((n, d) => n + d.hours, 0) * 10) / 10;
  const longest = worked.reduce((best, d) => (!best || d.hours > best.hours ? d : best), null);
  const lo = worked.length >= 2 ? worked.reduce((best, d) => (!best || d.hours < best.hours ? d : best), null) : null;
  const lightest = lo && longest && lo.hours < longest.hours ? lo : null; // days of equal length have no "lightest"
  let streak = 0, run = 0;
  days.forEach((d) => { run = d.hours > 0 ? run + 1 : 0; streak = Math.max(streak, run); });
  const weekendDays = days.filter((d, i) => i >= 5 && d.hours > 0).length;
  const headsUp = [];
  let level = 'normal';
  if (!worked.length) level = 'empty';
  else if (total > T.WEEK_HIGH) level = 'very-heavy';
  else if (total > T.WEEK_WARN) level = 'heavy';
  else if (total >= NEAR_FULL) level = 'full';
  if (level === 'very-heavy' || level === 'heavy') headsUp.push(`${total} h scheduled, over the ${T.WEEK_WARN}-hour week (overtime).`);
  else if (level === 'full') headsUp.push(`${total} h scheduled, close to a full ${T.WEEK_WARN}-hour week.`);
  days.filter((d) => d.hours > T.DAY_WARN).forEach((d) => headsUp.push(`${dayName(d.date)} is a long day: ${d.hours} h.`)); // every long day, not only the longest
  if (streak >= 6) headsUp.push(`${streak} working days in a row.`);
  else if (weekendDays && worked.length > weekendDays) headsUp.push(`Includes weekend work (${weekendDays} day${weekendDays === 1 ? '' : 's'}).`);
  return {
    totalHours: total, jobCount: tech ? tech.jobCount : 0, daysWorked: worked.length, level, headsUp, heavy: headsUp.length > 0,
    longest: longest ? { date: longest.date, day: dayName(longest.date), hours: longest.hours } : null,
    lightest: lightest ? { date: lightest.date, day: dayName(lightest.date), hours: lightest.hours } : null,
  };
}

module.exports = { summarize, NEAR_FULL };
