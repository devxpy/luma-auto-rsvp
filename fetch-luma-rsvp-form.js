const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fsSync.existsSync(envPath)) {
    return;
  }

  const lines = fsSync.readFileSync(envPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1);
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

function parseArgs(argv) {
  const eventApiId = argv[2];
  const eventUrl = argv[3];

  if (!eventApiId || !eventUrl) {
    throw new Error(
      'Usage: node fetch-luma-rsvp-form.js <event_api_id> <event_url> [output_file]\n' +
        'Example: node fetch-luma-rsvp-form.js evt-0V3ag7rrDAFMDWY https://luma.com/sf?e=evt-0V3ag7rrDAFMDWY rsvp-form.json'
    );
  }

  const outputFile = argv[4] || 'rsvp-form.json';
  const headless = false;
  return { eventApiId, eventUrl, outputFile, headless };
}

async function getReusablePage(browser) {
  // Prefer an existing Luma tab to avoid tab spam.
  for (const context of browser.browserContexts()) {
    const pages = await context.pages();
    const lumaPage = pages.find((page) => page.url().includes('luma.com'));
    if (lumaPage) {
      return lumaPage;
    }
    if (pages.length > 0) {
      return pages[0];
    }
  }
  return browser.newPage();
}

async function getBrowserSession(headless) {
  const wsEndpoint = process.env.LUMA_BROWSER_WS_ENDPOINT || null;
  const browserUrl = process.env.LUMA_BROWSER_URL || 'http://127.0.0.1:9222';

  if (wsEndpoint) {
    const browser = await puppeteer.connect({ browserWSEndpoint: wsEndpoint });
    return { browser, mode: 'connect' };
  }

  try {
    const browser = await puppeteer.connect({ browserURL: browserUrl });
    return { browser, mode: 'connect' };
  } catch {
    const browser = await puppeteer.launch({
      headless,
      userDataDir: path.resolve(process.cwd(), '.luma-browser-profile'),
      args: ['--no-first-run', '--no-default-browser-check', '--remote-debugging-port=9222'],
    });
    browser.process()?.unref();
    return { browser, mode: 'launch' };
  }
}

async function fetchEventInPuppeteer(eventApiId, eventUrl, headless) {
  const { browser } = await getBrowserSession(headless);

  try {
    const page = await getReusablePage(browser);
    await page.bringToFront().catch(() => {});
    await page.goto(eventUrl, { waitUntil: 'networkidle2', timeout: 90000 });

    const result = await page.evaluate(
      async ({ eventApiId, clientVersion }) => {
        const webUrl = window.location.href;
        const previousPath = window.location.pathname || '/';
        const referringTicketKey = new URL(window.location.href).searchParams.get('tk');

        const getUrl = new URL('https://api2.luma.com/event/get');
        getUrl.searchParams.set('event_api_id', eventApiId);
        if (referringTicketKey) {
          getUrl.searchParams.set('referring_ticket_key', referringTicketKey);
        }

        const response = await fetch(
          getUrl.toString(),
          {
            credentials: 'include',
            headers: {
              accept: 'application/json, text/plain, */*',
              'x-luma-client-type': 'luma-web',
              'x-luma-client-version': clientVersion,
              'x-luma-previous-path': previousPath,
              'x-luma-web-url': webUrl,
            },
          }
        );

        const text = await response.text();
        return {
          request: {
            url: getUrl.toString(),
            x_luma_web_url: webUrl,
            x_luma_previous_path: previousPath,
          },
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          text,
        };
      },
      {
        eventApiId,
        clientVersion: process.env.LUMA_CLIENT_VERSION || '',
      }
    );

    if (!result.ok) {
      throw new Error(`event/get failed: ${result.status} ${result.statusText} ${result.text}`);
    }

    return {
      request: result.request,
      data: JSON.parse(result.text),
    };
  } finally {
    // Keep browser alive for reuse across runs.
    await browser.disconnect();
  }
}

async function main() {
  const { eventApiId, eventUrl, outputFile, headless } = parseArgs(process.argv);
  const outputPath = path.resolve(process.cwd(), outputFile);

  const result = await fetchEventInPuppeteer(eventApiId, eventUrl, headless);
  const data = result.data;
  const approvalStatus =
    data?.guest_info?.approval_status || data?.role?.approval_status || data?.guest_data?.approval_status || null;
  const hasEventTickets = Array.isArray(data?.guest_data?.event_tickets) && data.guest_data.event_tickets.length > 0;

  const formPayload = {
    request: result.request,
    event_api_id: eventApiId,
    event_name: data?.event?.name || null,
    has_event_tickets: hasEventTickets,
    approval_status: approvalStatus,
    ticket_key: data?.guest_info?.ticket_key || data?.guest_data?.ticket_key || null,
    proxy_key: data?.guest_info?.proxy_key || data?.guest_data?.proxy_key || null,
    name_requirement: data?.name_requirement ?? null,
    phone_number_requirement: data?.phone_number_requirement ?? null,
    guest_info: data?.guest_info || null,
    guest_data: data?.guest_data || null,
    sold_out: data?.sold_out ?? data?.ticket_info?.is_sold_out ?? null,
    waitlist_active: data?.waitlist_active ?? data?.event?.waitlist_enabled ?? null,
    ticket_types: (data?.ticket_types || []).map((ticketType) => ({
      api_id: ticketType.api_id,
      name: ticketType.name,
      amount: ticketType.amount,
      is_sold_out: ticketType.is_sold_out,
    })),
    registration_questions: data?.registration_questions || [],
    ticket_type_to_selection_template: Object.fromEntries(
      (data?.ticket_types || []).map((ticketType) => [
        ticketType.api_id,
        {
          count: 0,
          amount: ticketType?.amount ?? 0,
        },
      ])
    ),
    raw_event_get_response: data,
  };

  await fs.writeFile(outputPath, JSON.stringify(formPayload, null, 2) + '\n', 'utf8');
  console.log('event/get request context:', JSON.stringify(result.request, null, 2));
  console.log('event/get response JSON:', JSON.stringify(data, null, 2));
  console.log(`Saved RSVP form (${formPayload.registration_questions.length} questions) to ${outputPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
