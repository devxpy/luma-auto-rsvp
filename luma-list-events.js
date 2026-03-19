const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_NEARBY_LATITUDE = 37.77493;
const DEFAULT_NEARBY_LONGITUDE = -122.41942;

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

function getClientVersionFromHtml(html) {
  const baggageMatch = html.match(/sentry-release=([a-f0-9]{20,64})/i);
  if (baggageMatch) {
    return baggageMatch[1];
  }

  const releaseMetaMatch = html.match(/"release":"([a-f0-9]{20,64})"/i);
  if (releaseMetaMatch) {
    return releaseMetaMatch[1];
  }

  return '';
}

function fetchJsonWithCurl(url, headers) {
  const args = ['-sS', url];
  for (const [key, value] of Object.entries(headers)) {
    if (value) {
      args.push('-H', `${key}: ${value}`);
    }
  }

  const result = spawnSync('curl', args, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    throw new Error(`curl failed for ${url}: ${stderr || `exit ${result.status}`}`);
  }

  return JSON.parse(result.stdout);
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

async function getNearbyEventsBySlug({
  slug,
  latitude,
  longitude,
  clientVersion = '',
  pagePath = '/sf',
  paginationLimit = 10,
}) {
  const entries = [];
  let cursor = null;
  const webUrl = `https://luma.com${pagePath}`;

  while (true) {
    const url = new URL('https://api2.luma.com/discover/get-paginated-events');
    url.searchParams.set('slug', slug);
    url.searchParams.set('latitude', String(latitude));
    url.searchParams.set('longitude', String(longitude));
    url.searchParams.set('pagination_limit', String(paginationLimit));
    if (cursor) {
      url.searchParams.set('pagination_cursor', cursor);
    }

    const headers = {
      accept: 'application/json, text/plain, */*',
      referer: webUrl,
      origin: 'https://luma.com',
      'accept-language': 'en',
      'x-luma-client-type': 'luma-web',
      'x-luma-client-version': clientVersion,
      'x-luma-web-url': webUrl,
      'user-agent':
        process.env.LUMA_USER_AGENT ||
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
    };

    const response = await fetch(url, {
      headers,
    });

    if (response.status === 403) {
      const data = fetchJsonWithCurl(url.toString(), headers);
      entries.push(...(data.entries || []));

      if (!data.has_more || !data.next_cursor) {
        return entries;
      }

      cursor = data.next_cursor;
      continue;
    }

    if (!response.ok) {
      throw new Error(`Failed to fetch nearby events for slug ${slug}: ${response.status} ${response.statusText}`);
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

async function getEventsFromListPage(pagePath = '/sf', options = {}) {
  if (options.nearby) {
    const html = await fetchHtml(pagePath);
    const slug = options.slug || pagePath.replace(/^\/+/, '').split(/[/?#]/)[0];
    if (!slug) {
      throw new Error(`Unable to infer slug from page path "${pagePath}" for nearby mode`);
    }

    const latitude = Number.isFinite(options.latitude) ? options.latitude : DEFAULT_NEARBY_LATITUDE;
    const longitude = Number.isFinite(options.longitude) ? options.longitude : DEFAULT_NEARBY_LONGITUDE;
    const clientVersion = process.env.LUMA_CLIENT_VERSION || getClientVersionFromHtml(html);
    const entries = await getNearbyEventsBySlug({
      slug,
      latitude,
      longitude,
      clientVersion,
      pagePath,
    });
    return {
      mode: 'discover-nearby',
      discoverPlaceApiId: null,
      calendarApiIds: [],
      nearby: {
        slug,
        latitude,
        longitude,
      },
      entries,
    };
  }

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
    nearby: null,
    eventApiIds,
    entries,
  };
}

function parseArgs(argv) {
  let pagePath = '/sf';
  let nearby = false;
  let latitude;
  let longitude;
  let slug;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--') && pagePath === '/sf') {
      pagePath = arg;
      continue;
    }

    if (arg === '--nearby') {
      nearby = true;
      continue;
    }

    if (arg === '--latitude') {
      latitude = Number(argv[i + 1]);
      i += 1;
      continue;
    }

    if (arg === '--longitude') {
      longitude = Number(argv[i + 1]);
      i += 1;
      continue;
    }

    if (arg === '--slug') {
      slug = argv[i + 1];
      i += 1;
    }
  }

  return {
    pagePath,
    options: {
      nearby,
      latitude,
      longitude,
      slug,
    },
  };
}

async function main() {
  const { pagePath, options } = parseArgs(process.argv.slice(2));
  const result = await getEventsFromListPage(pagePath, options);
  const entries = result.entries;
  const outputPath = path.resolve(process.cwd(), 'events-list.json');
  const payload = {
    pagePath,
    mode: result.mode,
    discoverPlaceApiId: result.discoverPlaceApiId,
    calendarApiIds: Array.isArray(result.calendarApiIds) ? result.calendarApiIds : null,
    nearby: result.nearby || null,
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
