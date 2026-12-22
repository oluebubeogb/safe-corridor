# Safe Corridor

Road-trip tracking and emergency response for Nigerian passenger transport. Park clerks build a manifest with next of kin, vehicles report by tracker or driver phone, and control rooms see stops, detours, silence in risk corridors and panic alarms on a live map. Unacknowledged alarms climb from the operator room to the central 24/7 room, then to duty managers. Next of kin are messaged only when an emergency is confirmed.

This is the MVP. It is one Next.js app, one worker, and Postgres.

## What is in the MVP

| Area | Screens and features |
|---|---|
| Public | `/` trip-code lookup; `/status/SC-XXXXX` shows the nearest town and an arrival window. It is **30 minutes delayed and town-level only**, with no coordinates, plates or names. |
| Park clerk | `/park`: open boarding for a departure. `/park/trips/:id` covers the rest: <br>• add passengers (consent is required, NOK is required, a child needs a guardian seat) <br>• raise verification: L1 is set when the clerk calls the NOK, L2 is a phone OTP <br>• send an SMS ticket link to the NOK when the passenger has no phone <br>• boarded or no-show, and depart (enforces the operator's minimum level) |
| Control room | `/control` is a dark, map-first view. It has: <br>• a live feed over SSE <br>• alerts and trips rails, with search (`/` or Ctrl+K) <br>• chevron markers by state, route bands and risk-corridor overlays <br>• a trip drawer and ack countdowns |
| Incident | `/incidents/:id` shows the track map and a **hash-chained timeline** with a verified badge. Actions: acknowledge, confirm (sets legal hold and messages NOK), false alarm with a reason, hand to an agency (48-hour grant), notes, and close. |
| Manifest | `/trips/:id/manifest` is open to the operator's staff only. Central staff and the super admin can open it only during an active incident; an agency needs a grant. **Every view or denial is written to the audit log.** |
| Driver PWA | `/driver` shares location, and fixes are queued offline. **PANIC** has a 10-second cancel window and then sends a silent alarm. Cancelling needs a PIN; the duress PIN looks like a cancel but raises a silent high-severity alarm. |
| Passenger ticket | `/ticket/:id?t=…` shows a QR code for family status and a hold-3-seconds silent SOS. |
| Admin | `/admin/corridors`: draw risk corridors on the map, with severity, silence and stop thresholds, night-only hours, versioning and audit. <br>`/console`: routes (road geometry from the company map), vehicles with tracker IMEI, drivers with cancel and duress PINs. <br>`/admin/audit`: the audit log. |
| Worker | Runs every 10 s: <br>• escalation ladder <br>• signal-loss and long-stop rules <br>• SMS outbox through a `log` or `termii` driver <br>• NDPA retention: passenger PII and positions are deleted after 90 days unless under legal hold |
| Ingest | `POST /api/ingest/fix` for a tracker gateway; details below. |

Roles: `owner_admin`, `control_operator`, `park_clerk`, `driver`, `agency_officer`, `central_operator`, `corridor_admin`, plus the env-defined super admin.

## Maps: the company map first, a public fallback, Google as a toggle

The company map (CISTECH Map) is a **separate repo and service**. Safe Corridor reaches it only over HTTP, through `src/lib/map/*`. None of its code is copied here.

- **Style.** `GET /api/map/style` fetches `MAP_STYLE_URL` (default `$MAP_API_URL/api/maplibre-style`) server-side with `MAP_API_KEY` as `X-API-Key`, so the key never reaches browsers. `?variant=dark` recolours it into the control-room palette.
- **Fallback.** If the company map is unreachable, the server serves `MAP_FALLBACK_STYLE_URL` (public OpenFreeMap / OSM), and the browser falls back to it too. A banner says so. The app keeps working.
- **Routing.** Saved routes use the company map's `/api/route`, simplified to about 55 m to keep the live feed small. If routing fails, the route falls back to a straight line, and the admin is told.
- **Search.** `/api/map/search` uses the company map, falling back to a built-in list of 52 Nigerian towns.
- **Google.** Only when `GOOGLE_MAPS_ENABLED=true` and `GOOGLE_MAPS_BROWSER_KEY` are set, and only for staff. It is a **separate view** (satellite/hybrid) toggled at the bottom-left of the map. Google content is never mixed into the MapLibre map, per Google's terms. Restrict the key by HTTP referrer and set daily quotas.

## Run locally

Needs Node 24 and Postgres 16 or 17.

```bash
cp .env.example .env     # fill DATABASE_URL, SUPER_ADMIN_PASSWORD, DATA_ENCRYPTION_KEY=$(openssl rand -hex 32), INGEST_SHARED_SECRET, MAP_*
npm ci
npm run db:migrate
npm run db:seed:demo-map # optional: base seed + the old map demo (fictional trips; DEMO_RESET=1 to rebuild)
DEMO_ACCOUNT_PASSWORD='choose-one' npm run db:seed:demo   # optional: demo accounts for every role + a Garrison → Utako trip (see docs/test-walkthrough.md)
npm run db:seed:reference  # optional: load the shipped Hercules-derived parks, operators, fleet and routes (idempotent)
npm run dev              # http://localhost:3000 (Next dev server; live feed uses SSE)
npm start                # after `npm run build`: production server with the WebSocket endpoint /ws/live (tsx server.ts)
npm run worker           # second terminal: alarms, escalation, proximity alerts, settlements, SMS
npm run simulate -- --detour SC-7KQ2M   # optional: move demo vehicles; push one off-route
```

To run the company map locally, run its repo on port 3847 and set `MAP_API_URL=http://localhost:3847` and a key it accepts. Without it, the app uses the OSM fallback.

Checks: `npm run typecheck`, `npm test` (needs `.env.test` pointing at a database whose name contains `test`), `npm run build`, and `npm run shots` (Playwright screenshots, needs Chrome).

### Demo accounts for the end-to-end walkthrough (`npm run db:seed:demo`)

`npm run db:seed:demo` creates one account per role with emails `<name>.sc@collab.name.ng` (`superadmin.sc@`, `central.sc@`, `clerk.sc@`, `driver1.sc@`, `nscdc.sc@`, `police.sc@`, `frsc.sc@`, `nema.sc@`, `finance.sc@`, the government group `govadmin.sc@`, `govdesk.sc@`, `govdriver1.sc@`…`govdriver4.sc@`, the FRSC liaison `frscliaison.sc@`, …), all with the **one password you put in `DEMO_ACCOUNT_PASSWORD`**. The password is never stored in the repo or printed; the script refuses to run without it. It is idempotent (re-run it to reset the password), flags every account `is_demo` (Admin → Staff accounts → **Disable all sample accounts**), does not force a password change, and seeds a boarding trip Garrison Motor Park, Port Harcourt → Utako Motor Park, Abuja plus two vehicles on the road near Okene for the proximity walkthrough. Driver cancel/duress PINs come from `DEMO_CANCEL_PIN` / `DEMO_DURESS_PIN`, or are generated and printed once. The full list and the step-by-step script are in [docs/test-walkthrough.md](docs/test-walkthrough.md).

### Map demo (`SEED_DEMO=true` or `npm run db:seed:demo-map`)

The older map simulation (fictional trips on five corridors). You must set `DEMO_PASSWORD` in the environment (at least 10 characters; there is no default, and it is never written in the repo). Driver cancel and duress PINs come from `DEMO_CANCEL_PIN` / `DEMO_DURESS_PIN`, or are generated and printed once. Use this seed only on a sample instance.

| Username | Role |
|---|---|
| `central.desk` | Central 24/7 room (all operators) |
| `sunrise.control` / `sunrise.admin` / `sunrise.clerk` | Sunrise Motors operator room, admin, park clerk |
| `eastline.admin` / `eastline.clerk` | Eastline Transport. It has no control room, so central owns its alarms |
| `frsc.officer` | Agency; sees only incidents handed to it |
| `corridor.admin` | Draws risk corridors |
| `driver.yusuf`, `driver.emeka`, … | Driver PWA |

Demo operators and people are fictional. The seed includes:

- 6 trips on Lagos–Enugu, Abuja–Kaduna, Lagos–Ibadan, Enugu–Lagos and Enugu–Abuja
- an **unacknowledged panic** on Abuja–Kaduna, which escalates live when the worker runs
- an acknowledged signal-loss alarm on Benin–Ore
- 4 risk corridors

## Deploy on Coolify (sc.collab.name.ng)

1. **DNS.** Add an `A` record for `sc.collab.name.ng` pointing to the Coolify server, which should be in Nigeria: Lineserve or MTN Cloud, per the plan.
2. **Create the resource.** In Coolify, choose **New resource → Docker Compose**, from this Git repo or from the uploaded zip pushed to a repo. Coolify reads `docker-compose.yml`. It defines four services: `web`, `worker`, `redis:7-alpine` (cache and pub/sub, no persistence) and `postgres:16-alpine` with a volume. `docker-compose.hybrid.yml` is the same stack on Postgres + PostGIS + TimescaleDB (opt-in, see below).
3. **Set environment variables** (see the table below).
   - Required: `SUPER_ADMIN_PASSWORD`, `DATA_ENCRYPTION_KEY`, `INGEST_SHARED_SECRET`, `POSTGRES_PASSWORD`, `MAP_API_URL`, `MAP_API_KEY`.
   - Set `SEED_DEMO=true` only for the demo instance.
4. **Domain.** On the **web** service, set the domain to `https://sc.collab.name.ng` and the port to `3000`. Coolify/Traefik issues TLS. The live feed uses a WebSocket at `/ws/live` on the same port (Traefik passes WebSocket upgrades through with no extra config) and falls back to SSE (`/api/live`) automatically. If a proxy buffers SSE, the app already sends `X-Accel-Buffering: no`.
5. **Deploy.** The `web` container runs migrations, the idempotent seed, and then `npm start` (Next.js plus the WebSocket endpoint). The health check is `GET /api/health`, which returns db status and company-map status. The worker starts after web is healthy.
6. **Sign in.** Go to `https://sc.collab.name.ng/login` as `SUPER_ADMIN_USERNAME`. After `npm run db:seed:demo`, use the sample accounts.
7. **Back up.** Keep `DATA_ENCRYPTION_KEY` in a password manager. **Losing it makes stored passenger data unreadable.** Schedule Postgres backups in Coolify.

The image follows the Mary League patterns: `node:24-bookworm-slim` multi-stage, `tini`, `/bin/sh /entrypoint.sh` copied with `--chmod=755`, LF line endings enforced by `.gitattributes`, and `curl` used for the health check.

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Postgres URL. Compose builds it from `POSTGRES_PASSWORD`. |
| `APP_URL` | yes | Public URL, used in SMS ticket links. |
| `SUPER_ADMIN_USERNAME` / `SUPER_ADMIN_PASSWORD` | yes | Created on first boot. The password must be 10+ characters. |
| `DATA_ENCRYPTION_KEY` | yes | 64 hex characters. AES-256-GCM for names, phones and NOK; also the HMAC key for lookups and ticket tokens. |
| `INGEST_SHARED_SECRET` | yes | Tracker gateway auth, sent as the `X-Ingest-Secret` header. At least 16 characters; shorter values switch ingest off (503). |
| `TRUSTED_PROXY_HOPS` | no | Default 1 (Coolify/Traefik). How many proxies sit in front of the app; the client IP is read that many entries from the right of `X-Forwarded-For`, so a forged header cannot dodge rate limits. |
| `MAP_API_URL` / `MAP_API_KEY` | recommended | Company map base URL and key, server-side only. |
| `MAP_STYLE_URL` | no | Overrides the style URL. Defaults to `$MAP_API_URL/api/maplibre-style`. |
| `MAP_FALLBACK_STYLE_URL` | no | Public OSM style. Defaults to OpenFreeMap Liberty. |
| `GOOGLE_MAPS_ENABLED` / `GOOGLE_MAPS_BROWSER_KEY` | no | Staff-only Google view. |
| `SMS_DRIVER` | no | `log` (default; prints to the worker log) or `termii`. |
| `TERMII_API_KEY` / `TERMII_SENDER_ID` | with termii | SMS provider. The sender ID must be registered with Termii and NCC. |
| `CENTRAL_DUTY_PHONE` | no | Phone of the central room tenant, used for pages. |
| `SEED_DEMO` / `DEMO_PASSWORD` | for `db:seed:demo-map` | Old map-simulation data (sample instance only). `DEMO_PASSWORD` has no default; set it in Coolify or `.env`. |
| `DEMO_ACCOUNT_PASSWORD` | for `db:seed:demo` | The one password for every walkthrough sample account. Read only by `npm run db:seed:demo`; at least 10 characters. Never commit a value. |
| `DEMO_CANCEL_PIN` / `DEMO_DURESS_PIN` | no | 4–6 digit PINs for the demo drivers (different from each other). Unset = random, printed once by the seed. |
| `REDIS_URL` | no | Compose default `redis://redis:6379`. Shared rate limits, live pub/sub (WebSocket fan-out across web and worker) and caching. Blank = in-process fallbacks (single container). |
| `CISTECH_MANIFEST_READ` | no | `incident_only` (default) or `always`. Whether the super admin and central room can read manifests outside an active incident. Every read is audited either way. |
| `PROXIMITY_ALERTS` / `PROXIMITY_RADIUS_KM` / `PROXIMITY_AHEAD_KM` | no | Default `true` / 5 (1–50) / 30 (0–200). Warn drivers of other live trips near a major incident, and trips behind on the same corridor. |
| `AGENCY_AUTO_FEED` | no | Default `true`. Share high-severity incidents with matching agencies (Police/NSCDC for security, FRSC/NEMA for crashes) by state. Incident-scoped, 48 h. |
| `NIN_PROVIDER` | no | `none` (default: NIN check returns "unavailable"), `mock` (tests only), `prembly` or `dojah`. Prembly needs `PREMBLY_API_KEY` and `PREMBLY_APP_ID`. Dojah needs `DOJAH_API_KEY` and `DOJAH_APP_ID`. |
| `MISSING_PASSENGER_MINUTES` | no | Default 30 (5–240). After arrival, passengers not scanned out raise one missing-passenger incident (only where scan-out is used). |
| `PAYMENT_PROVIDER` | no | `mock` (default; payments complete on a local test page), `paystack` or `monnify`. |
| `PAYSTACK_SECRET_KEY` / `PAYSTACK_PUBLIC_KEY` | with paystack | Secret key also signs webhooks (`x-paystack-signature`, HMAC-SHA512). Webhook URL: `https://<host>/api/payments/webhook/paystack`. |
| `MONNIFY_API_KEY` / `MONNIFY_SECRET_KEY` / `MONNIFY_CONTRACT_CODE` / `MONNIFY_BASE_URL` | with monnify | Base URL defaults to `https://sandbox.monnify.com` (live: `https://api.monnify.com`). Webhook URL: `https://<host>/api/payments/webhook/monnify` (`monnify-signature`, HMAC-SHA512 with the secret key). |
| `PLATFORM_FEE_BPS` / `BOOKING_HOLD_MINUTES` | no | Default 500 (5%, 0–2000) / 10 (3–60). Fee per fare; online seat-hold time. |
| `USSD_ENABLED` / `USSD_CALLBACK_SECRET` | no | Default false. Turns on the USSD callback at `/api/ussd` (delayed public trip status). When the secret is set, the callback URL must include `?token=` (or send `X-USSD-Token`). |
| `DISABLE_POSTGIS` | no | Set to `1` to force the TypeScript geometry path even when PostGIS is installed. |
| `PUBLIC_DELAY_MINUTES` | no | Default 30. Public (signed-out) map and status delay. Staff see their own vehicles live. |
| `DEMO_TIME_SCALE` | no | Default 5. Speed-up for simulated trips added from Platform settings → Simulation. |
| `SEED_ON_START` | no | Default true. The web server re-runs the idempotent base seed (platform tenant, super admin) at startup. |
| `AI_PROVIDER` | no | `off` (default), `replicate` or `mock` (tests/demo only). Off = no AI UI and nothing sent. See `docs/ai.md`. |
| `REPLICATE_API_TOKEN` | with replicate | Replicate API token (secret). Without it, AI stays off. |
| `AI_VISION_MODEL` / `AI_TEXT_MODEL` / `AI_EMBED_MODEL` / `AI_ASR_MODEL` | no | Defaults `qwen/qwen3-7-plus` / `qwen/qwen3-7-plus` / `ibm-granite/granite-embedding-278m-multilingual` / `openai/whisper`. `owner/name` or `owner/name:version`. |
| `AI_TIMEOUT_MS` / `AI_COST_TABLE` | no | Default 60000. Optional JSON price overrides for the cost estimate on `/admin/ai`. |
| `DISABLE_PGVECTOR` | no | Set to `1` to ignore pgvector even when installed. |
| `RETENTION_DAYS` | no | Default 90. |
| `SSOS_BASE_URL` / `SSOS_API_KEY` / `SSOS_WEBHOOK_SECRET` | no | Smart SOS partner API (https://github.com/oluebubeogb/smart-sos). Blank base URL = Smart SOS is off and SOS behaves as before. When set, every SOS incident (passenger ticket, passenger app, private trip, cab ride, driver panic, tracker `sos`) opens a Smart SOS session: the phone shares live GPS, microphone audio and camera (LiveKit), the control room watches live and plays saved clips on the incident page, and Smart SOS ends the session on close. Set the webhook URL in Smart SOS to `$APP_URL/api/smartsos/webhook` (it is also sent as `callback_url`). |
| `WORKER_TICK_MS` | no | Default 10000. Worker tick while someone is watching the live map or something real is happening (open incident, departed real trip, queued text). |
| `WORKER_IDLE_TICK_MS` | no | Default 60000, never below `WORKER_TICK_MS`. Worker tick when nobody is watching and nothing real is happening. Needs Redis to know who is watching; without Redis the worker always uses `WORKER_TICK_MS`. See "Load and tuning". |
| `SIM_HISTORY_HOURS` | no | Default 24 (1–72). How long simulated position history is kept for map replay. |
| `DEFAULT_ACK_SECONDS` | no | Default 120 (30–1800). Acknowledge timer for operators that have not set their own. |
| `ESCALATE_TO_CENTRAL` / `PAGE_MANAGERS` | no | Default true / true. Escalation ladder steps 1 and 2. |
| `ESCALATION_REMINDER_MINUTES` | no | Default 5 (1–120). Reminder interval after managers are paged. |
| `REQUIRE_2FA` | no | Default false. When true, admins and control-room staff must set up two-step sign-in. |
| `OVERDUE_PERCENT` | no | Default 150 (110–400). A departed trip that is not yet arrived raises an overdue incident after this percentage of the route's expected time. |
| `REFERENCE_SEED_DIR` | no | Optional path to CSV files for `npm run db:seed:reference`. Defaults to `data/seed/` in the repo. |

Every value above from `PUBLIC_DELAY_MINUTES` down can also be changed by the super admin on **Admin → Platform settings** without a redeploy.

For a live configuration check (Monnify, Paystack, Termii, NIN, tracker ingest) see [docs/live-test.md](docs/live-test.md) and run `npm run live:test`. Nigerian USSD aggregators that cover all four networks are summarised in [docs/ussd-nigeria.md](docs/ussd-nigeria.md).

 A saved value overrides the environment; clearing it goes back to the environment value. Blank, invalid or out-of-range values (for example `PUBLIC_DELAY_MINUTES=` or `0`) always fall back to the default, so a typo cannot make the public map live or switch retention off. The Termii API key stays in the environment only.

## Admin foundations

- **Organisations** (`/admin/orgs`): the super admin creates transport operators, motor parks, fleets and agencies, chooses who answers each operator's alarms (its own control room, the central 24/7 room, or auto), and can suspend or reactivate an organisation. Staff of a suspended organisation lose its roles at once; records are kept. Operator admins see and edit only their own organisation, including its alarm rules (ack timer, long stop, silence, off-route buffer, minimum verification).
- **Staff accounts** (`/admin/staff`): create an account with a temporary password (shown once), give roles per organisation, reset a password (signs the person out everywhere), suspend or reactivate. People must choose their own password at first sign-in. Operator admins can only hand out operator admin, control operator and park clerk roles inside their own organisation, and can only manage people who work only for them. Central, corridor admin and agency roles are given by the super admin.
- **Fleet & routes** (`/console`): edit and retire routes (including a naira fare), vehicles (plate, tracker IMEI, papers, chassis, colour, year, fleet status), drivers (licence expiry, blood group, encrypted NIN and NOK, cancel and duress PIN reset, password reset) and operator parks. Retired items keep their history but cannot be picked for new trips. The shared national park list is under **Motor parks**.
- **Platform settings** (`/admin/settings`, super admin): public delay, default ack timer and escalation ladder, overdue percentage, SMS provider and sender ID, retention days, two-step sign-in requirement.
- **My account** (`/account`): change password (signs out other devices), name and phone, sign out other devices, and two-step sign-in (see below).
- Every change above is written to the audit log (`/admin/audit`) with the actor, IP and a short reason.

## Map tools, advisories and landmarks

All of this runs in our own code on our own data. The company map supplies only the base style, tiles and geocoding (with the OSM fallback); switching map providers changes nothing below.

- **Map toolkit** (`src/components/map/MapToolkit.tsx`, model in `src/lib/mapTools.ts`), in the control room and on Admin → Risk zones & advisories:
  line, polygon, freehand, text label, fence / barricade / pin markers, seven colours; select, drag points, drag a midpoint to add one, delete;
  undo / redo (Ctrl+Z, Ctrl+Shift+Z); measure distance and area; GeoJSON import and export; drawings kept in the browser between visits.
  Keyboard: V select, L line, P polygon, F freehand, T text, M marker, D distance, A area, Enter finish, Esc cancel.
- **Mark an area**: type a state, senatorial district, LGA or town (or pick a senatorial district from the list grouped by state) and its
  outline is added to the drawing with its area measured. The outlines are the OCHA Nigeria COD-AB boundaries
  (37 states incl. FCT, the 109 senatorial districts, all 774 LGAs, 714 named settlements; HDX, licence CC BY-IGO 3.0; the senatorial layer is the
  same file the CisTech map uses), simplified and shipped in the repo
  (`src/lib/areas/nigeria-areas.json`, rebuilt with `node scripts/build-areas.mjs <folder>`). Towns are points in that dataset, so a town
  becomes a circle (5 km by default, adjustable). Outlines keep the largest ring of each area, so small islands are left out.
- **Live advisories** (roadblock, flooding, road closed, roadworks, security, other): drawn with the toolkit, with severity, an end time and a
  public/staff-only switch. Staff see the full drawing live on the control room and the live map. The public sees only the type, the title,
  the nearest towns and a point rounded to about 2 km, never the drawing or the staff notes. Every create, edit and end is audited.
- **Risk zones** (the old “risk corridors”) are now drawn or marked with the same toolkit and can be as detailed as an LGA outline (up to 1,500 points).
- **Landmarks** (`/admin/landmarks`): police, FRSC, hospitals, health facilities (clinics, health centres, PHCs), pharmacies, fuel stations,
  motor parks / transport companies, government (Government House, state and LGA secretariats, town halls), schools, churches and mosques.
  Real places from **OpenStreetMap** (© OpenStreetMap contributors, ODbL 1.0) within a set distance of the 17 corridors (5 km for police and
  health, 10 km FRSC, 3 km government and transport, 1–1.5 km for fuel, pharmacies, schools and places of worship) are shipped as a committed
  snapshot (`data/landmarks/osm-corridors.json`, 3,399 places) and loaded with `npm run landmarks:import -- --apply`. The import is keyed on the
  OSM id, so re-running it updates positions and tags but never an admin's edits or decisions. Hospitals, health facilities, pharmacies and
  possible duplicates go to **Admin → Landmark review** (`/admin/landmarks/review`) as pending; the other kinds show at once, labelled
  "OpenStreetMap, not yet verified", and can be edited, hidden or rejected. Clean-up suggestions (rules, and the AI when "Landmark clean-up
  suggestions" is on) are only suggestions: the AI may tidy a name using words already in the source, guess a level and point out duplicates,
  never invent a place or a phone number. To refresh the snapshot: download the Nigeria extract (`.osm.pbf`), `pip install osmium`, then
  `npm run landmarks:build -- /path/nigeria-latest.osm.pbf`. Hand-added rows and CSV / GeoJSON imports still work as before. Invented demo
  landmarks are no longer seeded and are removed by the import.
- **Nearest help** on every alert: the closest police, FRSC, hospital and health facilities within 120 km, and nearby fuel, motor parks,
  government offices, schools and places of worship within 20 km, each with its icon, distance, a route link and a call button. Only approved
  rows are shown.
- **Incident replay**: the trail around the alert (2 hours before until 30 minutes after it closed), cleaned (out-of-order, duplicate and
  impossible-speed fixes removed), snapped to the route where it is on it, off-route stretches in red, with a play button and time scrubber.
- **Detour rule**: off-route alarms now need at least two fresh fixes beyond the route buffer spanning at least a minute (`src/lib/trail.ts`),
  checked on each fix and again by the worker, so a single GPS glitch no longer raises an alarm.

## Schedules, departures and reports

- **Schedules** (`/admin/schedules`, operator admins and park clerks for their own operator, super admin for all): a route, a vehicle,
  optionally a driver and a park, a departure time (WAT), the weekdays it runs and a date range. The worker creates the trips for today
  and tomorrow every 5 minutes (and at once when a schedule is saved). Creation is idempotent: one trip per schedule per day, even with two workers.
  A departure more than an hour in the past is not created. Editing or pausing a schedule removes its future trips that have not started
  and have no passengers, then recreates them; trips with passengers are left for the park to handle.
- **Departures board** (`/departures`): today's departures in time order with operator, vehicle, driver, seats sold and status
  (on time, boarding, delayed, late, departed, cancelled). Park clerks, operator admins and control operators can post a delay with a reason,
  clear it, swap the vehicle, or cancel with a reason; the central room sees all operators read-only. “Board view” is a large-type screen
  for a park TV; it refreshes every 20 seconds. Every change is audited.
- **Reports** (`/reports`, operator admins for their own fleet, central and super admin for all): trips, departures on time (within 15 minutes),
  average departure delay, cancellations, passengers boarded, trips per day; alarms by trigger, false-alarm rate, median and 90th-percentile
  time to acknowledge, missed ack deadlines, escalations and hotspots grouped by nearest town; a per-route table.
- **CSV exports** (`/api/reports/trips.csv`, `alarms.csv`, `hotspots.csv`, and `audit.csv` for the super admin), with `from`, `to` (YYYY-MM-DD, WAT) and
  `operator` parameters. They contain no passenger names or phone numbers and no coordinates (alarms are given by nearest town); the audit export
  leaves out IP addresses. Cells that start with `=`, `+`, `-` or `@` are prefixed so spreadsheets do not run them. Every export is audited.

## Two-step sign-in and security

- **Two-step sign-in (TOTP).** Anyone can turn it on in **My account**: scan the QR code with Google Authenticator, Microsoft Authenticator or Authy, confirm one code, and keep the 10 recovery codes shown once. Other devices are signed out when it is turned on. After the password, sign-in asks for the 6-digit code at `/login/2fa` (5 tries per 10 minutes; a code cannot be used twice). A recovery code works once instead of the app code.
- **Required for admins and control rooms.** When the super admin turns on *Require two-step sign-in* in Platform settings (or `REQUIRE_2FA=true`), the super admin, operator admins, control operators, central operators, corridor admins and agency officers are sent to My account until they set it up, and their API calls and actions are refused until then. Park clerks and drivers are not forced (shared phones at the park), but can opt in.
- **Lost phone.** The super admin resets it under **Admin → Staff** (needs a reason; the person is signed out). For the super admin's own account, run `npx tsx src/db/reset-2fa.ts <username>` inside the web container (`npm run user:reset-2fa -- <username>` locally).
- **Secrets at rest.** TOTP secrets are encrypted with `DATA_ENCRYPTION_KEY` (AES-256-GCM); recovery codes are stored only as HMACs.
- **Security review.** See `SECURITY-REVIEW.md` for the Phase 4 review, what was fixed and what is left.

## Tracker ingest

```http
POST /api/ingest/fix
X-Ingest-Secret: <INGEST_SHARED_SECRET>
Content-Type: application/json

{ "device": "<IMEI>", "fixes": [ { "at": "2026-12-01T08:00:00Z", "lat": 6.83, "lon": 3.64, "speed": 72, "heading": 80, "event": "sos" } ] }
```

- Batches of up to 500 fixes are accepted, so a tracker can flush its backlog after a dead zone.
- Fixes older than the vehicle's last fix, more than 5 minutes old, or stamped more than 2 minutes in the future are stored as **late**. They never move the vehicle back in time and never raise route-deviation alarms.
- `event` values map to alarms: `crash`/`accident`, `sos`/`alarm`/`panic`, and `powercut`/`tampering`/`jamming`.
- The planned standard tracker is the Teltonika FMC130. Its TCP protocol is decoded by a gateway (Traccar or flespi) that forwards to this endpoint. The gateway itself is not in this repo.

## Client decisions (December 2026)

The client's flow document was compared with the build. Where they conflicted, **the client kept our existing rules** and the conflicting document items were dropped:

| Topic | Decision |
|---|---|
| Manifest sharing | Stays **incident-scoped**. Agencies see a manifest only while an incident on that trip is shared with them. The document's *automatic FRSC/CCU manifest feed* is **dropped**; instead high-severity *incidents* feed to agencies automatically (still incident-scoped). |
| Public / next-of-kin view | Stays **delayed (30 min) and town-level**. The document's *live next-of-kin tracking* is **dropped**. |
| Retention | Stays **90 days** (NDPA minimisation; legal hold extends it). The document's *7-year archive* is **dropped**. Online bookings and sealed manifest PDFs follow the same 90 days (the PDF's SHA-256 is kept). |
| Next-of-kin messages | Only on a **confirmed** incident. The document's *arrival SMS to next of kin* is **dropped**. |
| NIN | **Optional** for passengers and drivers (boarding form, online booking, CSV import, `/my-travels`, directory search). Stored AES-256-GCM encrypted with an HMAC hash for lookups, masked on screen, every view audited. A missing NIN never blocks unless the super admin makes NIN required. |
| CisTech manifest read | New super-admin setting: **incident only** (default) or **always**, for the super admin and central room only. Every view is audited in both modes, the setting is shown with a notice on Admin → Platform settings, and changing it needs a reason and is audited. In incident-only mode the super admin/central passenger directory is also limited to trips with an active incident (choose "always" for the previous all-trips directory). |
| Proximity alerting | Added. Panic, duress, passenger SOS, security, crash/accident, or any staff-confirmed incident warns drivers of other live trips within 5 km (configurable, can be switched off) and trips behind on the same corridor (30 km). Drivers get a control-room message with an **Acknowledge** banner, then an SMS if not acknowledged within 2 minutes. Warned vehicles show on the incident page and in the control room, **never on the public map**. One alert per incident and trip, one rescan per incident per minute, at most 3 alerts per driver per 10 minutes. The text never says "duress". |
| Verification | Each step is **off / optional / required** (next-of-kin call L1, phone OTP L2, NIN check L3, NIN captured, photo ID seen with ID type, phone present), plus a platform minimum level that operators can raise but not lower. Default is lenient (all optional, minimum L0). The checks done are shown per passenger. NIN verification is a stub (`NIN_PROVIDER=none` returns "unavailable"; "required NIN check" cannot be saved while no provider is configured). |
| Self-reported travels | Kept as they are. |
| Architecture | Hybrid: Next.js app + Node worker + PWAs, a Flutter app scaffold (`/mobile`), Postgres with optional PostGIS/TimescaleDB, optional Redis, WebSockets with SSE fallback. See [docs/architecture.md](docs/architecture.md). |

### End-to-end flow now in the app

Book online (`/book`, seat hold, mock/Paystack/Monnify) or walk in → boarding (optional NIN, configurable checks, ticket QR scan) → departure closes the manifest (`manifest_closed_at`, locked, a PDF snapshot with its SHA-256, `/api/trips/<id>/manifest.pdf`) → live tracking → incidents (panic, duress, geofence, overdue, proximity) → escalation → agency transmission (NSCDC, Police, FRSC, NEMA rooms; automatic feed by severity and state) → agency acknowledge, dispatch a unit, comms thread on the incident → resolve/close with the timeline → arrival (automatic inside the destination park radius, or staff), scan-out at the destination park (`disembarked_at`), automatic missing-passenger incident → 5% fee ledger, daily settlement statements (`/finance`) and mock payout.

### Role apps (installable PWAs, not linked from the homepage)

| URL | For | Tabs |
|---|---|---|
| `/app/driver` | Drivers | Trip (GPS, panic, alert banner) · Messages · Me |
| `/app/agent` | Boarding agents / park clerks | Trips (board passengers) · Scan · Me |
| `/app/passenger` | Passengers (account or phone code) | Tickets · Book · SOS · Me |
| `/app/agency` | NSCDC / Police / FRSC / NEMA officers | Alerts · Me |
| `/app/park` | Destination park managers | Arrivals · Scan out · Me |

Each has its own `manifest.webmanifest` (start URL and scope at its slug, standalone), icon, service worker, sign-in page (`/app/<slug>/login`) and bottom-tab layout.

### Stubs

USSD (`/api/ussd`, trip status only, `USSD_ENABLED=true`), ESC/POS thermal printing (`src/lib/thermal.ts`, bytes only; parks print with `/ticket/<id>/print`), NIN provider (`none`/`mock`), Paystack/Monnify payouts and splits (marked "manual"), Monnify refunds, V2V (simulated by proximity alerts).

## Moving to PostGIS + TimescaleDB (optional, Coolify)

Migration `0007` is guarded: on plain `postgres:16-alpine` it adds nothing spatial and the app uses its TypeScript geometry. When PostGIS is available it adds generated `geography` columns with GiST indexes (`positions.geog`, `parks.geog`, `trips.last_geog`) and proximity queries use `ST_DWithin`. When TimescaleDB is preloaded it turns `positions` into a hypertable. **Nothing changes for an existing deployment until you switch the image.**

To switch (one-off, about 10 minutes of downtime):

1. In Coolify, **stop the `worker`** and **`web`** services (keep `postgres` running). Open a terminal on the `postgres` container and dump:
   `pg_dump -U safecorridor -d safecorridor -Fc -f /tmp/sc.dump` then copy it out (Coolify terminal: `cat /tmp/sc.dump | base64` is clumsy; easier from the server shell: `docker cp <postgres-container>:/tmp/sc.dump ./sc.dump`).
2. In the resource settings set **Docker Compose Location** to `/docker-compose.hybrid.yml` and redeploy. It uses image `timescale/timescaledb-ha:pg16` and a **new volume `pgdata_ts`** (the old `pgdata` volume is left untouched as your fallback).
3. Restore into the new database before the web container migrates: stop `web` and `worker` again if they started, then from the server shell
   `docker cp ./sc.dump <new-postgres-container>:/tmp/sc.dump` and
   `docker exec -it <new-postgres-container> pg_restore -U safecorridor -d safecorridor --clean --if-exists --no-owner /tmp/sc.dump`.
4. Start `web`, then `worker`. On every start `src/db/migrate.ts` re-applies the guarded extension steps in `drizzle/extensions.sql` (the restored migration journal says `0007`/`0008` already ran, so they would otherwise be skipped). The web log shows `[migrate] extensions: postgis on, timescaledb on, pgvector on` and the worker start-up line shows `postgis on, timescaledb on`.
5. To roll back, point Docker Compose Location back to `/docker-compose.yml`; the original volume is unchanged.

If you never switch, everything works as before on plain Postgres.

## Load and tuning

Why the worker and Postgres were busy with nobody using the site: with the Simulation switch on, every 10-second worker tick re-read the full road geometry of every simulated trip several times, updated each moving trip with its own statement and wrote a position row per vehicle. Those repeated reads and writes are the steady traffic between the worker and Postgres.

What changed:

- **Route geometry is cached** in the worker and web for 5 minutes, so a tick moves ids and positions, not roads.
- **One statement per tick** updates all moving simulated trips, simulated history is written every 30 s, and the simulated retention sweep runs every 10 minutes.
- **Adaptive worker pace.** The live map, the Control room (WebSocket or SSE) and the home-page map feed leave a short "someone is watching" flag in Redis (it expires after 90 s). While that flag is set, or while something real is happening (an open incident, a departed trip that is not from the simulation, a queued text), the worker ticks every `WORKER_TICK_MS` (10 s). Otherwise it ticks every `WORKER_IDLE_TICK_MS` (60 s). A change reported by the web over Redis (incident, trip, message) wakes it early, at most once per 4 s. Without Redis the flag cannot be shared, so the worker keeps the 10 s tick.
- The worker logs `[worker] mode idle|watched|active` when the pace changes.
- **Vehicles drive, the browser pays.** On the home map and the Control room map each vehicle follows the road from its drawn place to its newest position (or glides in a straight line when the road is unknown), taking about as long as the gap between updates. Only vehicles in view are animated, the loop stops in a background tab, it runs at about 25 frames a second and a vehicle only snaps when the gap is huge (a new trip or a reroute). This is all in the browser: the server only has to keep the positions fresh.
- **Fresh positions while watched.** While someone watches, the worker writes a position row for every moving simulated vehicle each tick (10 s) and the first screen to open after the watch flag expired wakes the worker at once (a `watch` event over Redis), so it leaves its slow pace within seconds. With nobody watching, history is written at most every 30 s and the worker sleeps 60 s as before.
- **Replay history.** The walkthrough trips (organisations `sc-demo-lines` and `sc-demo-shuttle`) now drive on along their route at its nominal pace and record a position each tick, so their replay moves like the simulation's. A trip with an open alarm stays where the alarm happened, and trips stop at 85% of the route. Re-run `npm run db:seed:demo` to put them back at their starting places. Map replay opens already playing (a shared link with a time stays paused), and the incident-page replay glides between fixes.
- **Postgres** in both compose files uses modest fixed settings (`shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 100, quieter logging). The hybrid file also caps TimescaleDB background workers at 4. The worker container is limited to 4 database connections and a 256 MB Node heap.

Expected idle load with the simulation on and nobody watching drops by roughly 30 times compared with a 10 s tick that re-read the roads (locally, about 100 KB/s of database traffic per tick-second became about 3 KB/s). With the simulation off it was already small.

**One shared live snapshot per area.** The Control room snapshot is built once per visibility scope and sent as the same bytes to every screen in that scope:

- The scope key is the viewer's visibility: all of Nigeria (super admin, central room), or the operator organisations they work for plus the incident grants of an agency, plus the geofence zones they may see and whether they are a corridor admin. Two viewers share a snapshot only when everything they would receive is identical, so one organisation never receives another's trips, drivers, messages, zone activity or report count.
- A snapshot is kept for 1.5 s, builds are single-flight (20 screens opening at once cause one build), and any live event (incident, trip, message, worker tick) drops it so a new alarm is never served from an old copy. It lives in the web process's memory; each web process builds its own, which is fine because the cost is per scope and not per screen. Phones and NIN are never in it.
- **Road lines are sent once.** A snapshot no longer carries each trip's route line. Each trip carries a short `routeVer`; a socket receives the lines it has not seen in one `routes` message (first tick, or when a line changes) and the browser caches them by route id. SSE, `/api/live?once=1` and the first page render still include the lines.

Measured locally (simulation on, snapshot bytes as sent, database bytes read per tick):

| Viewers in one scope | Before | After |
| --- | --- | --- |
| 1 staff screen, 18 trips | 30 KB DB, 63 KB sent | 30 KB DB, 20 KB sent (34 KB on first connect) |
| 20 screens, same organisation | 604 KB DB, 1.25 MB sent | 30 KB DB, 395 KB sent |
| 1 central screen, 120 trips | 110 KB DB, 384 KB sent | 110 KB DB, 93 KB sent (206 KB on first connect) |
| 20 central screens | 2.19 MB DB, 7.7 MB sent | 110 KB DB, 1.87 MB sent |

Database reads no longer grow with the number of screens, only with the number of different scopes. Bytes sent still grow with screens (each socket receives its copy). Raise `shared_buffers` (about 25% of the Postgres container's RAM) and `work_mem` when the server has more memory, and raise `DB_POOL_MAX` for `web` first.

**Postgres must be recreated for the new settings to apply.** A restart of the container is not enough if Coolify keeps the old container definition: redeploy the resource so the `postgres` service is recreated with the new `command`. The data volume is kept.

## Decisions taken for the MVP

These were taken without the owner, per the instruction to go with recommendations.

- **Redis and WebSocket are optional (updated Dec 2026).** With `REDIS_URL`, rate limits are shared across containers and live events fan out over pub/sub to the WebSocket server; without it everything falls back to in-process code and SSE every 3 s.
- **PostGIS is optional (updated Dec 2026).** Geometry is plain TypeScript (`src/lib/geo.ts`) on stock `postgres:16-alpine`; with PostGIS, proximity uses `ST_DWithin` on indexed geography columns.
- **Alarms are deduplicated** per vehicle and trigger while an incident is active. Repeats are added to the timeline.
- **The incident timeline is a SHA-256 hash chain over canonical JSON.** Any edit is detected and shown as "Chain broken".
- **The operator room owns alarms** when the operator has control operators. Otherwise the central room owns them from the start. Panic and duress alarms are silent.
- **Next-of-kin SMS is sent only on confirm.** It has no coordinates and gives the operator's phone number.
- **The super admin is break-glass.** They see all trips, but manifests only during an active incident (unless the CisTech read setting is "always"), and every view is logged.
- **Public status** is 30 minutes delayed, town-level, and shows an arrival window rounded to the hour.
- **Fonts are system fonts.** Google Fonts are not fetched at build time.
- **Sessions** are httpOnly cookies lasting 12 hours, with argon2id passwords. Logins are rate-limited at 10 per 10 minutes per IP and 8 per 10 minutes per username. Responses carry a Content-Security-Policy, HSTS (production), COOP and the usual nosniff/frame headers.


## Fares, motor parks, compliance, messaging and the passenger directory

- **Fares and revenue.** Route, schedule and trip fares, and each passenger's fare paid, are stored as integer kobo (100 kobo = ₦1). Forms and CSV uploads accept naira (for example `45000` means ₦45,000 and is stored as 4,500,000 kobo). Payment method is cash, transfer or card, with an optional receipt reference. Online bookings are paid through the payment provider (see Client decisions); walk-in fares are recorded as before. `/reports` shows a revenue total, a breakdown by payment method, and a **Revenue CSV** that has trip totals and method counts only — no names, phones or seats.
- **Motor parks.** Parks may belong to one operator or to the shared national list (`tenant_id` is null). Zone is filled from the state (NC, NE, NW, SE, SS, SW); aliases such as "south west" are accepted. Trip and route pickers show the shared list plus that operator's own parks. The staff control-room map plots park points. The public map may show a park's name, coordinates, and at most its state or zone; nothing else new (vehicles, seats, messages) is added to the public feed.
- **Vehicle and driver compliance.** Vehicles carry chassis, colour, year, insurance and roadworthiness expiry, and a fleet status (active, maintenance, decommissioned). Drivers carry licence expiry, an encrypted NIN with a verified flag, blood group, and encrypted next-of-kin name and phone. `/reports` lists expired or unverified items and a compliance score. A missing date is treated as unknown, not expired. Operators can turn on **block departures when papers or a licence have expired** (`blockExpiredDocs` on the organisation; off by default). That check runs on `departTrip` and when scheduled trips are created. Maintenance or decommissioned vehicles cannot depart even when the rule is off.
- **Two-way driver messaging.** The control room can write to one driver, every driver on a route, or every driver of an operator. Each recipient gets their own row; a `threadId` groups a broadcast. Drivers read and reply in `/driver`. Read receipts are stored. Delivery is polled on the driver app (and included in the staff live snapshot); optional SMS fallback uses the existing outbox. Messages tied to an incident are appended to that incident's hash-chained timeline. Composing a message is audited.
- **Passenger directory** (`/passengers`). Access is scoped: platform admins and the central room see all passengers; an operator's staff see passengers on their own trips; a park clerk who is not also an operator admin sees only passengers who travelled through that operator's parks; a security-agency officer sees only passengers on an incident handed to their agency, and only while that handoff is still open (the incident is open, acknowledged or confirmed, and the grant has not expired). There is no browsable public list. NIN and next of kin are encrypted at rest and masked in the directory. Every search and profile view is written to the audit log.
- **Passenger self-service** (`/my-travels`). A passenger signs in with a phone OTP (the same OTP/SMS path as elsewhere, purpose `passenger_login`) and can add a travel they took through a park that does not register manifests with us (park, operator, plate, date, seat, optional NOK). The record is marked self-reported until park or operator staff confirm or reject it (audited). Confirmation is an attestation; it does not invent a trip. Agencies do not see self-reports. Endpoints are rate-limited. Self-added travels follow the same retention window as other passenger PII (`RETENTION_DAYS`, default 90 days) unless a legal hold applies.
- **CSV / .xlsx import** (`/admin/import`). One Import panel per record type: download a template, upload a file, preview a dry-run with per-row errors, then commit. Upserts are idempotent on a natural key (park name + state for the shared list, plate + operator, username or phone for staff, origin + destination + operator for a route, and so on). Staff and driver files must not contain a password or PIN column; new accounts receive a one-time temporary password, shown once after commit, and must change it at first sign-in. Super admins and operator admins can import; operator admins are limited to their own organisation and cannot create operators.
- **Reference seed.** `npm run db:seed:reference` loads the CSVs shipped in `data/seed/` through the same import path. It is idempotent and safe to run against production. It does not seed passenger personal data. The files were extracted from a survey of a reference deployment: 46 parks, 12 operators, 6 vehicles (only the first six operators have a fleet in the source), 6 drivers (no phone, NIN or NOK; licence expiry empty), 6 routes, and 1 confirmed route stop (Old Market Park, Lokoja, sequence 1 on Garrison Park → Utako Motor Park, note "For Passengers to eat"). Fields the source site left blank are left blank — the seed does not invent LGA, address, manager, chairman, capacity, hours, notes, facilities, operator phone or email, chassis or tracker IDs. Vehicle insurance and roadworthiness expiry values of `2026-12-31` are kept as they appeared in the source. Route fares in the CSV are naira and are converted to kobo on import. Because the routes file has no operator column, the seed applies each of the six corridors to every active operator. Stops without an operator column are applied to every matching origin → destination route.

## Private trips, highway hospitals and ambulances (December 2026)

- **Private interstate trips** (passenger app, **My car** tab): a traveller signs up with their phone, saves their name and next of kin,
  registers their own car and companions, and starts a trip from a state and LGA (or a motor park) to another with an expected arrival time.
  The phone shares its location every 15 seconds (buffered when offline), with **I'm OK** check-ins, **SOS**, a share link for family
  (`/share/<token>`: first name, towns, progress and ETA window only) and an SMS to the next of kin. If the trip is past its expected arrival
  plus the grace time and the phone has gone quiet, the worker raises an **overdue** alarm in the central room. The control room sees the
  trip flagged **Private**; the public map shows only "Private car", "Private traveller" and town-level places, never a name, plate or model.
  Switch: **Platform settings → Private trips, hospitals and ambulances** (also grace and no-signal minutes).
- **Hospitals near highways**: real hospitals and health facilities from OpenStreetMap within the hospital buffer (5 km by default, Platform
  settings) of the corridors, imported as pending into **Admin → Landmark review** for an admin to approve, edit or reject. The AI only suggests
  (name clean-up from words in the source, level, duplicates, phones from the source tags). `npm run hospitals:import -- --apply` imports only
  the health kinds; the super admin can also import from the review page. Incidents show the nearest approved hospitals with distance, route
  and call.
- **Ambulance onboarding** (`/ambulance/join`, public, private and government services): organisation, contacts, base pin or LGA, highways
  covered, units, hours, up to three documents (PDF/JPG/PNG, 5 MB each, stored encrypted). The super admin works through the verification
  queue (**Admin → Ambulance providers**, required checks set there) and **Verify** creates the provider's "ambulance" organisation and a crew
  login (shown once). Crews use the **Ambulance app** (`/app/ambulance`): accept or decline a dispatch, step through On the way → On scene →
  Taking patient to hospital → Done, pick a receiving hospital, share live location and set availability. Crews never see passenger names.
  On an incident the control room sees the nearest verified ambulances and hospitals and can dispatch one (an SMS goes to the provider too).
- **Demo accounts** added by `npm run db:seed:demo`: `traveller.sc@collab.name.ng` (Chiamaka Obi, private traveller: an active Lagos → Abuja
  trip with two companions, a live track and two past trips) and `ambulance.sc@collab.name.ng` (crew of the fictional Confluence Rapid
  Response Ambulance, Lokoja), plus one pending ambulance application. Same password as the other demo accounts (`DEMO_ACCOUNT_PASSWORD`).

### After deploying this release

```bash
npm run db:migrate                         # 0010_highway_care: private trips, landmark review fields, ambulance providers and dispatch
npm run landmarks:import                   # dry run: shows what would be added, by kind
npm run landmarks:import -- --apply        # load the 3,399 OSM landmarks (idempotent, safe to re-run); add --ai for AI clean-up suggestions
npm run hospitals:import -- --apply        # optional, only hospitals and health facilities (already included in the line above)
npm run db:seed:demo                       # needs DEMO_ACCOUNT_PASSWORD; adds the private traveller and ambulance demo accounts
```

Options for `landmarks:import`: `--kinds=hospital,health,police`, `--file=<snapshot.json>`, `--keep-fake` (do not remove old invented demo
landmarks). Then open **Admin → Landmark review** to approve the health facilities (there is a "approve all pending of this kind, except
possible duplicates" button), and check the switches in **Platform settings → Private trips, hospitals and ambulances**. New optional
environment variables (defaults in brackets): `PRIVATE_TRIPS` (true), `PRIVATE_TRIP_GRACE_MINUTES` (60), `PRIVATE_TRIP_SIGNAL_MINUTES` (20),
`AMBULANCE_ONBOARDING` (true), `AMBULANCE_RADIUS_KM` (60), `HOSPITAL_BUFFER_KM` (5), `HOSPITAL_NEAR_KM` (3).

## Known gaps (next steps)

- **Tracker gateway.** There is no Teltonika/Queclink decoder in this repo yet. Run Traccar or flespi and forward to `/api/ingest/fix`.
- **Native app.** A Flutter scaffold is in `/mobile` (driver, boarding agent and passenger modes; `flutter analyze` and its unit tests pass) but it has not been run on a device. Background GPS needs the platform settings listed in `mobile/README.md`.
- **NIN (L3) verification.** `NIN_PROVIDER=prembly` or `dojah` will call those APIs when keys are set (untested without keys). `none` / `mock` remain. A DPIA is still required before real passenger NINs are checked.
- **USSD** is trip status only (the same delayed, town-level view as `/status`). SMS panic for passengers without smartphones is not built. To get a code on all networks see [docs/ussd-nigeria.md](docs/ussd-nigeria.md).
- **SMS delivery.** The Termii driver is written but untested without a key; `log` is the default. There is no voice call-out yet.
- **Google view** is coded but untested without a key.
- **Agency room.** Agencies acknowledge, dispatch units and use a comms thread per incident (web and `/app/agency`). There is no CAD/radio integration, and NTEM integration is deferred as decided.
- **Payments.** Paystack and Monnify checkout, verify and webhooks are written against their documented APIs but **untested without keys**; mock mode is tested end to end. Payouts/splits to operators are marked for manual transfer. No invoices or subscriptions.
- **CSP allows inline scripts** (Next.js hydration); moving to per-request nonces needs a proxy file and dynamic rendering everywhere.
- **Rate limits** are shared through Redis when `REDIS_URL` is set, otherwise in-process per container.
- **Self-service signup.** Operators are created by the super admin; there is no public signup (by design for now). There is no email, so temporary passwords are handed over in person or by phone.
- **Docker image** is not built on the dev box, which has no Docker daemon. `next build`, migrations, seed, tests and a full local run were verified.
- **No penetration test or DPIA yet.** Both are required before real passenger data.
