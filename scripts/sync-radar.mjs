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

function cleanXml(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function fetchStooqQuote(stooqSymbol) {
  const url = buildUrl(["stooq", "com"], "/q/l/", {
    s: stooqSymbol.toLowerCase(),
    f: "sd2t2ohlcv",
    h: "",
    e: "csv",
  });
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) return null;
  const lines = (await res.text()).trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const cols = lines[1].split(",");
  const open = parseFloat(cols[3]);
  const close = parseFloat(cols[6]);
  if (!Number.isFinite(close) || close <= 0) return null;
  const pctNum = Number.isFinite(open) && open > 0 ? ((close - open) / open) * 100 : 0;
  return {
    close,
    date: cols[1] && cols[1] !== "N/D" ? cols[1] : new Date().toISOString().slice(0, 10),
    move: "Day " + (pctNum >= 0 ? "+" : "") + pctNum.toFixed(2) + "%",
  };
}

async function syncUsMarket() {
  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const items = [];

  if (FINNHUB_KEY) {
    const ipoUrl = buildUrl(["finnhub", "io"], "/api/v1/calendar/ipo", {
      from: today,
      to: nextMonth,
      token: FINNHUB_KEY,
    });
    const ipoRes = await fetch(ipoUrl);
    if (ipoRes.ok) {
      const ipoData = await ipoRes.json();
      for (const ipo of (ipoData.ipoCalendar || []).slice(0, 12)) {
        const symbol = String(ipo.symbol || ipo.name || "").trim().slice(0, 24);
        if (!symbol) continue;
        items.push({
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

    for (const s of [
      { symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ" },
      { symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" },
      { symbol: "MSFT", name: "Microsoft Corporation", exchange: "NASDAQ" },
    ]) {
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
        score: 76,
        event_date: "Updated " + today,
        doc_url: "https://sec.gov",
        source_name: "Finnhub Quote",
        updated_at: new Date().toISOString(),
      });
    }
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", items);
  console.log("USA synced: " + items.length);
}

async function syncRegionalStocks() {
  const targets = [
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "RELIANCE", name: "Reliance Industries Ltd", stooq: "RELIANCE.IN", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "TCS", name: "Tata Consultancy Services Ltd", stooq: "TCS.IN", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "HDFCBANK", name: "HDFC Bank Ltd", stooq: "HDFCBANK.IN", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "INFY", name: "Infosys Ltd", stooq: "INFY.IN", doc: "https://nseindia.com" },
    { market: "INDIA", exchange: "NSE", currency: "₹", symbol: "ICICIBANK", name: "ICICI Bank Ltd", stooq: "ICICIBANK.IN", doc: "https://nseindia.com" },
    { market: "EUROPE", exchange: "XETRA", currency: "€", symbol: "SAP", name: "SAP SE", stooq: "SAP.DE", doc: "https://europa.eu" },
    { market: "EUROPE", exchange: "XETRA", currency: "€", symbol: "SIE", name: "Siemens AG", stooq: "SIE.DE", doc: "https://europa.eu" },
    { market: "EUROPE", exchange: "XETRA", currency: "€", symbol: "ALV", name: "Allianz SE", stooq: "ALV.DE", doc: "https://europa.eu" },
    { market: "EUROPE", exchange: "LSE", currency: "£", symbol: "AZN", name: "AstraZeneca plc", stooq: "AZN.UK", doc: "https://fca.org.uk" },
    { market: "EUROPE", exchange: "LSE", currency: "£", symbol: "HSBA", name: "HSBC Holdings plc", stooq: "HSBA.UK", doc: "https://fca.org.uk" },
  ];

  const rows = [];
  for (const t of targets) {
    try {
      const q = await fetchStooqQuote(t.stooq);
      if (!q) {
        console.log("Stooq empty for " + t.stooq);
        continue;
      }
      rows.push({
        symbol: t.symbol,
        name: t.name,
        market: t.market,
        exchange: t.exchange,
        asset_type: "STOCK",
        currency: t.currency,
        price_band: q.close.toFixed(2),
        est_listing: q.move,
        verdict: "TRACKING",
        score: 74,
        event_date: "Close " + q.date,
        doc_url: t.doc,
        source_name: "Stooq EOD Feed",
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.log("Stooq err " + t.stooq + ": " + err.message);
    }
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", rows);
  const inCount = rows.filter((r) => r.market === "INDIA").length;
  const euCount = rows.filter((r) => r.market === "EUROPE").length;
  console.log("INDIA synced: " + inCount + " | EUROPE synced: " + euCount);
}

async function syncNewsAndRegionalIpos() {
  const newsRows = [];
  const ipoRows = [];
  const today = new Date().toISOString().slice(0, 10);

  if (MARKETAUX_TOKEN) {
    try {
      const url = buildUrl(["api", "marketaux", "com"], "/v1/news/all", {
        language: "en",
        limit: "9",
        api_token: MARKETAUX_TOKEN,
      });
      const res = await fetch(url);
      if (res.ok) {
        const json = await res.json();
        for (const n of json.data || []) {
          if (!n || !n.url || !n.title) continue;
          newsRows.push({
            title: String(n.title).trim(),
            summary: n.description ? String(n.description).trim() : "",
            url: String(n.url).trim(),
            source: n.source ? String(n.source).trim() : "Marketaux",
            published_at: n.published_at || new Date().toISOString(),
          });
        }
      } else {
        console.log("Marketaux HTTP " + res.status);
      }
    } catch (err) {
      console.log("Marketaux err: " + err.message);
    }
  }

  const feeds = [
    { market: "INDIA", exchange: "NSE/SEBI", currency: "₹", q: "India IPO DRHP RHP NSE BSE", gl: "IN", ceid: "IN:en" },
    { market: "EUROPE", exchange: "EU/UK", currency: "€", q: "Europe UK IPO listing London Euronext", gl: "GB", ceid: "GB:en" },
  ];

  for (const f of feeds) {
    try {
      const rssUrl = buildUrl(["news", "google", "com"], "/rss/search", {
        q: f.q,
        hl: "en",
        gl: f.gl,
        ceid: f.ceid,
      });
      const res = await fetch(rssUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!res.ok) {
        console.log("RSS HTTP " + res.status + " for " + f.market);
        continue;
      }
      const xml = await res.text();
      const blocks = (xml.match(/<item>[\s\S]*?<\/item>/g) || []).slice(0, 4);
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        const title = cleanXml((b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
        const link = cleanXml((b.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
        const pub = cleanXml((b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
        if (!title || !link) continue;
        const sym = f.market.slice(0, 2) + "IPO" + title.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 14);
        ipoRows.push({
          symbol: sym || f.market + "IPO" + i,
          name: title.slice(0, 110),
          market: f.market,
          exchange: f.exchange,
          asset_type: "IPO",
          currency: f.currency,
          price_band: "TBA",
          est_listing: "NEWS WATCH",
          verdict: "TRACKING",
          score: 63,
          event_date: pub ? pub.slice(0, 16) : today,
          doc_url: link,
          source_name: "Google News RSS (" + f.market + ")",
          updated_at: new Date().toISOString(),
        });
        newsRows.push({
          title,
          summary: f.market + " IPO tracking update",
          url: link,
          source: f.market + " IPO Feed",
          published_at: pub ? new Date(pub).toISOString() : new Date().toISOString(),
        });
      }
    } catch (err) {
      console.log("RSS err " + f.market + ": " + err.message);
    }
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", ipoRows);
  await upsertRows("radar_news", "url", newsRows);
  console.log("Regional IPOs synced: " + ipoRows.length + " | News synced: " + newsRows.length);
}

await syncUsMarket();
await syncRegionalStocks();
await syncNewsAndRegionalIpos();
