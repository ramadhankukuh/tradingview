/**
 * Cloudflare Worker - Screener Saham Indonesia (IDX)
 * Sumber data: endpoint scanner TradingView (tidak resmi, bisa berubah sewaktu-waktu).
 *
 * Deploy:
 *   npx wrangler deploy worker.js --name saham-id --compatibility-date 2026-12-01
 * atau tempel isi file ini di dashboard Cloudflare > Workers.
 */

const SCANNER_URL = "https://scanner.tradingview.com/indonesia/scan";
const CACHE_TTL = 60;          // detik
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// [nama di output, field TradingView]
const FIELDS = [
  ["code", "name"],
  ["name", "description"],
  ["price", "close"],
  ["change_pct", "change"],
  ["change", "change_abs"],
  ["open", "open"],
  ["high", "high"],
  ["low", "low"],
  ["volume", "volume"],
  ["value", "Value.Traded"],
  ["relative_volume", "relative_volume_10d_calc"],
  ["avg_volume_10d", "average_volume_10d_calc"],
  ["gap_pct", "gap"],
  ["vwap", "VWAP"],
  ["volatility_pct", "Volatility.D"],
  ["market_cap", "market_cap_basic"],
  ["per", "price_earnings_ttm"],
  ["pbv", "price_book_fq"],
  ["eps", "earnings_per_share_basic_ttm"],
  ["roe_pct", "return_on_equity"],
  ["dividend_yield_pct", "dividend_yield_recent"],
  ["perf_1w", "Perf.W"],
  ["perf_1m", "Perf.1M"],
  ["perf_3m", "Perf.3M"],
  ["perf_6m", "Perf.6M"],
  ["perf_ytd", "Perf.YTD"],
  ["perf_1y", "Perf.Y"],
  ["high_52w", "price_52_week_high"],
  ["low_52w", "price_52_week_low"],
  ["all_time_high", "High.All"],
  ["rsi", "RSI"],
  ["macd", "MACD.macd"],
  ["macd_signal", "MACD.signal"],
  ["sma20", "SMA20"],
  ["sma50", "SMA50"],
  ["sma200", "SMA200"],
  ["rating", "Recommend.All"],
  ["sector", "sector"],
  ["industry", "industry"],
  ["update_mode", "update_mode"],
];
const COLUMNS = FIELDS.map(([, tv]) => tv);

const f = (left, operation, right) => ({ left, operation, right });

// Daftar screener. minValue = nilai transaksi minimum default (Rp)
const SCREENERS = {
  "gainers":         { title: "Top Gainer",            sort: ["change", "desc"], filter: [f("change", "greater", 0)] },
  "losers":          { title: "Top Loser",             sort: ["change", "asc"],  filter: [f("change", "less", 0)] },
  "value":           { title: "Top Value",             sort: ["Value.Traded", "desc"] },
  "volume":          { title: "Top Volume",            sort: ["volume", "desc"] },
  "market-cap":      { title: "Market Cap Terbesar",   sort: ["market_cap_basic", "desc"] },
  "unusual-volume":  { title: "Lonjakan Volume",       sort: ["relative_volume_10d_calc", "desc"], minValue: 1e9 },
  "volatile":        { title: "Paling Volatil",        sort: ["Volatility.D", "desc"], minValue: 1e9 },
  "gap-up":          { title: "Gap Up",                sort: ["gap", "desc"], filter: [f("gap", "greater", 0)] },
  "gap-down":        { title: "Gap Down",              sort: ["gap", "asc"],  filter: [f("gap", "less", 0)] },
  "52w-high":        { title: "Menyentuh High 52 Minggu", sort: ["Value.Traded", "desc"], filter: [f("high", "egreater", "price_52_week_high")] },
  "52w-low":         { title: "Menyentuh Low 52 Minggu",  sort: ["Value.Traded", "desc"], filter: [f("low", "eless", "price_52_week_low")] },
  "all-time-high":   { title: "Menyentuh All Time High",  sort: ["Value.Traded", "desc"], filter: [f("high", "egreater", "High.All")] },
  "overbought":      { title: "RSI Overbought (>70)",  sort: ["RSI", "desc"], filter: [f("RSI", "greater", 70)], minValue: 1e9 },
  "oversold":        { title: "RSI Oversold (<30)",    sort: ["RSI", "asc"],  filter: [f("RSI", "less", 30)], minValue: 1e9 },
  "strong-buy":      { title: "Rating Teknikal Strong Buy",  sort: ["Recommend.All", "desc"], filter: [f("Recommend.All", "greater", 0.5)], minValue: 1e9 },
  "strong-sell":     { title: "Rating Teknikal Strong Sell", sort: ["Recommend.All", "asc"],  filter: [f("Recommend.All", "less", -0.5)], minValue: 1e9 },
  "uptrend":         { title: "Uptrend (Harga > SMA20 > SMA50)", sort: ["Value.Traded", "desc"], filter: [f("close", "greater", "SMA20"), f("SMA20", "greater", "SMA50")] },
  "dividend":        { title: "Dividend Yield Tertinggi", sort: ["dividend_yield_recent", "desc"], filter: [f("dividend_yield_recent", "greater", 0)] },
  "low-per":         { title: "PER Terendah",          sort: ["price_earnings_ttm", "asc"], filter: [f("price_earnings_ttm", "greater", 0)] },
  "low-pbv":         { title: "PBV Terendah",          sort: ["price_book_fq", "asc"], filter: [f("price_book_fq", "greater", 0)] },
  "high-roe":        { title: "ROE Tertinggi",         sort: ["return_on_equity", "desc"], filter: [f("return_on_equity", "greater", 0)] },
};

