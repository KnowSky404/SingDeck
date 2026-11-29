import type { RuntimeSample } from "@/api/runtime";

export type SeriesKey = "memory" | "goroutines" | "connectionsIn" | "connectionsOut" | "up" | "down";
export type ChartPoint = { time: number } & Partial<Record<SeriesKey, number>>;

export function runtimeChartPoints(samples: readonly RuntimeSample[]): ChartPoint[] {
  const points: ChartPoint[] = [];
  for (const sample of samples) {
    const previous = points.at(-1);
    if (previous && sample.gapBefore) {
      points.push({ time: (previous.time + sample.time) / 2 });
    }
    points.push({
      ...sample,
      memory: sample.memory > 0n ? Number(sample.memory) : undefined,
    });
  }
  return points;
}
