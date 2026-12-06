import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Component,
  type JSX,
  For,
  Show,
} from "solid-js";
import { Meta, Title } from "@solidjs/meta";
import { createQuery } from "@tanstack/solid-query";
import * as d3 from "d3";
import type {
  CategoryEntry,
  GoiStats,
  Graph,
  LbHistoryResponse,
  LbHistoryDay,
  SavedGraphResponse,
  ReviewerEntry,
} from "./types";
import "./App.css";

const STARDUST_TIERS = [
  { min: 0, max: 900, label: "0–900", rate: 0.2 },
  { min: 900, max: 1500, label: "900–1500", rate: 0.3 },
  { min: 1500, max: 2100, label: "1500–2100", rate: 0.35 },
  { min: 2100, max: Infinity, label: "2100+", rate: 0.4 },
] as const;

const PALETTE = [
  "#89b4fa",
  "#f38ba8",
  "#a6e3a1",
  "#f9e2af",
  "#cba6f7",
  "#94e2d5",
  "#fab387",
  "#74c7ec",
  "#f5c2e7",
  "#eba0ac",
  "#b4befe",
  "#f2cdcd",
  "#bac2de",
  "#a6adc8",
] as const;

type LockStats = {
  lockedIn: number;
  lockedOut: number;
};

const LOCKED_IN_THRESHOLD = 30;

// Count graph days at/above the lock-in threshold and below it for every
// reviewer we know about. Reviewers absent from a day count as 0 reviews, so
// a day with no activity is a locked-out day.
const computeLockStats = (
  graph: Graph,
  reviewers: Iterable<string>,
): Map<string, LockStats> => {
  const stats = new Map<string, LockStats>();
  for (const reviewer of reviewers) {
    stats.set(reviewer, { lockedIn: 0, lockedOut: 0 });
  }
  for (const day of graph.dates) {
    const reviewsByReviewer = new Map<string, number>();
    for (const entry of day.reviewers) {
      reviewsByReviewer.set(entry.reviewer, entry.reviews);
    }
    for (const [reviewer, stat] of stats) {
      const reviews = reviewsByReviewer.get(reviewer) ?? 0;
      if (reviews >= LOCKED_IN_THRESHOLD) stat.lockedIn += 1;
      else stat.lockedOut += 1;
    }
  }
  return stats;
};

const DEFAULT_HIDDEN = ["hardware"];
const isShartHost = (): boolean =>
  typeof window !== "undefined" &&
  window.location.hostname === "shart.gizzy.gay";
const isDefaultHidden = (type: string): boolean =>
  isShartHost()
    ? !type.toLowerCase().includes("hardware")
    : DEFAULT_HIDDEN.some((p) => type.toLowerCase().includes(p));

const parseGraphDate = (str: string): Date | null => {
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return new Date(+iso[1], +iso[2] - 1, +iso[3]);
  const md = str.match(/^(\d{1,2})\/(\d{1,2})/);
  if (md) return new Date(new Date().getFullYear(), +md[1] - 1, +md[2]);
  const ts = Date.parse(str);
  if (!isNaN(ts)) return new Date(ts);
  return null;
};

const formatDayMonth = (d: Date): string =>
  `${d.getDate()}/${d.getMonth() + 1}`;
const ReviewChart: Component<{ graph: Graph }> = (props) => {
  const [hovered, setHovered] = createSignal<number | null>(null);
  const totals = (): { reviewer: string; reviews: number }[] => {
    const map = new Map<string, number>();
    for (const day of props.graph.dates) {
      for (const entry of day.reviewers) {
        map.set(entry.reviewer, (map.get(entry.reviewer) ?? 0) + entry.reviews);
      }
    }
    return [...map.entries()]
      .map(([reviewer, reviews]) => ({ reviewer, reviews }))
      .sort((a, b) => b.reviews - a.reviews);
  };

  const maxReviews = (): number =>
    Math.max(1, ...totals().map((r) => r.reviews));

  const dateRange = (): string => {
    if (props.graph.dates.length === 0) return "";
    const tryFormat = (s: string) => {
      const d = parseGraphDate(s);
      return d
        ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : s;
    };
    const f = tryFormat(props.graph.dates[0].date);
    const l = tryFormat(props.graph.dates[props.graph.dates.length - 1].date);
    return `${f} – ${l}`;
  };

  return (
    <div class="review-chart">
      <div class="chart-subtitle">{dateRange()}</div>
      <For each={totals()}>
        {(entry, i) => (
          <div
            class="review-row"
            onMouseEnter={() => setHovered(i())}
            onMouseLeave={() => setHovered(null)}
          >
            <a
              href={"https://stardance.hackclub.com/@" + entry.reviewer}
              class="review-name"
            >
              {entry.reviewer}
            </a>
            <div class="review-bar-track">
              <div
                class="review-bar"
                style={{ width: `${(entry.reviews / maxReviews()) * 100}%` }}
              />
            </div>
            <span class="review-count">{entry.reviews}</span>
            <Show when={hovered() === i()}>
              <div class="review-tooltip">
                <div class="tooltip-title">{entry.reviewer}</div>
                <div class="tooltip-row">
                  <span>Total devlog reviews</span>
                  <strong>{entry.reviews}</strong>
                </div>
                <div class="tooltip-row">
                  <span>Period</span>
                  <strong>{dateRange()}</strong>
                </div>
              </div>
            </Show>
          </div>
        )}
      </For>
    </div>
  );
};