const PERIODS = {
  "1w": "Perf.W", "1m": "Perf.1M", "3m": "Perf.3M",
  "6m": "Perf.6M", "ytd": "Perf.YTD", "1y": "Perf.Y",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------- Helper ---------- */

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": status === 200 ? `public, max-age=${CACHE_TTL}` : "no-store",
      ...extra,
    },
  });
}

function numParam(params, key, fallback = null) {
  const raw = params.get(key);
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `Parameter '${key}' harus angka >= 0`);
  return n;
}

function paging(params) {
  const limit = Math.min(Math.max(Math.floor(numParam(params, "limit", DEFAULT_LIMIT)), 1), MAX_LIMIT);
  const page = Math.max(Math.floor(numParam(params, "page", 1)), 1);
  return { limit, page, offset: (page - 1) * limit };
}

function userFilters(params, defaultMinValue = null) {
  const out = [];
  const minValue = numParam(params, "min_value", defaultMinValue);
  const minVolume = numParam(params, "min_volume");
  const minPrice = numParam(params, "min_price");
  const maxPrice = numParam(params, "max_price");
  const sector = params.get("sector");

  if (minValue) out.push(f("Value.Traded", "egreater", minValue));
  if (minVolume) out.push(f("volume", "egreater", minVolume));
  if (minPrice !== null) out.push(f("close", "egreater", minPrice));
  if (maxPrice !== null) out.push(f("close", "eless", maxPrice));
  if (sector) out.push(f("sector", "equal", sector));
  return out;
}

function toObject(item) {
  const row = { symbol: item.s };
  FIELDS.forEach(([key], i) => { row[key] = item.d[i] ?? null; });
  return row;
}

async function scan({ filter = [], sort, range = [0, DEFAULT_LIMIT], tickers = null }) {
  const payload = {
    markets: ["indonesia"],
    options: { lang: "en" },
    columns: COLUMNS,
    range,
  };

  if (tickers) {
    payload.symbols = { tickers, query: { types: [] } };
  } else {
    payload.symbols = { tickers: [], query: { types: [] } };
    payload.filter = [
      f("exchange", "equal", "IDX"),
      f("type", "in_range", ["stock"]),
      ...filter,
    ];
  }
  if (sort) payload.sort = { sortBy: sort[0], sortOrder: sort[1] };

  const res = await fetch(SCANNER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "Origin": "https://www.tradingview.com",
      "Referer": "https://www.tradingview.com/",
      "User-Agent": "Mozilla/5.0 (compatible; saham-id-worker/1.0)",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new HttpError(502, `TradingView error ${res.status}: ${detail}`);
  }

  const body = await res.json();
  return { total: body.totalCount ?? 0, data: (body.data ?? []).map(toObject) };
}

/* ---------- Handler ---------- */

async function runScreener(key, params) {
  const s = SCREENERS[key];
  const { limit, page, offset } = paging(params);
  const result = await scan({
    filter: [...(s.filter ?? []), ...userFilters(params, s.minValue ?? null)],
    sort: s.sort,
    range: [offset, offset + limit],
  });
  return { screener: key, title: s.title, page, limit, ...result };
}

async function runPerformance(direction, params) {
  const period = (params.get("period") || "1w").toLowerCase();
  const column = Object.hasOwn(PERIODS, period) ? PERIODS[period] : null;
  if (!column) throw new HttpError(400, `period harus salah satu: ${Object.keys(PERIODS).join(", ")}`);

  const up = direction === "gainers";
  const { limit, page, offset } = paging(params);
  const result = await scan({
    filter: [f(column, up ? "greater" : "less", 0), ...userFilters(params, 1e9)],
    sort: [column, up ? "desc" : "asc"],
    range: [offset, offset + limit],
  });
  return { screener: `performance/${direction}`, period, page, limit, ...result };
}

