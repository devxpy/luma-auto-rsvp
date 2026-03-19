const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const puppeteer = require("puppeteer");

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fsSync.existsSync(envPath)) return;
  const lines = fsSync.readFileSync(envPath, "utf8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1);
    if (!process.env[key]) process.env[key] = value;
  }
}

loadDotEnv();

function parseArgs(argv) {
  const eventIdInput = argv[2];
  if (!eventIdInput) {
    throw new Error(
      "Usage: node luma-rsvp-openai.js <event_api_id_or_suffix> [output_prefix]\n" +
        "Example: node luma-rsvp-openai.js evt-9s77vMXD6XJnuuN /tmp/7p48ytch",
    );
  }

  const eventSuffix = eventIdInput.replace(/^evt-/, "");
  const eventApiId = eventIdInput.startsWith("evt-")
    ? eventIdInput
    : `evt-${eventIdInput}`;
  const eventUrl = `https://luma.com/e/${eventSuffix}`;
  const outputPrefix = argv[3] || `/tmp/${eventApiId}`;
  return { eventApiId, eventUrl, outputPrefix };
}

async function loadProfile() {
  const profilePath =
    process.env.LUMA_PROFILE_PATH || path.resolve(process.cwd(), "profile.md");
  const raw = await fs.readFile(profilePath, "utf8");
  return { profileMarkdown: raw, profilePath };
}

async function getReusablePage(browser) {
  for (const context of browser.browserContexts()) {
    const pages = await context.pages();
    const lumaPage = pages.find((page) => page.url().includes("luma.com"));
    if (lumaPage) return lumaPage;
    if (pages.length > 0) return pages[0];
  }
  return browser.newPage();
}

async function getBrowserSession() {
  const wsEndpoint = process.env.LUMA_BROWSER_WS_ENDPOINT || null;
  const browserUrl = process.env.LUMA_BROWSER_URL || "http://127.0.0.1:9222";

  if (wsEndpoint) {
    const browser = await puppeteer.connect({ browserWSEndpoint: wsEndpoint });
    return { browser, mode: "connect" };
  }

  try {
    const browser = await puppeteer.connect({ browserURL: browserUrl });
    return { browser, mode: "connect" };
  } catch {
    const browser = await puppeteer.launch({
      headless: false,
      userDataDir: path.resolve(process.cwd(), ".luma-browser-profile"),
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=9222",
      ],
    });
    browser.process()?.unref();
    return { browser, mode: "launch" };
  }
}

function shouldBringPageToFront() {
  const raw = (process.env.LUMA_BRING_TO_FRONT || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isAlreadyRegistered(eventData) {
  const approvalStatus =
    eventData?.guest_info?.approval_status ||
    eventData?.role?.approval_status ||
    eventData?.guest_data?.approval_status ||
    null;
  const hasEventTickets =
    Array.isArray(eventData?.guest_data?.event_tickets) &&
    eventData.guest_data.event_tickets.length > 0;

  if (approvalStatus === "invited") return false;
  if (hasEventTickets) return true;
  return (
    approvalStatus === "pending_approval" ||
    approvalStatus === "approved" ||
    approvalStatus === "waitlisted"
  );
}

function requiresPayment(eventData) {
  const price = eventData?.ticket_info?.price;
  if (price !== null && price !== undefined) return true;
  const ticketTypes = Array.isArray(eventData?.ticket_types)
    ? eventData.ticket_types
    : [];
  if (ticketTypes.length === 0) return false;
  return ticketTypes.every((t) => t?.type !== "free" && (t?.cents || 0) > 0);
}

async function fetchEventState(page, eventApiId) {
  return page.evaluate(
    async ({ eventApiId, clientVersion }) => {
      const webUrl = window.location.href;
      const previousPath = window.location.pathname || "/";
      const referringTicketKey = new URL(window.location.href).searchParams.get(
        "tk",
      );
      const getUrl = new URL("https://api2.luma.com/event/get");
      getUrl.searchParams.set("event_api_id", eventApiId);
      if (referringTicketKey) {
        getUrl.searchParams.set("referring_ticket_key", referringTicketKey);
      }

      const response = await fetch(getUrl.toString(), {
        credentials: "include",
        headers: {
          accept: "application/json, text/plain, */*",
          "x-luma-client-type": "luma-web",
          "x-luma-client-version": clientVersion,
          "x-luma-previous-path": previousPath,
          "x-luma-web-url": webUrl,
        },
      });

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
        raw_text: text,
      };
    },
    {
      eventApiId,
      clientVersion: process.env.LUMA_CLIENT_VERSION || "",
    },
  );
}

function answerValueSchema() {
  return {
    oneOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "null" },
      { type: "array", items: { type: "string" } },
      {
        type: "object",
        additionalProperties: {
          oneOf: [
            { type: "string" },
            { type: "number" },
            { type: "boolean" },
            { type: "null" },
          ],
        },
      },
    ],
  };
}

