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
    async function fetchPrices(orig, dest, dateParam, limit = 100, directOnly = false, sorting = 'price') {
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
      apiUrl.searchParams.set('sorting', sorting);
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

    // Если выбран конкретный аэропорт (DME, SVO, VKO, ZIA) — ищем СТРОГО его.
    // Все аэропорты Москвы опрашиваем только если выбрано MOW («все аэропорты»).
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

    // Формируем задачи на точную дату: отдельно прямые (с разными сортировками) и отдельно с пересадками
    // Формируем задачи на точную дату: отдельно прямые и отдельно с пересадками (без лишнего дублирования, чтобы не ловить лимиты)
    const tasks = [];
    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        tasks.push(fetchPrices(orig, dest, departureAt, 100, true, 'price'));
        tasks.push(fetchPrices(orig, dest, departureAt, 100, false, 'price'));
      }
    }

    // Выполняем все запросы сразу параллельно
    const batches = await Promise.all(tasks);
    const allResults = batches.flat();

    // Строго оставляем только выбранную дату вылета (и возврата, если указан)
    // и только выбранный аэропорт (если не выбран MOW и не Бишкек)
    const exactDateFiltered = allResults.filter((item) => {
      const depOk = !departureAt || (item.departure_at || '').startsWith(departureAt);
      const retOk = !returnAt || !item.return_at || item.return_at.startsWith(returnAt);
      const origOk = isBishkek(origin) || origin === 'MOW' || !item.origin_airport || item.origin_airport === origin;
      const destOk = isBishkek(rawDest) || rawDest === 'MOW' || !item.destination_airport || item.destination_airport === rawDest;
      return depOk && retOk && origOk && destOk;
    });

    // Убираем только полные дубликаты
    const seen = new Set();
    const combined = exactDateFiltered.filter((item) => {
      const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 16)}_${item.origin_airport || ''}_${item.destination_airport || ''}_${item.price}_${item.transfers}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    let usedOrigin = origin;
    let usedDest = rawDest;
    if (combined.length > 0) {
      usedOrigin = combined[0].origin_airport || origin;
      usedDest = combined[0].destination_airport || rawDest;
    }

    // Сортируем: строго сначала все прямые рейсы, затем с пересадками, внутри групп — по цене
    combined.sort((a, b) => {
      const aDirect = Number(a.transfers) === 0 ? 0 : 1;
      const bDirect = Number(b.transfers) === 0 ? 0 : 1;
      if (aDirect !== bDirect) return aDirect - bDirect;
      return (Number(a.price) || 0) - (Number(b.price) || 0);
    });

    return new Response(
      JSON.stringify({
        success: true,
        origin: usedOrigin,
        destination: usedDest,
        currency: currency.toUpperCase(),
        fallback_month: false,
        results: combined.slice(0, 100)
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
