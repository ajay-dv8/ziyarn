"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useMemo,
  useRef,
  useState,
  useTransition,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import type { DomainAnalytics } from "@repo/api/analytics";
import {
  getBusinessTypeConfig,
  type BusinessType,
} from "@repo/api/domains/business-types";
import type { UsageSummary } from "@repo/api/usage";
import { formatMoney } from "@repo/money";
import {
  ArrowRight,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  Download,
  Globe,
  Info,
  MessagesSquare,
} from "lucide-react";

import { DomainLogo } from "@/components/domains/domain-logo";
import { APP_ROUTES } from "@/constants/routes";
import {
  buildActivityHeatmap,
  buildDashboardExportCsv,
  buildStatusBreakdown,
  DASHBOARD_RANGE_LABELS,
  DASHBOARD_RANGES,
  formatCompactMoney,
  formatMonthDay,
  getPrimaryRevenue,
  getResolutionStats,
  groupSeries,
  heatLevel,
  niceAxisMax,
  revenueMinorFor,
  summarizeHeatmap,
  type DashboardRange,
  type HeatmapDay,
  type HeatmapMetric,
  type HeatmapWeek,
  type PrimaryRevenue,
  type SeriesBucket,
  type StatusBreakdownRow,
} from "@/lib/dashboard-overview";

import styles from "./overview-dashboard.module.css";

export type OverviewDomain = {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
  businessType: BusinessType | null;
  planLabel: string;
  createdAt: string;
};

export type OverviewDashboardProps = {
  domains: OverviewDomain[];
  selectedDomainId: string;
  range: DashboardRange;
  analytics: DomainAnalytics;
  conversationsToday: number;
  usage: UsageSummary;
  planLabel: string;
};

const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const GAUGE_ARC = "M30 125 A90 90 0 0 1 210 125";
const GAUGE_TICKS = Array.from({ length: 31 }, (_, tickIndex) => {
  const angle = Math.PI - (tickIndex / 30) * Math.PI;
  const innerRadius = 104;
  const outerRadius = tickIndex % 5 === 0 ? 113 : 109;
  return {
    x1: 120 + innerRadius * Math.cos(angle),
    y1: 125 - innerRadius * Math.sin(angle),
    x2: 120 + outerRadius * Math.cos(angle),
    y2: 125 - outerRadius * Math.sin(angle),
  };
});

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