async function buildPayloadWithOpenAI(eventStateData, profileMarkdown) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required to build payload with OpenAI.");
  }

  const model = process.env.OPENAI_MODEL || "gpt-4.1-mini";
  const prompt = [
    "You are generating a Luma event/register payload.",
    "Output strict JSON only, no markdown.",
    "Use this exact answer shape:",
    "- registration_answers must be an ARRAY of objects: {question_id, question_type, label, value}",
    "- NEVER return registration_answers as an object map.",
    "- ticket_type_to_selection must be an object keyed by ticket_type api_id, with {count, amount}.",
    "- Include a selected ticket with count=1 and amount from ticket type.",
    "- If event is sold out and waitlist is active, set for_waitlist=true; otherwise false.",
    "- Use profile markdown as the source of truth for personal factual fields (name/email/phone/company/LinkedIn).",
    "- The full profile markdown is provided. Use it as the source of truth when answering subjective/factual questions.",
    "- For funding/stage/investor questions, use profile markdown facts exactly.",
    "- Question type mapping:",
    "  text/dropdown/url/twitter/linkedin -> string",
    "  multi-select -> array of strings",
    "  terms -> boolean true when required",
    "  agree-check -> boolean, and default to false for marketing/newsletter/promotional consent checkboxes",
    "  company -> object {company, job_title}",
    "- Demo opt-in rule: if any question/option indicates demo/pitch/present/showcase/live demo, choose positive/yes.",
    "- Fill all required questions with coherent answers.",
    "- Keep subjective free-text concise and credible for a founder/builder profile.",
    "- Return only the JSON payload object.",
  ].join("\n");

  const payloadTemplate = {
    event_api_id: eventStateData.api_id,
    name: "Example User",
    first_name: "Example",
    last_name: "User",
    full_name: "Example User",
    email: "user@example.com",
    phone_number: "+1 555 010 0000",
    timezone: eventStateData?.event?.timezone || "America/Los_Angeles",
    for_waitlist: false,
    payment_method: null,
    payment_currency: null,
    coupon_code: null,
    token_gate_info: null,
    eth_address_info: null,
    solana_address_info: null,
    solana_address: null,
    solana_wallet_type: null,
    expected_amount_cents: 0,
    expected_amount_tax: 0,
    currency: null,
    event_invite_api_id: null,
    opened_from: null,
    registration_answers: [],
    ticket_type_to_selection: {},
  };

  const schema = {
    type: "object",
    additionalProperties: true,
    properties: {
      event_api_id: { type: "string" },
      name: { type: "string" },
      first_name: { type: "string" },
      last_name: { type: "string" },
      full_name: { type: "string" },
      email: { type: "string" },
      phone_number: { type: "string" },
      timezone: { type: "string" },
      for_waitlist: { type: "boolean" },
      registration_answers: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: true,
          properties: {
            question_id: { type: "string" },
            question_type: { type: "string" },
            label: { type: "string" },
            value: answerValueSchema(),
          },
          required: ["question_id", "question_type", "label", "value"],
        },
      },
      ticket_type_to_selection: {
        type: "object",
        additionalProperties: {
          type: "object",
          additionalProperties: true,
          properties: {
            count: { type: "number" },
            amount: { type: "number" },
          },
          required: ["count", "amount"],
        },
      },
    },
    required: [
      "event_api_id",
      "registration_answers",
      "ticket_type_to_selection",
    ],
  };

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: prompt },
        {
          role: "user",
          content: JSON.stringify(
            {
              profile_markdown: profileMarkdown,
              payload_template: payloadTemplate,
              schema_contract: schema,
              event_data: {
                api_id: eventStateData.api_id,
                event: eventStateData.event,
                name_requirement: eventStateData.name_requirement,
                phone_number_requirement:
                  eventStateData.phone_number_requirement,
                sold_out:
                  eventStateData.sold_out ??
                  eventStateData?.ticket_info?.is_sold_out,
                waitlist_active:
                  eventStateData.waitlist_active ??
                  eventStateData?.event?.waitlist_enabled,
                ticket_types: eventStateData.ticket_types,
                registration_questions: eventStateData.registration_questions,
              },
            },
            null,
            2,
          ),
        },
      ],
    }),
  });

  const json = await response.json();
  if (!response.ok) {
    throw new Error(`OpenAI error ${response.status}: ${JSON.stringify(json)}`);
  }

  const content = json?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("OpenAI did not return completion content.");
  }
  return JSON.parse(content);
}

