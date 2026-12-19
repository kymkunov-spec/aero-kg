/**
 * Cloudflare Pages Function: /api/search
 * Безопасно запрашивает цены из Aviasales Data API (Travelpayouts).
 * Переменная окружения в Cloudflare Pages: TRAVELPAYOUTS_TOKEN
 */
export async function onRequest(context) {
  const { request, env } = context;

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  try {
    const token = env.TRAVELPAYOUTS_TOKEN;
    if (!token) {
      return new Response(
        JSON.stringify({
          error: 'Не задана переменная окружения TRAVELPAYOUTS_TOKEN в настройках Cloudflare Pages.'
        }),
        { status: 500, headers }
      );
    }

    const url = new URL(request.url);
    const origin = (url.searchParams.get('origin') || 'MOW').toUpperCase();
    const rawDest = (url.searchParams.get('destination') || 'FRU').toUpperCase();
    const departureAt = (url.searchParams.get('departure_at') || '').trim();
    const returnAt = (url.searchParams.get('return_at') || '').trim();
    const currency = (url.searchParams.get('currency') || 'kgs').toLowerCase();

    async function fetchPrices(orig, dest, dateParam, limit = 1000, directOnly = false) {
      const apiUrl = new URL('https://api.travelpayouts.com/aviasales/v3/prices_for_dates');
      apiUrl.searchParams.set('origin', orig);
      apiUrl.searchParams.set('destination', dest);
      if (dateParam) apiUrl.searchParams.set('departure_at', dateParam);
      if (returnAt) {
        apiUrl.searchParams.set('return_at', returnAt);
        apiUrl.searchParams.set('one_way', 'false');
      } else {
        apiUrl.searchParams.set('one_way', 'true');
      }
      apiUrl.searchParams.set('unique', 'false');
      apiUrl.searchParams.set('sorting', 'price');
      apiUrl.searchParams.set('direct', directOnly ? 'true' : 'false');
      apiUrl.searchParams.set('currency', currency);
      apiUrl.searchParams.set('limit', String(limit));
      apiUrl.searchParams.set('token', token);

      const response = await fetch(apiUrl.toString());
      if (!response.ok) return [];
      const json = await response.json().catch(() => ({}));
      return Array.isArray(json.data) ? json.data : [];
    }

    const isBishkek = (code) => code === 'FRU' || code === 'BSZ' || code === 'BZS';
    const originCandidates = isBishkek(origin)
      ? ['FRU', 'BSZ']
      : origin === 'MOW'
        ? ['MOW', 'DME', 'SVO', 'VKO', 'ZIA']
        : [origin];
    const destCandidates = isBishkek(rawDest)
      ? ['FRU', 'BSZ']
      : rawDest === 'MOW'
        ? ['MOW', 'DME', 'SVO', 'VKO', 'ZIA']
        : [rawDest];

    const tasks = [];
    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        tasks.push(fetchPrices(orig, dest, departureAt, 1000, true));
        tasks.push(fetchPrices(orig, dest, departureAt, 1000, false));
      }
    }

    const batches = await Promise.all(tasks);
    const allResults = batches.flat();

    const filtered = allResults.filter((item) => {
      const depOk = !departureAt || (item.departure_at || '').startsWith(departureAt);
      const retOk = !returnAt || !item.return_at || item.return_at.startsWith(returnAt);
      const origOk = isBishkek(origin) || origin === 'MOW' || !item.origin_airport || item.origin_airport === origin;
      const destOk = isBishkek(rawDest) || rawDest === 'MOW' || !item.destination_airport || item.destination_airport === rawDest;
      return depOk && retOk && origOk && destOk;
    });

    const seen = new Set();
    const combined = filtered.filter((item) => {
      const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 16)}_${item.origin_airport || ''}_${item.destination_airport || ''}_${item.price}_${item.transfers}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    combined.sort((a, b) => {
      const aDirect = Number(a.transfers) === 0 ? 0 : 1;
      const bDirect = Number(b.transfers) === 0 ? 0 : 1;
      if (aDirect !== bDirect) return aDirect - bDirect;
      return (Number(a.price) || 0) - (Number(b.price) || 0);
    });

    return new Response(
      JSON.stringify({
        success: true,
        origin: combined[0]?.origin_airport || origin,
        destination: combined[0]?.destination_airport || rawDest,
        currency: currency.toUpperCase(),
        fallback_month: false,
        results: combined
      }),
      { status: 200, headers }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: 'Внутренняя ошибка функции поиска', details: err.message }),
      { status: 500, headers }
    );
  }
}
