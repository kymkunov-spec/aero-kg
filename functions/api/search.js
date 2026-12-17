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
    const departureAt = (url.searchParams.get('departure_at') || '').trim();
    const returnAt = (url.searchParams.get('return_at') || '').trim();
    const currency = (url.searchParams.get('currency') || 'kgs').toLowerCase();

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

    // Собираем все возможные коды для Бишкека: FRU (старый), BSZ (новый официальный), BZS (резервный)
    const isBishkek = (code) => code === 'FRU' || code === 'BSZ' || code === 'BZS';
    const isMoscow = (code) => code === 'MOW';

    const originCandidates = isBishkek(origin)
      ? ['FRU', 'BSZ', 'BZS']
      : isMoscow(origin)
      ? ['MOW', 'DME', 'SVO', 'VKO', 'ZIA']
      : [origin];

    const destCandidates = isBishkek(rawDest)
      ? ['FRU', 'BSZ', 'BZS']
      : isMoscow(rawDest)
      ? ['MOW', 'DME', 'SVO', 'VKO', 'ZIA']
      : [rawDest];

    let allResults = [];
    let usedOrigin = origin;
    let usedDest = rawDest;

    // Параллельно опрашиваем все комбинации аэропортов без раннего break,
    // чтобы собрать максимум прямых и стыковочных рейсов разных авиакомпаний
    const tasks = [];
    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        tasks.push(fetchPrices(orig, dest, departureAt, 50, true));
        tasks.push(fetchPrices(orig, dest, departureAt, 50, false));
      }
    }

    const batches = await Promise.all(tasks);
    for (const batch of batches) {
      if (batch.length > 0) {
        allResults.push(...batch);
      }
    }

    // Строгая фильтрация по выбранной дате вылета (и возврата, если указан)
    if (departureAt) {
      allResults = allResults.filter((item) => (item.departure_at || '').startsWith(departureAt));
    }
    if (returnAt) {
      allResults = allResults.filter((item) => !item.return_at || item.return_at.startsWith(returnAt));
    }

    // Убираем только полные дубликаты
    const seen = new Set();
    const combined = allResults.filter((item) => {
      const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 16)}_${item.origin_airport || ''}_${item.destination_airport || ''}_${item.price}_${item.transfers}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (combined.length > 0) {
      usedOrigin = combined[0].origin_airport || origin;
      usedDest = combined[0].destination_airport || rawDest;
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
        results: combined.slice(0, 50)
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
