const fs = require('node:fs/promises');
const path = require('node:path');

async function fetchHtml(pagePath = '/sf') {
  const response = await fetch(`https://luma.com${pagePath}`);

  if (!response.ok) {
    throw new Error(`Failed to fetch ${pagePath}: ${response.status} ${response.statusText}`);
  }

  return response.text();
}

function getDiscoverPlaceApiIdFromHtml(html) {
  const match = html.match(/discplace-[A-Za-z0-9]+/);

  if (!match) {
    return null;
  }

  return match[0];
}

function getEventApiIdsFromHtml(html) {
  const matches = html.match(/evt-[A-Za-z0-9]+/g) || [];
  return [...new Set(matches)];
}

function getCalendarApiIdsFromHtml(html) {
  const matches = html.match(/cal-[A-Za-z0-9]+/g) || [];
  return [...new Set(matches)];
}

async function getDiscoverPlaceApiId(pagePath = '/sf') {
  const html = await fetchHtml(pagePath);
  const discoverPlaceApiId = getDiscoverPlaceApiIdFromHtml(html);

  if (!discoverPlaceApiId) {
    throw new Error(`No discover_place_api_id found for ${pagePath}`);
  }

  return discoverPlaceApiId;
}

async function getAllEvents(discoverPlaceApiId, paginationLimit = 25) {
  const entries = [];
  let cursor = null;

  while (true) {
    const url = new URL('https://api2.luma.com/discover/get-paginated-events');
    url.searchParams.set('discover_place_api_id', discoverPlaceApiId);
    url.searchParams.set('pagination_limit', String(paginationLimit));

    if (cursor) {
      url.searchParams.set('pagination_cursor', cursor);
    }

    const response = await fetch(url, {
      headers: {
        accept: 'application/json, text/plain, */*',
        referer: 'https://luma.com/',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch events: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    entries.push(...(data.entries || []));

    if (!data.has_more || !data.next_cursor) {
      return entries;
    }

    cursor = data.next_cursor;
  }
}

async function getEventByApiId(eventApiId, referer = 'https://luma.com/') {
  const url = new URL('https://api2.luma.com/event/get');
  url.searchParams.set('event_api_id', eventApiId);

  const response = await fetch(url, {
    headers: {
      accept: 'application/json, text/plain, */*',
      referer,
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch event ${eventApiId}: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

async function getCalendarEntries(calendarApiId, pagePath = '/sf', paginationLimit = 20) {
  const entries = [];
  let cursor = null;
  const webUrl = `https://luma.com${pagePath}`;

  while (true) {
    const url = new URL('https://api2.luma.com/calendar/get-items');
    url.searchParams.set('calendar_api_id', calendarApiId);
    url.searchParams.set('pagination_limit', String(paginationLimit));
    url.searchParams.set('period', 'future');
    if (cursor) {
      url.searchParams.set('pagination_cursor', cursor);
    }

    const response = await fetch(url, {
      headers: {
        accept: 'application/json, text/plain, */*',
        referer: webUrl,
        'x-luma-client-type': 'luma-web',
        'x-luma-client-version': process.env.LUMA_CLIENT_VERSION || '',
        'x-luma-web-url': webUrl,
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch calendar items ${calendarApiId}: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    entries.push(...(data.entries || []));

    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return entries;
}

async function getEventsFromListPage(pagePath = '/sf') {
  const html = await fetchHtml(pagePath);
  const calendarApiIds = getCalendarApiIdsFromHtml(html);
  if (calendarApiIds.length > 0) {
    const calendarEntries = [];
    for (const calendarApiId of calendarApiIds) {
      try {
        const entries = await getCalendarEntries(calendarApiId, pagePath);
        calendarEntries.push(...entries);
      } catch {
        // Ignore calendar IDs that do not resolve publicly.
      }
    }

    const dedupedByEventId = new Map();
    for (const entry of calendarEntries) {
      const eventApiId = entry?.event?.api_id;
      if (eventApiId && !dedupedByEventId.has(eventApiId)) {
        dedupedByEventId.set(eventApiId, entry);
      }
    }

    if (dedupedByEventId.size > 0) {
      return {
        mode: 'calendar-items',
        discoverPlaceApiId: null,
        calendarApiIds,
        entries: [...dedupedByEventId.values()],
      };
    }
  }

  const discoverPlaceApiId = getDiscoverPlaceApiIdFromHtml(html);
  if (discoverPlaceApiId) {
    const entries = await getAllEvents(discoverPlaceApiId);
    return {
      mode: 'discover',
      discoverPlaceApiId,
      entries,
    };
  }

  const eventApiIds = getEventApiIdsFromHtml(html);
  if (eventApiIds.length === 0) {
    throw new Error(`No discover_place_api_id, calendar_api_id, or event_api_ids found for ${pagePath}`);
  }

  const referer = `https://luma.com${pagePath}`;
  const events = [];
  for (const eventApiId of eventApiIds) {
    try {
      const data = await getEventByApiId(eventApiId, referer);
      if (data?.event?.api_id === eventApiId) {
        events.push(data);
      }
    } catch {
      // Ignore invalid/non-public IDs that can appear in embedded scripts.
    }
  }

  const entries = events.map((data) => ({
    event: data.event,
    ticket_info: data.ticket_info || null,
    featured_infos: data.featured_infos || [],
    categories: data.categories || [],
    start_at: data.start_at || data?.event?.start_at || null,
  }));

  return {
    mode: 'event-id-fallback',
    discoverPlaceApiId: null,
    calendarApiIds: [],
    eventApiIds,
    entries,
  };
}

async function main() {
  const pagePath = process.argv[2] || '/sf';
  const result = await getEventsFromListPage(pagePath);
  const entries = result.entries;
  const outputPath = path.resolve(process.cwd(), 'events-list.json');
  const payload = {
    pagePath,
    mode: result.mode,
    discoverPlaceApiId: result.discoverPlaceApiId,
    calendarApiIds: Array.isArray(result.calendarApiIds) ? result.calendarApiIds : null,
    extractedEventApiIdCount: Array.isArray(result.eventApiIds) ? result.eventApiIds.length : null,
    count: entries.length,
    entries,
  };

  await fs.writeFile(outputPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Saved ${entries.length} events to ${outputPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
