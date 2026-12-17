/**
 * Cloudflare Pages Function: /api/search
 * Безопасно запрашивает цены из Aviasales Data API (Travelpayouts),
 * не раскрывая API-токен в браузере пользователя.
 *
 * Переменная окружения в Cloudflare Pages:
 * TRAVELPAYOUTS_TOKEN = <ваш_токен_из_профиля_Travelpayouts>
 */
export async function onRequest(context) {
  const { request, env } = context;

  // Заголовки CORS
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  };

  // Обработка preflight-запроса OPTIONS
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
    const departureAt = url.searchParams.get('departure_at') || '';
    const returnAt = url.searchParams.get('return_at') || '';
    const currency = (url.searchParams.get('currency') || 'kgs').toLowerCase();
    const monthPrefix = departureAt ? departureAt.slice(0, 7) : '';

    // Вспомогательная функция запроса к Aviasales Data API v3
    async function fetchPrices(orig, dest, dateParam, limit = 30, directOnly = false) {
      const apiUrl = new URL('https://api.travelpayouts.com/aviasales/v3/prices_for_dates');
      apiUrl.searchParams.set('origin', orig);
      apiUrl.searchParams.set('destination', dest);
      if (dateParam) {
        apiUrl.searchParams.set('departure_at', dateParam);
      }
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

    // Запасной эндпоинт Aviasales v2/prices/latest (часто содержит цены, которых нет в v3)
    async function fetchLatestPrices(orig, dest) {
      const apiUrl = new URL('https://api.travelpayouts.com/v2/prices/latest');
      apiUrl.searchParams.set('origin', orig);
      apiUrl.searchParams.set('destination', dest);
      apiUrl.searchParams.set('currency', currency);
      apiUrl.searchParams.set('period_type', 'year');
      apiUrl.searchParams.set('page', '1');
      apiUrl.searchParams.set('limit', '20');
      apiUrl.searchParams.set('one_way', 'true');
      apiUrl.searchParams.set('sorting', 'price');
      apiUrl.searchParams.set('token', token);

      const response = await fetch(apiUrl.toString());
      if (!response.ok) return [];
      const json = await response.json().catch(() => ({}));
      if (!Array.isArray(json.data)) return [];
      return json.data.map((item) => ({
        airline: item.gate || 'Авиакомпания',
        flight_number: '',
        departure_at: item.depart_date || departureAt,
        duration: item.duration || null,
        origin_airport: item.origin || orig,
        destination_airport: item.destination || dest,
        transfers: typeof item.number_of_changes === 'number' ? item.number_of_changes : 0,
        price: item.value || 0
      }));
    }

    // Собираем все возможные коды для Бишкека: FRU (старый), BSZ (новый официальный), BZS (резервный)
    const isBishkek = (code) => code === 'FRU' || code === 'BSZ' || code === 'BZS';
    const originCandidates = isBishkek(origin) ? ['FRU', 'BSZ', 'BZS'] : [origin];
    const destCandidates = isBishkek(rawDest) ? ['FRU', 'BSZ', 'BZS'] : [rawDest];

    let combined = [];
    let usedOrigin = origin;
    let usedDest = rawDest;

    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        // Сначала запрашиваем строго на выбранную дату (прямые и с пересадками)
        const [exactDirect, exactAll] = await Promise.all([
          departureAt ? fetchPrices(orig, dest, departureAt, 30, true) : Promise.resolve([]),
          departureAt ? fetchPrices(orig, dest, departureAt, 30, false) : Promise.resolve([])
        ]);

        let rawBatch = [...exactDirect, ...exactAll];

        // Если задана дата, оставляем только рейсы на выбранную дату вылета
        if (departureAt) {
          rawBatch = rawBatch.filter((item) => (item.departure_at || '').startsWith(departureAt));
        }

        // Убираем дубликаты
        const seen = new Set();
        const batch = rawBatch.filter((item) => {
          const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 16)}_${item.price}_${item.transfers}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        if (batch.length > 0) {
          combined = batch;
          usedOrigin = orig;
          usedDest = dest;
          break;
        }
      }
      if (combined.length > 0) break;
    }

    // Сортируем: сначала прямые рейсы, затем по возрастанию цены
    combined.sort((a, b) => {
      const aDirect = a.transfers === 0 ? 0 : 1;
      const bDirect = b.transfers === 0 ? 0 : 1;
      if (aDirect !== bDirect) return aDirect - bDirect;
      return (a.price || 0) - (b.price || 0);
    });

    return new Response(
      JSON.stringify({
        success: true,
        origin: usedOrigin,
        destination: usedDest,
        currency: currency.toUpperCase(),
        results: combined.slice(0, 30)
      }),
      { status: 200, headers }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: 'Внутренняя ошибка функции поиска',
        details: err.message
      }),
      { status: 500, headers }
    );
  }
}
