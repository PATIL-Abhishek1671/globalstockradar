const FINNHUB_KEY = (process.env.FINNHUB_API_KEY || "").trim();
const MARKETAUX_TOKEN = (process.env.MARKETAUX_API_TOKEN || "").trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

const missing = [];
if (!SUPABASE_URL) missing.push("SUPABASE_URL");
if (!SUPABASE_KEY) missing.push("SUPABASE_SERVICE_ROLE_KEY");
if (missing.length > 0) {
  throw new Error("Missing GitHub Secrets: " + missing.join(", "));
}
if (!SUPABASE_URL.startsWith("https://")) {
  throw new Error("SUPABASE_URL must start with https://");
}

async function upsertRows(table, conflictCols, rows) {
  if (!rows.length) return;
  const endpoint = [
    SUPABASE_URL,
    "/rest/v1/",
    table,
    "?on_conflict=",
    encodeURIComponent(conflictCols),
  ].join("");

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + SUPABASE_KEY,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error("Supabase " + table + " HTTP " + res.status + ": " + errBody.slice(0, 200));
  }
}

function detectMarket(exchange = "") {
  const ex = String(exchange).toUpperCase();
  if (ex.includes("NASDAQ") || ex.includes("NYSE") || ex.includes("AMEX")) return "USA";
  if (ex.includes("NSE") || ex.includes("BSE")) return "INDIA";
  return "EUROPE";
}

async function syncIposAndStocks() {
  if (!FINNHUB_KEY) {
    console.log("FINNHUB_API_KEY secret is empty; skipping.");
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const items = [];

  const ipoUrl = [
    "https://",
    "finnhub.io",
    "/api/v1/calendar/ipo?from=",
    encodeURIComponent(today),
    "&to=",
    encodeURIComponent(nextMonth),
    "&token=",
    encodeURIComponent(FINNHUB_KEY),
  ].join("");

  const ipoRes = await fetch(ipoUrl);
  if (ipoRes.ok) {
    const ipoData = await ipoRes.json();
    for (const ipo of (ipoData.ipoCalendar || []).slice(0, 20)) {
      const symbol = String(ipo.symbol || ipo.name || "").trim().slice(0, 24);
      if (!symbol) continue;
      const exchange = String(ipo.exchange || "GLOBAL").trim();
      const market = detectMarket(exchange);
      items.push({
        symbol,
        name: String(ipo.name || symbol).trim(),
        market,
        exchange,
        asset_type: "IPO",
        currency: market === "INDIA" ? "₹" : "$",
        price_band: ipo.price ? String(ipo.price) : "TBA",
        est_listing: ipo.status ? String(ipo.status).toUpperCase() : "EXPECTED",
        verdict: "TRACKING",
        score: 60,
        event_date: ipo.date || today,
        doc_url: market === "USA" ? "https://sec.gov" : "https://sebi.gov.in",
        source_name: "Finnhub IPO Calendar",
        updated_at: new Date().toISOString(),
      });
    }
  } else {
    console.log("Finnhub IPO HTTP " + ipoRes.status);
  }

  const trackedStocks = [
    { symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ", market: "USA" },
    { symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", market: "USA" },
    { symbol: "MSFT", name: "Microsoft Corporation", exchange: "NASDAQ", market: "USA" },
  ];

  for (const s of trackedStocks) {
    const quoteUrl = [
      "https://",
      "finnhub.io",
      "/api/v1/quote?symbol=",
      encodeURIComponent(s.symbol),
      "&token=",
      encodeURIComponent(FINNHUB_KEY),
    ].join("");

    const qRes = await fetch(quoteUrl);
    if (!qRes.ok) {
      console.log("Finnhub quote HTTP " + qRes.status + " for " + s.symbol);
      continue;
    }
    const q = await qRes.json();
    if (!q || typeof q.c !== "number" || q.c <= 0) continue;
    const pct = typeof q.dp === "number" ? (q.dp >= 0 ? "+" : "") + q.dp.toFixed(2) + "%" : "0.00%";
    items.push({
      symbol: s.symbol,
      name: s.name,
      market: s.market,
      exchange: s.exchange,
      asset_type: "STOCK",
      currency: "$",
      price_band: q.c.toFixed(2),
      est_listing: "Day " + pct,
      verdict: "TRACKING",
      score: 75,
      event_date: "Updated " + today,
      doc_url: "https://sec.gov",
      source_name: "Finnhub Quote",
      updated_at: new Date().toISOString(),
    });
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", items);
  console.log("Synced " + items.length + " radar_items rows.");
}

async function syncNews() {
  if (!MARKETAUX_TOKEN) {
    console.log("MARKETAUX_API_TOKEN secret is empty; skipping.");
    return;
  }

  const newsUrl = [
    "https://",
    "marketaux.com",
    "/v1/news/all?language=en&limit=10&api_token=",
    encodeURIComponent(MARKETAUX_TOKEN),
  ].join("");

  const res = await fetch(newsUrl);
  if (!res.ok) {
    console.log("Marketaux HTTP " + res.status);
    return;
  }

  const json = await res.json();
  const rows = (json.data || [])
    .filter((n) => n && n.url && n.title)
    .map((n) => ({
      title: String(n.title).trim(),
      summary: n.description ? String(n.description).trim() : "",
      url: String(n.url).trim(),
      source: n.source ? String(n.source).trim() : "Marketaux",
      published_at: n.published_at || new Date().toISOString(),
    }));

  await upsertRows("radar_news", "url", rows);
  console.log("Synced " + rows.length + " radar_news rows.");
}

await syncIposAndStocks();
await syncNews();
