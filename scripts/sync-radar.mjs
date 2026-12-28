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

function detectMarket(exchange = "") {
  const ex = String(exchange).toUpperCase();
  if (ex.includes("NASDAQ") || ex.includes("NYSE") || ex.includes("AMEX")) return "USA";
  if (ex.includes("NSE") || ex.includes("BSE")) return "INDIA";
  return "EUROPE";
}

function cleanXml(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function syncGlobal() {
  if (!FINNHUB_KEY) {
    console.log("FINNHUB_API_KEY missing.");
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const items = [];

  const ipoUrl = buildUrl(["finnhub", "io"], "/api/v1/calendar/ipo", {
    from: today,
    to: nextMonth,
    token: FINNHUB_KEY,
  });
  const ipoRes = await fetch(ipoUrl);
  if (ipoRes.ok) {
    const ipoData = await ipoRes.json();
    for (const ipo of (ipoData.ipoCalendar || []).slice(0, 15)) {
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

  const usStocks = [
    { symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ" },
    { symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" },
    { symbol: "MSFT", name: "Microsoft Corporation", exchange: "NASDAQ" },
  ];

  for (const s of usStocks) {
    const qUrl = buildUrl(["finnhub", "io"], "/api/v1/quote", {
      symbol: s.symbol,
      token: FINNHUB_KEY,
    });
    const qRes = await fetch(qUrl);
    if (!qRes.ok) continue;
    const q = await qRes.json();
    if (!q || typeof q.c !== "number" || q.c <= 0) continue;
    const pct = typeof q.dp === "number" ? (q.dp >= 0 ? "+" : "") + q.dp.toFixed(2) + "%" : "0.00%";
    items.push({
      symbol: s.symbol,
      name: s.name,
      market: "USA",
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
  console.log("Synced " + items.length + " global rows.");
}

async function syncIndia() {
  const today = new Date().toISOString().slice(0, 10);
  const indiaItems = [];

  const nseStocks = [
    { yahoo: "RELIANCE.NS", short: "RELIANCE", name: "Reliance Industries Ltd" },
    { yahoo: "TCS.NS", short: "TCS", name: "Tata Consultancy Services Ltd" },
    { yahoo: "HDFCBANK.NS", short: "HDFCBANK", name: "HDFC Bank Ltd" },
    { yahoo: "INFY.NS", short: "INFY", name: "Infosys Ltd" },
    { yahoo: "ICICIBANK.NS", short: "ICICIBANK", name: "ICICI Bank Ltd" },
  ];

  for (const s of nseStocks) {
    try {
      const yUrl = buildUrl(
        ["query1", "finance", "yahoo", "com"],
        "/v8/finance/chart/" + encodeURIComponent(s.yahoo),
        { interval: "1d", range: "2d" }
      );
      const res = await fetch(yUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "application/json",
        },
      });
      if (!res.ok) {
        console.log("Yahoo HTTP " + res.status + " for " + s.short);
        continue;
      }
      const json = await res.json();
      const meta = json?.chart?.result?.[0]?.meta;
      const price = meta?.regularMarketPrice;
      const prev = meta?.chartPreviousClose || meta?.previousClose;
      if (typeof price !== "number" || price <= 0) continue;
      const pctNum = typeof prev === "number" && prev > 0 ? ((price - prev) / prev) * 100 : 0;
      const pct = (pctNum >= 0 ? "+" : "") + pctNum.toFixed(2) + "%";
      indiaItems.push({
        symbol: s.short,
        name: s.name,
        market: "INDIA",
        exchange: "NSE",
        asset_type: "STOCK",
        currency: "₹",
        price_band: price.toFixed(2),
        est_listing: "Day " + pct,
        verdict: "TRACKING",
        score: 76,
        event_date: "Updated " + today,
        doc_url: "https://nseindia.com",
        source_name: "NSE via Yahoo Chart",
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.log("Yahoo skip " + s.short + ": " + err.message);
    }
  }

  try {
    const rssUrl = buildUrl(["www", "sebi", "gov", "in"], "/sebirss.xml");
    const rssRes = await fetch(rssUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (rssRes.ok) {
      const xml = await rssRes.text();
      const blocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
      let count = 0;
      for (const block of blocks) {
        const title = cleanXml((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
        const link = cleanXml((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
        const pubDate = cleanXml((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
        if (!title || !/DRHP|RHP|IPO|Draft Red Herring|Red Herring/i.test(title)) continue;
        const shortKey = title.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 20) || "SEBI" + count;
        indiaItems.push({
          symbol: shortKey,
          name: title.slice(0, 120),
          market: "INDIA",
          exchange: "SEBI",
          asset_type: "IPO",
          currency: "₹",
          price_band: "TBA",
          est_listing: "FILING",
          verdict: "TRACKING",
          score: 64,
          event_date: pubDate ? pubDate.slice(0, 16) : today,
          doc_url: link || "https://sebi.gov.in",
          source_name: "SEBI Official RSS",
          updated_at: new Date().toISOString(),
        });
        count += 1;
        if (count >= 8) break;
      }
    } else {
      console.log("SEBI RSS HTTP " + rssRes.status);
    }
  } catch (err) {
    console.log("SEBI RSS skip: " + err.message);
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", indiaItems);
  console.log("Synced " + indiaItems.length + " INDIA rows.");
}

async function syncNews() {
  if (!MARKETAUX_TOKEN) {
    console.log("MARKETAUX_API_TOKEN missing.");
    return;
  }
  const newsUrl = buildUrl(["api", "marketaux", "com"], "/v1/news/all", {
    language: "en",
    limit: "10",
    api_token: MARKETAUX_TOKEN,
  });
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
  console.log("Synced " + rows.length + " news rows.");
}

await syncGlobal();
await syncIndia();
await syncNews();