function sanitizePayload(rawPayload, eventStateData) {
  const questions = Array.isArray(eventStateData.registration_questions)
    ? eventStateData.registration_questions
    : [];
  const questionById = new Map(questions.map((q) => [q.id, q]));
  const isMarketingConsentLabel = (questionType, label) => {
    if (String(questionType || "").toLowerCase() !== "agree-check")
      return false;
    const text = String(label || "").toLowerCase();
    return /newsletter|news|updates|announcements|marketing|promotional|promotion|hear from|contact me|email me|unsubscribe|privacy policy|partner/.test(
      text,
    );
  };
  const parseCompanyJobFromString = (value) => {
    if (typeof value !== "string") return null;
    const companyMatch = value.match(/company\s*:\s*([^,;]+)/i);
    const jobTitleMatch = value.match(/job[_\s-]*title\s*:\s*([^,;]+)/i);
    if (!companyMatch && !jobTitleMatch) return null;
    return {
      company: companyMatch ? companyMatch[1].trim() : "",
      job_title: jobTitleMatch ? jobTitleMatch[1].trim() : "",
    };
  };
  const normalizeAnswerValue = (questionType, label, value) => {
    const lowerLabel = String(label || "").toLowerCase();
    const parsedCompanyJob = parseCompanyJobFromString(value);

    if (questionType === "company") {
      if (parsedCompanyJob) return parsedCompanyJob;
      if (typeof value === "string")
        return { company: value.trim(), job_title: "" };
      if (value && typeof value === "object") {
        return {
          company: String(value.company || "").trim(),
          job_title: String(value.job_title || value.title || "").trim(),
        };
      }
      return { company: "", job_title: "" };
    }

    if (
      parsedCompanyJob &&
      /company/.test(lowerLabel) &&
      !/title|role/.test(lowerLabel)
    ) {
      return parsedCompanyJob.company;
    }
    if (parsedCompanyJob && /title|role/.test(lowerLabel)) {
      return parsedCompanyJob.job_title || parsedCompanyJob.company;
    }

    if (isMarketingConsentLabel(questionType, label)) {
      return false;
    }

    return value;
  };

  const payload = { ...rawPayload };
  payload.event_api_id = eventStateData.api_id;
  payload.name = payload.name || payload.full_name || "Guest User";
  payload.full_name = payload.full_name || payload.name || "Guest User";
  payload.first_name =
    payload.first_name || (payload.full_name || "").split(" ")[0] || "Guest";
  payload.last_name =
    payload.last_name ||
    (payload.full_name || "").split(" ").slice(1).join(" ") ||
    "User";
  payload.email = payload.email || "";
  payload.phone_number = payload.phone_number || "";
  payload.timezone =
    payload.timezone ||
    eventStateData?.event?.timezone ||
    "America/Los_Angeles";

  let answers = payload.registration_answers;
  if (!Array.isArray(answers) && answers && typeof answers === "object") {
    answers = questions
      .filter((q) => Object.prototype.hasOwnProperty.call(answers, q.id))
      .map((q) => ({
        question_id: q.id,
        question_type: q.question_type,
        label: q.label,
        value: answers[q.id],
      }));
  }
  if (!Array.isArray(answers)) answers = [];

  const normalizedAnswers = [];
  for (const answer of answers) {
    if (!answer || typeof answer !== "object") continue;
    const q = questionById.get(answer.question_id);
    const questionType = answer.question_type || q?.question_type || "text";
    const label = answer.label || q?.label || answer.question_id;
    let value = normalizeAnswerValue(questionType, label, answer.value);
    if (isMarketingConsentLabel(questionType, label)) {
      value = false;
    }
    normalizedAnswers.push({
      question_id: answer.question_id,
      question_type: questionType,
      label,
      value,
    });
  }

  const answerIds = new Set(normalizedAnswers.map((a) => a.question_id));
  for (const q of questions) {
    if (!q.required || answerIds.has(q.id)) continue;
    let value = "";
    if (q.question_type === "multi-select")
      value = Array.isArray(q.options) && q.options[0] ? [q.options[0]] : [];
    if (q.question_type === "terms") value = true;
    if (q.question_type === "agree-check")
      value = isMarketingConsentLabel(q.question_type, q.label) ? false : true;
    if (q.question_type === "company") {
      value = {
        company: "",
        job_title: "",
      };
    }
    normalizedAnswers.push({
      question_id: q.id,
      question_type: q.question_type,
      label: q.label,
      value,
    });
  }
  payload.registration_answers = normalizedAnswers;

  const ticketTypes = Array.isArray(eventStateData.ticket_types)
    ? eventStateData.ticket_types
    : [];
  const selection = {};
  for (const ticket of ticketTypes) {
    selection[ticket.api_id] = {
      count: 0,
      amount: Number(ticket?.amount ?? 0),
    };
  }

  let selectedTicketId = null;
  if (
    payload.ticket_type_to_selection &&
    typeof payload.ticket_type_to_selection === "object"
  ) {
    for (const [ticketId, value] of Object.entries(
      payload.ticket_type_to_selection,
    )) {
      if (selection[ticketId]) {
        selection[ticketId] = {
          count: Number(value?.count || 0),
          amount: Number(value?.amount ?? selection[ticketId].amount ?? 0),
        };
      }
    }
    selectedTicketId =
      Object.keys(selection).find((id) => selection[id].count > 0) || null;
  }

  if (!selectedTicketId) {
    const candidate = ticketTypes.find((t) => !t.is_sold_out) || ticketTypes[0];
    if (candidate) {
      selectedTicketId = candidate.api_id;
      selection[selectedTicketId] = {
        count: 1,
        amount: Number(candidate?.amount ?? 0),
      };
    }
  }

  payload.ticket_type_to_selection = selection;
  payload.for_waitlist =
    Boolean(
      eventStateData?.sold_out ?? eventStateData?.ticket_info?.is_sold_out,
    ) &&
    Boolean(
      eventStateData?.waitlist_active ??
      eventStateData?.event?.waitlist_enabled,
    );
  return payload;
}

