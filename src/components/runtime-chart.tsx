import { useCallback, useRef, type ReactNode } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ChartPoint, SeriesKey } from "./runtime-chart-data";
import type { Translate } from "@/lib/i18n";
import { EmptyState, Panel } from "@/components/shared";

type Series = { key: SeriesKey; label: string };

function isIsolatedPoint(points: ChartPoint[], index: number, key: SeriesKey) {
  return points[index]?.[key] !== undefined &&
    points[index - 1]?.[key] === undefined &&
    points[index + 1]?.[key] === undefined;
}

const seriesStyles = [
  { color: "var(--chart-1)", dash: undefined },
  { color: "var(--chart-2)", dash: "5 3" },
];

function SeriesMarker({ seriesIndex, x, y }: { seriesIndex: number; x: number; y: number }) {
  const { color } = seriesStyles[seriesIndex];
  return seriesIndex === 0
    ? <circle cx={x} cy={y} r={2.75} fill={color} />
    : <rect x={x - 4.5} y={y - 4.5} width={9} height={9} fill="none" stroke={color} strokeWidth={1.5} />;
}

export function RuntimeChart({
  title,
  points,
  series,
  format,
  chartTime,
  t,
  children,
}: {
  title: string;
  points: ChartPoint[];
  series: readonly Series[];
  format: (value: number) => string;
  chartTime: Intl.DateTimeFormat;
  t: Translate;
  children?: ReactNode;
}) {
  const hasData = points.some((point) => series.some(({ key }) => point[key] !== undefined));
  const region = useRef<HTMLElement>(null);
  const chartFrame = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) region.current?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <Panel title={<h3>{t(title)}</h3>}>
      <section ref={region} tabIndex={-1} aria-label={t(title)}>
        {hasData ? (
          <>
            <div ref={chartFrame} className="chart-frame">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <LineChart title={t(title)} data={points} margin={{ top: 7, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
                  <XAxis
                    type="number"
                    dataKey="time"
                    domain={["dataMin", "dataMax"]}
                    tickFormatter={(value: number) => chartTime.format(value)}
                    minTickGap={26}
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  />
                  <YAxis
                    tickFormatter={format}
                    width={68}
                    axisLine={false}
                    tickLine={false}
                    allowDecimals={false}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                  />
                  <Tooltip
                    labelFormatter={(value) => chartTime.format(Number(value))}
                    formatter={(value) => format(Number(value))}
                    contentStyle={{
                      background: "var(--card)",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      color: "var(--foreground)",
                    }}
                  />
                  {series.map(({ key, label }, seriesIndex) => {
                    const { color, dash } = seriesStyles[seriesIndex];
                    return (
                      <Line
                        key={key}
                        type="linear"
                        name={t(label)}
                        dataKey={key}
                        stroke={color}
                        strokeWidth={2}
                        strokeDasharray={dash}
                        dot={points.some((_, index) => isIsolatedPoint(points, index, key))
                          ? ({ index, cx, cy }) => {
                            if (!isIsolatedPoint(points, index, key) || cx === undefined || cy === undefined) return null;
                            return <SeriesMarker seriesIndex={seriesIndex} x={cx} y={cy} />;
                          }
                          : false}
                        activeDot={({ cx, cy }) => cx === undefined || cy === undefined
                          ? null
                          : <SeriesMarker seriesIndex={seriesIndex} x={cx} y={cy} />}
                        connectNulls={false}
                        isAnimationActive={false}
                      />
                    );
                  })}
                </LineChart>
              </ResponsiveContainer>
            </div>
            {series.length > 1 && (
              <div className="chart-legend flex-wrap">
                {series.map(({ key, label }, index) => (
                  <span key={key}>
                    <svg width="32" height="12" aria-hidden="true" focusable="false">
                      <SeriesMarker seriesIndex={index} x={6} y={6} />
                      <line
                        x1="15"
                        x2="32"
                        y1="6"
                        y2="6"
                        stroke={seriesStyles[index].color}
                        strokeWidth={2}
                        strokeDasharray={seriesStyles[index].dash}
                      />
                    </svg>
                    {t(label)}
                  </span>
                ))}
              </div>
            )}
          </>
        ) : (
          <EmptyState title="No samples in this window" description="The core has not reported these measurements in this window." />
        )}
      </section>
      {children}
    </Panel>
  );
}
