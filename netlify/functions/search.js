/**
 * Netlify Function: /.netlify/functions/search
 * Безопасно запрашивает цены из Aviasales Data API (Travelpayouts),
 * не раскрывая API-токен в браузере пользователя.
 *
 * Переменная окружения в Netlify:
 * TRAVELPAYOUTS_TOKEN = <ваш_токен_из_профиля_Travelpayouts>
 */
exports.handler = async (event) => {
  // Разрешаем запросы с вашего сайта
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  try {
    const token = process.env.TRAVELPAYOUTS_TOKEN;
    if (!token) {
      return {
        statusCode: 500,
        headers,
        body: JSON.stringify({
          error: 'Не задана переменная окружения TRAVELPAYOUTS_TOKEN в настройках Netlify.'
        })
      };
    }

    const params = event.queryStringParameters || {};
    const origin = (params.origin || 'MOW').toUpperCase();
    const destination = (params.destination || 'FRU').toUpperCase();
    const departureAt = params.departure_at || '';
    const currency = (params.currency || 'kgs').toLowerCase();
    const monthPrefix = departureAt ? departureAt.slice(0, 7) : '';

    // Вспомогательная функция запроса к Aviasales Data API v3
    async function fetchPrices(dateParam, limit = 20, directOnly = false) {
      const apiUrl = new URL('https://api.travelpayouts.com/aviasales/v3/prices_for_dates');
      apiUrl.searchParams.set('origin', origin);
      apiUrl.searchParams.set('destination', destination);
      if (dateParam) {
        apiUrl.searchParams.set('departure_at', dateParam);
      }
      apiUrl.searchParams.set('unique', 'false');
      apiUrl.searchParams.set('sorting', 'price');
      apiUrl.searchParams.set('direct', directOnly ? 'true' : 'false');
      apiUrl.searchParams.set('currency', currency);
      apiUrl.searchParams.set('limit', String(limit));
      apiUrl.searchParams.set('one_way', 'true');
      apiUrl.searchParams.set('token', token);

      const response = await fetch(apiUrl.toString());
      if (!response.ok) return [];
      const json = await response.json().catch(() => ({}));
      return Array.isArray(json.data) ? json.data : [];
    }

    // Делаем параллельные запросы:
    // 1) точная дата, 2) прямые на месяц, 3) все варианты на месяц
    const [exactDateResults, directMonthResults, monthResults] = await Promise.all([
      departureAt ? fetchPrices(departureAt, 10, false) : Promise.resolve([]),
      monthPrefix ? fetchPrices(monthPrefix, 10, true) : Promise.resolve([]),
      monthPrefix ? fetchPrices(monthPrefix, 20, false) : fetchPrices('', 20, false)
    ]);

    // Объединяем и убираем дубликаты
    const seen = new Set();
    const combined = [...exactDateResults, ...directMonthResults, ...monthResults].filter((item) => {
      const key = `${item.airline || ''}_${item.flight_number || ''}_${(item.departure_at || '').slice(0, 10)}_${item.price}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Сортируем: сначала точная дата, затем по возрастанию цены
    combined.sort((a, b) => {
      const aExact = departureAt && (a.departure_at || '').startsWith(departureAt) ? 0 : 1;
      const bExact = departureAt && (b.departure_at || '').startsWith(departureAt) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return (a.price || 0) - (b.price || 0);
    });

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        origin,
        destination,
        currency: currency.toUpperCase(),
        results: combined.slice(0, 18)
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Внутренняя ошибка функции поиска',
        details: err.message
      })
    };
  }
};
