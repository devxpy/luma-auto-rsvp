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
  const payloadFile = argv[2];
  const eventUrlArg = argv[3] || null;
  const outputFile = argv[4] || 'registration-response.json';

  if (!payloadFile) {
    throw new Error(
      'Usage: node submit-luma-registration.js <payload_json_file> <event_url> [output_file]\n' +
        'Example: node submit-luma-registration.js registration-request.json https://luma.com/sf?e=evt-0V3ag7rrDAFMDWY registration-response.json'
    );
  }

  if (!eventUrlArg) {
    throw new Error('Missing <event_url> argument.');
  }

  const headless = false;
  return { payloadFile, eventUrlArg, outputFile, headless };
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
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

function isAlreadyRegistered(eventData) {
  if (!eventData || typeof eventData !== 'object') {
    return false;
  }

  const approvalStatus =
    eventData?.guest_info?.approval_status ||
    eventData?.role?.approval_status ||
    eventData?.guest_data?.approval_status ||
    null;
  const hasEventTickets =
    Array.isArray(eventData?.guest_data?.event_tickets) && eventData.guest_data.event_tickets.length > 0;

  // Invite links can include guest/ticket identifiers before submission.
  if (approvalStatus === 'invited') {
    return false;
  }

  if (hasEventTickets) {
    return true;
  }

  if (approvalStatus === 'pending_approval' || approvalStatus === 'approved' || approvalStatus === 'waitlisted') {
    return true;
  }

  return false;
}

async function postRegistrationInPuppeteer(payload, eventUrlArg, headless) {
  const eventApiId = payload?.event_api_id;
  const payloadWebUrl = payload?.request?.x_luma_web_url || payload?.web_url || null;
  const navigationUrl = eventUrlArg || payloadWebUrl || `https://luma.com/home?e=${eventApiId}`;
  const { browser } = await getBrowserSession(headless);

  try {
    const page = await getReusablePage(browser);
    await page.bringToFront().catch(() => {});
    await page.goto(navigationUrl, { waitUntil: 'networkidle2', timeout: 90000 });

    const eventState = await page.evaluate(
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
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          // Keep null on parse errors.
        }

        return {
          request: {
            url: getUrl.toString(),
            x_luma_web_url: webUrl,
            x_luma_previous_path: previousPath,
          },
          ok: response.ok,
          status: response.status,
          data,
        };
      },
      {
        eventApiId,
        clientVersion: process.env.LUMA_CLIENT_VERSION || '',
      }
    );

    if (eventState.ok && isAlreadyRegistered(eventState.data)) {
      return {
        ok: true,
        status: 200,
        statusText: 'already_registered',
        body: {
          status: 'already_registered',
          approval_status:
            eventState.data?.guest_info?.approval_status ||
            eventState.data?.role?.approval_status ||
            eventState.data?.guest_data?.approval_status ||
            null,
          ticket_key: eventState.data?.guest_info?.ticket_key || eventState.data?.guest_data?.ticket_key || null,
          proxy_key: eventState.data?.guest_info?.proxy_key || eventState.data?.guest_data?.proxy_key || null,
        },
      };
    }

    const soldOut = Boolean(eventState.data?.sold_out ?? eventState.data?.ticket_info?.is_sold_out);
    const waitlistActive = Boolean(eventState.data?.waitlist_active ?? eventState.data?.event?.waitlist_enabled);
    if (soldOut && !waitlistActive) {
      return {
        ok: false,
        status: 409,
        statusText: 'sold_out',
        body: {
          status: 'skipped_full',
          sold_out: true,
          waitlist_active: false,
          message: 'Event is sold out and waitlist is not active.',
        },
      };
    }

    const payloadForSubmit = { ...payload };
    if (soldOut && waitlistActive) {
      payloadForSubmit.for_waitlist = true;
    }

    const submitDebug = {
      request_payload: payloadForSubmit,
      event_state_request: eventState.request,
      event_state_response: eventState.data,
    };

    const result = await page.evaluate(
      async ({ payload, clientVersion }) => {
        const webUrl = window.location.href;
        const previousPath = window.location.pathname || '/';
        const response = await fetch('https://api2.luma.com/event/register', {
          method: 'POST',
          credentials: 'include',
          headers: {
            accept: 'application/json, text/plain, */*',
            'content-type': 'application/json',
            'x-luma-client-type': 'luma-web',
            'x-luma-client-version': clientVersion,
            'x-luma-previous-path': previousPath,
            'x-luma-web-url': webUrl,
          },
          body: JSON.stringify(payload),
        });

        const text = await response.text();
        return {
          request: {
            url: 'https://api2.luma.com/event/register',
            x_luma_web_url: webUrl,
            x_luma_previous_path: previousPath,
            payload,
          },
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          text,
        };
      },
      {
        payload: payloadForSubmit,
        clientVersion: process.env.LUMA_CLIENT_VERSION || '',
      }
    );

    let body = result.text;
    try {
      body = JSON.parse(result.text);
    } catch {
      // Keep plain text if response is not JSON.
    }

    return {
      ok: result.ok,
      status: result.status,
      statusText: result.statusText,
      body,
      debug: {
        ...submitDebug,
        register_request: result.request,
        register_response: body,
      },
    };
  } finally {
    // Keep browser alive for reuse across runs.
    await browser.disconnect();
  }
}

async function main() {
  const { payloadFile, eventUrlArg, outputFile, headless } = parseArgs(process.argv);
  const payloadPath = path.resolve(process.cwd(), payloadFile);
  const outputPath = path.resolve(process.cwd(), outputFile);

  const payload = await readJson(payloadPath);
  console.log('submit payload JSON:', JSON.stringify(payload, null, 2));
  const result = await postRegistrationInPuppeteer(payload, eventUrlArg, headless);
  console.log('submit result JSON:', JSON.stringify(result, null, 2));

  await fs.writeFile(outputPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`Saved registration response to ${outputPath} (status ${result.status})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
