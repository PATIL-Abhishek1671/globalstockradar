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

function cleanXml(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function syncIposAndStocks() {
  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const items = [];

  if (FINNHUB_KEY) {
    const ipoUrl =
      "https://finnhub.io" +
      encodeURIComponent(today) +
      "&to=" +
      encodeURIComponent(nextMonth) +
      "&token=" +
      encodeURIComponent(FINNHUB_KEY);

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
          doc_url:
            market === "USA"
              ? "https://sec.gov"
              : "https://sebi.gov.in",
          source_name: "Finnhub IPO Calendar",
          updated_at: new Date().toISOString(),
        });
      }
    }

    const usStocks = [
      { symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ" },
      { symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" },
      { symbol: "MSFT", name: "Microsoft Corporation", exchange: "NASDAQ" },
    ];

    for (const s of usStocks) {
      const quoteUrl =
        "https://finnhub.io" +
        encodeURIComponent(s.symbol) +
        "&token=" +
        encodeURIComponent(FINNHUB_KEY);

      const qRes = await fetch(quoteUrl);
      if (!qRes.ok) continue;
      const q = await qRes.json();
      if (!q || typeof q.c !== "number" || q.c <= 0) continue;
      const pct =
        typeof q.dp === "number" ? (q.dp >= 0 ? "+" : "") + q.dp.toFixed(2) + "%" : "0.00%";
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
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", items);
  console.log("Synced " + items.length + " global radar_items rows.");
}

async function syncIndiaMarket() {
  const today = new Date().toISOString().slice(0, 10);
  const indiaItems = [];

  const nseStocks = [
    { symbol: "RELIANCE.NS", short: "RELIANCE", name: "Reliance Industries Ltd" },
    { symbol: "TCS.NS", short: "TCS", name: "Tata Consultancy Services Ltd" },
    { symbol: "HDFCBANK.NS", short: "HDFCBANK", name: "HDFC Bank Ltd" },
    { symbol: "INFY.NS", short: "INFY", name: "Infosys Ltd" },
    { symbol: "ICICIBANK.NS", short: "ICICIBANK", name: "ICICI Bank Ltd" },
  ];

  for (const s of nseStocks) {
    try {
      const url =
        "https://yahoo.com" +
        encodeURIComponent(s.symbol) +
        "?interval=1d&range=2d";
      const res = await fetch(url, {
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
      console.log("India stock skip " + s.short + ": " + err.message);
    }
  }

  let gotIndiaIpos = false;
  const nseHeaders = {
    "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
    Accept: "application/json,text/plain,*/*",
    "Accept-Language": "en-IN,en;q=0.9",
    Referer: "https://nseindia.com",
  };

  for (const path of ["/api/ipo-current-issue", "/api/ipo-upcoming"]) {
    try {
      const ipoRes = await fetch("https://nseindia.com" + path, { headers: nseHeaders });
      if (!ipoRes.ok) {
        console.log("NSE " + path + " HTTP " + ipoRes.status);
        continue;
      }
      const list = await ipoRes.json();
      if (!Array.isArray(list)) continue;
      for (const ipo of list.slice(0, 12)) {
        const symbol = String(ipo.symbol || ipo.companyName || "").trim().slice(0, 24);
        if (!symbol) continue;
        const name = String(ipo.companyName || symbol).trim();
        const priceBand = String(ipo.issuePrice || ipo.priceBand || "TBA").trim();
        const start = ipo.issueStartDate || "";
        const end = ipo.issueEndDate || "";
        indiaItems.push({
          symbol,
          name,
          market: "INDIA",
          exchange: "NSE",
          asset_type: "IPO",
          currency: "₹",
          price_band: priceBand || "TBA",
          est_listing: String(ipo.status || "UPCOMING").toUpperCase(),
          verdict: "TRACKING",
          score: 65,
          event_date: start && end ? start + " to " + end : start || "Upcoming",
          doc_url: "https://sebi.gov.in",
          source_name: "NSE India IPO",
          updated_at: new Date().toISOString(),
        });
        gotIndiaIpos = true;
      }
    } catch (err) {
      console.log("NSE IPO skip " + path + ": " + err.message);
    }
  }

  if (!gotIndiaIpos) {
    try {
      const rssRes = await fetch("https://sebi.gov.in", {
        headers: { "User-Agent": "Mozilla/5.0" },
      });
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
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", indiaItems);
  console.log("Synced " + indiaItems.length + " INDIA radar_items rows.");
}

async function syncNews() {
  if (!MARKETAUX_TOKEN) return;
  const newsUrl =
    "https://marketaux.com" +
    encodeURIComponent(MARKETAUX_TOKEN);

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
await syncIndiaMarket();
await syncNews();
