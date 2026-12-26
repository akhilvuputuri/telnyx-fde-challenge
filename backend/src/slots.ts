// Delivery slots: next 5 calendar days (Asia/Singapore) except Sundays,
// an am window (9am-1pm) and a pm window (2pm-6pm), capacity 3 per region.
// Slot id shape: 2026-12-28_am_east. A slot that has already started is
// never offered.

export type Region = "east" | "west" | "central";
export type SlotPeriod = "am" | "pm";

export const SLOT_CAPACITY = 3;
export const HOLD_MS = 3 * 60_000; // a hold keeps a place for 3 minutes
export const LOCK_MINUTES = 15; // parcel locked after 5 failed verifications

const SGT_OFFSET_MS = 8 * 3600_000; // Asia/Singapore is fixed UTC+8 (no DST)

const SLOT_ID_PATTERN =
  /^(\d{4}-\d{2}-\d{2})_(am|pm)_(east|west|central)$/;

const PERIOD_HOURS: Record<SlotPeriod, readonly [number, number]> = {
  am: [9, 13], // 9:00 - 13:00 SGT
  pm: [14, 18], // 14:00 - 18:00 SGT
};

export const PERIOD_WORD: Record<SlotPeriod, string> = {
  am: "morning",
  pm: "afternoon",
};

export interface SlotInfo {
  slot_id: string;
  date: string; // YYYY-MM-DD (SGT calendar day)
  period: SlotPeriod;
  region: Region;
  start_ms: number; // epoch ms the window starts
  end_ms: number; // epoch ms the window ends
  label: string; // "Monday the 28th, morning"
}

// Wall-clock fields of "now" in Asia/Singapore.
export function sgtParts(now: number): { year: number; month: number; day: number } {
  const sgt = new Date(now + SGT_OFFSET_MS);
  return {
    year: sgt.getUTCFullYear(),
    month: sgt.getUTCMonth(),
    day: sgt.getUTCDate(),
  };
}

// Start/end instants for a date + period, in SGT wall clock.
function slotTimes(date: string, period: SlotPeriod): { start: number; end: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const [startHour, endHour] = PERIOD_HOURS[period];
  // Validate the calendar date round-trips (rejects e.g. 2026-02-31).
  const start = Date.UTC(year, month - 1, day, startHour - 8, 0, 0);
  const end = Date.UTC(year, month - 1, day, endHour - 8, 0, 0);
  const check = new Date(start + SGT_OFFSET_MS);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { start, end };
}

function ordinal(day: number): string {
  if (day % 10 === 1 && day !== 11) return `${day}st`;
  if (day % 10 === 2 && day !== 12) return `${day}nd`;
  if (day % 10 === 3 && day !== 13) return `${day}rd`;
  return `${day}th`;
}

export function weekdayName(date: string): string {
  const [y, m, d] = date.split("-").map((v) => Number(v));
  const names = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  return names[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]!;
}

export function spokenLabel(date: string, period: SlotPeriod): string {
  const day = Number(date.slice(-2));
  return `${weekdayName(date)} the ${ordinal(day)}, ${PERIOD_WORD[period]}`;
}

export function parseSlotId(slotId: string): SlotInfo | null {
  const match = SLOT_ID_PATTERN.exec(slotId);
  if (!match) return null;
  const date = match[1]!;
  const period = match[2] as SlotPeriod;
  const region = match[3] as Region;
  const times = slotTimes(date, period);
  if (!times) return null;
  return {
    slot_id: slotId,
    date,
    period,
    region,
    start_ms: times.start,
    end_ms: times.end,
    label: spokenLabel(date, period),
  };
}

// The next `count` calendar days starting today (SGT), skipping Sundays.
export function upcomingDates(now: number, count = 5): string[] {
  const { year, month, day } = sgtParts(now);
  const dates: string[] = [];
  for (let i = 0; dates.length < count && i < count + 7; i++) {
    const d = new Date(Date.UTC(year, month, day + i));
    if (d.getUTCDay() === 0) continue; // Sunday
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

// All not-yet-started slots for the region within the offering window.
export function upcomingSlots(now: number, region: Region): SlotInfo[] {
  const out: SlotInfo[] = [];
  for (const date of upcomingDates(now)) {
    for (const period of ["am", "pm"] as const) {
      const times = slotTimes(date, period);
      if (!times) continue;
      if (times.start <= now) continue; // never offer a slot that has started
      const slotId = `${date}_${period}_${region}`;
      out.push({
        slot_id: slotId,
        date,
        period,
        region,
        start_ms: times.start,
        end_ms: times.end,
        label: spokenLabel(date, period),
      });
    }
  }
  return out;
}