function formatCreatedDate(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function dashboardHref(domainId: string, range: DashboardRange): string {
  const params = new URLSearchParams({ domainId, range });
  return `${APP_ROUTES.DASHBOARD}?${params.toString()}`;
}

function statusColorVar(statusKey: string): string {
  switch (statusKey) {
    case "active":
      return "var(--zd-status-active)";
    case "escalated":
      return "var(--zd-status-escalated)";
    case "resolved":
      return "var(--zd-status-resolved)";
    case "closed":
      return "var(--zd-status-closed)";
    default:
      return "var(--zd-status-closed)";
  }
}

function InfoHint({ text }: { text: string }) {
  return (
    <span className={styles.hint} title={text}>
      <Info size={13} aria-hidden="true" />
      <span className={styles.srOnly}>{text}</span>
    </span>
  );
}

function MiniBars({ values }: { values: number[] }) {
  const shownValues = values.length > 0 ? values : [0];
  const maxValue = Math.max(1, ...shownValues);
  return (
    <span className={styles.miniBars} aria-hidden="true">
      {shownValues.map((value, valueIndex) => (
        <span key={valueIndex} className={styles.miniBarTrack}>
          <span
            className={styles.miniBarFill}
            style={{
              height: `${
                value > 0 ? Math.max(12, (value / maxValue) * 100) : 6
              }%`,
            }}
          />
        </span>
      ))}
    </span>
  );
}

function Sparkline({ values }: { values: number[] }) {
  const chartValues = values.length > 1 ? values : [0, 0];
  const maxValue = Math.max(...chartValues);
  const minValue = Math.min(...chartValues);
  const span = maxValue - minValue || 1;
  const points = chartValues.map((value, valueIndex) => {
    const x = 4 + (valueIndex / (chartValues.length - 1)) * 76;
    const y =
      maxValue === 0 ? 34 : 34 - ((value - minValue) / span) * 28;
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
  });
  const linePoints = points.join(" ");
  const endPoint = points[points.length - 1];
  const endCoordinates = endPoint?.split(" ").map(Number) ?? [80, 34];
  const endX = endCoordinates[0] ?? 80;
  const endY = endCoordinates[1] ?? 34;
  return (
    <svg viewBox="0 0 84 40" className={styles.sparkline} aria-hidden="true">
      <polygon
        points={`4,40 ${linePoints} ${endX},40`}
        fill="var(--zd-c1)"
        opacity="0.14"
      />
      <polyline
        points={linePoints}
        fill="none"
        stroke="var(--zd-c1)"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx={endX}
        cy={endY}
        r="3"
        fill="var(--zd-surface)"
        stroke="var(--zd-c1)"
        strokeWidth="2"
      />
    </svg>
  );
}

function MiniRing({ share }: { share: number }) {
  const clampedShare = Math.min(1, Math.max(0, share));
  const radius = 17;
  const circumference = 2 * Math.PI * radius;
  return (
    <span className={styles.miniRing} aria-hidden="true">
      <svg viewBox="0 0 44 44" className={styles.miniRingSvg}>
        <circle
          cx="22"
          cy="22"
          r={radius}
          fill="none"
          strokeWidth="5"
          stroke="var(--zd-well)"
        />
        <circle
          cx="22"
          cy="22"
          r={radius}
          fill="none"
          strokeWidth="5"
          stroke="var(--zd-c3)"
          strokeLinecap="round"
          strokeDasharray={`${circumference * clampedShare} ${circumference}`}
          transform="rotate(-90 22 22)"
        />
      </svg>
      <b>{Math.round(clampedShare * 100)}%</b>
    </span>
  );
}

function KpiTile({
  label,
  tip,
  value,
  sub,
  href,
  more,
  tone,
  visual,
}: {
  label: string;
  tip: string;
  value: string;
  sub: string;
  href: string;
  more: string;
  tone: string;
  visual: ReactNode;
}) {
  return (
    <article className={`${styles.tile} ${tone}`}>
      <h2 className={styles.tileLabel}>
        {label} <InfoHint text={tip} />
      </h2>
      <div className={styles.tileRow}>
        <div className={styles.tileMain}>
          <p className={styles.tileValue}>{value}</p>
          <p className={styles.tileSub}>{sub}</p>
        </div>
        <div className={styles.tileVisual} aria-hidden="true">
          {visual}
        </div>
      </div>
      <Link href={href} className={styles.tileLink}>
        {more} <ArrowRight size={14} aria-hidden="true" />
      </Link>
    </article>
  );
}

function ResolutionPane({
  resolution,
  usage,
  planLabel,
  domainId,
}: {
  resolution: { resolvedCount: number; total: number; ratePercent: number };
  usage: UsageSummary;
  planLabel: string;
  domainId: string;
}) {
  const ratePercent = Math.min(100, Math.max(0, resolution.ratePercent));
  const litTicks = Math.round((ratePercent / 100) * (GAUGE_TICKS.length - 1));
  const angle = Math.PI - (ratePercent / 100) * Math.PI;
  const knobX = 120 + 90 * Math.cos(angle);
  const knobY = 125 - 90 * Math.sin(angle);
  const messagesUsed = Math.max(0, usage.messages);
  const messagesLimit = Math.max(0, usage.limits.creditsPerMonth);
  const messagesPercent =
    messagesLimit > 0
      ? Math.min(100, Math.round((messagesUsed / messagesLimit) * 100))
      : 0;

  return (
    <section
      className={`${styles.pane} ${styles.ocean} ${styles.resolutionPane}`}
      aria-labelledby="zd-resolution-title"
    >
      <header className={styles.cardHeader}>
        <div>
          <h2 id="zd-resolution-title" className={styles.cardTitle}>
            Resolution rate{" "}
            <InfoHint text="Resolved and closed conversations divided by all conversations in this range." />
          </h2>
        </div>
      </header>

      <div className={styles.gaugeGraphic}>
        <svg
          viewBox="0 0 240 136"
          className={styles.gaugeSvg}
          role="img"
          aria-label={`Resolution rate ${ratePercent}%: ${resolution.resolvedCount} of ${resolution.total} conversations resolved or closed.`}
        >
          <defs>
            <linearGradient id="zd-gauge-gradient" x1="0" x2="1" y1="0" y2="0">
              <stop offset="0" stopColor="var(--zd-oc-1)" />
              <stop offset="0.55" stopColor="var(--zd-primary)" />
              <stop offset="1" stopColor="var(--zd-c4)" />
            </linearGradient>
          </defs>
          <g>
            {GAUGE_TICKS.map((tick, tickIndex) => (
              <line
                key={tickIndex}
                x1={tick.x1}
                y1={tick.y1}
                x2={tick.x2}
                y2={tick.y2}
                stroke="var(--zd-primary)"
                strokeWidth={2}
                strokeLinecap="round"
                opacity={tickIndex <= litTicks ? 0.85 : 0.14}
              />
            ))}
          </g>
          <path
            d={GAUGE_ARC}
            fill="none"
            stroke="var(--zd-well)"
            strokeWidth={16}
            strokeLinecap="round"
          />
          <path
            d={GAUGE_ARC}
            fill="none"
            stroke="url(#zd-gauge-gradient)"
            strokeWidth={16}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="100 100"
            strokeDashoffset={100 - ratePercent}
          />
          <circle
            cx={knobX}
            cy={knobY}
            r={10}
            fill="var(--zd-surface)"
            stroke="var(--zd-primary)"
            strokeWidth={3}
          />
          <circle cx={knobX} cy={knobY} r={4} fill="var(--zd-primary)" />
        </svg>
        <div className={styles.gaugeCenter} aria-hidden="true">
          <b>{ratePercent}%</b>
          <small>handled</small>
        </div>
      </div>

      <div className={styles.gaugeNote}>
        <h3>
          {resolution.total > 0
            ? `${formatNumber(resolution.resolvedCount)} of ${formatNumber(
                resolution.total,
              )} handled`
            : "No conversations yet"}
        </h3>
        <p>
          {resolution.total > 0
            ? "Resolved or closed conversations in this range."
            : "Resolution rate appears after your agent handles its first chat."}
        </p>
      </div>

      <div className={styles.usageBlock}>
        <div className={styles.usageHeader}>
          <span>{planLabel} plan</span>
          <span>
            {formatNumber(messagesUsed)} / {formatNumber(messagesLimit)} messages
          </span>
        </div>
        <div
          className={styles.meter}
          role="progressbar"
          aria-label="Monthly AI messages used"
          aria-valuemin={0}
          aria-valuemax={messagesLimit}
          aria-valuenow={Math.min(messagesUsed, messagesLimit)}
        >
          <span style={{ width: `${messagesPercent}%` }} />
        </div>
        <div className={styles.usageFooter}>
          <Link href={APP_ROUTES.DASHBOARD_USAGE} className={styles.paneLink}>
            View usage <ArrowRight size={14} aria-hidden="true" />
          </Link>
          <Link
            href={`${APP_ROUTES.DASHBOARD_CONVERSATIONS}?domainId=${domainId}`}
            className={styles.paneLink}
          >
            Conversations <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}

function RevenueCard({
  analytics,
  primaryRevenue,
  buckets,
  ordersLabel,
  domainId,
  range,
}: {
  analytics: DomainAnalytics;
  primaryRevenue: PrimaryRevenue;
  buckets: SeriesBucket[];
  ordersLabel: string;
  domainId: string;
  range: DashboardRange;
}) {
  const [selectedBucketStart, setSelectedBucketStart] = useState<string | null>(
    null,
  );
  const bucketButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const bucketValues = useMemo(
    () =>
      buckets.map((bucket) =>
        revenueMinorFor(bucket, primaryRevenue.currency),
      ),
    [buckets, primaryRevenue.currency],
  );
  const maxBucketValue =
    bucketValues.length > 0 ? Math.max(...bucketValues) : 0;
  const rawAxisMax = niceAxisMax(maxBucketValue);
  const axisMax = rawAxisMax > 0 ? rawAxisMax : 1;
  const averageRevenue =
    buckets.length > 0 && primaryRevenue.minor > 0
      ? primaryRevenue.minor / buckets.length
      : 0;
  const activeBucket =
    buckets.find((bucket) => bucket.startDate === selectedBucketStart) ??
    buckets[buckets.length - 1] ??
    null;
  const hasRevenue = primaryRevenue.minor > 0 && buckets.length > 0;
  const showCurrencyCode = primaryRevenue.all.length > 1;
  const otherCurrencies = primaryRevenue.others
    .map((entry) =>
      formatMoney(
        { amountMinor: entry.minor, currency: entry.currency },
        { withCode: true },
      ),
    )
    .join(" + ");

  function selectBucket(bucket: SeriesBucket) {
    setSelectedBucketStart(bucket.startDate);
  }

  function handleBucketKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    bucketIndex: number,
  ) {
    let nextIndex = bucketIndex;
    if (event.key === "ArrowRight") {
      nextIndex = Math.min(buckets.length - 1, bucketIndex + 1);
    } else if (event.key === "ArrowLeft") {
      nextIndex = Math.max(0, bucketIndex - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = buckets.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextBucket = buckets[nextIndex];
    if (!nextBucket) return;
    selectBucket(nextBucket);
    bucketButtonsRef.current[nextIndex]?.focus();
  }

  return (
    <section
      className={`${styles.pane} ${styles.revenuePane}`}
      aria-labelledby="zd-revenue-title"
    >
      <header className={styles.cardHeader}>
        <div>
          <h2 id="zd-revenue-title" className={styles.cardTitle}>
            Revenue{" "}
            <InfoHint
              text={`Paid revenue for ${analytics.from} to ${analytics.to}. Bars show ${primaryRevenue.currency.toUpperCase()}; other currencies are listed separately and never converted.`}
            />
          </h2>
          <p className={styles.cardMeta}>
            {formatMoney(
              {
                amountMinor: primaryRevenue.minor,
                currency: primaryRevenue.currency,
              },
              { withCode: showCurrencyCode },
            )}
            {otherCurrencies ? ` + ${otherCurrencies}` : ""} ·{" "}
            {formatMonthDay(analytics.from)}–{formatMonthDay(analytics.to)}
          </p>
        </div>
        <Link
          href={`${APP_ROUTES.DASHBOARD_ANALYTICS}?domainId=${domainId}&range=${range}`}
          className={styles.paneLink}
        >
          Full analytics <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </header>

      {otherCurrencies ? (
        <p className={styles.currencyNote}>
          Multiple currencies are shown separately and never converted.
        </p>
      ) : null}

      {!hasRevenue ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No paid revenue in this range yet</p>
          <p className={styles.emptyText}>
            Revenue appears when a customer completes a payment through your
            agent or a connected sales channel.
          </p>
        </div>
      ) : (
        <div className={styles.revenueBody}>
          <div className={styles.chartLegend}>
            <span>Bars: {primaryRevenue.currency.toUpperCase()}</span>
            <span>
              {formatNumber(analytics.totals.conversations)} conversations ·{" "}
              {formatNumber(analytics.totals.payments)}{" "}
              {ordersLabel.toLowerCase()}
            </span>
          </div>

          <div className={styles.chartBody}>
            <div className={styles.chartYAxis} aria-hidden="true">
              {Array.from({ length: 5 }, (_, tickIndex) => (
                <span
                  key={tickIndex}
                  className={styles.chartYAxisLabel}
                  style={{ top: `${(tickIndex / 4) * 100}%` }}
                >
                  {formatCompactMoney(
                    axisMax * (1 - tickIndex / 4),
                    primaryRevenue.currency,
                  )}
                </span>
              ))}
            </div>

            <div className={styles.chartMain}>
              <div className={styles.chartPlot}>
                <div className={styles.chartGrid} aria-hidden="true">
                  {Array.from({ length: 5 }, (_, tickIndex) => (
                    <span key={tickIndex} className={styles.chartGridLine} />
                  ))}
                </div>
                {averageRevenue > 0 ? (
                  <div
                    className={styles.averageLine}
                    style={{
                      top: `${100 - (averageRevenue / axisMax) * 100}%`,
                    }}
                    aria-hidden="true"
                  >
                    <span>
                      avg{" "}
                      {formatCompactMoney(
                        averageRevenue,
                        primaryRevenue.currency,
                      )}
                    </span>
                  </div>
                ) : null}
                <div
                  className={styles.chartBars}
                  style={
                    {
                      "--zd-bucket-count": String(Math.max(1, buckets.length)),
                    } as CSSProperties
                  }
                  role="group"
                  aria-label={`Revenue by period in ${primaryRevenue.currency.toUpperCase()}. Use arrow keys to read each period.`}
                >
                  {buckets.map((bucket, bucketIndex) => {
                    const value = bucketValues[bucketIndex] ?? 0;
                    const isActive =
                      bucket.startDate === activeBucket?.startDate;
                    const heightPercent =
                      axisMax > 0
                        ? Math.max(0, Math.min(100, (value / axisMax) * 100))
                        : 0;
                    return (
                      <button
                        key={bucket.startDate}
                        ref={(element) => {
                          bucketButtonsRef.current[bucketIndex] = element;
                        }}
                        type="button"
                        tabIndex={isActive ? 0 : -1}
                        aria-label={`${bucket.fullLabel}: ${formatMoney(
                          {
                            amountMinor: value,
                            currency: primaryRevenue.currency,
                          },
                          { withCode: showCurrencyCode },
                        )} revenue, ${bucket.conversations} conversations`}
                        onPointerEnter={() => selectBucket(bucket)}
                        onFocus={() => selectBucket(bucket)}
                        onClick={() => selectBucket(bucket)}
                        onKeyDown={(event) =>
                          handleBucketKeyDown(event, bucketIndex)
                        }
                        className={styles.chartBarButton}
                      >
                        <span className={styles.chartBarTrack}>
                          <span
                            className={
                              isActive
                                ? styles.chartBarActive
                                : styles.chartBarFill
                            }
                            style={{ height: `${heightPercent}%` }}
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className={styles.chartLabels}
                style={
                  {
                    "--zd-bucket-count": String(Math.max(1, buckets.length)),
                  } as CSSProperties
                }
                aria-hidden="true"
              >
                {buckets.map((bucket) => (
                  <span
                    key={bucket.startDate}
                    className={
                      bucket.startDate === activeBucket?.startDate
                        ? styles.chartLabelActive
                        : styles.chartLabel
                    }
                  >
                    {bucket.label}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className={styles.chartDetail} aria-live="polite">
            {activeBucket ? (
              <>
                <b>{activeBucket.fullLabel}</b>
                <span>
                  {formatMoney(
                    {
                      amountMinor: revenueMinorFor(
                        activeBucket,
                        primaryRevenue.currency,
                      ),
                      currency: primaryRevenue.currency,
                    },
                    { withCode: showCurrencyCode },
                  )}
                </span>
                <span>
                  {formatNumber(activeBucket.conversations)} conversations
                </span>
                <span>{formatNumber(activeBucket.leads)} leads</span>
                <span>
                  {formatNumber(activeBucket.payments)}{" "}
                  {ordersLabel.toLowerCase()}
                </span>
              </>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

function HeatmapCard({
  weeks,
  ordersLabel,
}: {
  weeks: HeatmapWeek[];
  ordersLabel: string;
}) {
  const [heatmapMetric, setHeatmapMetric] =
    useState<HeatmapMetric>("conversations");
  const [selectedDayDate, setSelectedDayDate] = useState<string | null>(null);
  const dayButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const allDays = useMemo(
    () =>
      weeks.flatMap((week) =>
        week.days.filter((day): day is HeatmapDay => day !== null),
      ),
    [weeks],
  );
  const dayIndexByDate = useMemo(
    () => new Map(allDays.map((day, dayIndex) => [day.date, dayIndex])),
    [allDays],
  );
  const summary = useMemo(
    () => summarizeHeatmap(weeks, heatmapMetric),
    [weeks, heatmapMetric],
  );
  const selectedDay =
    allDays.find((day) => day.date === selectedDayDate) ??
    allDays[allDays.length - 1] ??
    null;
  const metricLabel =
    heatmapMetric === "orders" ? ordersLabel : "Conversations";

  function selectDay(day: HeatmapDay) {
    setSelectedDayDate(day.date);
  }

  function handleHeatmapKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    day: HeatmapDay,
  ) {
    const currentIndex = dayIndexByDate.get(day.date);
    if (currentIndex === undefined || allDays.length === 0) return;
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") {
      nextIndex = Math.min(allDays.length - 1, currentIndex + 7);
    } else if (event.key === "ArrowLeft") {
      nextIndex = Math.max(0, currentIndex - 7);
    } else if (event.key === "ArrowDown") {
      nextIndex = Math.min(allDays.length - 1, currentIndex + 1);
    } else if (event.key === "ArrowUp") {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = allDays.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextDay = allDays[nextIndex];
    if (!nextDay) return;
    selectDay(nextDay);
    dayButtonsRef.current.get(nextDay.date)?.focus();
  }

  return (
    <section
      className={`${styles.pane} ${styles.activityPane}`}
      aria-labelledby="zd-activity-title"
    >
      <header className={styles.cardHeader}>
        <div>
          <h2 id="zd-activity-title" className={styles.cardTitle}>
            Activity{" "}
            <InfoHint text="Daily conversations and orders across the selected range. Each cell is one UTC day; darker cells are busier." />
          </h2>
          <p className={styles.cardMeta}>
            {summary.busiest
              ? `Busiest: ${summary.busiest.day.fullLabel} · ${formatNumber(
                  summary.busiest.value,
                )} ${metricLabel.toLowerCase()}`
              : `No ${metricLabel.toLowerCase()} recorded in this range yet.`}
          </p>
        </div>
        <div
          className={styles.segmented}
          role="group"
          aria-label="Activity metric"
        >
          {(["conversations", "orders"] as const).map((metric) => (
            <button
              key={metric}
              type="button"
              aria-pressed={heatmapMetric === metric}
              onClick={() => setHeatmapMetric(metric)}
              className={`${styles.segmentedItem} ${
                heatmapMetric === metric ? styles.segmentedItemActive : ""
              }`}
            >
              {metric === "orders" ? ordersLabel : "Conversations"}
            </button>
          ))}
        </div>
      </header>

      {weeks.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No activity data yet</p>
          <p className={styles.emptyText}>
            Daily activity will appear once conversations or orders are
            recorded.
          </p>
        </div>
      ) : (
        <div className={styles.heatmapFrame}>
          <div className={styles.heatmapScroll}>
            <div
              className={styles.heatmapGrid}
              style={{
                gridTemplateColumns: `auto repeat(${weeks.length}, minmax(16px, 1fr))`,
              }}
            >
              {WEEKDAY_LABELS.map((weekdayLabel, weekdayIndex) => (
                <span
                  key={weekdayLabel}
                  className={styles.weekdayLabel}
                  style={{ gridColumn: 1, gridRow: weekdayIndex + 1 }}
                  aria-hidden="true"
                >
                  {weekdayLabel}
                </span>
              ))}
              {weeks.map((week, weekIndex) =>
                week.days.map((day, weekdayIndex) => {
                  if (!day) {
                    return (
                      <span
                        key={`${week.label}-empty-${weekdayIndex}`}
                        className={styles.heatmapEmpty}
                        style={{
                          gridColumn: weekIndex + 2,
                          gridRow: weekdayIndex + 1,
                        }}
                        aria-hidden="true"
                      />
                    );
                  }
                  const value =
                    heatmapMetric === "orders" ? day.orders : day.conversations;
                  const level = heatLevel(value, summary.max);
                  const isActive = selectedDay?.date === day.date;
                  return (
                    <button
                      key={day.date}
                      ref={(element) => {
                        if (element) {
                          dayButtonsRef.current.set(day.date, element);
                        } else {
                          dayButtonsRef.current.delete(day.date);
                        }
                      }}
                      type="button"
                      className={styles.heatmapCell}
                      data-level={level}
                      data-active={isActive ? "true" : undefined}
                      aria-label={`${day.fullLabel}: ${value} ${metricLabel.toLowerCase()}`}
                      aria-current={isActive ? "date" : undefined}
                      tabIndex={isActive ? 0 : -1}
                      style={{
                        gridColumn: weekIndex + 2,
                        gridRow: weekdayIndex + 1,
                      }}
                      onPointerEnter={() => selectDay(day)}
                      onFocus={() => selectDay(day)}
                      onClick={() => selectDay(day)}
                      onKeyDown={(event) => handleHeatmapKeyDown(event, day)}
                    />
                  );
                }),
              )}
            </div>
          </div>
        </div>
      )}

      <div className={styles.heatmapFooter}>
        <div className={styles.chartDetail} aria-live="polite">
          {selectedDay ? (
            <>
              <b>{selectedDay.fullLabel}</b>
              <span>
                {formatNumber(
                  heatmapMetric === "orders"
                    ? selectedDay.orders
                    : selectedDay.conversations,
                )}{" "}
                {metricLabel.toLowerCase()}
              </span>
              {heatmapMetric === "orders" ? (
                <span>
                  {formatNumber(selectedDay.conversations)} conversations
                </span>
              ) : (
                <span>
                  {formatNumber(selectedDay.orders)} {ordersLabel.toLowerCase()}
                </span>
              )}
            </>
          ) : null}
        </div>
        <div className={styles.heatLegend} aria-hidden="true">
          <span>0</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <i
              key={level}
              className={styles.heatLegendSwatch}
              data-level={level}
            />
          ))}
          <span>{summary.max > 0 ? formatNumber(summary.max) : "0"}</span>
        </div>
      </div>
    </section>
  );
}

function StatusCard({
  statusRows,
  total,
  domainId,
}: {
  statusRows: StatusBreakdownRow[];
  total: number;
  domainId: string;
}) {
  const [focusedStatusKey, setFocusedStatusKey] = useState<string | null>(null);
  let accumulated = 0;
  const segments = statusRows
    .filter((row) => row.count > 0)
    .map((row) => {
      const length = total > 0 ? (row.count / total) * 100 : 0;
      const segment = { ...row, start: accumulated, length };
      accumulated += length;
      return segment;
    });
  const focusedRow =
    statusRows.find((row) => row.key === focusedStatusKey) ?? null;
  const centerValue = focusedRow
    ? `${Math.round(focusedRow.share * 100)}%`
    : formatNumber(total);
  const centerLabel = focusedRow ? focusedRow.label : "conversations";
  const ariaSummary = statusRows
    .map((row) => `${row.count} ${row.label.toLowerCase()}`)
    .join(", ");

  return (
    <section
      className={`${styles.pane} ${styles.statusPane}`}
      aria-labelledby="zd-status-title"
    >
      <header className={styles.cardHeader}>
        <div>
          <h2 id="zd-status-title" className={styles.cardTitle}>
            Conversation status{" "}
            <InfoHint text="How conversations in this range are currently split between active, escalated, resolved and closed." />
          </h2>
          <p className={styles.cardMeta}>
            {formatNumber(total)} conversations
          </p>
        </div>
      </header>

      {total === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>No conversations yet</p>
          <p className={styles.emptyText}>
            Status breakdown appears once visitors start chatting.
          </p>
        </div>
      ) : (
        <div className={styles.statusBody}>
          <div className={styles.donutWrap}>
            <svg
              viewBox="0 0 160 160"
              className={styles.donutSvg}
              role="img"
              aria-label={`Conversation status: ${ariaSummary}.`}
            >
              <circle
                cx="80"
                cy="80"
                r="62"
                fill="none"
                stroke="var(--zd-well)"
                strokeWidth="20"
              />
              {segments.map((segment) => {
                const gap = segments.length > 1 ? 1.4 : 0;
                const visibleLength = Math.max(0, segment.length - gap);
                const isFocused =
                  focusedStatusKey === null ||
                  focusedStatusKey === segment.key;
                return (
                  <circle
                    key={segment.key}
                    cx="80"
                    cy="80"
                    r="62"
                    fill="none"
                    strokeWidth="20"
                    stroke={statusColorVar(segment.key)}
                    pathLength={100}
                    strokeDasharray={`${visibleLength} ${
                      100 - visibleLength
                    }`}
                    strokeDashoffset={-segment.start}
                    transform="rotate(-90 80 80)"
                    style={{
                      opacity: isFocused ? 1 : 0.3,
                      transition: "opacity .2s",
                    }}
                  />
                );
              })}
            </svg>
            <div className={styles.donutCenter} aria-live="polite">
              <b>{centerValue}</b>
              <small>{centerLabel}</small>
            </div>
          </div>
          <ul className={styles.statusList}>
            {statusRows.map((row) => {
              const isFocused = focusedStatusKey === row.key;
              return (
                <li key={row.key}>
                  <button
                    type="button"
                    aria-pressed={isFocused}
                    aria-label={`${row.label}: ${formatNumber(
                      row.count,
                    )} conversations, ${Math.round(row.share * 100)}%`}
                    className={`${styles.statusRow} ${
                      focusedStatusKey !== null && !isFocused
                        ? styles.statusRowDim
                        : ""
                    }`}
                    onPointerEnter={() => setFocusedStatusKey(row.key)}
                    onPointerLeave={() => setFocusedStatusKey(null)}
                    onFocus={() => setFocusedStatusKey(row.key)}
                    onBlur={() => setFocusedStatusKey(null)}
                    onClick={() =>
                      setFocusedStatusKey((current) =>
                        current === row.key ? null : row.key,
                      )
                    }
                  >
                    <span
                      className={styles.statusSwatch}
                      style={{ background: statusColorVar(row.key) }}
                      aria-hidden="true"
                    />
                    <span className={styles.statusLabel}>{row.label}</span>
                    <b>{formatNumber(row.count)}</b>
                    <small>{Math.round(row.share * 100)}%</small>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <footer className={styles.cardFooter}>
        <Link
          href={`${APP_ROUTES.DASHBOARD_CONVERSATIONS}?domainId=${domainId}`}
          className={styles.paneLink}
        >
          View conversations <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </footer>
    </section>
  );
}

export function OverviewDashboard({
  domains,
  selectedDomainId,
  range,
  analytics,
  conversationsToday,
  usage,
  planLabel,
}: OverviewDashboardProps) {
  const router = useRouter();
  const [isNavigating, startNavigation] = useTransition();
  const [exported, setExported] = useState(false);
  const selectedDomain =
    domains.find((domain) => domain.id === selectedDomainId) ?? domains[0];
  const businessConfig = getBusinessTypeConfig(selectedDomain?.businessType);
  const labels = businessConfig.labels;
  const primaryRevenue = useMemo(
    () => getPrimaryRevenue(analytics.totals.revenueByCurrency),
    [analytics.totals.revenueByCurrency],
  );
  const buckets = useMemo(
    () => groupSeries(analytics.series, 10),
    [analytics.series],
  );
  const heatmapWeeks = useMemo(
    () => buildActivityHeatmap(analytics.series).weeks,
    [analytics.series],
  );
  const statusRows = useMemo(
    () =>
      buildStatusBreakdown(
        analytics.conversationsByStatus,
        analytics.totals.conversations,
      ),
    [analytics.conversationsByStatus, analytics.totals.conversations],
  );
  const resolution = useMemo(
    () =>
      getResolutionStats(
        analytics.conversationsByStatus,
        analytics.totals.conversations,
      ),
    [analytics.conversationsByStatus, analytics.totals.conversations],
  );
  const recentDomains = useMemo(
    () =>
      [...domains]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, 5),
    [domains],
  );

  if (!selectedDomain) return null;

  const showCurrencyCode = primaryRevenue.all.length > 1;
  const revenueSeries = buckets.map((bucket) =>
    revenueMinorFor(bucket, primaryRevenue.currency),
  );
  const conversationSeries = buckets.map((bucket) => bucket.conversations);
  const leadSeries = buckets.map((bucket) => bucket.leads);
  const leadShare =
    analytics.totals.conversations > 0
      ? analytics.totals.leads / analytics.totals.conversations
      : 0;
  const otherCurrencies = primaryRevenue.others
    .map((entry) =>
      formatMoney(
        { amountMinor: entry.minor, currency: entry.currency },
        { withCode: true },
      ),
    )
    .join(" + ");
  const revenueSub =
    primaryRevenue.minor > 0
      ? primaryRevenue.others.length > 0
        ? `Plus ${otherCurrencies}`
        : `${formatNumber(analytics.totals.paidPayments)} paid payments`
      : "No paid revenue in this range";
  const usesBookings = businessConfig.showBookings;
  const actionLabel = usesBookings
    ? labels.bookings
    : `Paid ${labels.orders.toLowerCase()}`;
  const actionValue = usesBookings
    ? analytics.totals.confirmedBookings
    : analytics.totals.paidPayments;
  const actionTotal = usesBookings
    ? analytics.totals.bookings
    : analytics.totals.payments;
  const actionHref = `${
    usesBookings ? APP_ROUTES.DASHBOARD_BOOKINGS : APP_ROUTES.DASHBOARD_ORDERS
  }?domainId=${selectedDomain.id}`;

  const kpiTiles: Array<{
    label: string;
    tip: string;
    value: string;
    sub: string;
    href: string;
    more: string;
    tone: string;
    visual: ReactNode;
  }> = [
    {
      label: "Conversations",
      tip: "Conversations created in the selected range. The sub-line counts conversations created today for this domain.",
      value: formatNumber(analytics.totals.conversations),
      sub: `${formatNumber(conversationsToday)} today for this domain`,
      href: `${APP_ROUTES.DASHBOARD_CONVERSATIONS}?domainId=${selectedDomain.id}`,
      more: "Open conversations",
      tone: styles.toneSky ?? "",
      visual: <MiniBars values={conversationSeries} />,
    },
    {
      label: "Revenue",
      tip: "Paid revenue in the selected range. Multiple currencies are listed separately and never converted.",
      value: formatMoney(
        {
          amountMinor: primaryRevenue.minor,
          currency: primaryRevenue.currency,
        },
        { withCode: showCurrencyCode },
      ),
      sub: revenueSub,
      href: `${APP_ROUTES.DASHBOARD_ANALYTICS}?domainId=${selectedDomain.id}&range=${range}`,
      more: "View analytics",
      tone: styles.toneMint ?? "",
      visual: <Sparkline values={revenueSeries} />,
    },
    {
      label: "Leads captured",
      tip: "Leads captured by your agent from conversations in this range.",
      value: formatNumber(analytics.totals.leads),
      sub: `${Math.round(leadShare * 100)}% of conversations`,
      href: `${APP_ROUTES.DASHBOARD_CONVERSATIONS}?domainId=${selectedDomain.id}`,
      more: "Open conversations",
      tone: styles.toneLemon ?? "",
      visual: <MiniBars values={leadSeries} />,
    },
    {
      label: actionLabel,
      tip: usesBookings
        ? "Confirmed bookings in this range, out of all bookings created."
        : `Paid ${labels.orders.toLowerCase()} in this range, out of all recorded payments.`,
      value: formatNumber(actionValue),
      sub: `${formatNumber(actionTotal)} total`,
      href: actionHref,
      more: `View ${usesBookings ? labels.bookings.toLowerCase() : labels.orders.toLowerCase()}`,
      tone: styles.toneCoral ?? "",
      visual: (
        <MiniRing share={actionTotal > 0 ? actionValue / actionTotal : 0} />
      ),
    },
  ];

  function navigateTo(domainId: string, nextRange: DashboardRange) {
    const params = new URLSearchParams({
      domainId,
      range: nextRange,
    });
    startNavigation(() => {
      router.push(`${APP_ROUTES.DASHBOARD}?${params.toString()}`);
    });
  }

  function handleExport() {
    const csv = buildDashboardExportCsv({
      domainName: selectedDomain?.name ?? "domain",
      range,
      analytics,
    });
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const downloadLink = document.createElement("a");
    downloadLink.href = url;
    downloadLink.download = `ziyarn-${selectedDomain?.slug ?? "overview"}-${range}d.csv`;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    downloadLink.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExported(true);
    window.setTimeout(() => setExported(false), 1600);
  }

  return (
    <div className={styles.zd} aria-busy={isNavigating}>
      <header className={styles.pageHeader}>
        <div className={styles.headerCopy}>
          <p className={styles.eyebrow}>Workspace overview</p>
          <h1 className={styles.title}>Overview</h1>
          <p className={styles.subtitle}>
            {selectedDomain.name} · {DASHBOARD_RANGE_LABELS[range]} ·{" "}
            {formatMonthDay(analytics.from)}–{formatMonthDay(analytics.to)}
          </p>
        </div>

        <div className={styles.controls}>
          <label className={styles.domainPicker}>
            <span className={styles.srOnly}>Selected domain</span>
            <Globe size={15} aria-hidden="true" />
            <select
              value={selectedDomain.id}
              onChange={(event) =>
                navigateTo(event.target.value, range)
              }
              disabled={isNavigating}
              className={styles.domainSelect}
            >
              {domains.map((domain) => (
                <option key={domain.id} value={domain.id}>
                  {domain.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>

          <nav className={styles.segmented} aria-label="Date range">
            {DASHBOARD_RANGES.map((option) => {
              const isCurrent = option === range;
              return (
                <Link
                  key={option}
                  href={dashboardHref(selectedDomain.id, option)}
                  aria-current={isCurrent ? "true" : undefined}
                  aria-label={DASHBOARD_RANGE_LABELS[option]}
                  className={`${styles.segmentedItem} ${
                    isCurrent ? styles.segmentedItemActive : ""
                  }`}
                >
                  {option}d
                </Link>
              );
            })}
          </nav>

          <Link
            href={`${APP_ROUTES.DASHBOARD_CONVERSATIONS}?domainId=${selectedDomain.id}`}
            className={styles.btn}
          >
            <MessagesSquare size={16} aria-hidden="true" />
            Conversations
          </Link>

          <button type="button" className={styles.btnInk} onClick={handleExport}>
            {exported ? (
              <Check size={16} aria-hidden="true" />
            ) : (
              <Download size={16} aria-hidden="true" />
            )}
            {exported ? "Exported" : "Export CSV"}
          </button>

          {isNavigating ? (
            <span className={styles.loadingNote} role="status">
              Updating overview…
            </span>
          ) : null}
        </div>
      </header>

      <div className={styles.kpiGrid} role="region" aria-label="Key figures">
        {kpiTiles.map((tile) => (
          <KpiTile key={tile.label} {...tile} />
        ))}
      </div>

      <div className={styles.topGrid}>
        <ResolutionPane
          resolution={resolution}
          usage={usage}
          planLabel={planLabel}
          domainId={selectedDomain.id}
        />
        <RevenueCard
          analytics={analytics}
          primaryRevenue={primaryRevenue}
          buckets={buckets}
          ordersLabel={labels.orders}
          domainId={selectedDomain.id}
          range={range}
        />
      </div>

      <div className={styles.bottomGrid}>
        <HeatmapCard weeks={heatmapWeeks} ordersLabel={labels.orders} />
        <StatusCard
          statusRows={statusRows}
          total={resolution.total}
          domainId={selectedDomain.id}
        />
      </div>

      <div className={styles.footerGrid}>
        <section
          className={`${styles.pane} ${styles.domainsPane}`}
          aria-labelledby="zd-domains-title"
        >
          <header className={styles.cardHeader}>
            <div>
              <h2 id="zd-domains-title" className={styles.cardTitle}>
                Recent domains
              </h2>
              <p className={styles.cardMeta}>
                The domains powering this workspace.
              </p>
            </div>
            <Link
              href={APP_ROUTES.DASHBOARD_DOMAINS}
              className={styles.paneLink}
            >
              All domains <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </header>
          <ul className={styles.domainList}>
            {recentDomains.map((domain) => {
              const domainBusiness = getBusinessTypeConfig(
                domain.businessType,
              );
              const isSelected = domain.id === selectedDomain.id;
              return (
                <li key={domain.id}>
                  <Link
                    href={dashboardHref(domain.id, range)}
                    aria-current={isSelected ? "true" : undefined}
                    className={`${styles.domainRow} ${
                      isSelected ? styles.domainRowActive : ""
                    }`}
                  >
                    <DomainLogo
                      name={domain.name}
                      logoUrl={domain.logoUrl}
                      size="sm"
                    />
                    <span className={styles.domainMeta}>
                      <b className={styles.domainName}>{domain.name}</b>
                      <small className={styles.domainSub}>
                        {domainBusiness.label} · created{" "}
                        {formatCreatedDate(domain.createdAt)}
                      </small>
                    </span>
                    <span className={styles.planPill}>{domain.planLabel}</span>
                    <ArrowRight
                      size={15}
                      className={styles.domainArrow}
                      aria-hidden="true"
                    />
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>

        <section
          className={`${styles.pane} ${styles.actionsPane}`}
          aria-labelledby="zd-actions-title"
        >
          <header className={styles.cardHeader}>
            <div>
              <h2 id="zd-actions-title" className={styles.cardTitle}>
                Quick actions
              </h2>
              <p className={styles.cardMeta}>Common next steps.</p>
            </div>
          </header>
          <div className={styles.actionList}>
            <Link href={APP_ROUTES.DASHBOARD_DOMAINS} className={styles.actionRow}>
              <Globe size={17} aria-hidden="true" />
              <span className={styles.actionCopy}>
                <b>Create a domain</b>
                <small>Launch another helpdesk</small>
              </span>
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
            <Link href={APP_ROUTES.DASHBOARD_AGENTS} className={styles.actionRow}>
              <Bot size={17} aria-hidden="true" />
              <span className={styles.actionCopy}>
                <b>Create an agent</b>
                <small>Configure a new AI agent</small>
              </span>
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
            <Link
              href={APP_ROUTES.DASHBOARD_KNOWLEDGE}
              className={styles.actionRow}
            >
              <BookOpen size={17} aria-hidden="true" />
              <span className={styles.actionCopy}>
                <b>Add to knowledge base</b>
                <small>Teach your agent your business</small>
              </span>
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </div>
        </section>
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">
        {exported ? "CSV export downloaded." : ""}
      </span>
    </div>
  );
}
