# Luma RSVP Automation

Node.js tools for listing Luma events and submitting RSVP/registration requests

## What This Repository Does

- Lists events from a Luma community/list page.
- Fetches RSVP form and event metadata.
- Uses OpenAI to generate structured answers for registration questions.
- Submits registration while enforcing safety checks (for example, skip paid events).

## Requirements

- Node.js 18+
- An OpenAI API key
- `jq` (recommended for batch workflows and result inspection)

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create `.env` in this repo root:

```bash
OPENAI_API_KEY=your_key_here
# optional
OPENAI_MODEL=gpt-4.1-mini
LUMA_CLIENT_VERSION=
LUMA_BROWSER_URL=http://127.0.0.1:9222
LUMA_PROFILE_PATH=./profile.md
```

3. Create your attendee profile file:

```bash
cp profile.example.md profile.md
```

Then edit `profile.md` with your own details.
If `LUMA_PROFILE_PATH` is not set, `luma-rsvp-openai.js` defaults to `./profile.md`.

4. Authenticate your local browser profile on Luma:

- The RSVP script uses browser-session auth, not `.env` cookies.
- On first run, it will use/create `.luma-browser-profile`.
- If prompted, sign in to `https://luma.com` in that browser window, then rerun your command.

## Scripts

- `luma-list-events.js`
  - Input: page path (for example, `/genai-sf`)
  - Optional flags:
    - `--nearby` to use slug+geo nearby discovery feed
    - `--slug <slug>` to override slug inferred from page path
    - `--latitude <lat>` and `--longitude <lng>` to override default coordinates
  - Output: `events-list.json`
  - Resolution order:
    1. `calendar/get-items` when `cal-*` IDs are present
    2. `discover/get-paginated-events` when `discplace-*` is present
    3. fallback `evt-*` extraction + `event/get`
  - Nearby mode:
    - Uses `discover/get-paginated-events` with page slug + coordinates
    - Includes `nearby` metadata in `events-list.json`
    - Falls back to `curl` on transient `403` responses from fetch

- `luma-rsvp-openai.js`
  - Input: event ID (`evt-...` or suffix) and optional output prefix
  - Uses `https://luma.com/e/<event_suffix>`
  - Fetches `event/get`, builds payload with OpenAI, sanitizes payload, submits via `event/register`
  - Uses full `profile.md` markdown as source context for answer generation
  - Skips paid events
  - Writes:
    - `<output_prefix>-form.json`
    - `<output_prefix>-payload.json`
    - `<output_prefix>-submit.json`

- `fetch-luma-rsvp-form.js`
  - Fetches form/schema for one event

- `submit-luma-registration.js`
  - Submits a prepared payload directly

## Usage

### List events from a page

```bash
node luma-list-events.js /Big-Brain-SF
jq '{pagePath,mode,count}' events-list.json
```

### List events using nearby mode

```bash
node luma-list-events.js /ai --nearby
jq '{pagePath,mode,nearby,count}' events-list.json
```

With explicit coordinates:

```bash
node luma-list-events.js /ai --nearby --latitude 37.77493 --longitude -122.41942
```

### RSVP to a single event

```bash
node luma-rsvp-openai.js evt-3yr602xKEbtPCTs
```

With custom artifact prefix:

```bash
node luma-rsvp-openai.js 3yr602xKEbtPCTs /tmp/my-run
```

### RSVP to all events in `events-list.json` (sequential)

```bash
jq -r '.entries[].event.api_id' events-list.json | sort -u | while read -r id; do
  node luma-rsvp-openai.js "$id" "/tmp/run-$id"
done
```

## Behavior

- Paid events are not submitted.
- Verification-gated events can return `403` (`auth/additional-verification-required`).
- Disabled registrations can return `400` (`Registration for this event has been disabled.`).
- The script does not bring the browser tab to front by default.
  Set `LUMA_BRING_TO_FRONT=1` only if you explicitly want focus-stealing behavior.
- `agree-check` marketing/newsletter consent answers are normalized to `false` unless explicitly required otherwise.
- `company`-type responses are normalized to `{company, job_title}`.

## Privacy and Responsible Use

- `profile.md`, `.env`, and generated artifacts can contain personal data.
- Do not commit secrets or personal identity/contact details to public repositories.
- Only use this tool on events and accounts where automated RSVP is permitted.
