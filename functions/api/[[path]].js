// 공개 시세 프록시 (Cloudflare Pages Functions / advanced mode)
// - /api/quote?symbol=&type=kr|us|crypto|index&range=2y|5y|max&interval=1d|1wk|1mo|60m|5m
// - /api/search?q=  종목 검색 (네이버 자동완성 + Yahoo 검색 + 업비트 마켓)
// - /api/news?q=    뉴스 제목·시각 (Yahoo 검색 뉴스)
// - /api/macro      시장 환경 지표 묶음
// - /api/fng        암호화폐 공포·탐욕 (alternative.me)
// - /api/profile?symbol=&type= 기업정보 (Yahoo·네이버·CoinGecko 공개 데이터)
// - /api/test       제공자 연결 테스트
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'application/json' };
function json(obj, status = 200, maxAge = 60) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + maxAge } });
}
async function yahooChart(sym, range, interval) {
  let r = null, lastErr = null;
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      r = await fetch('https://' + host + '/v8/finance/chart/' + encodeURIComponent(sym) + '?range=' + range + '&interval=' + interval, { headers: UA, cf: { cacheTtl: 60 } });
      if (r.ok) break;
      lastErr = new Error('yahoo ' + r.status);
    } catch (e) { lastErr = e; }
  }
  if (!r || !r.ok) throw lastErr || new Error('yahoo fail');
  const d = await r.json();
  const res = d && d.chart && d.chart.result && d.chart.result[0];
  if (!res || !res.timestamp) throw new Error('yahoo empty');
  const q = res.indicators.quote[0];
  const candles = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    if (q.close[i] == null) continue;
    candles.push({ t: res.timestamp[i] * 1000, o: q.open[i] ?? q.close[i], h: q.high[i] ?? q.close[i], l: q.low[i] ?? q.close[i], c: q.close[i], v: q.volume[i] || 0 });
  }
  if (candles.length < 10) throw new Error('yahoo short');
  const m = res.meta || {};
  return {
    source: 'Yahoo Finance 공개 시세', symbol: sym, currency: m.currency || 'USD',
    price: m.regularMarketPrice ?? candles[candles.length - 1].c,
    // chartPreviousClose는 조회 구간 시작 직전 종가라 전일 종가가 아니다. 일봉이면 직전 봉 종가를 쓴다.
    prevClose: interval === '1d' && candles.length > 1 ? candles[candles.length - 2].c : (m.previousClose ?? null),
    marketTime: (m.regularMarketTime || 0) * 1000 || candles[candles.length - 1].t,
    exchange: m.exchangeName || '', instrumentType: m.instrumentType || '',
    fiftyTwoWeekHigh: m.fiftyTwoWeekHigh ?? null, fiftyTwoWeekLow: m.fiftyTwoWeekLow ?? null,
    candles
  };
}
async function stooq(symbol) {
  const r = await fetch('https://stooq.com/q/d/l/?s=' + encodeURIComponent(symbol.toLowerCase()) + '.us&i=d', { headers: UA });
  if (!r.ok) throw new Error('stooq ' + r.status);
  const lines = (await r.text()).trim().split('\n').slice(1);
  const candles = lines.map(line => { const p = line.split(','); return { t: Date.parse(p[0]), o: +p[1], h: +p[2], l: +p[3], c: +p[4], v: +p[5] || 0 }; }).filter(c => c.c > 0).slice(-750);
  if (candles.length < 30) throw new Error('stooq short');
  return { source: 'Stooq 공개 시세 (fallback, 전일 종가 기준일 수 있음)', symbol, currency: 'USD', price: candles[candles.length - 1].c, prevClose: candles[candles.length - 2].c, marketTime: candles[candles.length - 1].t, exchange: 'US', candles };
}
async function upbitCandles(market, interval) {
  // interval: 1d | 1wk | 1mo | 240m | 60m | 5m
  let path = 'days', count = 200;
  if (interval === '1wk') { path = 'weeks'; count = 200; }
  else if (interval === '1mo') { path = 'months'; count = 120; }
  else if (/^\d+m$/.test(interval)) { path = 'minutes/' + interval.slice(0, -1); count = 200; }
  let lastErr = null;
  const pages = path === 'days' ? 6 : 1; // 일봉은 200개씩 나눠 상장 이후 최대 1,200봉까지
  let all = [];
  let to = null;
  for (let page = 0; page < pages; page++) {
    let got = null;
    for (let attempt = 0; attempt < 2 && !got; attempt++) {
      try {
        const url = 'https://api.upbit.com/v1/candles/' + path + '?market=' + encodeURIComponent(market) + '&count=' + count + (to ? '&to=' + encodeURIComponent(to) : '');
        const r = await fetch(url, { headers: { Accept: 'application/json' }, cf: { cacheTtl: 30 } });
        if (!r.ok) { lastErr = new Error('upbit ' + r.status); continue; }
        const d = await r.json();
        if (!Array.isArray(d) || !d.length) { lastErr = new Error('upbit empty'); continue; }
        got = d;
      } catch (e) { lastErr = e; }
    }
    if (!got) break;
    all = all.concat(got);
    if (got.length < count) break;
    to = got[got.length - 1].candle_date_time_utc + 'Z';
  }
  const seen = new Set();
  const candles = all.slice().reverse()
    .filter(c => c && c.trade_price > 0 && !seen.has(c.candle_date_time_kst) && seen.add(c.candle_date_time_kst))
    .map(c => ({ t: Date.parse(c.candle_date_time_kst + '+09:00'), o: c.opening_price, h: c.high_price, l: c.low_price, c: c.trade_price, v: c.candle_acc_trade_volume || 0, tv: c.candle_acc_trade_price || 0 }));
  if (candles.length >= 10) return candles;
  throw lastErr || new Error('upbit fail');
}
async function cryptoQuote(symbol, interval) {
  if (!/^[A-Z]{3,4}-[A-Z0-9]{2,10}$/.test(symbol)) return json({ error: 'bad market' }, 400);
  let candles;
  try { candles = await upbitCandles(symbol, interval); }
  catch (e) {
    // fallback: Binance 공개 일봉 (USDT 기준, 환산 아님을 표시)
    try {
      const base = symbol.split('-')[1];
      const r = await fetch('https://api.binance.com/api/v3/klines?symbol=' + base + 'USDT&interval=1d&limit=400', { headers: UA });
      if (!r.ok) throw new Error('binance ' + r.status);
      const d = await r.json();
      candles = d.map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
      const last = candles[candles.length - 1];
      return json({ source: 'Binance 공개 시세 (fallback, USDT 기준)', symbol, currency: 'USDT', price: last.c, prevClose: candles[candles.length - 2].c, marketTime: last.t, exchange: 'Binance', candles });
    } catch (e2) { return json({ error: '조회 실패' }, 502); }
  }
  let price = candles[candles.length - 1].c;
  let marketTime = candles[candles.length - 1].t;
  let prevClose = candles.length > 1 ? candles[candles.length - 2].c : null;
  try {
    const r = await fetch('https://api.upbit.com/v1/ticker?markets=' + encodeURIComponent(symbol), { headers: { Accept: 'application/json' }, cf: { cacheTtl: 10 } });
    if (r.ok) {
      const tr = await r.json();
      const t0 = Array.isArray(tr) ? tr[0] : null;
      if (t0 && t0.trade_price > 0 && t0.trade_price / price > 0.5 && t0.trade_price / price < 2) { price = t0.trade_price; marketTime = t0.timestamp || marketTime; prevClose = t0.prev_closing_price || prevClose; }
    }
  } catch (e) { /* 종가 대체 유지 */ }
  return json({ source: 'Upbit 공개 시세', symbol, currency: 'KRW', price, prevClose, marketTime, exchange: 'Upbit', candles });
}
async function quote(url) {
  const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
  const type = url.searchParams.get('type') || 'us';
  const range = ['1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'max'].includes(url.searchParams.get('range')) ? url.searchParams.get('range') : '2y';
  const interval = ['1d', '1wk', '1mo', '60m', '30m', '15m', '5m', '240m'].includes(url.searchParams.get('interval')) ? url.searchParams.get('interval') : '1d';
  if (type === 'crypto') return cryptoQuote(symbol, interval);
  if (!/^[A-Z0-9.\-^=]{1,20}$/.test(symbol)) return json({ error: 'bad symbol' }, 400);
  const candidates = type === 'kr' ? [symbol + '.KS', symbol + '.KQ'] : [symbol];
  for (const sym of candidates) {
    try { return json(await yahooChart(sym, range, interval === '240m' ? '60m' : interval)); }
    catch (e) { /* next */ }
  }
  if (type === 'us' && interval === '1d') {
    try { return json(await stooq(symbol)); } catch (e) { /* fallthrough */ }
  }
  return json({ error: '조회 실패' }, 502);
}
let upbitMarketsCache = null;
async function search(url) {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return json({ items: [] });
  const items = [];
  // 네이버 자동완성 (한국주식·해외주식 한글명)
  try {
    const r = await fetch('https://ac.stock.naver.com/ac?q=' + encodeURIComponent(q) + '&target=stock,index,marketindicator', { headers: UA, cf: { cacheTtl: 300 } });
    if (r.ok) {
      const d = await r.json();
      for (const it of (d.items || []).slice(0, 12)) {
        const isKr = it.nationCode === 'KOR';
        items.push({ name: it.name, code: it.code, type: isKr ? 'kr' : 'us', market: it.typeName || it.nationName || '', source: '네이버 검색' });
      }
    }
  } catch (e) { /* ignore */ }
  // Yahoo 검색 (영문 티커·이름)
  if (/^[A-Za-z0-9 .\-]+$/.test(q)) {
    try {
      const r = await fetch('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=8&newsCount=0', { headers: UA, cf: { cacheTtl: 300 } });
      if (r.ok) {
        const d = await r.json();
        for (const it of (d.quotes || [])) {
          if (!it.symbol) continue;
          const isKr = /\.(KS|KQ)$/.test(it.symbol);
          items.push({ name: it.shortname || it.longname || it.symbol, code: isKr ? it.symbol.replace(/\.(KS|KQ)$/, '') : it.symbol, type: isKr ? 'kr' : 'us', market: it.exchDisp || '', source: 'Yahoo 검색' });
        }
      }
    } catch (e) { /* ignore */ }
  }
  // 업비트 원화 마켓 (한글명·심볼)
  try {
    if (!upbitMarketsCache) {
      const r = await fetch('https://api.upbit.com/v1/market/all?isDetails=false', { headers: { Accept: 'application/json' }, cf: { cacheTtl: 3600 } });
      if (r.ok) upbitMarketsCache = (await r.json()).filter(m => m.market.startsWith('KRW-'));
    }
    if (upbitMarketsCache) {
      const ql = q.toLowerCase();
      for (const m of upbitMarketsCache) {
        if (m.korean_name.includes(q) || m.english_name.toLowerCase().includes(ql) || m.market.toLowerCase().includes(ql)) {
          items.push({ name: m.korean_name, code: m.market, type: 'crypto', market: '업비트 원화', source: '업비트 마켓' });
          if (items.length > 30) break;
        }
      }
    }
  } catch (e) { /* ignore */ }
  const seen = new Set();
  return json({ items: items.filter(i => { const k = i.type + ':' + i.code; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 24) }, 200, 120);
}
async function news(url) {
  const q = (url.searchParams.get('q') || 'stock market').trim();
  try {
    let r = await fetch('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=0&newsCount=12', { headers: UA, cf: { cacheTtl: 300 } });
    if (!r.ok) r = await fetch('https://query1.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=0&newsCount=12', { headers: UA, cf: { cacheTtl: 300 } });
    if (!r.ok) throw new Error('news ' + r.status);
    const d = await r.json();
    const items = (d.news || []).map(n => ({ title: n.title, publisher: n.publisher || '', time: (n.providerPublishTime || 0) * 1000 })).filter(n => n.title);
    return json({ items, source: 'Yahoo Finance 뉴스 제목' }, 200, 300);
  } catch (e) {
    // fallback: Yahoo Finance RSS (제목·발행 시각만)
    try {
      const sym = q.split(' ')[0].toUpperCase();
      const r = await fetch('https://feeds.finance.yahoo.com/rss/2.0/headline?s=' + encodeURIComponent(sym) + '&region=US&lang=en-US', { headers: UA, cf: { cacheTtl: 300 } });
      if (!r.ok) throw new Error('rss ' + r.status);
      const xml = await r.text();
      const items = [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>/g)]
        .map(m => ({ title: m[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").trim(), publisher: 'Yahoo Finance', time: Date.parse(m[2]) || 0 }))
        .filter(n => n.title).slice(0, 12);
      if (items.length) return json({ items, source: 'Yahoo Finance 뉴스 제목 (RSS)' }, 200, 300);
    } catch (e2) { /* fallthrough */ }
    return json({ items: [], error: '조회 실패' }, 502);
  }
}
const MACRO = [
  { key: 'kospi', name: '코스피', sym: '^KS11' }, { key: 'kosdaq', name: '코스닥', sym: '^KQ11' },
  { key: 'nasdaq', name: '나스닥종합', sym: '^IXIC' }, { key: 'spx', name: 'S&P 500', sym: '^GSPC' },
  { key: 'ndx', name: '나스닥100', sym: '^NDX' }, { key: 'sox', name: '필라델피아 반도체', sym: '^SOX' },
  { key: 'vix', name: 'VIX 변동성지수', sym: '^VIX' }, { key: 'dxy', name: '달러인덱스', sym: 'DX-Y.NYB' },
  { key: 'tnx', name: '미국 10년물 금리', sym: '^TNX' }, { key: 'usdkrw', name: 'USD/KRW 환율', sym: 'KRW=X' },
  { key: 'gold', name: '금 선물', sym: 'GC=F' }, { key: 'wti', name: 'WTI 유가', sym: 'CL=F' }
];
async function macro() {
  const out = [];
  await Promise.all(MACRO.map(async m => {
    try {
      const d = await yahooChart(m.sym, '3y', '1d');
      const closes = d.candles.map(c => c.c);
      // 백분위 계산용으로 주 단위 샘플만 보낸다 (응답 크기 절약)
      const sample = closes.filter((_, i) => i % 5 === 0 || i === closes.length - 1);
      out.push({ key: m.key, name: m.name, sym: m.sym, price: d.price, prevClose: d.prevClose, marketTime: d.marketTime, sample });
    } catch (e) { out.push({ key: m.key, name: m.name, sym: m.sym, error: true }); }
  }));
  out.sort((a, b) => MACRO.findIndex(m => m.key === a.key) - MACRO.findIndex(m => m.key === b.key));
  return json({ items: out, source: 'Yahoo Finance 공개 시세' }, 200, 300);
}
async function fng() {
  try {
    const r = await fetch('https://api.alternative.me/fng/?limit=31', { headers: UA, cf: { cacheTtl: 3600 } });
    if (!r.ok) throw new Error('fng ' + r.status);
    const d = await r.json();
    const items = (d.data || []).map(x => ({ value: +x.value, label: x.value_classification, t: +x.timestamp * 1000 }));
    return json({ items, source: 'alternative.me 암호화폐 공포·탐욕 지수' }, 200, 1800);
  } catch (e) { return json({ items: [], error: '조회 실패' }, 502); }
}
// ===== 기업정보 프로파일 (/api/profile) =====
// 공개 데이터만: Yahoo quoteSummary(사업요약·업종·재무), 네이버 금융(한국주식 지표), CoinGecko(코인)
let _yahooCrumb = null;
async function yahooCrumb() {
  if (_yahooCrumb && Date.now() - _yahooCrumb.at < 30 * 60 * 1000) return _yahooCrumb;
  const r0 = await fetch('https://fc.yahoo.com', { headers: UA, redirect: 'manual' });
  const cookie = (r0.headers.getSetCookie ? r0.headers.getSetCookie() : [r0.headers.get('set-cookie') || '']).map(c => c.split(';')[0]).filter(Boolean).join('; ');
  const r = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA['User-Agent'], Cookie: cookie } });
  if (!r.ok) throw new Error('crumb ' + r.status);
  const crumb = (await r.text()).trim();
  if (!crumb || crumb.length > 40) throw new Error('crumb bad');
  _yahooCrumb = { crumb, cookie, at: Date.now() };
  return _yahooCrumb;
}
const raw = v => { const x = (v && typeof v === 'object' && 'raw' in v) ? v.raw : v; return (typeof x === 'number' && x !== 0) ? x : null; };
async function yahooProfile(sym) {
  const { crumb, cookie } = await yahooCrumb();
  const modules = 'assetProfile,price,summaryDetail,defaultKeyStatistics,financialData,incomeStatementHistory';
  const r = await fetch('https://query2.finance.yahoo.com/v10/finance/quoteSummary/' + encodeURIComponent(sym) +
    '?modules=' + modules + '&crumb=' + encodeURIComponent(crumb), { headers: { ...UA, Cookie: cookie } });
  if (!r.ok) { _yahooCrumb = null; throw new Error('quoteSummary ' + r.status); }
  const d = await r.json();
  const res = d && d.quoteSummary && d.quoteSummary.result && d.quoteSummary.result[0];
  if (!res) throw new Error('quoteSummary empty');
  const ap = res.assetProfile || {}, pr = res.price || {}, sd = res.summaryDetail || {},
        ks = res.defaultKeyStatistics || {}, fd = res.financialData || {};
  const inc = ((res.incomeStatementHistory || {}).incomeStatementHistory || [])[0] || {};
  return {
    name: pr.longName || pr.shortName || null,
    summary: ap.longBusinessSummary || null,
    sector: ap.sector || null, industry: ap.industry || null,
    country: ap.country || null, city: ap.city || null,
    website: ap.website || null, employees: ap.fullTimeEmployees ?? null,
    exchange: pr.exchangeName || null, currency: pr.currency || null,
    marketCap: raw(pr.marketCap) ?? raw(sd.marketCap),
    sharesOutstanding: raw(ks.sharesOutstanding),
    per: raw(sd.trailingPE), forwardPer: raw(sd.forwardPE),
    pbr: raw(ks.priceToBook), eps: raw(ks.trailingEps),
    dividendYield: raw(sd.dividendYield), beta: raw(sd.beta) ?? raw(ks.beta),
    fiftyTwoWeekHigh: raw(sd.fiftyTwoWeekHigh), fiftyTwoWeekLow: raw(sd.fiftyTwoWeekLow),
    revenue: raw(inc.totalRevenue) ?? raw(fd.totalRevenue),
    operatingIncome: raw(inc.operatingIncome) ?? raw(inc.ebit),
    netIncome: raw(inc.netIncome),
    financialDate: raw(inc.endDate) ? raw(inc.endDate) * 1000 : null
  };
}
async function naverProfile(code) {
  const r = await fetch('https://m.stock.naver.com/api/stock/' + encodeURIComponent(code) + '/integration', { headers: UA });
  if (!r.ok) throw new Error('naver ' + r.status);
  const d = await r.json();
  const infos = {};
  for (const i of (d.totalInfos || [])) infos[i.code] = i.value;
  const num = s => { const v = parseFloat(String(s || '').replace(/[^0-9.\-]/g, '')); return isFinite(v) ? v : null; };
  return {
    name: d.stockName || null,
    marketCapText: infos.marketValue || null,
    per: num(infos.per), forwardPer: num(infos.cnsPer),
    pbr: num(infos.pbr), eps: num(infos.eps),
    dividendYield: infos.dividendYieldRatio ? num(infos.dividendYieldRatio) / 100 : null,
    fiftyTwoWeekHigh: num(infos.highPriceOf52Weeks),
    fiftyTwoWeekLow: num(infos.lowPriceOf52Weeks),
    foreignRate: infos.foreignRate || null
  };
}
async function cryptoProfile(base) {
  const s = await fetch('https://api.coingecko.com/api/v3/search?query=' + encodeURIComponent(base), { headers: UA });
  if (!s.ok) throw new Error('coingecko search ' + s.status);
  const sd = await s.json();
  const coin = (sd.coins || []).find(c => (c.symbol || '').toUpperCase() === base) || (sd.coins || [])[0];
  if (!coin) throw new Error('coingecko empty');
  const r = await fetch('https://api.coingecko.com/api/v3/coins/' + encodeURIComponent(coin.id) +
    '?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false', { headers: UA });
  if (!r.ok) throw new Error('coingecko ' + r.status);
  const d = await r.json();
  const md = d.market_data || {};
  const desc = ((d.description || {}).en || '').replace(/<[^>]+>/g, '').trim();
  return {
    name: d.name || null,
    summary: desc ? desc.split('. ').slice(0, 2).join('. ') + '.' : null,
    sector: (d.categories || []).slice(0, 3).join(' · ') || null,
    website: ((d.links || {}).homepage || []).find(x => x) || null,
    marketCap: (md.market_cap || {}).krw ?? null, currency: 'KRW',
    circulatingSupply: md.circulating_supply ?? null,
    totalSupply: md.total_supply ?? null, maxSupply: md.max_supply ?? null,
    rank: d.market_cap_rank ?? null,
    fiftyTwoWeekHigh: (md.ath || {}).krw ?? null, athDate: md.ath_date ? Date.parse(md.ath_date.krw) : null
  };
}
async function profile(url) {
  const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
  const type = url.searchParams.get('type') || 'us';
  if (!symbol) return json({ error: 'symbol 없음' }, 400);
  const out = { symbol, type, source: '', fetchedAt: Date.now() };
  try {
    if (type === 'crypto') {
      const base = symbol.includes('-') ? symbol.split('-')[1] : symbol;
      Object.assign(out, await cryptoProfile(base));
      out.source = 'CoinGecko 공개 데이터';
    } else if (type === 'kr') {
      let y = null, n = null;
      for (const sym of [symbol + '.KS', symbol + '.KQ']) {
        try { y = await yahooProfile(sym); break; } catch (e) {}
      }
      try { n = await naverProfile(symbol); } catch (e) {}
      if (!y && !n) throw new Error('profile empty');
      Object.assign(out, y || {}, n || {});
      // 네이버에 없는 사업요약·업종·홈페이지는 Yahoo 값 유지
      if (y) { out.summary = y.summary; out.sector = y.sector; out.industry = y.industry;
               out.country = y.country; out.city = y.city; out.website = y.website;
               out.employees = y.employees; out.exchange = y.exchange;
               out.marketCap = y.marketCap; out.sharesOutstanding = y.sharesOutstanding;
               out.beta = y.beta; out.revenue = y.revenue;
               out.operatingIncome = y.operatingIncome; out.netIncome = y.netIncome;
               out.financialDate = y.financialDate; out.currency = y.currency || 'KRW'; }
      out.source = '네이버 금융 · Yahoo Finance 공개 데이터';
    } else {
      Object.assign(out, await yahooProfile(symbol));
      out.source = 'Yahoo Finance 공개 데이터';
    }
  } catch (e) {
    return json({ error: '조회 실패', symbol, type }, 502);
  }
  return json(out, 200, 3600);
}

async function test() {
  const checks = [
    { name: 'Upbit', url: 'https://api.upbit.com/v1/ticker?markets=KRW-BTC', scope: '암호화폐 현재가·일봉' },
    { name: 'Binance', url: 'https://api.binance.com/api/v3/ping', scope: '암호화폐 fallback' },
    { name: 'Yahoo Finance', url: 'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d', scope: '한국·해외주식·지수' },
    { name: '네이버 검색', url: 'https://ac.stock.naver.com/ac?q=AAPL&target=stock', scope: '종목 검색' },
    { name: 'Stooq', url: 'https://stooq.com/q/d/l/?s=aapl.us&i=d', scope: '해외주식 fallback' },
    { name: 'alternative.me', url: 'https://api.alternative.me/fng/?limit=1', scope: '암호화폐 공포·탐욕' }
  ];
  const out = [];
  for (const c of checks) {
    const t0 = Date.now();
    try {
      const r = await fetch(c.url, { headers: UA });
      out.push({ name: c.name, scope: c.scope, ok: r.ok, ms: Date.now() - t0, status: r.status });
    } catch (e) { out.push({ name: c.name, scope: c.scope, ok: false, ms: Date.now() - t0, status: 0 }); }
  }
  return json({ items: out, testedAt: Date.now() }, 200, 0);
}
export async function onRequest(context) {
  const request = context.request; const env = context.env; {
    const u = new URL(request.url);
    try {
      if (u.pathname === '/api/quote') return await quote(u);
      if (u.pathname === '/api/search') return await search(u);
      if (u.pathname === '/api/news') return await news(u);
      if (u.pathname === '/api/macro') return await macro();
      if (u.pathname === '/api/fng') return await fng();
      if (u.pathname === '/api/profile') return await profile(u);
      if (u.pathname === '/api/test') return await test();
    } catch (e) { return json({ error: '조회 실패' }, 502); }
    return env.ASSETS.fetch(request);
  }
}
