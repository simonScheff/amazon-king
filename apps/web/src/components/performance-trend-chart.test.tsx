import { expect, it } from "vitest";
import { buildTrendPoints } from "./performance-trend-chart";

it("breaks the trend at missing dates and derives only verified metrics", () => {
  const point = {
    cost: "2.00",
    sales: "10.00",
    orders: 1,
    estimatedRoyalty: "7.00",
  };
  const campaign = { missingSpendMarkets: ["US"], missingRoyaltyMarkets: [] };
  const data = buildTrendPoints(
    ["2026-08-01", "2026-08-03", "2026-08-04"].map((date) => ({
      ...point,
      date,
    })),
    [
      { date: "2026-08-02", ...campaign },
      { date: "2026-08-03", ...campaign },
      {
        date: "2026-08-04",
        missingSpendMarkets: [],
        missingRoyaltyMarkets: ["US"],
      },
    ],
  );
  expect(data).toMatchObject([
    { date: "2026-08-01", profit: 5, acos: 20 },
    { date: "2026-08-02", spend: null, sales: null, profit: null, acos: null },
    { date: "2026-08-03", spend: 2, royalty: 7, profit: null, acos: null },
    { date: "2026-08-04", spend: 2, royalty: null, profit: null, acos: 20 },
  ]);
});