const CategoriesPieChart: Component<{
  categories: CategoryEntry[];
  hidden: Set<string>;
  overrides: Set<string>;
  onToggle: (type: string) => void;
}> = (props) => {
  let containerRef!: HTMLDivElement;
  let svgRef!: SVGSVGElement;
  const [hovered, setHovered] = createSignal<{
    type: string;
    count: number;
    percent: number;
    x: number;
    y: number;
  } | null>(null);

  const isVisible = (type: string) => {
    if (props.overrides.has(type)) return true;
    if (props.hidden.has(type)) return false;
    return !isDefaultHidden(type);
  };

  const filtered = createMemo(() => {
    const cats = props.categories.filter(
      (c) => c.type.toLowerCase() !== "all types",
    );
    const list = cats.length > 0 ? cats : props.categories;
    return [...list].sort((a, b) => b.count - a.count);
  });

  const visibleData = createMemo(() =>
    filtered().filter((c) => isVisible(c.type)),
  );
  const total = createMemo(() =>
    visibleData().reduce((s, c) => s + c.count, 0),
  );

  const colorScale = createMemo(() => {
    const cats = filtered();
    return d3
      .scaleOrdinal<string, string>()
      .domain(cats.map((c) => c.type))
      .range(PALETTE as unknown as string[]);
  });

  const draw = () => {
    if (!containerRef || !svgRef) return;
    const data = visibleData();
    const width = containerRef.clientWidth || 400;
    const isMobile = width < 500;
    const height = isMobile ? 280 : 320;
    const radius = Math.min(width, height) * 0.38;
    const svg = d3.select(svgRef);
    svg.selectAll("*").remove();
    svg
      .attr("viewBox", `0 0 ${width} ${height}`)
      .attr("width", width)
      .attr("height", height);

    if (data.length === 0) {
      svg
        .append("text")
        .attr("x", width / 2)
        .attr("y", height / 2)
        .attr("text-anchor", "middle")
        .attr("fill", "#a6adc8")
        .attr("font-size", "0.85rem")
        .text("No category data");
      return;
    }

    const g = svg
      .append("g")
      .attr("transform", `translate(${width / 2},${height / 2})`);

    const pie = d3
      .pie<CategoryEntry>()
      .value((d) => d.count)
      .sort(null)
      .padAngle(0.02);
    const arc = d3
      .arc<d3.PieArcDatum<CategoryEntry>>()
      .innerRadius(0)
      .outerRadius(radius);
    const arcHover = d3
      .arc<d3.PieArcDatum<CategoryEntry>>()
      .innerRadius(0)
      .outerRadius(radius + 8);
    const labelArc = d3
      .arc<d3.PieArcDatum<CategoryEntry>>()
      .innerRadius(radius * 0.62)
      .outerRadius(radius * 0.62);

    g.selectAll("path")
      .data(pie(data))
      .enter()
      .append("path")
      .attr("d", arc as any)
      .attr("fill", (d) => colorScale()(d.data.type))
      .attr("stroke", "#1e1e2e")
      .attr("stroke-width", 2)
      .style("cursor", "pointer")
      .style("transition", "opacity 0.15s, transform 0.15s")
      .on("mouseenter", function (event, d) {
        d3.select(this).attr("d", arcHover as any);
        const percent = total() ? (d.data.count / total()) * 100 : 0;
        const [mx, my] = d3.pointer(event, containerRef);
        setHovered({
          type: d.data.type,
          count: d.data.count,
          percent,
          x: mx,
          y: my,
        });
      })
      .on("mousemove", function (event, d) {
        const percent = total() ? (d.data.count / total()) * 100 : 0;
        const [mx, my] = d3.pointer(event, containerRef);
        setHovered({
          type: d.data.type,
          count: d.data.count,
          percent,
          x: mx,
          y: my,
        });
      })
      .on("mouseleave", function () {
        d3.select(this).attr("d", arc as any);
        setHovered(null);
      });

    g.selectAll("text.slice-label")
      .data(pie(data))
      .enter()
      .append("text")
      .attr("class", "slice-label")
      .attr("transform", (d) => `translate(${labelArc.centroid(d as any)})`)
      .attr("text-anchor", "middle")
      .attr("fill", "#1e1e2e")
      .attr("font-size", "0.68rem")
      .attr("font-weight", "700")
      .attr("pointer-events", "none")
      .text((d) => {
        const pct = total() ? (d.data.count / total()) * 100 : 0;
        return pct >= 5 ? `${pct.toFixed(0)}%` : "";
      })
      .style("text-shadow", "0 1px 2px rgba(255,255,255,0.6)");
  };

  onMount(() => {
    const ro = new ResizeObserver(() => draw());
    ro.observe(containerRef);
    onCleanup(() => ro.disconnect());
  });

  createEffect(() => {
    filtered();
    props.hidden;
    props.overrides;
    total();
    colorScale();
    draw();
  });

  return (
    <div class="categories-pie-wrap">
      <div
        class="pie-chart-container"
        ref={containerRef}
        style={{ position: "relative" }}
      >
        <svg ref={svgRef!} class="pie-svg" />
        <Show when={hovered()}>
          {(h) => (
            <div
              class="pie-tooltip"
              style={{
                left: `${h().x + 12}px`,
                top: `${h().y - 10}px`,
              }}
            >
              <div class="pie-tooltip-title">{h().type}</div>
              <div class="pie-tooltip-row">
                <span>Count</span>
                <strong>{h().count}</strong>
              </div>
              <div class="pie-tooltip-row">
                <span>Share</span>
                <strong>{h().percent.toFixed(1)}%</strong>
              </div>
            </div>
          )}
        </Show>
      </div>
      <div class="pie-legend">
        <For each={filtered()}>
          {(cat) => {
            const isHidden = () => !isVisible(cat.type);
            return (
              <button
                class="pie-legend-item"
                classList={{ "pie-legend-hidden": isHidden() }}
                onClick={() => props.onToggle(cat.type)}
                type="button"
              >
                <span
                  class="dc-swatch"
                  style={{ background: colorScale()(cat.type) }}
                />
                <span class="pie-legend-label">{cat.type}</span>
                <span class="pie-legend-count">{cat.count}</span>
                <span class="pie-legend-pct">
                  {total()
                    ? (
                        (cat.count /
                          (props.categories
                            .filter((c) => c.type.toLowerCase() !== "all types")
                            .reduce((s, c) => s + c.count, 0) || 1)) *
                        100
                      ).toFixed(1)
                    : "0"}
                  %
                </span>
              </button>
            );
          }}
        </For>
      </div>
      <div class="pie-total">
        Total: {filtered().reduce((s, c) => s + c.count, 0)} projects (excl.
        "All types")
      </div>
    </div>
  );
};

