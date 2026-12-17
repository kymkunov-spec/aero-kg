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
    const originCandidates = isBishkek(origin) ? ['FRU', 'BSZ', 'BZS'] : [origin];
    const destCandidates = isBishkek(rawDest) ? ['FRU', 'BSZ', 'BZS'] : [rawDest];

    let combined = [];
    let usedOrigin = origin;
    let usedDest = rawDest;

    for (const orig of originCandidates) {
      for (const dest of destCandidates) {
        // Запрашиваем прямые и с пересадками на указанную дату (или ближайшие, если дата не передана)
        const [directList, allList] = await Promise.all([
          fetchPrices(orig, dest, departureAt, 30, true),
          fetchPrices(orig, dest, departureAt, 30, false)
        ]);

        let rawBatch = [...directList, ...allList];

        // Строгая фильтрация по выбранной дате вылета (и возврата, если указан)
        if (departureAt) {
          rawBatch = rawBatch.filter((item) => (item.departure_at || '').startsWith(departureAt));
        }
        if (returnAt) {
          rawBatch = rawBatch.filter((item) => !item.return_at || item.return_at.startsWith(returnAt));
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
