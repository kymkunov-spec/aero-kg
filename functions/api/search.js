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
    // Используем только основные коды (MOW / FRU / BSZ), чтобы не упираться в лимит запросов API (429)
    const isBishkek = (code) => code === 'FRU' || code === 'BSZ' || code === 'BZS';

    const originCandidates = isBishkek(origin) ? ['FRU', 'BSZ'] : [origin];
    const destCandidates = isBishkek(rawDest) ? ['FRU', 'BSZ'] : [rawDest];

    let allResults = [];
    let usedOrigin = origin;
    let usedDest = rawDest;
    // Делаем компактный набор параллельных запросов без превышения лимитов Cloudflare и Travelpayouts
    const monthParam = departureAt ? departureAt.slice(0, 7) : '';
    const tasks = [];
    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        tasks.push(fetchPrices(orig, dest, departureAt, 100, true, 'price'));
        tasks.push(fetchPrices(orig, dest, departureAt, 100, false, 'price'));
        if (monthParam) {
          tasks.push(fetchPrices(orig, dest, monthParam, 100, true, 'price'));
        }
      }
    }

    const batches = await Promise.all(tasks);
    for (const batch of batches) {
      if (batch.length > 0) {
        allResults.push(...batch);
      }
    }

    // Сначала фильтруем по выбранной дате вылета (и возврата, если указан)
    const exactDateFiltered = allResults.filter((item) => {
      const depOk = !departureAt || (item.departure_at || '').startsWith(departureAt);
      const retOk = !returnAt || !item.return_at || item.return_at.startsWith(returnAt);
      return depOk && retOk;
    });

    // Если на точную дату в кэше API нашёлся только 1 рейс (или 0),
    // добираем варианты за тот же месяц, чтобы пользователь видел выбор
    let workingResults = exactDateFiltered;
    let usedFallbackMonth = false;
    if (departureAt && workingResults.length <= 1) {
      const monthPrefix = departureAt.slice(0, 7);
      const monthFiltered = allResults.filter((item) => (item.departure_at || '').startsWith(monthPrefix));
      if (monthFiltered.length > workingResults.length) {
        workingResults = monthFiltered;
        usedFallbackMonth = true;
      }
    }

    // Убираем только полные дубликаты
    const seen = new Set();
    const combined = workingResults.filter((item) => {
      const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 16)}_${item.origin_airport || ''}_${item.destination_airport || ''}_${item.price}_${item.transfers}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (combined.length > 0) {
      usedOrigin = combined[0].origin_airport || origin;
      usedDest = combined[0].destination_airport || rawDest;
    }

    // Сортируем: сначала точная дата, затем прямые рейсы, затем по возрастанию цены
    combined.sort((a, b) => {
      const aExact = departureAt && (a.departure_at || '').startsWith(departureAt) ? 0 : 1;
      const bExact = departureAt && (b.departure_at || '').startsWith(departureAt) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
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
        fallback_month: usedFallbackMonth,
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
