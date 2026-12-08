import type { Sample } from "./session";

const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function clockOffset(sample: Sample<"clock">, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(sample.at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value;
  const homeySeconds =
    WEEKDAYS.indexOf(part("weekday") ?? "") * DAY_SECONDS +
    Number(part("hour")) * 3600 +
    Number(part("minute")) * 60 +
    Number(part("second"));
  const [day, hour, minute, second] = sample.value.split(/[.:]/);
  const heaterSeconds =
    Number(day) * DAY_SECONDS +
    Number(hour) * 3600 +
    Number(minute) * 60 +
    Number(second);
  // The heater subtracts the supplied offset. Use the shortest offset across Monday.
  return (
    ((heaterSeconds - homeySeconds + 1.5 * WEEK_SECONDS) % WEEK_SECONDS) -
    WEEK_SECONDS / 2
  );
}
