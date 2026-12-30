import type { DayBucket, DomainAnalytics } from "@repo/api/analytics";
import { describe, expect, it } from "vitest";

import {
  buildActivityHeatmap,
  buildDashboardExportCsv,
  buildStatusBreakdown,
  formatCompactMoney,
  getPrimaryRevenue,
  getResolutionStats,
  groupSeries,
  heatLevel,
  niceAxisMax,
  parseDashboardRange,
  revenueMinorFor,
  summarizeHeatmap,
} from "@/lib/dashboard-overview";

function dayBucket(
  date: string,
  overrides: Partial<DayBucket> = {},
): DayBucket {
  return {
    date,
    conversations: 0,
    leads: 0,
    bookings: 0,
    payments: 0,
    revenueMinor: 0,
    currency: "ghs",
    revenueByCurrency: [],
    ...overrides,
  };
}

describe("dashboard overview helpers", () => {
  it("parses supported ranges and falls back to 30 days", () => {
    expect(parseDashboardRange("7")).toBe("7");
    expect(parseDashboardRange("90")).toBe("90");
    expect(parseDashboardRange("14")).toBe("30");
    expect(parseDashboardRange(undefined)).toBe("30");
  });

  it("normalizes and orders revenue totals by currency", () => {
    const primary = getPrimaryRevenue([
      { currency: "USD", minor: 500 },
      { currency: "ghs", minor: 1200 },
      { currency: "GHS", minor: 300 },
    ]);

    expect(primary.currency).toBe("ghs");
    expect(primary.minor).toBe(1500);
    expect(primary.others).toEqual([{ currency: "usd", minor: 500 }]);
    expect(primary.all).toEqual([
      { currency: "ghs", minor: 1500 },
      { currency: "usd", minor: 500 },
    ]);
  });

  it("falls back to GHS for empty revenue", () => {
    const primary = getPrimaryRevenue([]);
    expect(primary).toEqual({
      currency: "ghs",
      minor: 0,
      others: [],
      all: [],
    });
  });

  it("groups daily series into at most ten buckets and sums every metric", () => {
    const series = [
      dayBucket("2026-12-01", {
        conversations: 2,
        leads: 1,
        bookings: 1,
        payments: 1,
        revenueByCurrency: [{ currency: "ghs", minor: 1000 }],
      }),
      dayBucket("2026-12-02", {
        conversations: 3,
        leads: 2,
        bookings: 0,
        payments: 1,
        revenueByCurrency: [{ currency: "ghs", minor: 500 }],
      }),
      dayBucket("2026-12-03", {
        conversations: 4,
        leads: 3,
        bookings: 2,
        payments: 2,
        revenueByCurrency: [
          { currency: "ghs", minor: 250 },
          { currency: "usd", minor: 900 },
        ],
      }),
      dayBucket("2026-12-04", {
        conversations: 1,
        leads: 0,
        bookings: 0,
        payments: 0,
      }),
      dayBucket("2026-12-05", {
        conversations: 5,
        leads: 2,
        bookings: 1,
        payments: 1,
        revenueByCurrency: [{ currency: "usd", minor: 300 }],
      }),
      dayBucket("2026-12-06", {
        conversations: 6,
        leads: 1,
        bookings: 0,
        payments: 0,
      }),
    ];

    const buckets = groupSeries(series, 2);
    expect(buckets).toHaveLength(2);
    expect(buckets[0]).toMatchObject({
      startDate: "2026-12-01",
      endDate: "2026-12-03",
      label: "Dec 1",
      fullLabel: "Dec 1–3",
      conversations: 9,
      leads: 6,
      bookings: 3,
      payments: 4,
    });
    expect(buckets[0]?.revenueByCurrency).toEqual([
      { currency: "ghs", minor: 1750 },
      { currency: "usd", minor: 900 },
    ]);
    expect(buckets[1]).toMatchObject({
      startDate: "2026-12-04",
      endDate: "2026-12-06",
      fullLabel: "Dec 4–6",
      conversations: 12,
      leads: 3,
      bookings: 1,
      payments: 1,
    });
  });

  it("keeps one bucket per day when the range is short", () => {
    const series = Array.from({ length: 7 }, (_, dayIndex) =>
      dayBucket(`2026-12-0${dayIndex + 1}`, { conversations: dayIndex }),
    );
    expect(groupSeries(series)).toHaveLength(7);
    expect(groupSeries([])).toEqual([]);
  });

  it("selects revenue for one currency from a mixed day bucket", () => {
    const bucket = dayBucket("2026-12-01", {
      revenueByCurrency: [
        { currency: "GHS", minor: 1200 },
        { currency: "ghs", minor: 300 },
        { currency: "usd", minor: 900 },
      ],
    });
    expect(revenueMinorFor(bucket, "ghs")).toBe(1500);
    expect(revenueMinorFor(bucket, "USD")).toBe(900);
    expect(revenueMinorFor(bucket, "eur")).toBe(0);
  });

  it("builds a nice axis ceiling with five readable ticks", () => {
    expect(niceAxisMax(0)).toBe(0);
    expect(niceAxisMax(-10)).toBe(0);
    expect(niceAxisMax(100_000)).toBe(200_000);
    expect(niceAxisMax(1)).toBe(2);
    for (const value of [1, 99, 1_250, 75_000, 9_999_999]) {
      const ceiling = niceAxisMax(value);
      expect(ceiling).toBeGreaterThanOrEqual(value);
      const step = ceiling / 4;
      const normalizedStep =
        step / 10 ** Math.floor(Math.log10(step));
      expect(
        [1, 2, 2.5, 5, 10].some(
          (candidate) => Math.abs(candidate - normalizedStep) < 1e-9,
        ),
      ).toBe(true);
    }
  });

  it("formats compact axis money without converting currency", () => {
    expect(formatCompactMoney(0, "ghs")).not.toContain(".00");
    expect(formatCompactMoney(1_500_000, "usd")).toMatch(/15/);
    expect(formatCompactMoney(1_500_000, "eur")).toMatch(/15/);
  });

  it("lays out heatmap weeks starting on Monday and pads missing days", () => {
    const series = [
      dayBucket("2026-12-01", { conversations: 10, payments: 2 }),
      dayBucket("2026-12-02", { conversations: 30, payments: 7 }),
      dayBucket("2026-12-14", { conversations: 5, payments: 1 }),
    ];

    const { weeks } = buildActivityHeatmap(series);
    expect(weeks).toHaveLength(3);
    expect(weeks[0]?.days[0]).toBeNull();
    expect(weeks[0]?.days[1]).toMatchObject({
      date: "2026-12-01",
      weekdayLabel: "Tue",
      conversations: 10,
      orders: 2,
    });
    expect(weeks[0]?.days[2]?.orders).toBe(7);
    expect(weeks[1]?.days).toEqual(Array.from({ length: 7 }, () => null));
    expect(weeks[2]?.days[0]).toMatchObject({
      date: "2026-12-14",
      weekdayLabel: "Mon",
    });

    const conversationSummary = summarizeHeatmap(weeks, "conversations");
    expect(conversationSummary).toEqual({
      max: 30,
      total: 45,
      busiest: { day: weeks[0]?.days[2], value: 30 },
    });
    const orderSummary = summarizeHeatmap(weeks, "orders");
    expect(orderSummary.max).toBe(7);
    expect(orderSummary.total).toBe(10);
  });

  it("returns no busiest day for an empty or zero heatmap", () => {
    const { weeks } = buildActivityHeatmap([]);
    expect(weeks).toEqual([]);
    expect(summarizeHeatmap([], "conversations")).toEqual({
      max: 0,
      total: 0,
      busiest: null,
    });
  });

  it("maps heatmap values to four intensity levels", () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(1, 100)).toBe(1);
    expect(heatLevel(25, 100)).toBe(1);
    expect(heatLevel(26, 100)).toBe(2);
    expect(heatLevel(100, 100)).toBe(4);
    expect(heatLevel(5, 0)).toBe(0);
  });

  it("builds conversation status shares and resolution rate", () => {
    const rows = [
      { label: "active", count: 2 },
      { label: "escalated", count: 1 },
      { label: "resolved", count: 5 },
      { label: "closed", count: 2 },
    ];
    expect(buildStatusBreakdown(rows, 10)).toEqual([
      { key: "active", label: "Active", count: 2, share: 0.2 },
      { key: "escalated", label: "Escalated", count: 1, share: 0.1 },
      { key: "resolved", label: "Resolved", count: 5, share: 0.5 },
      { key: "closed", label: "Closed", count: 2, share: 0.2 },
    ]);
    expect(getResolutionStats(rows, 10)).toEqual({
      resolvedCount: 7,
      total: 10,
      ratePercent: 70,
    });
    expect(getResolutionStats([], 0)).toEqual({
      resolvedCount: 0,
      total: 0,
      ratePercent: 0,
    });
  });

  it("exports escaped CSV with per-currency revenue", () => {
    const analytics: DomainAnalytics = {
      range: "7",
      from: "2026-12-01",
      to: "2026-12-07",
      totals: {
        conversations: 3,
        leads: 1,
        bookings: 1,
        confirmedBookings: 1,
        payments: 2,
        paidPayments: 1,
        revenueByCurrency: [
          { currency: "ghs", minor: 1250 },
          { currency: "usd", minor: 500 },
        ],
      },
      series: [
        dayBucket("2026-12-01", {
          conversations: 3,
          leads: 1,
          bookings: 1,
          payments: 2,
          revenueByCurrency: [
            { currency: "ghs", minor: 1250 },
            { currency: "usd", minor: 500 },
          ],
        }),
      ],
      conversationsByStatus: [{ label: "active", count: 3 }],
      bookingsByStatus: [{ label: "confirmed", count: 1 }],
      paymentsByStatus: [{ label: "paid", count: 1 }],
      topProducts: [],
      campaigns: [],
    };

    const csv = buildDashboardExportCsv({
      domainName: 'Ada\'s "Shop", Ltd',
      range: "7",
      analytics,
    });

    expect(csv).toContain('"Ada\'s ""Shop"", Ltd"');
    expect(csv).toContain("Revenue (GHS),12.50");
    expect(csv).toContain("Revenue (USD),5.00");
    expect(csv).toContain("2026-12-01,3,1,1,2,12.50");
  });
});
