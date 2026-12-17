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

    // Формируем запрос к Aviasales Data API v3 (цены на даты)
    const apiUrl = new URL('https://api.travelpayouts.com/aviasales/v3/prices_for_dates');
    apiUrl.searchParams.set('origin', origin);
    apiUrl.searchParams.set('destination', destination);
    if (departureAt) {
      apiUrl.searchParams.set('departure_at', departureAt);
    }
    apiUrl.searchParams.set('unique', 'false');
    apiUrl.searchParams.set('sorting', 'price');
    apiUrl.searchParams.set('direct', 'false');
    apiUrl.searchParams.set('currency', currency);
    apiUrl.searchParams.set('limit', '12');
    apiUrl.searchParams.set('one_way', 'true');
    apiUrl.searchParams.set('token', token);

    const response = await fetch(apiUrl.toString());
    if (!response.ok) {
      const errorText = await response.text();
      return {
        statusCode: response.status,
        headers,
        body: JSON.stringify({
          error: 'Ошибка ответа от Travelpayouts API',
          details: errorText
        })
      };
    }

    const data = await response.json();
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        origin,
        destination,
        currency: currency.toUpperCase(),
        results: Array.isArray(data.data) ? data.data : []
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