async function getStocks(codes) {
  const list = [...new Set(
    codes.split(",").map((c) => c.trim().toUpperCase().replace(/^IDX:/, "")).filter(Boolean),
  )];
  if (!list.length || list.length > 50 || list.some((c) => !/^[A-Z0-9-]{2,10}$/.test(c))) {
    throw new HttpError(400, "Isi 1-50 kode saham yang valid, contoh: BBCA,BBRI");
  }
  return scan({ tickers: list.map((c) => `IDX:${c}`), range: [0, list.length] });
}

async function getAllStocks() {
  return scan({ sort: ["Value.Traded", "desc"], range: [0, 2000] });
}

function summarize(rows) {
  const s = { stocks: rows.length, up: 0, down: 0, unchanged: 0, total_volume: 0, total_value: 0 };
  let sum = 0, counted = 0;
  for (const r of rows) {
    s.total_volume += r.volume ?? 0;
    s.total_value += r.value ?? 0;
    if (r.change_pct === null) continue;
    sum += r.change_pct;
    counted++;
    if (r.change_pct > 0) s.up++;
    else if (r.change_pct < 0) s.down++;
    else s.unchanged++;
  }
  s.avg_change_pct = counted ? Number((sum / counted).toFixed(2)) : null;
  return s;
}

async function getSectors() {
  const { data } = await getAllStocks();
  const groups = new Map();
  for (const r of data) {
    const key = r.sector || "Lainnya";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const sectors = [...groups]
    .map(([sector, rows]) => ({ sector, ...summarize(rows) }))
    .sort((a, b) => b.total_value - a.total_value);
  return { total: sectors.length, data: sectors };
}

async function getDashboard(params) {
  const keys = ["gainers", "losers", "value", "volume"];
  const p = new URLSearchParams(params);
  if (!p.has("limit")) p.set("limit", "10");
  const results = await Promise.all(keys.map((k) => runScreener(k, p)));
  return Object.fromEntries(keys.map((k, i) => [k, results[i].data]));
}

function index() {
  return {
    name: "API Screener Saham Indonesia",
    endpoints: {
      ...Object.fromEntries(Object.entries(SCREENERS).map(([k, v]) => [`/${k}`, v.title])),
      "/performance/gainers?period=1w": "Gainer per periode (1w,1m,3m,6m,ytd,1y)",
      "/performance/losers?period=1m": "Loser per periode",
      "/dashboard": "Gainer, loser, value, volume sekaligus",
      "/stock/BBCA": "Detail satu saham",
      "/stocks?symbols=BBCA,BBRI,TLKM": "Beberapa saham sekaligus",
      "/all": "Semua saham",
      "/summary": "Ringkasan pasar (naik/turun/tetap, volume, value)",
      "/sectors": "Ringkasan per sektor",
      "/ihsg": "Indeks IHSG (COMPOSITE)",
    },
    query_params: ["limit (maks 100)", "page", "min_value", "min_volume", "min_price", "max_price", "sector"],
  };
}

async function route(path, params) {
  if (path === "/") return index();

  const key = path.slice(1);
  if (Object.hasOwn(SCREENERS, key)) return runScreener(key, params);

  const perf = path.match(/^\/performance\/(gainers|losers)$/);
  if (perf) return runPerformance(perf[1], params);

  const one = path.match(/^\/stock\/([^/]+)$/);
  if (one) {
    const { data } = await getStocks(one[1]);
    if (data.length !== 1) throw new HttpError(404, "Saham tidak ditemukan");
    return { data: data[0] };
  }

  if (path === "/stocks") return getStocks(params.get("symbols") || "");
  if (path === "/all") return getAllStocks();
  if (path === "/sectors") return getSectors();
  if (path === "/dashboard") return getDashboard(params);
  if (path === "/summary") {
    const { data } = await getAllStocks();
    return { data: summarize(data) };
  }
  if (path === "/ihsg") {
    const { data } = await getStocks("COMPOSITE");
    if (!data.length) throw new HttpError(404, "Data IHSG tidak tersedia");
    return { data: data[0] };
  }

  throw new HttpError(404, "Endpoint tidak ditemukan. Buka / untuk daftar endpoint.");
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return json({}, 200);
    if (request.method !== "GET") return json({ ok: false, error: "Method tidak diizinkan" }, 405);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    const cache = globalThis.caches?.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });

    try {
      const hit = await cache?.match(cacheKey);
      if (hit) return hit;

      const result = await route(path, url.searchParams);
      const response = json({ ok: true, fetched_at: new Date().toISOString(), ...result });

      if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      return json({ ok: false, error: err.message }, status);
    }
  },
};