const ReviewsByDateChart: Component<{ graph: Graph; fillGaps?: boolean }> = (
  props,
) => {
  let containerRef!: HTMLDivElement;
  let svgRef!: SVGSVGElement;
  const [hidden, setHidden] = createSignal<Set<string>>(new Set());
  const [tooltip, setTooltip] = createSignal<{
    x: number;
    y: number;
    date: Date;
    values: { reviewer: string; value: number; color: string }[];
  } | null>(null);

  const reviewerOrder = createMemo((): string[] => {
    const totals = new Map<string, number>();
    for (const day of props.graph.dates) {
      for (const entry of day.reviewers) {
        totals.set(
          entry.reviewer,
          (totals.get(entry.reviewer) ?? 0) + entry.reviews,
        );
      }
    }
    return [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);
  });

  const colorFor = (reviewer: string): string => {
    const idx = reviewerOrder().indexOf(reviewer);
    return idx === -1 ? "#585b70" : PALETTE[idx % PALETTE.length];
  };

  const legendTotals = createMemo(() => {
    const totals = new Map<string, number>();
    for (const day of props.graph.dates) {
      for (const entry of day.reviewers) {
        totals.set(
          entry.reviewer,
          (totals.get(entry.reviewer) ?? 0) + entry.reviews,
        );
      }
    }
    return totals;
  });

  const parsedDays = createMemo(() => {
    const map = new Map<number, { date: Date; map: Map<string, number> }>();
    for (const day of props.graph.dates) {
      const d = parseGraphDate(day.date);
      if (!d) continue;
      const key = d.getTime();
      const entry = map.get(key) ?? { date: d, map: new Map<string, number>() };
      for (const r of day.reviewers) {
        entry.map.set(r.reviewer, (entry.map.get(r.reviewer) ?? 0) + r.reviews);
      }
      map.set(key, entry);
    }

    const entries = [...map.values()].sort(
      (a, b) => a.date.getTime() - b.date.getTime(),
    );
    if (entries.length === 0) return [];
    if (props.fillGaps === false) return entries;
    const start = new Date(entries[0].date);
    start.setHours(0, 0, 0, 0);
    const end = new Date(entries[entries.length - 1].date);
    end.setHours(0, 0, 0, 0);
    const all: { date: Date; map: Map<string, number> }[] = [];
    const cursor = new Date(start);
    const lookup = new Map(entries.map((e) => [e.date.getTime(), e.map]));
    while (cursor <= end) {
      const key = new Date(cursor).setHours(0, 0, 0, 0);
      const m = lookup.get(key) ?? new Map<string, number>();
      all.push({ date: new Date(cursor), map: m });
      cursor.setDate(cursor.getDate() + 1);
    }
    return all;
  });

  const toggleReviewer = (name: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const draw = () => {
    if (!containerRef || !svgRef) return;
    const data = parsedDays();
    const width = containerRef.clientWidth || 600;
    const height = 320;
    const margin = { top: 16, right: 16, bottom: 28, left: 36 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;

    const svg = d3.select(svgRef);
    svg.selectAll("*").remove();
    svg
      .attr("viewBox", `0 0 ${width} ${height}`)
      .attr("width", width)
      .attr("height", height);

    if (data.length === 0) {
      svg
        .append("text")
        .attr("x", width / 2)
        .attr("y", height / 2)
        .attr("text-anchor", "middle")
        .attr("fill", "#a6adc8")
        .attr("font-size", "0.85rem")
        .text("No activity data yet");
      return;
    }

    const g = svg
      .append("g")
      .attr("transform", `translate(${margin.left},${margin.top})`);

    const x = d3
      .scaleTime()
      .domain(d3.extent(data, (d) => d.date) as [Date, Date])
      .range([0, innerW]);

    const maxY =
      d3.max(data, (d) => {
        let m = 0;
        for (const [rev, val] of d.map)
          if (!hidden().has(rev)) m = Math.max(m, val);
        return m;
      }) ?? 0;

    const yDomainMax = Math.max(1, maxY);

    const y = d3
      .scaleLinear()
      .domain([0, yDomainMax * 1.1])
      .nice()
      .range([innerH, 0]);

    const tickValues: Date[] = [];
    {
      const end = new Date(data[data.length - 1].date);
      const start = new Date(data[0].date);
      end.setHours(0, 0, 0, 0);
      start.setHours(0, 0, 0, 0);
      for (let d = new Date(end); d >= start; d.setDate(d.getDate() - 2)) {
        tickValues.push(new Date(d));
      }
      tickValues.reverse();
    }

    const yTicks = y.ticks(5);
    g.append("g")
      .selectAll("line.grid")
      .data(yTicks)
      .enter()
      .append("line")
      .attr("x1", 0)
      .attr("x2", innerW)
      .attr("y1", (d) => y(d))
      .attr("y2", (d) => y(d))
      .attr("stroke", "rgba(88,91,112,0.18)")
      .attr("stroke-dasharray", "2,2");

    g.append("g")
      .selectAll("line.xgrid")
      .data(tickValues)
      .enter()
      .append("line")
      .attr("x1", (d) => x(d))
      .attr("x2", (d) => x(d))
      .attr("y1", 0)
      .attr("y2", innerH)
      .attr("stroke", "rgba(88,91,112,0.12)")
      .attr("stroke-dasharray", "2,2");

    const xAxis = d3
      .axisBottom<Date>(x)
      .tickValues(tickValues)
      .tickFormat((d) => formatDayMonth(d as Date))
      .tickSizeOuter(0);
    const yAxis = d3.axisLeft(y).ticks(5).tickSizeOuter(0);

    g.append("g")
      .attr("transform", `translate(0,${innerH})`)
      .call(xAxis)
      .call((g) => g.select(".domain").attr("stroke", "rgba(88,91,112,0.5)"))
      .call((g) =>
        g.selectAll(".tick line").attr("stroke", "rgba(88,91,112,0.5)"),
      )
      .call((g) =>
        g
          .selectAll(".tick text")
          .attr("fill", "#7f849c")
          .attr("font-size", "0.68rem"),
      );

    g.append("g")
      .call(yAxis)
      .call((g) => g.select(".domain").attr("stroke", "rgba(88,91,112,0.5)"))
      .call((g) =>
        g.selectAll(".tick line").attr("stroke", "rgba(88,91,112,0.5)"),
      )
      .call((g) =>
        g
          .selectAll(".tick text")
          .attr("fill", "#7f849c")
          .attr("font-size", "0.68rem"),
      );

    const lineGen = d3
      .line<{ date: Date; value: number }>()
      .x((d) => x(d.date))
      .y((d) => y(d.value))
      .curve(d3.curveMonotoneX);

    for (const reviewer of reviewerOrder()) {
      if (hidden().has(reviewer)) continue;
      const series = data.map((d) => ({
        date: d.date,
        value: d.map.get(reviewer) ?? 0,
      }));
      g.append("path")
        .datum(series)
        .attr("fill", "none")
        .attr("stroke", colorFor(reviewer))
        .attr("stroke-width", 2)
        .attr("d", lineGen)
        .attr("opacity", 0.95);

      g.selectAll(`circle.dot-${reviewer.replace(/\W/g, "_")}`)
        .data(series)
        .enter()
        .append("circle")
        .attr("cx", (d) => x(d.date))
        .attr("cy", (d) => y(d.value))
        .attr("r", 2.8)
        .attr("fill", colorFor(reviewer))
        .attr("stroke", "#1e1e2e")
        .attr("stroke-width", 1)
        .attr("opacity", (d) => (d.value === 0 ? 0.25 : 0.95));
    }

    const overlay = g
      .append("rect")
      .attr("width", innerW)
      .attr("height", innerH)
      .attr("fill", "transparent")
      .style("cursor", "crosshair");

    const bisect = d3.bisector((d: (typeof data)[0]) => d.date).center;

    overlay
      .on("mousemove", (event: MouseEvent) => {
        const [mx, my] = d3.pointer(event);
        const xDate = x.invert(mx);
        const idx = bisect(data, xDate);
        const clamped = Math.max(0, Math.min(data.length - 1, idx));
        const d = data[clamped];
        const values = reviewerOrder()
          .filter((r) => !hidden().has(r))
          .map((r) => ({
            reviewer: r,
            value: d.map.get(r) ?? 0,
            color: colorFor(r),
          }))
          .filter((v) => v.value > 0)
          .sort((a, b) => b.value - a.value);

        const [px] = d3.pointer(event, containerRef);

        setTooltip({ x: px, y: my + margin.top, date: d.date, values });

        g.selectAll(".hover-line").remove();
        g.append("line")
          .attr("class", "hover-line")
          .attr("x1", x(d.date))
          .attr("x2", x(d.date))
          .attr("y1", 0)
          .attr("y2", innerH)
          .attr("stroke", "rgba(137,180,250,0.5)")
          .attr("stroke-dasharray", "4,4")
          .attr("pointer-events", "none");

        g.selectAll(".hover-dot").remove();
        for (const v of values) {
          g.append("circle")
            .attr("class", "hover-dot")
            .attr("cx", x(d.date))
            .attr("cy", y(v.value))
            .attr("r", 4)
            .attr("fill", v.color)
            .attr("stroke", "white")
            .attr("stroke-width", 1.2)
            .attr("pointer-events", "none");
        }
      })
      .on("mouseleave", () => {
        setTooltip(null);
        g.selectAll(".hover-line").remove();
        g.selectAll(".hover-dot").remove();
      });
  };

  onMount(() => {
    const ro = new ResizeObserver(() => draw());
    ro.observe(containerRef);
    onCleanup(() => ro.disconnect());
  });

  createEffect(() => {
    parsedDays();
    hidden();
    reviewerOrder();
    draw();
  });

  return (
    <div class="date-chart d3-date-chart">
      <Show when={parsedDays().length === 0}>
        <div class="chart-empty">No activity data yet</div>
      </Show>
      <div
        ref={containerRef}
        class="d3-chart-container"
        style={{ position: "relative", width: "100%" }}
      >
        <svg ref={svgRef!} class="d3-line-svg" />
        <Show when={tooltip()}>
          {(t) => (
            <div
              class="d3-tooltip"
              style={{
                left: `${Math.min(containerRef.clientWidth - 160, Math.max(8, t().x + 12))}px`,
                top: `${Math.min(280, t().y + 8)}px`,
              }}
            >
              <div class="d3-tooltip-date">
                {t().date.toLocaleDateString(undefined, {
                  month: "short",
                  day: "numeric",
                })}
              </div>
              <For each={t().values}>
                {(v) => (
                  <div class="d3-tooltip-row">
                    <span class="dc-swatch" style={{ background: v.color }} />
                    <span>{v.reviewer}</span>
                    <strong>{v.value}</strong>
                  </div>
                )}
              </For>
              <Show when={t().values.length === 0}>
                <div
                  class="d3-tooltip-row"
                  style={{ color: "#a6adc8", "font-style": "italic" as any }}
                >
                  No reviews
                </div>
              </Show>
            </div>
          )}
        </Show>
      </div>
      <div class="dc-legend">
        <For each={reviewerOrder()}>
          {(name) => (
            <button
              class="dc-legend-item"
              classList={{ "dc-legend-hidden": hidden().has(name) }}
              onClick={() => toggleReviewer(name)}
              type="button"
            >
              <span class="dc-swatch" style={{ background: colorFor(name) }} />
              {name}
              <span class="dc-legend-total">
                {legendTotals().get(name) ?? 0}
              </span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
};

type SortKey =
  | "devlogsLastThreeDays"
  | "projectsReviewedLastThreeDays"
  | "projectsReviewedToday"
  | "lockedInSoFarThisWeek"
  | "stardustEarnt"
  | "lockedInDays"
  | "lockedOutDays";

type LeaderboardRow = ReviewerEntry & {
  lockedInDays: number;
  lockedOutDays: number;
};

type SortDirection = "asc" | "desc";

type GoiStatsResponse = {
  data: GoiStats;
  fetchedAt: string;
  nextRefresh: string;
  ended?: boolean;
};

const fetchGoiStats = async (): Promise<GoiStatsResponse> => {
  const res = await fetch("/api/goistats");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as GoiStatsResponse;
};

const fetchLbHistory = async (): Promise<LbHistoryResponse> => {
  const res = await fetch("/api/lb/history");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as LbHistoryResponse;
};

const fetchSavedGraph = async (): Promise<SavedGraphResponse> => {
  const res = await fetch("/api/graph/saved");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SavedGraphResponse;
};

const ReviewsByDateSection: Component<{ graph: Graph }> = (props) => {
  const savedQuery = createQuery(() => ({
    queryKey: ["saved-graph"],
    queryFn: fetchSavedGraph,
    staleTime: Infinity,
    retry: 1,
  }));
  const [useSaved, setUseSaved] = createSignal(true);

  const savedGraph = (): Graph | null => {
    const graph = savedQuery.data?.graph;
    return graph && graph.dates.length > 0 ? graph : null;
  };
  const showingSaved = (): boolean => useSaved() && savedGraph() !== null;

  const statusNote = (): string => {
    if (!useSaved()) return "Using live dashboard data";
    if (savedGraph()) {
      const savedAt = savedQuery.data?.savedAt;
      return savedAt
        ? `Using saved snapshot from ${formatEtTimestamp(savedAt)}`
        : "Using saved snapshot";
    }
    if (savedQuery.isPending) return "Loading saved data...";
    if (savedQuery.isError)
      return "Saved data unavailable - showing live dashboard data";
    return "No saved data yet - showing live dashboard data";
  };

  return (
    <section class="chart-section">
      <h2>Reviews by Date</h2>
      <div class="broken-toggle-bar">
        <label
          class="broken-toggle"
          title="Show the saved reviews-by-date snapshot instead of the live dashboard chart"
        >
          <input
            type="checkbox"
            checked={useSaved()}
            onChange={(e) => setUseSaved(e.currentTarget.checked)}
          />
          <span class="broken-toggle-switch" aria-hidden="true" />
          <span class="broken-toggle-label">Saved data</span>
        </label>
        <span class="broken-toggle-note">{statusNote()}</span>
      </div>
      <ReviewsByDateChart
        graph={showingSaved() ? savedGraph()! : props.graph}
        fillGaps={!showingSaved()}
      />
    </section>
  );
};

const formatDayKey = (dayKey: string): string => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
};

const formatEtTimestamp = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

const formatRounded = (n: number): string => Math.round(n).toString();

const formatHumanDate = (date: string): string => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
};

const daysSince = (date: string): number => {
  const [y, m, d] = date.split("-").map(Number);
  const oldest = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round(
    (today.getTime() - oldest.getTime()) / (24 * 60 * 60 * 1000),
  );
};

const LeaderboardHistory: Component<{ ended?: boolean }> = (props) => {
  const historyQuery = createQuery(() => ({
    queryKey: ["lb-history"],
    queryFn: fetchLbHistory,
    refetchInterval: 60 * 1000,
  }));
  const [selected, setSelected] = createSignal<string>("");

  const days = (): LbHistoryDay[] => historyQuery.data?.days ?? [];
  const activeDay = (): LbHistoryDay | undefined => {
    const list = days();
    return list.find((d) => d.dayKey === selected()) ?? list[0];
  };
  const entries = createMemo(() =>
    [...(activeDay()?.entries ?? [])].sort(
      (a, b) => b.stardustEarnt - a.stardustEarnt,
    ),
  );

  return (
    <section class="chart-section history-section">
      <h2>
        {props.ended ? "Saved Leaderboards" : "Past Leaderboards"}{" "}
        <span class="lb-subtitle">(saved daily at 4pm ET)</span>
      </h2>

      <Show when={historyQuery.isPending}>
        <div class="loading">Loading history...</div>
      </Show>

      <Show when={historyQuery.isError}>
        <div class="error">
          Error: {historyQuery.error?.message ?? "Failed to load history"}
        </div>
      </Show>

      <Show when={!historyQuery.isPending && !historyQuery.isError}>
        <Show
          when={days().length > 0}
          fallback={
            <div class="history-empty">
              No past leaderboards recorded yet - history builds up as days
              reset.
            </div>
          }
        >
          <div class="history-controls">
            <label for="lb-day-select">Day</label>
            <select
              id="lb-day-select"
              value={activeDay()?.dayKey ?? ""}
              onChange={(e) => setSelected(e.currentTarget.value)}
            >
              <For each={days()}>
                {(day) => (
                  <option value={day.dayKey}>{formatDayKey(day.dayKey)}</option>
                )}
              </For>
            </select>
            <span class="history-status">
              {activeDay()?.finalizedAt
                ? `Saved ${formatEtTimestamp(activeDay()!.finalizedAt!)}`
                : ""}
            </span>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Reviewer</th>
                  <th>
                    Devlogs <span class="th-sub">(3 day)</span>
                  </th>
                  <th>
                    Projects <span class="th-sub">(day)</span>
                  </th>
                  <th>
                    Projects <span class="th-sub">(3 days)</span>
                  </th>
                  <th>Locked In</th>
                  <th>Stardust</th>
                </tr>
              </thead>
              <tbody>
                <For each={entries()}>
                  {(entry, i) => (
                    <tr class={entry.lockedInStatus ? "locked-row" : ""}>
                      <td>{i() + 1}</td>
                      <td class="reviewer-name">
                        <a
                          class="a-tag"
                          href={
                            "https://stardance.hackclub.com/@" + entry.reviewer
                          }
                        >
                          {entry.reviewer}
                        </a>
                      </td>
                      <td>{entry.devlogsLastThreeDays}</td>
                      <td>{entry.projectsReviewedToday}</td>
                      <td>{entry.projectsReviewedLastThreeDays}</td>
                      <td>
                        <span
                          class={`lock-badge ${entry.lockedInStatus ? "locked" : ""}`}
                        >
                          {entry.lockedInSoFarThisWeek}
                        </span>
                      </td>
                      <td>{entry.stardustEarnt.toLocaleString()}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </Show>
    </section>
  );
};

const FinalRecap: Component<{ resp: GoiStatsResponse }> = (props) => {
  const savedGraphQuery = createQuery(() => ({
    queryKey: ["saved-graph"],
    queryFn: fetchSavedGraph,
    staleTime: Infinity,
    retry: 1,
  }));
  const lb = (): ReviewerEntry[] => props.resp.data.reviewerLb ?? [];
  const graph = (): Graph => {
    const saved = savedGraphQuery.data?.graph;
    return saved && saved.dates.length > 0 ? saved : props.resp.data.graph;
  };

  const totalDevlogs = createMemo(() =>
    lb().reduce((s, r) => s + r.devlogsLastThreeDays, 0),
  );
  const totalProjects = createMemo(() =>
    lb().reduce((s, r) => s + r.projectsReviewedLastThreeDays, 0),
  );
  const totalStardust = createMemo(() =>
    lb().reduce((s, r) => s + r.stardustEarnt, 0),
  );
  const totalReviewers = createMemo(() => lb().length);

  const topDevlogs = createMemo(() =>
    [...lb()]
      .sort((a, b) => b.devlogsLastThreeDays - a.devlogsLastThreeDays)
      .slice(0, 3),
  );
  const topProjects = createMemo(() =>
    [...lb()]
      .sort(
        (a, b) =>
          b.projectsReviewedLastThreeDays - a.projectsReviewedLastThreeDays,
      )
      .slice(0, 3),
  );
  const topStardust = createMemo(() =>
    [...lb()]
      .sort((a, b) => b.stardustEarnt - a.stardustEarnt)
      .slice(0, 3),
  );

  const lockStats = createMemo(() => {
    const reviewers = new Set<string>();
    for (const entry of lb()) reviewers.add(entry.reviewer);
    for (const day of graph().dates) {
      for (const entry of day.reviewers) reviewers.add(entry.reviewer);
    }
    return computeLockStats(graph(), reviewers);
  });

  const topLockedIn = createMemo(() => {
    if (graph().dates.length === 0) return [];
    return [...lockStats().entries()]
      .sort(
        (a, b) =>
          b[1].lockedIn - a[1].lockedIn ||
          a[1].lockedOut - b[1].lockedOut,
      )
      .slice(0, 3)
      .map(([reviewer, stats]) => ({ reviewer, days: stats.lockedIn }));
  });

  const topLockedOut = createMemo(() => {
    if (graph().dates.length === 0) return [];
    return [...lockStats().entries()]
      .sort(
        (a, b) =>
          b[1].lockedOut - a[1].lockedOut ||
          a[1].lockedIn - b[1].lockedIn,
      )
      .slice(0, 3)
      .map(([reviewer, stats]) => ({ reviewer, days: stats.lockedOut }));
  });

  return (
    <section class="final-recap">
      <h2>Final Recap</h2>
      <div class="stat-cards">
        <div class="stat-card">
          <span class="stat-label">Total Devlogs Reviewed</span>
          <span class="stat-value">{totalDevlogs().toLocaleString()}</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Total Projects Reviewed</span>
          <span class="stat-value">{totalProjects().toLocaleString()}</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Total Stardust Earned</span>
          <span class="stat-value">
            {Math.round(totalStardust()).toLocaleString()}
          </span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Reviewers</span>
          <span class="stat-value">{totalReviewers()}</span>
        </div>
      </div>
      <div class="recap-highlights">
        <div class="recap-highlight">
          <span class="recap-highlight-label">Most Devlogs</span>
          <div class="recap-highlight-ranks">
            <For each={topDevlogs()}>
              {(entry, i) => (
                <span class={`recap-highlight-value rank-${i()}`}>
                  <a
                    class="a-tag"
                    href={
                      "https://stardance.hackclub.com/@" + entry.reviewer
                    }
                  >
                    {entry.reviewer}
                  </a>{" "}
                  - {entry.devlogsLastThreeDays.toLocaleString()}
                </span>
              )}
            </For>
          </div>
        </div>
        <div class="recap-highlight">
          <span class="recap-highlight-label">Most Projects</span>
          <div class="recap-highlight-ranks">
            <For each={topProjects()}>
              {(entry, i) => (
                <span class={`recap-highlight-value rank-${i()}`}>
                  <a
                    class="a-tag"
                    href={
                      "https://stardance.hackclub.com/@" + entry.reviewer
                    }
                  >
                    {entry.reviewer}
                  </a>{" "}
                  - {entry.projectsReviewedLastThreeDays.toLocaleString()}
                </span>
              )}
            </For>
          </div>
        </div>
        <div class="recap-highlight">
          <span class="recap-highlight-label">Most Stardust</span>
          <div class="recap-highlight-ranks">
            <For each={topStardust()}>
              {(entry, i) => (
                <span class={`recap-highlight-value rank-${i()}`}>
                  <a
                    class="a-tag"
                    href={
                      "https://stardance.hackclub.com/@" + entry.reviewer
                    }
                  >
                    {entry.reviewer}
                  </a>{" "}
                  - {Math.round(entry.stardustEarnt).toLocaleString()}
                </span>
              )}
            </For>
          </div>
        </div>
        <div class="recap-highlight">
          <span class="recap-highlight-label">Most Locked In</span>
          <div class="recap-highlight-ranks">
            <For each={topLockedIn()}>
              {(entry, i) => (
                <span class={`recap-highlight-value rank-${i()}`}>
                  <a
                    class="a-tag"
                    href={
                      "https://stardance.hackclub.com/@" + entry.reviewer
                    }
                  >
                    {entry.reviewer}
                  </a>{" "}
                  - {entry.days} day{entry.days !== 1 ? "s" : ""} at 30+
                </span>
              )}
            </For>
          </div>
        </div>
        <div class="recap-highlight">
          <span class="recap-highlight-label">Most Locked Out</span>
          <div class="recap-highlight-ranks">
            <For each={topLockedOut()}>
              {(entry, i) => (
                <span class={`recap-highlight-value rank-${i()}`}>
                  <a
                    class="a-tag"
                    href={
                      "https://stardance.hackclub.com/@" + entry.reviewer
                    }
                  >
                    {entry.reviewer}
                  </a>{" "}
                  - {entry.days} day{entry.days !== 1 ? "s" : ""} under 30
                </span>
              )}
            </For>
          </div>
        </div>
      </div>
    </section>
  );
};

const App = (): JSX.Element => {
  const [sortKey, setSortKey] = createSignal<SortKey>("stardustEarnt");
  const [sortDir, setSortDir] = createSignal<SortDirection>("desc");
  const [now, setNow] = createSignal(Date.now());
  const [isMobile, setIsMobile] = createSignal(false);
  const [isStinky] = createSignal(Math.random() < 0.1);
  const isGotg = (): boolean => window.location.hostname === "gotg.gizzy.gay";
  const isShart = (): boolean =>
    window.location.hostname === "shart.gizzy.gay";

  onMount(() => {
    const check = () => setIsMobile(window.innerWidth < 600);
    check();
    window.addEventListener("resize", check);
    const interval = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => {
      clearInterval(interval);
      window.removeEventListener("resize", check);
    });
  });

  const statsQuery = createQuery(() => ({
    queryKey: ["goistats"],
    queryFn: fetchGoiStats,
    refetchInterval: (query) => {
      if (query.state.data?.ended) return false;
      const nextRefresh = query.state.data?.nextRefresh;
      if (!nextRefresh) return false;
      return Math.max(1000, new Date(nextRefresh).getTime() - Date.now());
    },
  }));

  const savedGraphQuery = createQuery(() => ({
    queryKey: ["saved-graph"],
    queryFn: fetchSavedGraph,
    staleTime: Infinity,
    retry: 1,
  }));

  const [hiddenCats, setHiddenCats] = createSignal<Set<string>>(new Set());
  const [catOverrides, setCatOverrides] = createSignal<Set<string>>(new Set());
  const [excludeBroken, setExcludeBroken] = createSignal<boolean>(true);
  const [popupDismissed, setPopupDismissed] = createSignal<boolean>(
    localStorage.getItem("goi-ended-popup-dismissed") === "true"
  );

  const dismissPopup = () => {
    localStorage.setItem("goi-ended-popup-dismissed", "true");
    setPopupDismissed(true);
  };

  const reopenPopup = () => {
    localStorage.removeItem("goi-ended-popup-dismissed");
    setPopupDismissed(false);
  };

  const isCategoryVisible = (type: string): boolean => {
    if (catOverrides().has(type)) return true;
    if (hiddenCats().has(type)) return false;
    return !isDefaultHidden(type);
  };

  const pendingReviews = createMemo(() => {
    const q = statsQuery.data?.data.queueCount ?? 0;
    const hiddenSum = (statsQuery.data?.data.categories ?? [])
      .filter((c) => c.type.toLowerCase() !== "all types")
      .filter((c) => !isCategoryVisible(c.type))
      .reduce((s, c) => s + c.count, 0);
    return Math.max(0, q - hiddenSum);
  });

  const categoryList = createMemo(() =>
    (statsQuery.data?.data.categories ?? []).filter(
      (c) => c.type.toLowerCase() !== "all types",
    ),
  );

  const visibleCategories = createMemo(() =>
    categoryList().filter((c) => isCategoryVisible(c.type)),
  );

  const hasCategoryData = createMemo(() => categoryList().length > 0);

  const filteredPendingDevlogs = createMemo(() => {
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? 0
        : (statsQuery.data?.data.pendingDevlogs ?? 0);
    }
    return cats.reduce((s, c) => s + c.pendingDevlogs, 0);
  });

  const filteredPendingHours = createMemo(() => {
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? 0
        : (statsQuery.data?.data.pendingHours ?? 0);
    }
    return cats.reduce((s, c) => s + c.pendingHours, 0);
  });

  const filteredOldestInQueue = createMemo<string | null>(() => {
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? null
        : (statsQuery.data?.data.oldestInQueue ?? null);
    }
    return cats.reduce<string | null>((oldest, c) => {
      const v = c.oldestInQueue ?? null;
      if (v === null) return oldest;
      return oldest === null || v < oldest ? v : oldest;
    }, null);
  });

  const effectiveCatUnbroken = (c: CategoryEntry): string | null => {
    if (c.oldestUnbrokenInQueue != null) return c.oldestUnbrokenInQueue;
    if (c.count > 0 && (c.brokenLinks ?? 0) === 0) return c.oldestInQueue;
    return null;
  };

  const filteredOldestUnbrokenInQueue = createMemo<string | null>(() => {
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? null
        : (statsQuery.data?.data.oldestUnbrokenInQueue ?? null);
    }
    return cats.reduce<string | null>((oldest, c) => {
      const v = effectiveCatUnbroken(c);
      if (v === null) return oldest;
      return oldest === null || v < oldest ? v : oldest;
    }, null);
  });

  const brokenCheckRan = createMemo(() => {
    const d = statsQuery.data?.data;
    return (
      d?.brokenLinks != null &&
      d?.brokenHours != null &&
      d?.brokenDevlogs != null
    );
  });

  const filteredBrokenLinks = createMemo((): number | null => {
    if (!brokenCheckRan()) return null;
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? 0
        : (statsQuery.data?.data.brokenLinks ?? 0);
    }
    return cats.reduce((s, c) => s + (c.brokenLinks ?? 0), 0);
  });

  const filteredBrokenDevlogs = createMemo((): number | null => {
    if (!brokenCheckRan()) return null;
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? 0
        : (statsQuery.data?.data.brokenDevlogs ?? 0);
    }
    return cats.reduce((s, c) => s + (c.brokenDevlogs ?? 0), 0);
  });

  const filteredBrokenHours = createMemo((): number | null => {
    if (!brokenCheckRan()) return null;
    const cats = visibleCategories();
    if (cats.length === 0) {
      return hasCategoryData()
        ? 0
        : (statsQuery.data?.data.brokenHours ?? 0);
    }
    return cats.reduce((s, c) => s + (c.brokenHours ?? 0), 0);
  });

  const excludeBrokenActive = (): boolean =>
    excludeBroken() && brokenCheckRan();

  const displayedPendingReviews = createMemo(() =>
    Math.max(0, pendingReviews() - (excludeBrokenActive() ? (filteredBrokenLinks() ?? 0) : 0)),
  );

  const displayedPendingDevlogs = createMemo(() =>
    Math.max(
      0,
      filteredPendingDevlogs() -
        (excludeBrokenActive() ? (filteredBrokenDevlogs() ?? 0) : 0),
    ),
  );

  const displayedPendingHours = createMemo(() =>
    Math.max(
      0,
      filteredPendingHours() -
        (excludeBrokenActive() ? (filteredBrokenHours() ?? 0) : 0),
    ),
  );

  const ogDescription = createMemo(() => {
    const prefix = isShartHost() ? "S.H.A.R.T" : "GOI";
    if (statsQuery.data?.ended) {
      return `${prefix} has ended! Final totals are in. GG everyone!`;
    }
    const projects = displayedPendingReviews();
    const devlogs = displayedPendingDevlogs();
    const projectWord = projects === 1 ? "project" : "projects";
    const devlogWord = devlogs === 1 ? "devlog" : "devlogs";
    return `${prefix} Stats yum! ${projects} ${projectWord} (${devlogs} ${devlogWord}) left to review!`;
  });

  const displayedOldestInQueue = createMemo<string | null>(() => {
    if (!excludeBrokenActive()) return filteredOldestInQueue();
    const visibleMin = filteredOldestUnbrokenInQueue();
    if (visibleMin !== null) return visibleMin;
    if (displayedPendingReviews() > 0)
      return statsQuery.data?.data.oldestUnbrokenInQueue ?? null;
    return null;
  });

  const toggleCategory = (type: string): void => {
    if (isDefaultHidden(type)) {
      setCatOverrides((prev) => {
        const next = new Set(prev);
        if (next.has(type)) next.delete(type);
        else next.add(type);
        return next;
      });
    } else {
      setHiddenCats((prev) => {
        const next = new Set(prev);
        if (next.has(type)) next.delete(type);
        else next.add(type);
        return next;
      });
    }
  };

  const refreshInMs = (): number => {
    const nextRefresh = statsQuery.data?.nextRefresh;
    if (!nextRefresh) return 0;
    return Math.max(0, new Date(nextRefresh).getTime() - now());
  };

  const formatDuration = (ms: number): string => {
    const totalSeconds = Math.ceil(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) return `${seconds}s`;
    if (seconds === 0) return `${minutes}m`;
    return `${minutes}m ${seconds}s`;
  };

  const reviewerLb = (): ReviewerEntry[] =>
    statsQuery.data?.data.reviewerLb ?? [];

  const effectiveGraph = (): Graph => {
    if (!statsQuery.data?.ended) {
      return statsQuery.data?.data.graph ?? { dates: [] };
    }
    const saved = savedGraphQuery.data?.graph;
    if (saved && saved.dates.length > 0) return saved;
    return statsQuery.data?.data.graph ?? { dates: [] };
  };

  const lockStats = createMemo(() =>
    computeLockStats(
      effectiveGraph(),
      reviewerLb().map((entry) => entry.reviewer),
    ),
  );

  const sorted = (): LeaderboardRow[] => {
    const stats = lockStats();
    return reviewerLb()
      .map((entry) => {
        const lock = stats.get(entry.reviewer);
        return {
          ...entry,
          lockedInDays: lock?.lockedIn ?? 0,
          lockedOutDays: lock?.lockedOut ?? 0,
        };
      })
      .sort((a, b) => {
        const dir = sortDir() === "desc" ? -1 : 1;
        const key = sortKey();
        if (key === "lockedInDays") {
          return (a.lockedInDays - b.lockedInDays) * dir;
        }
        if (key === "lockedOutDays") {
          return (a.lockedOutDays - b.lockedOutDays) * dir;
        }
        return (a[key] - b[key]) * dir;
      });
  };

  const toggleSort = (key: SortKey): void => {
    if (sortKey() === key) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const sortIndicator = (key: SortKey): string => {
    if (sortKey() !== key) return "";
    return sortDir() === "desc" ? " \u25BC" : " \u25B2";
  };

  const oldestSubtext = (): string => {
    const oldest = displayedOldestInQueue();
    if (oldest) {
      return `${daysSince(oldest)} days old${excludeBrokenActive() ? " (oldest non-broken)" : ""}`;
    }
    if (excludeBrokenActive() && brokenCheckRan()) {
      if (displayedPendingReviews() === 0) {
        if ((filteredBrokenLinks() ?? 0) > 0) return "all shown are broken";
      } else {
        return "unbroken date unavailable";
      }
    }
    if (hasCategoryData()) return "no categories shown";
    return "";
  };

  return (
    <div class="app">
      <Show when={isGotg()}>
        <>
          <Title>Guardians Of The Galaxy</Title>
          <Meta property="og:title" content="GOIStats" />
          <Meta
            property="og:description"
            content="Oooo! Finally stats on the Guardians of Integrity team!"
          />
          <Meta property="og:url" content="https://gotg.gizzy.gay" />
          <Meta property="og:image" content="https://gotg.gizzy.gay/oooo.jpg" />
          <Meta property="og:type" content="website" />
          <Meta property="og:site_name" content="GOIStats" />
          <Meta name="twitter:card" content="summary_large_image" />
          <Meta name="twitter:title" content="GOIStats" />
          <Meta
            name="twitter:description"
            content="Oooo! Finally stats on the Guardians of Integrity team!"
          />
          <Meta
            name="twitter:image"
            content="https://gotg.gizzy.gay/oooo.jpg"
          />
        </>
      </Show>
      <Show when={isShart()}>
        <>
          <Title>S.H.A.R.T Stardance Hardware Awesome Review Team</Title>
          <Meta property="og:title" content="ShartStats" />
          <Meta
            property="og:description"
            content="Oooo! Finally stats on the S.H.A.R.T Stardance Hardware Awesome Review Team! Stardance Hardware Awesome Review Team (S.H.A.R.T) hardware-only stats!"
          />
          <Meta property="og:url" content="https://shart.gizzy.gay" />
          <Meta property="og:image" content="https://shart.gizzy.gay/oooo.jpg" />
          <Meta property="og:type" content="website" />
          <Meta property="og:site_name" content="ShartStats" />
          <Meta name="twitter:card" content="summary_large_image" />
          <Meta name="twitter:title" content="ShartStats" />
          <Meta
            name="twitter:description"
            content="Oooo! Finally stats on the S.H.A.R.T Stardance Hardware Awesome Review Team! Stardance Hardware Awesome Review Team (S.H.A.R.T) hardware-only stats!"
          />
          <Meta
            name="twitter:image"
            content="https://shart.gizzy.gay/oooo.jpg"
          />
        </>
      </Show>
      <Show when={!isGotg() && statsQuery.data}>
        <Meta property="og:description" content={ogDescription()} />
        <Meta name="twitter:description" content={ogDescription()} />
        <Meta name="description" content={ogDescription()} />
      </Show>
      <header>
        <div class="header-title">
          <h1>
            {isShart()
              ? "S.H.A.R.T"
              : isGotg()
                ? "Guardians Of The Galaxy"
                : "Guardians of Integrity"}
          </h1>
          <Show when={isShart()}>
            <div class="header-sub">
              Stardance Hardware {isStinky() ? "Stinky" : "Awesome"} Review
              Team
            </div>
          </Show>
        </div>
        <Show when={statsQuery.data?.ended && popupDismissed()}>
          <button class="recap-reopen-btn" onClick={reopenPopup}>
            View Final Recap
          </button>
        </Show>
        <Show when={statsQuery.data}>
          {(resp) => (
            <div class="header-meta">
              <span class="last-fetched">
                Updated {new Date(resp().fetchedAt).toLocaleTimeString()}
              </span>
              <Show when={!resp().ended}>
                <span class="refresh-countdown">
                  Refresh in {formatDuration(refreshInMs())}
                </span>
              </Show>
              <Show when={resp().ended}>
                <span class="refresh-countdown">Event ended</span>
              </Show>
            </div>
          )}
        </Show>
      </header>

      <Show when={statsQuery.data}>
        {(resp) => (
          <>
            <Show when={resp().ended && !popupDismissed()}>
              <div class="ended-popup-overlay">
                <div class="ended-popup">
                  <button class="ended-popup-close" onClick={dismissPopup}>
                    &times;
                  </button>
                  <div class="ended-popup-header">
                    <div class="ended-popup-title">GOI, no more.</div>
                    <div class="ended-popup-sub">
                      Stardance is over! No more projects in the queue to review!<br/>We are in force-retirement!
                    </div>
                  </div>
                  <FinalRecap resp={resp()} />
                </div>
              </div>
            </Show>
            <Show when={!resp().ended}>
              <div class="broken-toggle-bar">
                <label
                  class="broken-toggle"
                  classList={{ disabled: !brokenCheckRan() }}
                  title={
                    brokenCheckRan()
                      ? "Remove projects with broken links from the totals below"
                      : "Broken link check hasn't run yet"
                  }
                >
                  <input
                    type="checkbox"
                    checked={excludeBroken()}
                    disabled={!brokenCheckRan()}
                    onChange={(e) => setExcludeBroken(e.currentTarget.checked)}
                  />
                  <span class="broken-toggle-switch" aria-hidden="true" />
                  <span class="broken-toggle-label">
                    Remove broken links
                  </span>
                </label>
                <Show when={!brokenCheckRan()}>
                  <span class="broken-toggle-note">
                    Broken link check hasn't run yet
                  </span>
                </Show>
                <Show when={brokenCheckRan() && excludeBrokenActive()}>
                  <span class="broken-toggle-note">
                    Excluding {filteredBrokenLinks() ?? 0} broken reviews,{" "}
                    {filteredBrokenDevlogs() ?? 0} devlogs,{" "}
                    {formatRounded(filteredBrokenHours() ?? 0)} hours
                  </span>
                </Show>
                <Show when={brokenCheckRan() && !excludeBrokenActive()}>
                  <span class="broken-toggle-note">
                    Including {filteredBrokenLinks() ?? 0} broken reviews,{" "}
                    {filteredBrokenDevlogs() ?? 0} devlogs,{" "}
                    {formatRounded(filteredBrokenHours() ?? 0)} hours
                  </span>
                </Show>
              </div>
            </Show>
            <div class="stat-cards">
              <div class="stat-card">
                <span class="stat-label">Pending Reviews</span>
                <span class="stat-value">
                  {formatRounded(displayedPendingReviews())}
                </span>
                <span class="stat-subtext">
                  {excludeBrokenActive() ? "excl. broken, " : ""}shown
                  categories only
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-label">Pending Devlogs</span>
                <span class="stat-value">
                  {formatRounded(displayedPendingDevlogs())}
                </span>
                <span class="stat-subtext">
                  {excludeBrokenActive() ? "excl. broken, " : ""}shown
                  categories only
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-label">Pending Hours</span>
                <span class="stat-value">
                  {formatRounded(displayedPendingHours())}
                </span>
                <span class="stat-subtext">
                  {excludeBrokenActive() ? "excl. broken, " : ""}shown
                  categories only
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-label">Oldest In Queue</span>
                <span class="stat-value">
                  {displayedOldestInQueue()
                    ? formatHumanDate(displayedOldestInQueue()!)
                    : "\u2014"}
                </span>
                <span class="stat-subtext">{oldestSubtext()}</span>
              </div>
              <div class="stat-card">
                <span class="stat-label">Reviews Today</span>
                <span class="stat-value">
                  {resp().data.reviewerLb.reduce(
                    (sum, r) => sum + r.projectsReviewedToday,
                    0,
                  )}
                </span>
                <span class="stat-subtext">projects reviewed today</span>
              </div>
              <div class="stat-card">
                <span class="stat-label">Locked In</span>
                <span
                  class="stat-value"
                  style={{
                    color: resp().data.reviewerLb.some((r) => r.lockedInStatus)
                      ? "var(--yellow)"
                      : undefined,
                  }}
                >
                  {
                    resp().data.reviewerLb.filter((r) => r.lockedInStatus)
                      .length
                  }
                </span>
                <span class="stat-subtext">
                  {(() => {
                    const locked = resp().data.reviewerLb.filter(
                      (r) => r.lockedInStatus,
                    ).length;
                    const total = resp().data.reviewerLb.length;
                    return `${locked} of ${total} reviewers`;
                  })()}
                </span>
              </div>
            </div>
            <div class="tier-card">
              <div class="tier-card-head">
                <span class="stat-label">Stardust from pending devlogs</span>
                <span class="tier-subtext">
                  {displayedPendingDevlogs()} pending devlogs
                  {excludeBrokenActive() ? " (excl. broken)" : ""}
                </span>
              </div>
              <div class="tier-list">
                <For each={STARDUST_TIERS}>
                  {(tier) => (
                    <div class="tier-row">
                      <span class="tier-range">{tier.label}</span>
                      <span class="tier-rate">{tier.rate} / devlog</span>
                      <span class="tier-earn">
                        {Math.round(tier.rate * displayedPendingDevlogs())}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </>
        )}
      </Show>

      <Show when={statsQuery.isPending}>
        <div class="loading">Loading stats...</div>
      </Show>

      <Show when={!statsQuery.isPending && statsQuery.isError}>
        <div class="error">
          Error: {statsQuery.error?.message ?? "Failed to load stats"}
        </div>
      </Show>

      <Show when={statsQuery.data}>
        {(resp) => (
          <>
            <section class="leaderboard">
              <h2>
                {resp().ended ? (
                  <>
                    Final Totals{" "}
                    <span class="lb-subtitle">(all time)</span>
                  </>
                ) : (
                  <>
                    Reviewer Leaderboard{" "}
                    <span class="lb-subtitle">(past 3 days)</span>
                  </>
                )}
              </h2>

              <Show when={!isMobile()}>
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Reviewer</th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("devlogsLastThreeDays")}
                          title={resp().ended
                            ? "Total devlogs reviewed"
                            : "Devlogs reviewed in the last 3 days - reviewers with nothing in that window aren't ranked"}
                        >
                          Devlogs <span class="th-sub">
                            {resp().ended ? "(total)" : "(3 day)"}
                          </span>
                          {sortIndicator("devlogsLastThreeDays")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() =>
                            toggleSort("projectsReviewedLastThreeDays")
                          }
                          title={resp().ended
                            ? "Total projects reviewed"
                            : "Projects completed in the last 3 days - one per ship review, however many devlogs it covered"}
                        >
                          Projects <span class="th-sub">
                            {resp().ended ? "(total)" : "(3 days)"}
                          </span>
                          {sortIndicator("projectsReviewedLastThreeDays")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("projectsReviewedToday")}
                          title="Projects completed since 4pm ET today (goal: 20/day)"
                        >
                          Prrojects <span class="th-sub">(Today)</span>
                          {sortIndicator("projectsReviewedToday")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("lockedInSoFarThisWeek")}
                          title="Devlogs reviewed per day so far this review week (goal: 30/day)"
                        >
                          Locked In{sortIndicator("lockedInSoFarThisWeek")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("lockedInDays")}
                          title="Days with 30+ devlogs reviewed, counted from the saved/live graph"
                        >
                          Locked In Days <span class="th-sub">(30+)</span>
                          {sortIndicator("lockedInDays")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("lockedOutDays")}
                          title="Days under 30 devlogs reviewed, counted from the saved/live graph (includes 0-review days)"
                        >
                          Locked Out Days <span class="th-sub">(&lt;30)</span>
                          {sortIndicator("lockedOutDays")}
                        </th>
                        <th
                          class="sortable"
                          onClick={() => toggleSort("stardustEarnt")}
                          title="Projected payout across all devlogs reviewed, all time"
                        >
                          Stardust{sortIndicator("stardustEarnt")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={sorted()}>
                        {(entry, i) => (
                          <tr class={entry.lockedInStatus ? "locked-row" : ""}>
                            <td>{i() + 1}</td>
                            <td class="reviewer-name">
                              <a
                                class="a-tag"
                                href={
                                  "https://stardance.hackclub.com/@" +
                                  entry.reviewer
                                }
                              >
                                {entry.reviewer}
                              </a>
                            </td>
                            <td>{entry.devlogsLastThreeDays}</td>
                            <td>{entry.projectsReviewedLastThreeDays}</td>
                            <td>{entry.projectsReviewedToday}</td>
                            <td>
                              <span
                                class={`lock-badge ${entry.lockedInStatus ? "locked" : ""}`}
                              >
                                {entry.lockedInSoFarThisWeek}
                              </span>
                            </td>
                            <td>{entry.lockedInDays}</td>
                            <td>{entry.lockedOutDays}</td>
                            <td>{entry.stardustEarnt.toLocaleString()}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>

              <Show when={isMobile()}>
                <div class="lb-sort-bar">
                  <span class="lb-sort-label">Sort by</span>
                  <button
                    class={`lb-sort-btn ${sortKey() === "stardustEarnt" ? "active" : ""}`}
                    onClick={() => toggleSort("stardustEarnt")}
                  >
                    Stardust
                  </button>
                  <button
                    class={`lb-sort-btn ${sortKey() === "devlogsLastThreeDays" ? "active" : ""}`}
                    onClick={() => toggleSort("devlogsLastThreeDays")}
                  >
                    Devlogs
                  </button>
                  <button
                    class={`lb-sort-btn ${sortKey() === "projectsReviewedLastThreeDays" ? "active" : ""}`}
                    onClick={() => toggleSort("projectsReviewedLastThreeDays")}
                  >
                    {resp().ended ? "Projects" : "Reviews"}
                  </button>
                  <button
                    class={`lb-sort-btn ${sortKey() === "lockedInSoFarThisWeek" ? "active" : ""}`}
                    onClick={() => toggleSort("lockedInSoFarThisWeek")}
                  >
                    Locked In
                  </button>
                  <button
                    class={`lb-sort-btn ${sortKey() === "lockedInDays" ? "active" : ""}`}
                    onClick={() => toggleSort("lockedInDays")}
                  >
                    Locked In Days
                  </button>
                  <button
                    class={`lb-sort-btn ${sortKey() === "lockedOutDays" ? "active" : ""}`}
                    onClick={() => toggleSort("lockedOutDays")}
                  >
                    Locked Out Days
                  </button>
                </div>
                <div class="lb-cards">
                  <For each={sorted()}>
                    {(entry, i) => (
                      <div
                        class={`lb-card ${entry.lockedInStatus ? "lb-card-locked" : ""}`}
                      >
                        <div class="lb-card-head">
                          <span class="lb-card-rank">{i() + 1}</span>
                          <a
                            class="lb-card-name a-tag"
                            href={
                              "https://stardance.hackclub.com/@" +
                              entry.reviewer
                            }
                          >
                            {entry.reviewer}
                          </a>
                          <span class="lb-card-stardust">
                            {entry.stardustEarnt.toLocaleString()}
                            <img
                              class="lb-card-dust"
                              src="/stardust-18e809ef.avif"
                              alt=""
                            />
                          </span>
                        </div>
                        <div class="lb-card-stats">
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">Devlogs</span>
                            <span class="lb-card-stat-val">
                              {entry.devlogsLastThreeDays}
                            </span>
                          </div>
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">
                              {resp().ended ? "Projects" : "Reviews (3d)"}
                            </span>
                            <span class="lb-card-stat-val">
                              {entry.projectsReviewedLastThreeDays}
                            </span>
                          </div>
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">Today</span>
                            <span class="lb-card-stat-val">
                              {entry.projectsReviewedToday}
                            </span>
                          </div>
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">Locked In</span>
                            <span
                              class={`lb-card-stat-val ${entry.lockedInStatus ? "locked" : ""}`}
                            >
                              {entry.lockedInSoFarThisWeek}
                            </span>
                          </div>
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">In Days</span>
                            <span class="lb-card-stat-val">
                              {entry.lockedInDays}
                            </span>
                          </div>
                          <div class="lb-card-stat">
                            <span class="lb-card-stat-label">Out Days</span>
                            <span class="lb-card-stat-val">
                              {entry.lockedOutDays}
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </section>

            <section class="chart-section">
              <h2>Categories</h2>
              <div class="categories-card">
                <CategoriesPieChart
                  categories={resp().data.categories}
                  hidden={hiddenCats()}
                  overrides={catOverrides()}
                  onToggle={toggleCategory}
                />
              </div>
            </section>

            <section class="chart-section">
              <h2>Review Activity</h2>
              <ReviewChart graph={resp().data.graph} />
            </section>

            <ReviewsByDateSection graph={resp().data.graph} />
          </>
        )}
      </Show>

      <LeaderboardHistory ended={statsQuery.data?.ended} />
    </div>
  );
};

export { App };