async function submitRegistration(page, payload) {
  return page.evaluate(
    async ({ payload, clientVersion }) => {
      const webUrl = window.location.href;
      const previousPath = window.location.pathname || "/";
      const response = await fetch("https://api2.luma.com/event/register", {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
          "x-luma-client-type": "luma-web",
          "x-luma-client-version": clientVersion,
          "x-luma-previous-path": previousPath,
          "x-luma-web-url": webUrl,
        },
        body: JSON.stringify(payload),
      });

      const text = await response.text();
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Keep text body on parse error.
      }
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        request: {
          url: "https://api2.luma.com/event/register",
          x_luma_web_url: webUrl,
          x_luma_previous_path: previousPath,
          payload,
        },
        body,
      };
    },
    {
      payload,
      clientVersion: process.env.LUMA_CLIENT_VERSION || "",
    },
  );
}

async function main() {
  const { eventApiId, eventUrl, outputPrefix } = parseArgs(process.argv);
  const { profileMarkdown, profilePath } = await loadProfile();

  const { browser } = await getBrowserSession();
  try {
    const page = await getReusablePage(browser);
    // Keep background-friendly behavior by default to avoid stealing user focus.
    if (shouldBringPageToFront()) {
      await page.bringToFront().catch(() => {});
    }
    await page.goto(eventUrl || `https://luma.com/home?e=${eventApiId}`, {
      waitUntil: "networkidle2",
      timeout: 90000,
    });

    const initialState = await fetchEventState(page, eventApiId);
    if (!initialState.ok || !initialState.data) {
      throw new Error(
        `event/get failed: ${initialState.status} ${initialState.raw_text || ""}`,
      );
    }

    const state = initialState.data;
    if (requiresPayment(state)) {
      throw new Error("Stop condition: payment is required for this event.");
    }

    if (isAlreadyRegistered(state)) {
      const already = {
        ok: true,
        status: 200,
        statusText: "already_registered",
        body: {
          status: "already_registered",
          approval_status:
            state?.guest_info?.approval_status ||
            state?.role?.approval_status ||
            state?.guest_data?.approval_status ||
            null,
          ticket_key:
            state?.guest_info?.ticket_key ||
            state?.guest_data?.ticket_key ||
            null,
          proxy_key:
            state?.guest_info?.proxy_key ||
            state?.guest_data?.proxy_key ||
            null,
        },
      };
      await fs.writeFile(
        `${outputPrefix}-submit.json`,
        JSON.stringify(already, null, 2) + "\n",
        "utf8",
      );
      console.log("Already registered:", JSON.stringify(already, null, 2));
      return;
    }

    const formOut = {
      request: initialState.request,
      event_api_id: eventApiId,
      profile_path: profilePath,
      profile_markdown: profileMarkdown,
      raw_event_get_response: state,
    };
    await fs.writeFile(
      `${outputPrefix}-form.json`,
      JSON.stringify(formOut, null, 2) + "\n",
      "utf8",
    );
    console.log(
      "event/get request context:",
      JSON.stringify(initialState.request, null, 2),
    );
    console.log("event/get response JSON:", JSON.stringify(state, null, 2));

    const aiPayload = await buildPayloadWithOpenAI(state, profileMarkdown);
    const payload = sanitizePayload(aiPayload, state);
    await fs.writeFile(
      `${outputPrefix}-payload.json`,
      JSON.stringify(payload, null, 2) + "\n",
      "utf8",
    );
    console.log("submit payload JSON:", JSON.stringify(payload, null, 2));

    const submitResult = await submitRegistration(page, payload);
    const resultOut = {
      ...submitResult,
      debug: {
        event_get_request: initialState.request,
        event_get_response: state,
        payload_from_openai: aiPayload,
        payload_after_sanitize: payload,
      },
    };
    await fs.writeFile(
      `${outputPrefix}-submit.json`,
      JSON.stringify(resultOut, null, 2) + "\n",
      "utf8",
    );
    console.log("submit result JSON:", JSON.stringify(resultOut, null, 2));
  } finally {
    await browser.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
