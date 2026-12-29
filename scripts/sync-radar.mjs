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

function extractCookieHeader(res) {
  const list =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") || "").split(/,(?=[^;]+?=)/);
  return list
    .map((c) => c.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function pickSub(cats, pattern) {
  for (const c of cats) {
    const label = String(c.category || c.srNo || c.description || "");
    if (pattern.test(label)) {
      const val = c.noOfTimes || c.subscription || c.times;
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        return String(val).trim() + (String(val).includes("x") ? "" : "x");
      }
    }
  }
  return null;
}

async function syncIndianLiveIpos() {
  const host = ["www", "nseindia", "com"];
  const baseHeaders = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-IN,en;q=0.9",
  };

  let cookie = "";
  try {
    const warmRes = await fetch(
      buildUrl(host, "/market-data/all-upcoming-issues-ipo"),
      { headers: baseHeaders }
    );
    cookie = extractCookieHeader(warmRes);
    console.log("NSE warmup HTTP " + warmRes.status + " | cookie len: " + cookie.length);
  } catch (err) {
    console.log("NSE warmup err: " + err.message);
  }

  const apiHeaders = {
    ...baseHeaders,
    Accept: "application/json,text/plain,*/*",
    Referer: buildUrl(host, "/market-data/all-upcoming-issues-ipo"),
    ...(cookie ? { Cookie: cookie } : {}),
  };

  const rows = [];
  for (const path of ["/api/ipo-current-issue", "/api/ipo-upcoming"]) {
    try {
      const res = await fetch(buildUrl(host, path), { headers: apiHeaders });
      console.log("NSE " + path + " HTTP " + res.status);
      if (!res.ok) continue;
      const list = await res.json();
      if (!Array.isArray(list)) continue;

      for (const ipo of list.slice(0, 15)) {
        const symbol = String(ipo.symbol || "").trim().slice(0, 24);
        const name = String(ipo.companyName || symbol).trim();
        if (!symbol) continue;

        let qib = null;
        let nii = null;
        let retail = null;

        if (path === "/api/ipo-current-issue") {
          try {
            const catRes = await fetch(
              buildUrl(host, "/api/ipo-active-cat", { symbol }),
              { headers: apiHeaders }
            );
            if (catRes.ok) {
              const catJson = await catRes.json();
              const cats = Array.isArray(catJson)
                ? catJson
                : Array.isArray(catJson.dataList)
                ? catJson.dataList
                : [];
              qib = pickSub(cats, /QIB|Qualified/i);
              nii = pickSub(cats, /NII|Non[- ]?Institutional|HNI/i);
              retail = pickSub(cats, /RII|Retail|Individual/i);
            }
          } catch (e) {}
        }

        const lotRaw = parseInt(ipo.lotSize || ipo.bidLot || "", 10);
        const rawBand = String(ipo.priceBand || ipo.issuePrice || "TBA")
          .replace(/Rs\.?|₹/gi, "")
          .trim();

        rows.push({
          symbol,
          name,
          market: "INDIA",
          exchange: String(ipo.series || "NSE").toUpperCase() === "SME" ? "NSE SME" : "NSE",
          asset_type: "IPO",
          currency: "₹",
          price_band: rawBand || "TBA",
          lot_size: Number.isFinite(lotRaw) && lotRaw > 0 ? lotRaw : null,
          est_listing: String(
            ipo.status || (path === "/api/ipo-current-issue" ? "OPEN" : "UPCOMING")
          ).toUpperCase(),
          verdict: "TRACKING",
          score: path === "/api/ipo-current-issue" ? 72 : 64,
          open_date: ipo.issueStartDate ? String(ipo.issueStartDate).trim() : null,
          close_date: ipo.issueEndDate ? String(ipo.issueEndDate).trim() : null,
          qib_sub: qib,
          nii_sub: nii,
          retail_sub: retail,
          drhp_url: buildUrl(host, "/market-data/all-upcoming-issues-ipo"),
          doc_url: buildUrl(["www", "sebi", "gov", "in"], "/sebiweb/home/HomeAction.do", {
            doListing: "yes",
            sid: "3",
            ssid: "15",
            smid: "10",
          }),
          source_name: "NSE India Live IPO API",
          updated_at: new Date().toISOString(),
        });
      }
    } catch (err) {
      console.log("NSE " + path + " err: " + err.message);
    }
  }

  await upsertRows("radar_items", "symbol,exchange,asset_type", rows);
  console.log("India live IPOs synced: " + rows.length);
}

async function syncUsIposAndStocks() {
  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const rows = [];

  if (FINNHUB_KEY) {
    const ipoRes = await fetch(
      buildUrl(["finnhub", "io"], "/api/v1/calendar/ipo", {
        from: today,
        to: nextMonth,
        token: FINNHUB_KEY,
      })
    );
    if (ipoRes.ok) {
      const json = await ipoRes.json();
      for (const ipo of (json.ipoCalendar || []).slice(0, 10)) {
        const symbol = String(ipo.symbol || ipo.name || "").trim().slice(0, 24);
        if (!symbol) continue;
        rows.push({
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
          open_date: ipo.date || null,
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
      const qRes = await fetch(
        buildUrl(["finnhub", "io"], "/api/v1/quote", {
          symbol: s.symbol,
          token: FINNHUB_KEY,
        })
      );
      if (!qRes.ok) continue;
      const q = await qRes.json();
      if (!q || typeof q.c !== "number" || q.c <= 0) continue;
      const pct = typeof q.dp === "number" ? (q.dp >= 0 ? "+" : "") + q.dp.toFixed(2) + "%" : "0.00%";
      rows.push({
        symbol: s.symbol,
        name: s.name,
        market: "USA",
        exchange: s.exchange,
        asset_type: "STOCK",
        currency: "$",
        price_band: q.c.toFixed(2),
        change_pct: typeof q.dp === "number" ? Number(q.dp.toFixed(2)) : null,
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

  await upsertRows("radar_items", "symbol,exchange,asset_type", rows);
  console.log("USA synced: " + rows.length);
}

async function syncNews() {
  if (!MARKETAUX_TOKEN) return;
  const res = await fetch(
    buildUrl(["api", "marketaux", "com"], "/v1/news/all", {
      language: "en",
      filter_entities: "true",
      limit: "9",
      api_token: MARKETAUX_TOKEN,
    })
  );
  if (!res.ok) return;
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
  console.log("News synced: " + rows.length);
}

await syncIndianLiveIpos();
await syncUsIposAndStocks();
await syncNews();
