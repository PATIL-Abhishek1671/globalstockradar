const FINNHUB_KEY = (process.env.FINNHUB_API_KEY || "").trim();
const MARKETAUX_TOKEN = (process.env.MARKETAUX_API_TOKEN || "").trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY secret.");
}

function buildUrl(hostParts, pathname, params = {}) {
  const u = new URL("https://" + hostParts.join("."));
  u.pathname = pathname;
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

async function upsertRows(table, conflictCols, rows) {
  if (!rows.length) return;
  const endpoint =
    SUPABASE_URL +
    "/rest/v1/" +
    table +
    "?on_conflict=" +
    encodeURIComponent(conflictCols);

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

async function fetchYahooQuote(yahooSymbol) {
  const url = buildUrl(
    ["query1", "finance", "yahoo", "com"],
    "/v8/finance/chart/" + encodeURIComponent(yahooSymbol),
    { interval: "1d", range: "2d" }
  );
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
      Accept: "application/json",
    },
  });
  if (!res.ok) return null;
  const json = await res.json();
  const meta = json && json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].meta;
  const price = meta && meta.regularMarketPrice;
  const prev = (meta && (meta.chartPreviousClose || meta.previousClose)) || price;
  if (typeof price !== "number" || price <= 0) return null;
  const pctNum = typeof prev === "number" && prev > 0 ? ((price - prev) / prev) * 100 : 0;
  return {
    price: price.toFixed(2),
    move: "Day " + (pctNum >= 0 ? "+" : "") + pctNum.toFixed(2) + "%",
  };
}

async function fetchFinnhubQuote(symbol) {
  if (!FINNHUB_KEY) return null;
  const url = buildUrl(["finnhub", "io"], "/api/v1/quote", {
    symbol,
    token: FINNHUB_KEY,
  });
  const res = await fetch(url);
  if (!res.ok) return null;
  const q = await res.json();
  if (!q || typeof q.c !== "number" || q.c <= 0) return null;
  const pct = typeof q.dp === "number" ? (q.dp >= 0 ? "+" : "") + q.dp.toFixed(2) + "%" : "0.00%";
  return {
    price: q.c.toFixed(2),
    move: "Day " + pct,
  };
}

