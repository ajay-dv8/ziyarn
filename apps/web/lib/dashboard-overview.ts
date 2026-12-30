import type {
  CountedValue,
  DayBucket,
  DomainAnalytics,
  RevenueByCurrency,
} from "@repo/api/analytics";
import {
  DEFAULT_CURRENCY,
  getCurrency,
  normalizeCurrencyCode,
  type CurrencyCode,
} from "@repo/money/currencies";

export const DASHBOARD_RANGES = ["7", "30", "90"] as const;

export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

export const DASHBOARD_RANGE_LABELS: Record<DashboardRange, string> = {
  "7": "Last 7 days",
  "30": "Last 30 days",
  "90": "Last 90 days",
};

export function parseDashboardRange(value: string | undefined): DashboardRange {
  return (DASHBOARD_RANGES as readonly string[]).includes(value ?? "")
    ? (value as DashboardRange)
    : "30";
}

export function formatMonthDay(isoDate: string): string {
  const date = parseUtcDate(isoDate);
  if (!date) return isoDate;
  return monthDayFormatter.format(date);
}

function parseUtcDate(isoDate: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

const monthDayFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const MS_PER_DAY = 86_400_000;
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const STATUS_KEYS = ["active", "escalated", "resolved", "closed"] as const;

type StatusKey = (typeof STATUS_KEYS)[number];

const STATUS_LABELS: Record<StatusKey, string> = {
  active: "Active",
  escalated: "Escalated",
  resolved: "Resolved",
  closed: "Closed",
};

export type SeriesBucket = {
  startDate: string;
  endDate: string;
  label: string;
  fullLabel: string;
  conversations: number;
  leads: number;
  bookings: number;
  payments: number;
  revenueByCurrency: RevenueByCurrency[];
};

export type PrimaryRevenue = {
  currency: CurrencyCode;
  minor: number;
  others: RevenueByCurrency[];
  all: RevenueByCurrency[];
};

function normalizeRevenueEntries(
  entries: RevenueByCurrency[],
): RevenueByCurrency[] {
  const totalsByCurrency = new Map<CurrencyCode, number>();
  for (const entry of entries) {
    const currency = normalizeCurrencyCode(entry.currency);
    totalsByCurrency.set(
      currency,
      (totalsByCurrency.get(currency) ?? 0) + Math.round(entry.minor),
    );
  }
  return Array.from(totalsByCurrency, ([currency, minor]) => ({
    currency,
    minor,
  })).sort(
    (left, right) =>
      right.minor - left.minor || left.currency.localeCompare(right.currency),
  );
}

export function getPrimaryRevenue(
  entries: RevenueByCurrency[],
): PrimaryRevenue {
  const all = normalizeRevenueEntries(entries);
  const primary = all[0];
  if (!primary) {
    return {
      currency: DEFAULT_CURRENCY,
      minor: 0,
      others: [],
      all: [],
    };
  }
  return {
    currency: normalizeCurrencyCode(primary.currency),
    minor: primary.minor,
    others: all.slice(1),
    all,
  };
}

export function revenueMinorFor(
  bucket: Pick<DayBucket, "revenueByCurrency"> | Pick<SeriesBucket, "revenueByCurrency">,
  currency: string,
): number {
  const target = normalizeCurrencyCode(currency);
  let total = 0;
  for (const entry of bucket.revenueByCurrency) {
    if (normalizeCurrencyCode(entry.currency) === target) {
      total += Math.round(entry.minor);
    }
  }
  return total;
}

export function groupSeries(
  series: DayBucket[],
  maxBuckets = 10,
): SeriesBucket[] {
  if (series.length === 0 || maxBuckets < 1) return [];

  const groupSize = Math.max(1, Math.ceil(series.length / maxBuckets));
  const buckets: SeriesBucket[] = [];

  for (
    let startIndex = 0;
    startIndex < series.length;
    startIndex += groupSize
  ) {
    const chunk = series.slice(startIndex, startIndex + groupSize);
    const firstDay = chunk[0];
    const lastDay = chunk[chunk.length - 1];
    if (!firstDay || !lastDay) continue;

    let conversations = 0;
    let leads = 0;
    let bookings = 0;
    let payments = 0;
    const revenueEntries: RevenueByCurrency[] = [];

    for (const day of chunk) {
      conversations += day.conversations;
      leads += day.leads;
      bookings += day.bookings;
      payments += day.payments;
      revenueEntries.push(...day.revenueByCurrency);
    }

    const startDate = parseUtcDate(firstDay.date);
    const endDate = parseUtcDate(lastDay.date);
    const startLabel = formatMonthDay(firstDay.date);
    const endLabel = formatMonthDay(lastDay.date);
    const sameMonth =
      startDate !== null &&
      endDate !== null &&
      startDate.getUTCFullYear() === endDate.getUTCFullYear() &&
      startDate.getUTCMonth() === endDate.getUTCMonth();
    const fullLabel =
      firstDay.date === lastDay.date
        ? startLabel
        : sameMonth && endDate
          ? `${startLabel}–${endDate.getUTCDate()}`
          : `${startLabel}–${endLabel}`;

    buckets.push({
      startDate: firstDay.date,
      endDate: lastDay.date,
      label: startLabel,
      fullLabel,
      conversations,
      leads,
      bookings,
      payments,
      revenueByCurrency: normalizeRevenueEntries(revenueEntries),
    });
  }

  return buckets;
}

export function niceAxisMax(maxMinor: number): number {
  if (!Number.isFinite(maxMinor) || maxMinor <= 0) return 0;
  const target = maxMinor * 1.08;
  const rawStep = target / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalizedStep = rawStep / magnitude;
  const stepMultiplier =
    [1, 2, 2.5, 5, 10].find((candidate) => candidate >= normalizedStep) ?? 10;
  const axisMax = stepMultiplier * magnitude * 4;
  return Number(axisMax.toPrecision(12));
}

export function formatMinorDecimal(
  amountMinor: number,
  currency: string,
): string {
  const config = getCurrency(currency);
  return (amountMinor / 10 ** config.decimals).toFixed(config.decimals);
}

export function formatCompactMoney(
  amountMinor: number,
  currency: string,
): string {
  const config = getCurrency(currency);
  const major = amountMinor / 10 ** config.decimals;
  if (major === 0) {
    return new Intl.NumberFormat(config.locale, {
      style: "currency",
      currency: config.code,
      maximumFractionDigits: 0,
    }).format(0);
  }
  return new Intl.NumberFormat(config.locale, {
    style: "currency",
    currency: config.code,
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(major);
}

export type HeatmapMetric = "conversations" | "orders";

export type HeatmapDay = {
  date: string;
  weekdayIndex: number;
  weekdayLabel: string;
  dateLabel: string;
  fullLabel: string;
  conversations: number;
  orders: number;
};

export type HeatmapWeek = {
  label: string;
  fullLabel: string;
  days: (HeatmapDay | null)[];
};

export type HeatmapSummary = {
  max: number;
  total: number;
  busiest: { day: HeatmapDay; value: number } | null;
};

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

function weekdayIndexFor(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

export function buildActivityHeatmap(series: DayBucket[]): {
  weeks: HeatmapWeek[];
} {
  const orderedDays = series
    .map((dayBucket) => ({
      dayBucket,
      date: parseUtcDate(dayBucket.date),
    }))
    .filter(
      (entry): entry is { dayBucket: DayBucket; date: Date } =>
        entry.date !== null,
    )
    .sort((left, right) => left.dayBucket.date.localeCompare(right.dayBucket.date));

  const firstEntry = orderedDays[0];
  const lastEntry = orderedDays[orderedDays.length - 1];
  if (!firstEntry || !lastEntry) return { weeks: [] };

  const dayByDate = new Map<string, DayBucket>();
  for (const entry of orderedDays) {
    dayByDate.set(utcDayKey(entry.date), entry.dayBucket);
  }

  const firstMonday = addUtcDays(
    firstEntry.date,
    -weekdayIndexFor(firstEntry.date),
  );
  const spanDays =
    Math.round((lastEntry.date.getTime() - firstMonday.getTime()) / MS_PER_DAY) +
    1;
  const weekCount = Math.max(1, Math.ceil(spanDays / 7));
  const weeks: HeatmapWeek[] = [];

  for (let weekIndex = 0; weekIndex < weekCount; weekIndex += 1) {
    const monday = addUtcDays(firstMonday, weekIndex * 7);
    const days: (HeatmapDay | null)[] = Array.from({ length: 7 }, () => null);

    for (let weekdayIndex = 0; weekdayIndex < 7; weekdayIndex += 1) {
      const date = addUtcDays(monday, weekdayIndex);
      const dateKey = utcDayKey(date);
      const dayBucket = dayByDate.get(dateKey);
      if (!dayBucket) continue;

      const dateLabel = formatMonthDay(dateKey);
      const weekdayLabel = WEEKDAY_LABELS[weekdayIndex] ?? "";
      days[weekdayIndex] = {
        date: dateKey,
        weekdayIndex,
        weekdayLabel,
        dateLabel,
        fullLabel: `${weekdayLabel}, ${dateLabel}`,
        conversations: dayBucket.conversations,
        orders: dayBucket.payments,
      };
    }

    const weekStartKey = utcDayKey(monday);
    const weekEndKey = utcDayKey(addUtcDays(monday, 6));
    weeks.push({
      label: formatMonthDay(weekStartKey),
      fullLabel: `${formatMonthDay(weekStartKey)}–${formatMonthDay(weekEndKey)}`,
      days,
    });
  }

  return { weeks };
}

export function summarizeHeatmap(
  weeks: HeatmapWeek[],
  metric: HeatmapMetric,
): HeatmapSummary {
  let max = 0;
  let total = 0;
  let busiest: HeatmapSummary["busiest"] = null;

  for (const week of weeks) {
    for (const day of week.days) {
      if (!day) continue;
      const value = metric === "orders" ? day.orders : day.conversations;
      total += value;
      if (value > max) {
        max = value;
        busiest = { day, value };
      }
    }
  }

  return { max, total, busiest: max > 0 ? busiest : null };
}

export function heatLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((value / max) * 4)));
}

function statusLabelFor(key: string): string {
  if ((STATUS_KEYS as readonly string[]).includes(key)) {
    return STATUS_LABELS[key as StatusKey];
  }
  return key
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export type StatusBreakdownRow = {
  key: string;
  label: string;
  count: number;
  share: number;
};

export function buildStatusBreakdown(
  rows: CountedValue[],
  totalConversations: number,
): StatusBreakdownRow[] {
  const counts = new Map<string, number>();
  let statusTotal = 0;
  for (const row of rows) {
    const key = row.label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + row.count);
    statusTotal += row.count;
  }

  const total = Math.max(totalConversations, statusTotal);
  const breakdown: StatusBreakdownRow[] = STATUS_KEYS.map((key) => {
    const count = counts.get(key) ?? 0;
    return {
      key,
      label: STATUS_LABELS[key],
      count,
      share: total > 0 ? count / total : 0,
    };
  });

  for (const [key, count] of counts) {
    if ((STATUS_KEYS as readonly string[]).includes(key)) continue;
    breakdown.push({
      key,
      label: statusLabelFor(key),
      count,
      share: total > 0 ? count / total : 0,
    });
  }

  return breakdown;
}

export function getResolutionStats(
  rows: CountedValue[],
  totalConversations: number,
): { resolvedCount: number; total: number; ratePercent: number } {
  let resolvedCount = 0;
  let statusTotal = 0;
  for (const row of rows) {
    statusTotal += row.count;
    const key = row.label.toLowerCase();
    if (key === "resolved" || key === "closed") {
      resolvedCount += row.count;
    }
  }
  const total = Math.max(totalConversations, statusTotal);
  const ratePercent =
    total > 0 ? Math.min(100, Math.round((resolvedCount / total) * 100)) : 0;
  return { resolvedCount, total, ratePercent };
}

function escapeCsvCell(value: string | number): string {
  const text = String(value);
  if (!/[",\r\n]/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

export function buildDashboardExportCsv(input: {
  domainName: string;
  range: DashboardRange;
  analytics: DomainAnalytics;
}): string {
  const { domainName, range, analytics } = input;
  const primary = getPrimaryRevenue(analytics.totals.revenueByCurrency);
  const revenueRows: Array<[string, string]> =
    analytics.totals.revenueByCurrency.length > 0
      ? analytics.totals.revenueByCurrency.map((entry): [string, string] => {
          const currency = normalizeCurrencyCode(entry.currency);
          return [
            `Revenue (${currency.toUpperCase()})`,
            formatMinorDecimal(entry.minor, currency),
          ];
        })
      : [
          [
            `Revenue (${primary.currency.toUpperCase()})`,
            formatMinorDecimal(0, primary.currency),
          ],
        ];

  const rows: (string | number)[][] = [
    ["Ziyarn overview export"],
    ["Domain", domainName],
    ["Range", `${analytics.from} to ${analytics.to} (${range} days)`],
    [],
    ["Metric", "Value"],
    ["Conversations", analytics.totals.conversations],
    ["Leads captured", analytics.totals.leads],
    ["Bookings", analytics.totals.bookings],
    ["Confirmed bookings", analytics.totals.confirmedBookings],
    ["Payments", analytics.totals.payments],
    ["Paid payments", analytics.totals.paidPayments],
    ...revenueRows,
    [],
    ["Conversations by status"],
    ["Status", "Count"],
    ...analytics.conversationsByStatus.map(
      (row): [string, number] => [row.label, row.count],
    ),
    [],
    ["Daily activity"],
    [
      "Date",
      "Conversations",
      "Leads",
      "Bookings",
      "Payments",
      `Revenue (${primary.currency.toUpperCase()})`,
    ],
    ...analytics.series.map((dayBucket) => [
      dayBucket.date,
      dayBucket.conversations,
      dayBucket.leads,
      dayBucket.bookings,
      dayBucket.payments,
      formatMinorDecimal(
        revenueMinorFor(dayBucket, primary.currency),
        primary.currency,
      ),
    ]),
  ];

  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\n");
}
