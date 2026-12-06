import { useState } from "react";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { KdpDailyProfit } from "@amazon-king/contracts";
import { Button } from "./ui/button";
import { EmptyState } from "./states";
import { formatDate, formatMoney } from "../lib/format";

const PROFIT_COLOR = "#4edea3";
const LOSS_COLOR = "#f87171";
const SPEND_COLOR = "#fb923c";
const CUMULATIVE_COLOR = "#d0bcff";

export type ProfitRoyaltyMode = "all" | "ads";

export interface DailyProfitPoint {
  date: string;
  royalty: number | null;
  adSpend: number;
  profit: number | null;
  cumulative: number;
}

export function buildDailyProfitPoints(
  data: KdpDailyProfit,
  mode: ProfitRoyaltyMode,
): DailyProfitPoint[] {
  const postingByDate = new Map(
    data.postingRoyalty.daily.map((day) => [day.date, day.royalty]),
  );
  let cumulative = 0;
  return data.daily.map((day) => {
    const value =
      mode === "all" ? (postingByDate.get(day.date) ?? null) : day.adRoyalty;
    const royalty = value === null ? null : Number(value);
    const adSpend = Number(day.adSpend);
    const profit = royalty === null ? null : royalty - adSpend;
    if (profit !== null) cumulative += profit;
    return { date: day.date, royalty, adSpend, profit, cumulative };
  });
}

function money(value: number | null, currency: string): string {
  return value === null ? "—" : formatMoney(value.toFixed(2), currency);
}

function DailyProfitTooltip({
  active,
  payload,
  label,
  currency,
  mode,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: DailyProfitPoint }>;
  label?: string | number;
  currency: string;
  mode: ProfitRoyaltyMode;
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  return (
    <div
      style={{
        backgroundColor: "#1c1c1e",
        border: "1px solid #3f3f46",
        borderRadius: 8,
        boxShadow: "0 8px 24px rgba(0,0,0,0.5)",
        color: "#e5e2e3",
        fontSize: 12,
        padding: "8px 12px",
      }}
    >
      <p style={{ margin: 0, marginBottom: 4 }}>
        {typeof label === "string" ? formatDate(label) : label}
      </p>
      <p style={{ margin: 0, color: "#d4d4d8" }}>
        {mode === "all" ? "KDP royalty" : "Ad royalty (est.)"}:{" "}
        {money(point.royalty, currency)}
      </p>
      <p style={{ margin: 0, color: SPEND_COLOR }}>
        Ad spend: {money(point.adSpend, currency)}
      </p>
      <p
        style={{
          margin: 0,
          color:
            point.profit === null
              ? "#958ea0"
              : point.profit >= 0
                ? PROFIT_COLOR
                : LOSS_COLOR,
        }}
      >
        Daily profit: {money(point.profit, currency)}
      </p>
      <p style={{ margin: 0, color: CUMULATIVE_COLOR }}>
        Cumulative: {money(point.cumulative, currency)}
      </p>
      {point.royalty === null ? (
        <p style={{ margin: "4px 0 0", color: "#958ea0" }}>
          {mode === "all" ? "No KDP data yet" : "No ad royalty estimate"}
        </p>
      ) : null}
    </div>
  );
}

export function KdpDailyProfitChart({ data }: { data: KdpDailyProfit }) {
  const [mode, setMode] = useState<ProfitRoyaltyMode>(
    data.kdpImported ? "all" : "ads",
  );

  if (data.daily.length === 0) {
    return (
      <EmptyState>
        {data.ratesAvailable
          ? "No daily profit data for this period."
          : "Exchange rates are not synced yet — run “Sync rates now” from Settings → Profiles to see converted figures."}
      </EmptyState>
    );
  }

  const points = buildDailyProfitPoints(data, mode);
  const hasProfit = points.some((point) => point.profit !== null);
  const periodProfit = points.at(-1)?.cumulative ?? 0;
  const modeLabel =
    mode === "all" ? "all KDP royalties" : "ads only (estimated)";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Royalty basis" className="flex gap-1">
          <Button
            size="sm"
            variant={mode === "all" ? "primary" : "secondary"}
            aria-pressed={mode === "all"}
            onClick={() => setMode("all")}
          >
            All KDP royalties
          </Button>
          <Button
            size="sm"
            variant={mode === "ads" ? "primary" : "secondary"}
            aria-pressed={mode === "ads"}
            onClick={() => setMode("ads")}
          >
            Ads only (estimated)
          </Button>
        </div>
        <div className="text-right">
          <div className="text-xs text-zinc-500">
            Period profit{mode === "ads" ? " (est.)" : ""}
          </div>
          <div
            className={`text-lg font-semibold tabular-nums ${
              !hasProfit
                ? "text-zinc-400"
                : periodProfit >= 0
                  ? "text-emerald-300"
                  : "text-red-300"
            }`}
          >
            {hasProfit
              ? formatMoney(periodProfit.toFixed(2), data.currency)
              : "—"}
          </div>
        </div>
      </div>

      <figure aria-label={`Daily profitability chart — ${modeLabel}`}>
        <div className="h-64" aria-hidden="true">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points}>
              <CartesianGrid stroke="#27272a" strokeDasharray="3 3" />
              <XAxis
                dataKey="date"
                stroke="#958ea0"
                fontSize={12}
                tickFormatter={(value: string) => formatDate(value)}
              />
              <YAxis stroke="#958ea0" fontSize={12} />
              <Tooltip
                content={
                  <DailyProfitTooltip currency={data.currency} mode={mode} />
                }
              />
              <Legend />
              <ReferenceLine y={0} stroke="#52525b" />
              <Bar dataKey="profit" name="Daily profit" radius={[2, 2, 0, 0]}>
                {points.map((point) => (
                  <Cell
                    key={point.date}
                    fill={
                      point.profit === null
                        ? "#3f3f46"
                        : point.profit >= 0
                          ? PROFIT_COLOR
                          : LOSS_COLOR
                    }
                  />
                ))}
              </Bar>
              <Line
                type="monotone"
                dataKey="adSpend"
                name="Ad spend"
                stroke={SPEND_COLOR}
                strokeWidth={2}
                dot={false}
              />
              <Line
                type="monotone"
                dataKey="cumulative"
                name="Cumulative profit"
                stroke={CUMULATIVE_COLOR}
                strokeWidth={2}
                dot={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <figcaption className="sr-only">
          Daily royalty, advertising spend, profit, and cumulative profit —{" "}
          {modeLabel}.
        </figcaption>
        <table className="sr-only">
          <caption>Daily profitability — {modeLabel}</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Royalty</th>
              <th scope="col">Ad spend</th>
              <th scope="col">Daily profit</th>
              <th scope="col">Cumulative profit</th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.date}>
                <td>{formatDate(point.date)}</td>
                <td>{money(point.royalty, data.currency)}</td>
                <td>{money(point.adSpend, data.currency)}</td>
                <td>{money(point.profit, data.currency)}</td>
                <td>{money(point.cumulative, data.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>

      <p className="text-xs text-zinc-500">
        {mode === "all"
          ? "Actual KDP royalty by posting date minus daily ad spend. Days without import coverage are excluded, not treated as zero."
          : "Estimated ad-attributed royalty minus daily ad spend. Organic royalties are excluded."}
        {!data.kdpImported
          ? " No KDP report is imported for this period; all-KDP profit is unavailable."
          : ""}
        {mode === "ads" && data.economicsMissing
          ? " Some book economics are missing, so affected days have no estimate."
          : ""}
      </p>
    </div>
  );
}
