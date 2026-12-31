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
  adSpend: number | null;
  pending: boolean;
  reason: string | null;
  profit: number | null;
  cumulative: number | null;
}

// The contract permits up to four decimal places. Keep arithmetic in
// ten-thousandths and convert to plotting values only after summation.
function fixed(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(4, "0"));
}

export function buildDailyProfitPoints(
  data: KdpDailyProfit,
  mode: ProfitRoyaltyMode,
): DailyProfitPoint[] {
  const postingByDate = new Map(
    data.postingRoyalty.daily.map((day) => [day.date, day.royalty]),
  );
  let cumulative = 0n;
  return data.daily.map((day) => {
    const value =
      mode === "all" ? (postingByDate.get(day.date) ?? null) : day.adRoyalty;
    const pending = day.spendStatus === "pending";
    const reasons: string[] = [];
    if (pending) reasons.push("Today’s reports are pending");
    else {
      if (day.missingSpendMarkets.length)
        reasons.push(
          "Missing ad spend · " + day.missingSpendMarkets.join(", "),
        );
      if (value === null)
        reasons.push(
          mode === "all"
            ? "No KDP import"
            : day.missingRoyaltyMarkets.length
              ? "Missing ad royalty report · " +
                day.missingRoyaltyMarkets.join(", ")
              : "Missing book economics",
        );
    }
    const delta =
      value === null || day.adSpend === null
        ? null
        : fixed(value) - fixed(day.adSpend);
    if (delta !== null) cumulative += delta;
    return {
      date: day.date,
      pending,
      reason: reasons.join(" · ") || null,
      royalty: value === null ? null : Number(value),
      adSpend: day.adSpend === null ? null : Number(day.adSpend),
      profit: delta === null ? null : Number(delta) / 10000,
      cumulative: delta === null ? null : Number(cumulative) / 10000,
    };
  });
}

function money(value: number | null, currency: string): string {
  return value === null ? "—" : formatMoney(String(value), currency);
}

function excludedRanges(points: DailyProfitPoint[]) {
  const ranges: { start: string; end: string; reason: string }[] = [];
  let last: (typeof ranges)[number] | undefined;
  for (const point of points) {
    if (!point.reason || point.pending) last = undefined;
    else if (last?.reason === point.reason) last.end = point.date;
    else {
      last = { start: point.date, end: point.date, reason: point.reason };
      ranges.push(last);
    }
  }
  return ranges;
}

function DailyProfitTooltip({
  points,
  active,
  payload,
  label,
  currency,
  mode,
}: {
  points: DailyProfitPoint[];
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: DailyProfitPoint }>;
  label?: string | number;
  currency: string;
  mode: ProfitRoyaltyMode;
}) {
  const point = points.find((p) => p.date === label) ?? payload?.[0]?.payload;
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
      {point.reason ? (
        <p className="mt-1 max-w-56 text-amber-300">{point.reason}</p>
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
  const completed = points.filter((p) => !p.pending);
  const verified = completed.filter((p) => p.profit !== null);
  const hasProfit = verified.length > 0;
  const excluded = completed.length - verified.length;
  const periodProfit = verified.at(-1)?.cumulative ?? 0;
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
            {excluded ? "Partial profit" : "Period profit"}
            {mode === "ads" ? " (est.)" : ""}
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
            {hasProfit ? money(periodProfit, data.currency) : "—"}
          </div>
        </div>
      </div>

      {excluded > 0 ? (
        <div
          role="status"
          className="rounded-lg border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-xs text-amber-200"
        >
          <p className="font-medium">
            {verified.length} of {completed.length} completed days included ·{" "}
            {excluded} {excluded === 1 ? "day" : "days"} excluded
          </p>
          <ul className="mt-1 max-h-24 overflow-auto">
            {excludedRanges(points).map((r) => (
              <li key={r.start}>
                {formatDate(r.start)}
                {r.end !== r.start ? " – " + formatDate(r.end) : ""} ·{" "}
                {r.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <figure aria-label={`Daily profitability chart — ${modeLabel}`}>
        <div className="h-72 sm:h-64" aria-hidden="true">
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
                filterNull={false}
                content={
                  <DailyProfitTooltip
                    points={points}
                    currency={data.currency}
                    mode={mode}
                  />
                }
              />
              <Legend />
              <ReferenceLine y={0} stroke="#52525b" />
              <Bar
                dataKey="profit"
                fill={PROFIT_COLOR}
                name="Daily profit"
                radius={[2, 2, 0, 0]}
              >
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
                dot={{ r: 2, fill: SPEND_COLOR, strokeWidth: 0 }}
              />
              <Line
                type="monotone"
                dataKey="cumulative"
                name={
                  excluded
                    ? "Cumulative profit (included days)"
                    : "Cumulative profit"
                }
                stroke={CUMULATIVE_COLOR}
                strokeWidth={2}
                dot={{ r: 2, fill: CUMULATIVE_COLOR, strokeWidth: 0 }}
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
              <th scope="col">Coverage</th>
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
                <td>{point.reason ?? "Complete"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>

      <p className="text-xs text-zinc-500">
        {mode === "all"
          ? "Actual KDP royalty by posting date minus daily ad spend. Days without import coverage are excluded, not treated as zero."
          : "Estimated ad-attributed royalty minus daily ad spend. Organic royalties are excluded."}
        {points.some((p) => p.pending)
          ? " Today’s reports are pending and excluded."
          : ""}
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