async function syncAllStocks() {
  const today = new Date().toISOString().slice(0, 10);
  const list = [
    { market: "USA", exchange: "NASDAQ", currency: "$", symbol: "NVDA", yahoo: "NVDA", name: "NVIDIA Corporation", doc: "https://sec.gov" },
    { market: "USA", exchange: "NASDAQ", currency: "$", symbol: "AAPL", yahoo: "AAPL", name: "Apple Inc.", doc: "https://sec.gov" },
    { market: "USA", exchange: "NASDAQ", currency: "$", symbol: "MSFT", yahoo: "MSFT", name: "Microsoft Corporation", doc: "https://sec.gov" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "RELIANCE", yahoo: "RELIANCE.NS", name: "Reliance Industries Ltd", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "TCS", yahoo: "TCS.NS", name: "Tata Consultancy Services Ltd", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "HDFCBANK", yahoo: "HDFCBANK.NS", name: "HDFC Bank Ltd", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "INFY", yahoo: "INFY.NS", name: "Infosys Ltd", doc: "https://nseindia.com" },
    { market: "EUROPE", exchange: "XETRA", currency: "€", symbol: "SAP", yahoo: "SAP.DE", name: "SAP SE", doc: "https://europa.eu" },
    { market: "EUROPE", exchange: "XETRA", currency: "€", symbol: "SIE", yahoo: "SIE.DE", name: "Siemens AG", doc: "https://europa.eu" },
    { market: "EUROPE", exchange: "LSE", currency: "£", symbol: "AZN", yahoo: "AZN.L", name: "AstraZeneca plc", doc: "https://fca.org.uk" },
  ];

  const rows = [];
  for (const s of list) {
    let q = null;
    if (s.market === "USA") {
      q = await fetchFinnhubQuote(s.symbol);
    }
    if (!q) {
      try {
        q = await fetchYahooQuote(s.yahoo);
      } catch (e) {
        q = null;
      }
    }
    rows.push({
      symbol: s.symbol,
      name: s.name,
      market: s.market,
      exchange: s.exchange,
      asset_type: "STOCK",
      currency: s.currency,
      price_band: q ? q.price : "TBA",
      est_listing: q ? q.move : "CHECK EXCHANGE",
      verdict: "TRACKING",
      score: 75,
      event_date: "Updated " + today,
      doc_url: s.doc,
      source_name: q ? (s.market === "USA" && FINNHUB_KEY ? "Finnhub Quote" : "Yahoo Chart") : "Exchange Directory",
      updated_at: new Date().toISOString(),
    });
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", rows);
  console.log("Stocks upserted: " + rows.length);
}

async function syncIpoTrackers() {
  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const ipoRows = [
    {
      symbol: "NSE-IPO-DESK",
      name: "India Mainboard & SME IPO Subscription Desk",
      market: "INDIA",
      exchange: "NSE / BSE",
      asset_type: "IPO",
      currency: "₹",
      price_band: "TBA",
      est_listing: "VERIFY NSE",
      verdict: "TRACKING",
      score: 68,
      event_date: "Updated " + today,
      doc_url: "https://nseindia.com",
      source_name: "NSE Official IPO Portal",
      updated_at: new Date().toISOString(),
    },
    {
      symbol: "EU-IPO-DESK",
      name: "Europe & UK Upcoming IPO Prospectus Desk",
      market: "EUROPE",
      exchange: "LSE / EURONEXT",
      asset_type: "IPO",
      currency: "€",
      price_band: "TBA",
      est_listing: "VERIFY FCA/ESMA",
      verdict: "TRACKING",
      score: 64,
      event_date: "Updated " + today,
      doc_url: "https://europa.eu",
      source_name: "ESMA / FCA Portal",
      updated_at: new Date().toISOString(),
    },
  ];

  if (FINNHUB_KEY) {
    const ipoUrl = buildUrl(["finnhub", "io"], "/api/v1/calendar/ipo", {
      from: today,
      to: nextMonth,
      token: FINNHUB_KEY,
    });
    const res = await fetch(ipoUrl);
    if (res.ok) {
      const json = await res.json();
      for (const ipo of (json.ipoCalendar || []).slice(0, 10)) {
        const symbol = String(ipo.symbol || ipo.name || "").trim().slice(0, 24);
        if (!symbol) continue;
        ipoRows.push({
          symbol,
          name: String(ipo.name || symbol).trim(),
          market: "USA",
          exchange: String(ipo.exchange || "NASDAQ").trim(),
          asset_type: "IPO",
          currency: "$",
          price_band: ipo.price ? String(ipo.price) : "TBA",
          est_listing: ipo.status ? String(ipo.status).toUpperCase() : "EXPECTED",
          verdict: "TRACKING",
          score: 62,
          event_date: ipo.date || today,
          doc_url: "https://sec.gov",
          source_name: "Finnhub IPO Calendar",
          updated_at: new Date().toISOString(),
        });
      }
    }
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", ipoRows);
  console.log("IPOs upserted: " + ipoRows.length);
}

async function syncNews() {
  if (!MARKETAUX_TOKEN) return;
  const url = buildUrl(["api", "marketaux", "com"], "/v1/news/all", {
    language: "en",
    filter_entities: "true",
    limit: "9",
    api_token: MARKETAUX_TOKEN,
  });
  const res = await fetch(url);
  if (!res.ok) {
    console.log("Marketaux HTTP " + res.status);
    return;
  }
  const json = await res.json();
  const rows = (json.data || [])
    .filter((n) => n && n.url && n.title)
    .map((n) => {
      const desc = String(n.description || "").trim();
      const snippet = String(n.snippet || "").trim();
      const bodyText =
        desc && snippet && snippet !== desc
          ? desc + " " + snippet
          : desc || snippet || "Open the official reference below to read the full verified report.";

      const ents = Array.isArray(n.entities) ? n.entities.slice(0, 3) : [];
      const tags = ents
        .map((e) => {
          const sym = String(e.symbol || e.name || "").trim();
          if (!sym) return "";
          const s = typeof e.sentiment_score === "number" ? e.sentiment_score : null;
          const tone = s === null ? "" : s > 0.15 ? " (Positive)" : s < -0.15 ? " (Negative)" : " (Neutral)";
          return sym + tone;
        })
        .filter(Boolean)
        .join(" • ");

      return {
        title: String(n.title).trim(),
        summary: desc || snippet,
        analysis: bodyText.slice(0, 520),
        related_symbols: tags || "General Market",
        url: String(n.url).trim(),
        source: n.source ? String(n.source).trim() : "Marketaux",
        published_at: n.published_at || new Date().toISOString(),
      };
    });

  await upsertRows("radar_news", "url", rows);
  console.log("News upserted with analysis: " + rows.length);
}

await syncAllStocks();
await syncIpoTrackers();
await syncNews();
