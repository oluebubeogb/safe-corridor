import { sql } from "drizzle-orm";
import { type AnyPgColumn, pgTable, uuid, text, timestamp, boolean, integer, bigint, doublePrecision, jsonb, bigserial, pgEnum, uniqueIndex, index, primaryKey, customType } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const tenantType = pgEnum("tenant_type", ["platform", "company", "park", "fleet", "agency", "ambulance"]);
export const roleEnum = pgEnum("role", ["owner_admin", "control_operator", "park_clerk", "driver", "agency_officer", "central_operator", "corridor_admin", "park_manager", "finance", "ambulance"]);
export const tripStatus = pgEnum("trip_status", ["scheduled", "boarding", "departed", "arrived", "cancelled"]);
export const triggerEnum = pgEnum("alert_trigger", ["panic", "duress", "passenger_panic", "crash", "deviation", "long_stop", "signal_loss", "tamper", "breakdown", "accident", "missing_passenger", "overdue", "security", "other", "geofence"]);
export const incidentStatus = pgEnum("incident_status", ["open", "acknowledged", "confirmed", "false_alarm", "closed"]);
export const severityEnum = pgEnum("severity", ["low", "medium", "high"]);

export type TenantSettings = { ackSeconds?: number; longStopMin?: number; signalLossMin?: number; deviationM?: number; minVerification?: number; blockExpiredDocs?: boolean };

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  type: tenantType("type").notNull(),
  state: text("state"),
  phone: text("phone"),
  email: text("email"),
  cacNumber: text("cac_number"),
  frscPermit: text("frsc_permit"),
  settings: jsonb("settings").$type<TenantSettings>().notNull().default({}),
  isDemo: boolean("is_demo").notNull().default(false),
  /** active | suspended. Members of a suspended organisation lose its roles until it is reactivated. */
  status: text("status").notNull().default("active"),
  /** own: alarms go to the operator's room; central: straight to the central 24/7 room; auto: own room if it has control operators. */
  controlRoom: text("control_room").notNull().default("auto"),
  /** Agencies only: nscdc | police | frsc | nema | other. Drives the automatic agency alert feed. */
  agencyKind: text("agency_kind"),
  /** How the organisation is grouped like an operator: operator (default) | private (the Private trips group) | government (Government trips: convoys run by their own staff). */
  groupKind: text("group_kind").notNull().default("operator"),
  /** Agencies only: states this command covers (empty = national). */
  coverageStates: jsonb("coverage_states").$type<string[]>().notNull().default([]),
  /** Free operator pilot: cap on vehicles (null = not a pilot) and when the pilot ends. */
  pilotMaxVehicles: integer("pilot_max_vehicles"),
  pilotEndsAt: timestamp("pilot_ends_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  /** Staff login phone, stored in E.164 (+234…). Unique when set. */
  phone: text("phone"),
  passwordHash: text("password_hash").notNull(),
  isSuperAdmin: boolean("is_super_admin").notNull().default(false),
  status: text("status").notNull().default("active"),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  /** Two-step sign-in (TOTP). The secret is AES-GCM encrypted; recovery codes are stored as HMACs and used once. */
  totpSecretEnc: text("totp_secret_enc"),
  totpPendingEnc: text("totp_pending_enc"),
  totpEnabledAt: timestamp("totp_enabled_at", { withTimezone: true }),
  totpLastStep: integer("totp_last_step"),
  totpRecovery: jsonb("totp_recovery").$type<string[]>(),
  /** Optional sign-in email, stored lower-case and trimmed. Unique when set. */
  email: text("email").unique(),
  /** Demo accounts can be switched off together from Admin → Staff. */
  isDemo: boolean("is_demo").notNull().default(false),
  /** staff | passenger. Passenger accounts sign in to /app/passenger only. */
  accountType: text("account_type").notNull().default("staff"),
  /** Personal preferences (map style / site theme, sound on or off). Small JSON object, parsed defensively in lib/prefs. */
  prefs: jsonb("prefs").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("users_phone_unique").on(t.phone)]);

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const memberships = pgTable("memberships", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  role: roleEnum("role").notNull(),
}, (t) => [uniqueIndex("membership_unique").on(t.userId, t.tenantId, t.role)]);

export const PARK_FACILITIES = ["toilets", "waiting_area", "parking", "security_post", "first_aid", "refreshments", "atm", "mosque", "church", "bus_bays"] as const;
export type ParkFacility = (typeof PARK_FACILITIES)[number];

export const parks = pgTable("parks", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable key for rows created by the demo seed, so re-running it updates them in place (never set on real data). */
  seedKey: text("seed_key"),
  /** Null means a platform-wide shared park that any operator can use as an origin or destination. */
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  radiusM: integer("radius_m").notNull().default(300),
  state: text("state"),
  lga: text("lga"),
  address: text("address"),
  /** Geopolitical zone: NC NE NW SE SS SW, filled from the state when blank. */
  zone: text("zone"),
  managingUnion: text("managing_union"),
  managerName: text("manager_name"),
  managerPhone: text("manager_phone"),
  chairmanName: text("chairman_name"),
  chairmanPhone: text("chairman_phone"),
  capacity: integer("capacity"),
  operatingHours: text("operating_hours"),
  facilities: jsonb("facilities").$type<string[]>().notNull().default([]),
  notes: text("notes"),
  active: boolean("active").notNull().default(true),
  /** Park authority organisation (type park). Its park_manager members run arrivals and scan-out here. */
  authorityTenantId: uuid("authority_tenant_id").references((): AnyPgColumn => tenants.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("parks_zone").on(t.zone, t.active)]);

export const routes = pgTable("routes", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable key for rows created by the demo seed, so re-running it updates them in place (never set on real data). */
  seedKey: text("seed_key"),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  origin: text("origin").notNull(),
  destination: text("destination").notNull(),
  originParkId: uuid("origin_park_id").references((): AnyPgColumn => parks.id, { onDelete: "set null" }),
  destParkId: uuid("dest_park_id").references((): AnyPgColumn => parks.id, { onDelete: "set null" }),
  path: jsonb("path").$type<[number, number][]>().notNull(),
  bufferM: integer("buffer_m").notNull().default(1000),
  expectedMinutes: integer("expected_minutes").notNull(),
  /** Standard fare in kobo (1 naira = 100 kobo). */
  fareKobo: integer("fare_kobo"),
  source: text("source").notNull().default("manual"),
  active: boolean("active").notNull().default(true),
});

/** Intermediate stops on a route, in sequence from the origin. */
export const routeStops = pgTable("route_stops", {
  id: uuid("id").primaryKey().defaultRandom(),
  routeId: uuid("route_id").notNull().references((): AnyPgColumn => routes.id, { onDelete: "cascade" }),
  parkId: uuid("park_id").references((): AnyPgColumn => parks.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  sequence: integer("sequence").notNull(),
  distFromOriginKm: doublePrecision("dist_from_origin_km"),
  fareFromOriginKobo: integer("fare_from_origin_kobo"),
  travelTimeMin: integer("travel_time_min"),
  notes: text("notes"),
}, (t) => [uniqueIndex("route_stop_seq").on(t.routeId, t.sequence), index("route_stops_route").on(t.routeId)]);

export const riskCorridors = pgTable("risk_corridors", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  severity: severityEnum("severity").notNull().default("medium"),
  polygon: jsonb("polygon").$type<[number, number][]>().notNull(),
  signalLossMin: integer("signal_loss_min").notNull().default(10),
  longStopMin: integer("long_stop_min").notNull().default(10),
  activeFromHour: integer("active_from_hour"),
  activeToHour: integer("active_to_hour"),
  notes: text("notes"),
  isDemo: boolean("is_demo").notNull().default(false),
  version: integer("version").notNull().default(1),
  active: boolean("active").notNull().default(true),
  updatedBy: uuid("updated_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** Set by a trigger when the risk zone is switched off; used by map replay. */
  endedAt: timestamp("ended_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const corridorVersions = pgTable("corridor_versions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  corridorId: uuid("corridor_id").notNull().references(() => riskCorridors.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  changedBy: uuid("changed_by").references(() => users.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
});

export const vehicles = pgTable("vehicles", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable key for rows created by the demo seed, so re-running it updates them in place (never set on real data). */
  seedKey: text("seed_key"),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  plate: text("plate").notNull(),
  kind: text("kind").notNull().default("bus"),
  model: text("model"),
  seats: integer("seats").notNull(),
  color: text("color"),
  year: integer("year"),
  chassis: text("chassis"),
  /** YYYY-MM-DD in Africa/Lagos. */
  insuranceExpires: text("insurance_expires"),
  roadworthinessExpires: text("roadworthiness_expires"),
  /** active | maintenance | decommissioned. Retired vehicles also have active=false. */
  fleetStatus: text("fleet_status").notNull().default("active"),
  active: boolean("active").notNull().default(true),
  /** Private travellers' own cars: HMAC of the owner's phone (the vehicle sits in the "Private travellers" organisation). */
  ownerPhoneHash: text("owner_phone_hash"),
}, (t) => [uniqueIndex("vehicle_plate").on(t.tenantId, t.plate)]);

export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  identifier: text("identifier").notNull().unique(),
  model: text("model"),
  protocol: text("protocol"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
});

export const drivers = pgTable("drivers", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  licenseNo: text("license_no"),
  licenseExpires: text("license_expires"),
  ninEnc: text("nin_enc"),
  ninHash: text("nin_hash"),
  ninVerified: boolean("nin_verified").notNull().default(false),
  bloodGroup: text("blood_group"),
  nokNameEnc: text("nok_name_enc"),
  nokPhoneEnc: text("nok_phone_enc"),
  duressPinHash: text("duress_pin_hash"),
  cancelPinHash: text("cancel_pin_hash"),
});

export const trips = pgTable("trips", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable key for rows created by the demo seed, so re-running it updates them in place (never set on real data). */
  seedKey: text("seed_key"),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id),
  driverUserId: uuid("driver_user_id").references(() => users.id),
  routeId: uuid("route_id").notNull().references(() => routes.id),
  parkId: uuid("park_id").references(() => parks.id),
  destParkId: uuid("dest_park_id").references(() => parks.id),
  /** Fare override in kobo; falls back to the route fare. */
  fareKobo: integer("fare_kobo"),
  code: text("code").notNull().unique(),
  status: tripStatus("status").notNull().default("scheduled"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
  departedAt: timestamp("departed_at", { withTimezone: true }),
  arrivedAt: timestamp("arrived_at", { withTimezone: true }),
  lastLat: doublePrecision("last_lat"),
  lastLon: doublePrecision("last_lon"),
  lastSpeedKph: doublePrecision("last_speed_kph"),
  lastHeading: doublePrecision("last_heading"),
  lastFixAt: timestamp("last_fix_at", { withTimezone: true }),
  stoppedSince: timestamp("stopped_since", { withTimezone: true }),
  offRouteM: integer("off_route_m"),
  progress: doublePrecision("progress"),
  /** Set when the trip was created from a recurring schedule; (scheduleId, serviceDate) is unique so generation is idempotent. */
  scheduleId: uuid("schedule_id").references((): AnyPgColumn => schedules.id, { onDelete: "set null" }),
  serviceDate: text("service_date"),
  /** Departures board: expected new departure time and a short public-safe reason. */
  delayedUntil: timestamp("delayed_until", { withTimezone: true }),
  delayReason: text("delay_reason"),
  cancelReason: text("cancel_reason"),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  /** Manifest close: set at departure. After this no passenger can be added or changed. */
  manifestClosedAt: timestamp("manifest_closed_at", { withTimezone: true }),
  manifestClosedBy: uuid("manifest_closed_by").references(() => users.id, { onDelete: "set null" }),
  /** PDF snapshot of the closed manifest and its SHA-256 (hex). The PDF is dropped by retention; the hash is kept. */
  manifestPdf: bytea("manifest_pdf"),
  manifestSha256: text("manifest_sha256"),
  arrivedBy: text("arrived_by"),
  /** staff (park release) | geofence (the vehicle left the origin park while boarding) | private | demo. */
  departedBy: text("departed_by"),
  missingCheckedAt: timestamp("missing_checked_at", { withTimezone: true }),
  /** operator (a park/operator departure) | private (a traveller's own car, tracked from the passenger app). */
  kind: text("kind").notNull().default("operator"),
  /** Government trips: the convoy this vehicle's trip belongs to (one trip per vehicle). */
  convoyId: uuid("convoy_id").references((): AnyPgColumn => convoys.id, { onDelete: "set null" }),
  /** Walk-on join: unguessable QR token (hashed) and a short-lived rotating driver PIN (hashed). */
  joinQrTokenHash: text("join_qr_token_hash"),
  joinQrTokenEnc: text("join_qr_token_enc"),
  joinPinHash: text("join_pin_hash"),
  joinPinEnc: text("join_pin_enc"),
  joinPinExpiresAt: timestamp("join_pin_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("trips_status").on(t.status), index("trips_scheduled_at").on(t.scheduledAt), uniqueIndex("trips_schedule_day").on(t.scheduleId, t.serviceDate), uniqueIndex("trips_join_qr").on(t.joinQrTokenHash).where(sql`${t.joinQrTokenHash} is not null`)]);

/** Recurring departures (e.g. Lagos → Abuja, 06:30, Mon–Sat). The worker turns them into trips for today and tomorrow. */
export const schedules = pgTable("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  routeId: uuid("route_id").notNull().references(() => routes.id),
  parkId: uuid("park_id").references(() => parks.id),
  destParkId: uuid("dest_park_id").references(() => parks.id),
  fareKobo: integer("fare_kobo"),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id),
  driverUserId: uuid("driver_user_id").references(() => users.id, { onDelete: "set null" }),
  /** Local (Africa/Lagos) departure time, HH:MM. */
  departTime: text("depart_time").notNull(),
  /** ISO weekdays it runs on, 1 = Monday … 7 = Sunday, e.g. "123456". */
  days: text("days").notNull().default("1234567"),
  validFrom: text("valid_from").notNull(),
  validTo: text("valid_to"),
  active: boolean("active").notNull().default(true),
  notes: text("notes"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("schedules_tenant").on(t.tenantId, t.active)]);

export const passengers = pgTable("passengers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  seatNo: integer("seat_no").notNull(),
  nameEnc: text("name_enc").notNull(),
  phoneEnc: text("phone_enc"),
  phoneHash: text("phone_hash"),
  nokNameEnc: text("nok_name_enc").notNull(),
  nokPhoneEnc: text("nok_phone_enc").notNull(),
  nokRelationship: text("nok_relationship"),
  verificationLevel: integer("verification_level").notNull().default(0),
  ninVerified: boolean("nin_verified").notNull().default(false),
  ageBand: text("age_band"),
  guardianSeat: integer("guardian_seat"),
  farePaidKobo: integer("fare_paid_kobo"),
  paymentMethod: text("payment_method"),
  paymentRef: text("payment_ref"),
  boardingStatus: text("boarding_status").notNull().default("booked"),
  source: text("source").notNull().default("staff"),
  consentAt: timestamp("consent_at", { withTimezone: true }).notNull().defaultNow(),
  /** Optional NIN: AES-GCM encrypted, plus an HMAC so staff can look a passenger up by NIN without decrypting every row. */
  ninEnc: text("nin_enc"),
  ninHash: text("nin_hash"),
  /** Which verification checks were done, e.g. { nokCall: {at,by}, phoneOtp: {at}, photoId: {type,at,by}, phonePresent: true, nin: {status} }. */
  checks: jsonb("checks").$type<PassengerChecks>().notNull().default({}),
  photoIdType: text("photo_id_type"),
  bookingId: uuid("booking_id"),
  boardedAt: timestamp("boarded_at", { withTimezone: true }),
  disembarkedAt: timestamp("disembarked_at", { withTimezone: true }),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("passenger_seat").on(t.tripId, t.seatNo), index("passengers_nin_hash").on(t.ninHash)]);

export type PassengerChecks = {
  nokCall?: { at: string; by?: string | null };
  phoneOtp?: { at: string };
  photoId?: { type: string; at: string; by?: string | null };
  phonePresent?: boolean;
  nin?: { status: "verified" | "mismatch" | "not_found" | "unavailable"; at: string; provider: string };
};

export const otpCodes = pgTable("otp_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  phoneHash: text("phone_hash").notNull(),
  purpose: text("purpose").notNull(),
  codeHash: text("code_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const positions = pgTable("positions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  speedKph: doublePrecision("speed_kph"),
  heading: doublePrecision("heading"),
  source: text("source").notNull(),
  late: boolean("late").notNull().default(false),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("positions_trip_at").on(t.tripId, t.at), index("positions_vehicle_at").on(t.vehicleId, t.at), index("positions_at").on(t.at)]);

export const incidents = pgTable("incidents", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
  /** FRSC critical corridor key (frsc-01…frsc-11) when the alarm is on one; routed to FRSC straight away. */
  frscCorridor: text("frsc_corridor"),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id),
  trigger: triggerEnum("trigger").notNull(),
  reportedBy: text("reported_by"),
  reporterPhoneEnc: text("reporter_phone_enc"),
  description: text("description"),
  severity: severityEnum("severity").notNull(),
  status: incidentStatus("status").notNull().default("open"),
  silent: boolean("silent").notNull().default(false),
  owningRoom: text("owning_room").notNull().default("operator"),
  assignedUserId: uuid("assigned_user_id").references(() => users.id),
  ackDeadline: timestamp("ack_deadline", { withTimezone: true }).notNull(),
  escalationLevel: integer("escalation_level").notNull().default(0),
  ackAt: timestamp("ack_at", { withTimezone: true }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  agencyTenantId: uuid("agency_tenant_id").references(() => tenants.id),
  outcome: text("outcome"),
  lat: doublePrecision("lat"),
  lon: doublePrecision("lon"),
  legalHold: boolean("legal_hold").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("incidents_status").on(t.status), index("incidents_created_at").on(t.createdAt)]);

export const incidentEvents = pgTable("incident_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  type: text("type").notNull(),
  note: text("note"),
  data: jsonb("data"),
  prevHash: text("prev_hash").notNull(),
  hash: text("hash").notNull(),
});

/** One Smart SOS session per incident (partner API). Live location, audio/video (LiveKit) and clips live on the Smart SOS side. */
export const smartSosSessions = pgTable("smart_sos_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  /** Session id returned by Smart SOS (POST /sessions). */
  sessionId: text("session_id").notNull(),
  externalRef: text("external_ref").notNull(),
  /** starting | active | ended | error */
  status: text("status").notNull().default("starting"),
  deviceId: text("device_id"),
  livekitRoom: text("livekit_room"),
  lat: doublePrecision("lat"),
  lon: doublePrecision("lon"),
  lastLocationAt: timestamp("last_location_at", { withTimezone: true }),
  lastError: text("last_error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  endedBy: text("ended_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("smart_sos_session_incident").on(t.incidentId), index("smart_sos_session_status").on(t.status)]);

export const outbox = pgTable("outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  channel: text("channel").notNull(),
  toEnc: text("to_enc").notNull(),
  body: text("body").notNull(),
  purpose: text("purpose").notNull(),
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
  status: text("status").notNull().default("pending"),
  provider: text("provider"),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  action: text("action").notNull(),
  entity: text("entity").notNull(),
  entityId: text("entity_id"),
  reason: text("reason"),
  ip: text("ip"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const agencyGrants = pgTable("agency_grants", {
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  agencyTenantId: uuid("agency_tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  grantedBy: uuid("granted_by").references(() => users.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** manual (handoff) or auto (agency alert feed). */
  source: text("source").notNull().default("manual"),
  ackAt: timestamp("ack_at", { withTimezone: true }),
  ackBy: uuid("ack_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.incidentId, t.agencyTenantId] })]);

/** External agency platforms (for example the NPF ERP) that receive incidents shared with an agency. One agency can have several targets (one per command scope). */
export const agencyIntegrations = pgTable("agency_integrations", {
  id: uuid("id").primaryKey().defaultRandom(),
  agencyTenantId: uuid("agency_tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** Label shown to admins, e.g. "NPF ERP — national command". */
  name: text("name").notNull(),
  /** npf = Nigeria Police partner intake API (POST /integrations/v1/incidents); webhook = another agency platform with the same JSON. */
  provider: text("provider").notNull().default("npf"),
  /** NPF: API origin (the intake path is added). Webhook: the full HTTPS endpoint. */
  baseUrl: text("base_url").notNull(),
  /** Bearer token, AES-GCM encrypted. Never shown again after saving. */
  tokenEnc: text("token_enc").notNull(),
  /** States this target covers (empty = national). For npf, FCT also means national (NPF command scope). */
  coverageStates: jsonb("coverage_states").$type<string[]>().notNull().default([]),
  active: boolean("active").notNull().default(true),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("agency_integrations_agency").on(t.agencyTenantId, t.active)]);

/** One outbound post of an incident to an agency's external platform. Unique per incident and target so retries stay idempotent. */
export const agencyDeliveries = pgTable("agency_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  integrationId: uuid("integration_id").notNull().references(() => agencyIntegrations.id, { onDelete: "cascade" }),
  agencyTenantId: uuid("agency_tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** Stable ID sent as externalIncidentId ("sc-" + incident id). Never changes, so a retry is safe. */
  externalId: text("external_id").notNull(),
  /** Exact JSON body sent; reused on every retry so the remote platform sees an identical payload. */
  requestBody: jsonb("request_body").notNull(),
  /** pending | sending | sent | failed */
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  httpStatus: integer("http_status"),
  /** Remote platform's incident id and reference (NPF: incidentId, reference). */
  remoteId: text("remote_id"),
  remoteRef: text("remote_ref"),
  response: jsonb("response"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (t) => [uniqueIndex("agency_deliveries_incident_target").on(t.incidentId, t.integrationId), index("agency_deliveries_due").on(t.status, t.nextAttemptAt)]);

/** Platform-wide settings edited by the super admin. Env vars are the defaults; a row here overrides them. */
export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Live road advisories drawn on the map (roadblock, flood, closure, construction, security). Staff see the shapes; the public sees a coarse point. */
export const advisories = pgTable("advisories", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(), // roadblock | flood | closure | construction | security | other
  title: text("title").notNull(),
  details: text("details"),
  severity: severityEnum("severity").notNull().default("medium"),
  /** GeoJSON FeatureCollection drawn with the map toolkit (lines, polygons, markers, labels). */
  shapes: jsonb("shapes").$type<{ type: "FeatureCollection"; features: unknown[] }>().notNull(),
  centerLon: doublePrecision("center_lon").notNull(),
  centerLat: doublePrecision("center_lat").notNull(),
  area: text("area"),
  isPublic: boolean("is_public").notNull().default(true),
  active: boolean("active").notNull().default(true),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  /** Set by a trigger when the advisory is switched off (cleared when switched back on); used by map replay. */
  endedAt: timestamp("ended_at", { withTimezone: true }),
  isDemo: boolean("is_demo").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("advisories_active").on(t.active, t.expiresAt), index("advisories_window").on(t.startsAt, t.endedAt)]);

/** Landmarks for incidents: police, hospitals, FRSC, fuel. Entered by admins or imported from a cited dataset. */
export const landmarks = pgTable("landmarks", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(), // police | hospital | frsc | fuel | other
  name: text("name").notNull(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  state: text("state"),
  phone: text("phone"),
  notes: text("notes"),
  source: text("source").notNull().default("manual"),
  verified: boolean("verified").notNull().default(false),
  active: boolean("active").notNull().default(true),
  isDemo: boolean("is_demo").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** approved (shown on alerts when active) | pending (imported, waiting in the review queue) | rejected (kept so re-imports skip it). */
  reviewStatus: text("review_status").notNull().default("approved"),
  /** OpenStreetMap element, e.g. "node/123456" (imports are idempotent on it). */
  osmId: text("osm_id"),
  /** Other registries, e.g. "nhfr:24/01/1/1/1/0001" from a Nigeria Health Facility Registry CSV. */
  externalId: text("external_id"),
  /** Hospitals: general | teaching | fmc | private | phc | clinic | unknown. */
  level: text("level"),
  lga: text("lga"),
  /** Name exactly as the source had it (the shown name may be a cleaned suggestion). */
  originalName: text("original_name"),
  tags: jsonb("tags").$type<Record<string, string>>(),
  /** Clean-up suggestion (AI or rules): { by, name, level, phones, duplicateOf, notes }. Suggest-only; the admin decides. */
  suggestion: jsonb("suggestion").$type<FacilitySuggestion>(),
  highwayDistanceM: integer("highway_distance_m"),
  highwayName: text("highway_name"),
  duplicateOf: uuid("duplicate_of"),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  rejectReason: text("reject_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("landmarks_kind").on(t.kind, t.active), uniqueIndex("landmarks_osm_id").on(t.osmId), uniqueIndex("landmarks_external_id").on(t.externalId), index("landmarks_review").on(t.reviewStatus, t.kind)]);
export type FacilitySuggestion = { by: "ai" | "rules"; model?: string | null; name: string; level: string; phones: string[]; duplicateOf?: string | null; notes?: string | null };


/** Control-room messages to drivers, and their replies. One row per recipient so each has its own read receipt. */
export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  threadId: uuid("thread_id").notNull(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
  fromUserId: uuid("from_user_id").references(() => users.id, { onDelete: "set null" }),
  toUserId: uuid("to_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  scope: text("scope").notNull(), // driver | route | operator
  routeId: uuid("route_id").references(() => routes.id, { onDelete: "set null" }),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp("read_at", { withTimezone: true }),
  smsAt: timestamp("sms_at", { withTimezone: true }),
  /** Alerts (proximity) stay as a banner on the driver app until the driver taps Acknowledge. */
  ackRequired: boolean("ack_required").notNull().default(false),
  ackedAt: timestamp("acked_at", { withTimezone: true }),
  /** Attachment metadata ({ id, name, mime, size, kind }); the bytes live encrypted in message_attachments. */
  attachments: jsonb("attachments").$type<MessageAttachmentMeta[]>().notNull().default([]),
}, (t) => [index("messages_to").on(t.toUserId, t.createdAt), index("messages_thread").on(t.threadId), index("messages_tenant").on(t.tenantId, t.createdAt)]);

/** Self-reported travels from a passenger account, for parks that do not register a manifest with us. */
export const travelReports = pgTable("travel_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  phoneHash: text("phone_hash").notNull(),
  nameEnc: text("name_enc").notNull(),
  phoneEnc: text("phone_enc").notNull(),
  ninEnc: text("nin_enc"),
  ninHash: text("nin_hash"),
  nokNameEnc: text("nok_name_enc"),
  nokPhoneEnc: text("nok_phone_enc"),
  parkId: uuid("park_id").references(() => parks.id, { onDelete: "set null" }),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  plate: text("plate"),
  travelDate: text("travel_date").notNull(),
  seat: text("seat"),
  notes: text("notes"),
  /** self_reported | confirmed | rejected */
  status: text("status").notNull().default("self_reported"),
  passengerId: uuid("passenger_id").references(() => passengers.id, { onDelete: "set null" }),
  confirmedBy: uuid("confirmed_by").references(() => users.id, { onDelete: "set null" }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  rejectReason: text("reject_reason"),
  /** Trip the AI ticket snap matched (a suggestion; staff still confirm the report). */
  tripId: uuid("trip_id").references((): AnyPgColumn => trips.id, { onDelete: "set null" }),
  /** The passenger used the AI ticket snap to fill the form (they confirmed every field before saving). */
  aiAssisted: boolean("ai_assisted").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("travel_reports_phone").on(t.phoneHash, t.createdAt), index("travel_reports_status").on(t.status, t.travelDate)]);

/** Phone-OTP sessions for the passenger self-service pages. */
export const passengerSessions = pgTable("passenger_sessions", {
  id: text("id").primaryKey(),
  phoneHash: text("phone_hash").notNull(),
  phoneEnc: text("phone_enc").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [index("pax_sessions_phone").on(t.phoneHash)]);

/** Other active trips warned about a major incident near them or ahead on their corridor. One row per incident and trip (deduplicated). */
export const proximityAlerts = pgTable("proximity_alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id, { onDelete: "cascade" }),
  driverUserId: uuid("driver_user_id").references(() => users.id, { onDelete: "set null" }),
  /** radius | ahead */
  reason: text("reason").notNull(),
  distanceM: integer("distance_m").notNull(),
  messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
  /** suppressed when the driver's per-10-minute alert limit was reached (still listed for the control room). */
  status: text("status").notNull().default("sent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("proximity_incident_trip").on(t.incidentId, t.tripId), index("proximity_incident").on(t.incidentId)]);

/** Agency units dispatched to an incident. */
export const dispatches = pgTable("dispatches", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  agencyTenantId: uuid("agency_tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  unit: text("unit").notNull(),
  /** Agencies: dispatched | on_scene | cleared. Ambulances: requested | accepted | declined | en_route | on_scene | transporting | done | cancelled. */
  status: text("status").notNull().default("dispatched"),
  etaMin: integer("eta_min"),
  notes: text("notes"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** agency | ambulance */
  kind: text("kind").notNull().default("agency"),
  providerId: uuid("provider_id").references((): AnyPgColumn => ambulanceProviders.id, { onDelete: "set null" }),
  responderUserId: uuid("responder_user_id").references(() => users.id, { onDelete: "set null" }),
  hospitalLandmarkId: uuid("hospital_landmark_id").references(() => landmarks.id, { onDelete: "set null" }),
  hospitalName: text("hospital_name"),
  distanceM: integer("distance_m"),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  declinedAt: timestamp("declined_at", { withTimezone: true }),
  declineReason: text("decline_reason"),
  lastLat: doublePrecision("last_lat"),
  lastLon: doublePrecision("last_lon"),
  lastFixAt: timestamp("last_fix_at", { withTimezone: true }),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, (t) => [index("dispatches_incident").on(t.incidentId), index("dispatches_provider").on(t.providerId, t.status)]);

/** Online seat bookings. A held seat blocks the seat until hold_expires_at; payment confirms it and adds the passenger to the manifest. */
export const bookings = pgTable("bookings", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  seatNo: integer("seat_no").notNull(),
  reference: text("reference").notNull().unique(),
  nameEnc: text("name_enc").notNull(),
  phoneEnc: text("phone_enc").notNull(),
  phoneHash: text("phone_hash").notNull(),
  ninEnc: text("nin_enc"),
  ninHash: text("nin_hash"),
  nokNameEnc: text("nok_name_enc").notNull(),
  nokPhoneEnc: text("nok_phone_enc").notNull(),
  nokRelationship: text("nok_relationship"),
  amountKobo: integer("amount_kobo").notNull(),
  /** held | paid | expired | cancelled */
  status: text("status").notNull().default("held"),
  holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }).notNull(),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  passengerId: uuid("passenger_id"),
  channel: text("channel").notNull().default("web"),
  /** When set, the online payment is a deposit; the rest is due at the park. */
  depositKobo: integer("deposit_kobo"),
  balanceDueKobo: integer("balance_due_kobo"),
  balancePaidAt: timestamp("balance_paid_at", { withTimezone: true }),
  balanceMethod: text("balance_method"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("bookings_trip").on(t.tripId, t.status), index("bookings_phone").on(t.phoneHash)]);

/** Payment gateway events (Paystack-shaped). Idempotent on reference + event. */
export const payments = pgTable("payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  reference: text("reference").notNull(),
  provider: text("provider").notNull(),
  event: text("event").notNull(),
  amountKobo: integer("amount_kobo").notNull(),
  status: text("status").notNull(),
  raw: jsonb("raw"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("payments_ref_event").on(t.reference, t.event)]);

/** Revenue share per paid fare, written at manifest close. Fee basis points are captured per row. */
export const revenueShares = pgTable("revenue_shares", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  passengerId: uuid("passenger_id"),
  serviceDate: text("service_date").notNull(),
  /** online (platform holds the money) | cash (operator holds it) */
  channel: text("channel").notNull(),
  grossKobo: integer("gross_kobo").notNull(),
  feeBps: integer("fee_bps").notNull(),
  feeKobo: integer("fee_kobo").notNull(),
  operatorKobo: integer("operator_kobo").notNull(),
  /** pending | settled */
  status: text("status").notNull().default("pending"),
  settlementId: uuid("settlement_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("revenue_share_passenger").on(t.passengerId), index("revenue_shares_tenant_day").on(t.tenantId, t.serviceDate)]);

/** Daily settlement statement per operator (mock payout). */
export const settlements = pgTable("settlements", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  serviceDate: text("service_date").notNull(),
  fares: integer("fares").notNull(),
  // Money in kobo uses bigint: a busy day can pass the 32-bit integer limit (about ₦21.4M in kobo).
  onlineGrossKobo: bigint("online_gross_kobo", { mode: "number" }).notNull(),
  cashGrossKobo: bigint("cash_gross_kobo", { mode: "number" }).notNull(),
  feeKobo: bigint("fee_kobo", { mode: "number" }).notNull(),
  /** online gross − all fees. Negative means the operator owes the platform (cash fees exceed online takings). */
  netPayoutKobo: bigint("net_payout_kobo", { mode: "number" }).notNull(),
  /** pending | paid | carried */
  status: text("status").notNull().default("pending"),
  payoutRef: text("payout_ref"),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("settlement_tenant_day").on(t.tenantId, t.serviceDate)]);

/** Bearer device tokens for the mobile app are ordinary sessions; this records which device asked for one. */
export const deviceTokens = pgTable("device_tokens", {
  sessionId: text("session_id").primaryKey().references(() => sessions.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceName: text("device_name"),
  app: text("app"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* ---------------- AI (migration 0008). Suggestions and metadata only: nothing here changes a manifest or an incident by itself. ---------------- */

/** One row per AI call: feature, model, latency and cost estimate. Never the input or output text, never images. */
export const aiCalls = pgTable("ai_calls", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  feature: text("feature").notNull(),
  provider: text("provider").notNull(),
  model: text("model"),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  /** staff | passenger | system */
  actorKind: text("actor_kind").notNull().default("staff"),
  ok: boolean("ok").notNull(),
  latencyMs: integer("latency_ms"),
  costUsd: doublePrecision("cost_usd"),
  inputChars: integer("input_chars"),
  outputChars: integer("output_chars"),
  /** Short error code (off, disabled, rate_limited, timeout, http_4xx, invalid_output…); never provider text that could echo input. */
  error: text("error"),
}, (t) => [index("ai_calls_at").on(t.at), index("ai_calls_feature").on(t.feature, t.at)]);

/** Text embeddings for parks, operators, vehicles and routes (real[]; an extra pgvector column "emb" exists when the extension is installed). */
export const aiEmbeddings = pgTable("ai_embeddings", {
  entity: text("entity").notNull(),
  entityId: uuid("entity_id").notNull(),
  tenantId: uuid("tenant_id"),
  model: text("model").notNull(),
  dim: integer("dim").notNull(),
  textHash: text("text_hash").notNull(),
  vec: doublePrecision("vec").array().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ name: "ai_embeddings_pk", columns: [t.entity, t.entityId] }), index("ai_embeddings_model").on(t.entity, t.model)]);

/** Problem reports from the driver app, the passenger app (assistant) and clerks, with the AI triage as a suggestion. Staff decide. */
export const fieldReports = pgTable("field_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** driver | passenger | clerk */
  source: text("source").notNull(),
  /** text | voice | assistant */
  via: text("via").notNull().default("text"),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
  reporterUserId: uuid("reporter_user_id").references(() => users.id, { onDelete: "set null" }),
  reporterPhoneHash: text("reporter_phone_hash"),
  /** The report as written or transcribed, AES-GCM encrypted (it may name people). */
  textEnc: text("text_enc").notNull(),
  lang: text("lang"),
  aiTrigger: text("ai_trigger"),
  aiSeverity: text("ai_severity"),
  aiSummary: text("ai_summary"),
  aiConfidence: doublePrecision("ai_confidence"),
  aiModel: text("ai_model"),
  /** new | logged | dismissed */
  status: text("status").notNull().default("new"),
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("field_reports_status").on(t.status, t.createdAt)]);

/** Agency handoff brief: an AI draft that staff edit and publish into the incident timeline. */
export const aiBriefs = pgTable("ai_briefs", {
  incidentId: uuid("incident_id").primaryKey().references(() => incidents.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  /** draft | published */
  status: text("status").notNull().default("draft"),
  model: text("model"),
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
  generatedBy: uuid("generated_by").references(() => users.id, { onDelete: "set null" }),
  editedBy: uuid("edited_by").references(() => users.id, { onDelete: "set null" }),
  editedAt: timestamp("edited_at", { withTimezone: true }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  publishedAt: timestamp("published_at", { withTimezone: true }),
});

export type RouteBin = { n: number; medianKph: number; madKph: number; stopShare: number };
/** Learned normal movement per route (20 progress bins) and past journey durations in minutes. Statistical, no LLM. */
export const routeProfiles = pgTable("route_profiles", {
  routeId: uuid("route_id").primaryKey().references(() => routes.id, { onDelete: "cascade" }),
  trips: integer("trips").notNull(),
  samples: integer("samples").notNull(),
  profile: jsonb("profile").$type<RouteBin[]>().notNull(),
  durations: jsonb("durations").$type<number[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Soft "unusual movement" advisories for the control room. Never an incident by themselves. */
export const movementAdvisories = pgTable("movement_advisories", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  /** stop | slow | fast */
  kind: text("kind").notNull(),
  score: doublePrecision("score").notNull(),
  explanation: text("explanation").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  clearedAt: timestamp("cleared_at", { withTimezone: true }),
  ackBy: uuid("ack_by").references(() => users.id, { onDelete: "set null" }),
  ackAt: timestamp("ack_at", { withTimezone: true }),
});

/** Suggested risk corridors from clustered past incidents. An admin approves (creates a corridor) or dismisses. */
export const hotspotSuggestions = pgTable("hotspot_suggestions", {
  id: uuid("id").primaryKey().defaultRandom(),
  signature: text("signature").notNull().unique(),
  name: text("name").notNull(),
  polygon: jsonb("polygon").$type<[number, number][]>().notNull(),
  center: jsonb("center").$type<[number, number]>().notNull(),
  incidentCount: integer("incident_count").notNull(),
  nightShare: doublePrecision("night_share").notNull(),
  activeFromHour: integer("active_from_hour"),
  activeToHour: integer("active_to_hour"),
  severity: severityEnum("severity").notNull().default("medium"),
  triggers: jsonb("triggers").$type<Record<string, number>>().notNull().default({}),
  explanation: text("explanation").notNull(),
  /** suggested | approved | dismissed */
  status: text("status").notNull().default("suggested"),
  corridorId: uuid("corridor_id").references(() => riskCorridors.id, { onDelete: "set null" }),
  decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Staff decisions on suggested duplicates (merged, same person, not a duplicate). Audited as well. */
export const duplicateDecisions = pgTable("duplicate_decisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  entity: text("entity").notNull(),
  aId: uuid("a_id").notNull(),
  bId: uuid("b_id").notNull(),
  decision: text("decision").notNull(),
  note: text("note"),
  decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("duplicate_pair").on(t.entity, t.aId, t.bId)]);

/** ID photos kept only when the super admin switches "keep ID images" on (default off). Encrypted; deleted by retention. */
export type MessageAttachmentMeta = { id: string; name: string; mime: string; size: number; kind: "image" | "audio" | "pdf" | "file" };

/** Files attached to messages, AES-GCM encrypted at rest. Downloaded only through /api/messages/attachments/[id] (access checked). */
export const messageAttachments = pgTable("message_attachments", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
  threadId: uuid("thread_id"),
  uploaderUserId: uuid("uploader_user_id").references(() => users.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull(),
  kind: text("kind").notNull().default("file"),
  dataEnc: bytea("data_enc").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("message_attachments_thread").on(t.threadId), index("message_attachments_uploader").on(t.uploaderUserId, t.createdAt)]);

/** Staff AI assistant chats, one row per session (messages are PII-masked before they are stored). */
export const aiChatSessions = pgTable("ai_chat_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull().default("New chat"),
  messages: jsonb("messages").$type<CopilotMessage[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ai_chat_sessions_user").on(t.userId, t.updatedAt)]);
export type CopilotLink = { href: string; label: string };
export type CopilotResult = { tool: string; title: string; summary: string; total: number; columns: string[]; rows: (string | number)[][]; rowLinks?: (string | null)[]; link?: CopilotLink | null; kind?: "metric" | "list" | "error"; partial?: boolean; spec?: unknown; bars?: number[] };
export type CopilotMessage = { role: "user" | "assistant"; text: string; at: string; links?: CopilotLink[]; ai?: boolean; result?: CopilotResult; more?: CopilotResult[]; steps?: string[]; refused?: boolean; area?: CopilotArea };
/** A map area attached to a chat (Query area → Ask AI / Open in AI chat). The summary holds counts only, no personal data. */
export type CopilotArea = { input: unknown; label: string; size: string; summary: string; /** Map replay moment the summary describes (ISO), when asked from replay. */ at?: string };

export const aiImages = pgTable("ai_images", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  dataEnc: text("data_enc").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* ---------------- Highway care (migration 0010): private trips, ambulance providers ---------------- */

/** A private traveller (signed in with a phone code). Keyed by the phone HMAC; every personal field is AES-GCM encrypted. */
export const privateTravellers = pgTable("private_travellers", {
  phoneHash: text("phone_hash").primaryKey(),
  nameEnc: text("name_enc").notNull(),
  phoneEnc: text("phone_enc").notNull(),
  ninEnc: text("nin_enc"),
  ninHash: text("nin_hash"),
  nokNameEnc: text("nok_name_enc"),
  nokPhoneEnc: text("nok_phone_enc"),
  nokRelationship: text("nok_relationship"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** People who usually travel with a private traveller. Copied into the trip's manifest (passengers) when a trip starts. */
export const privateCompanions = pgTable("private_companions", {
  id: uuid("id").primaryKey().defaultRandom(),
  phoneHash: text("phone_hash").notNull(),
  nameEnc: text("name_enc").notNull(),
  nokNameEnc: text("nok_name_enc"),
  nokPhoneEnc: text("nok_phone_enc"),
  relationship: text("relationship"),
  ageBand: text("age_band").notNull().default("adult"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("private_companions_owner").on(t.phoneHash)]);

/** Extra facts for a private trip (trips.kind = private): where to, when expected, check-ins and the next-of-kin share link. */
export const privateTrips = pgTable("private_trips", {
  tripId: uuid("trip_id").primaryKey().references(() => trips.id, { onDelete: "cascade" }),
  phoneHash: text("phone_hash").notNull(),
  originState: text("origin_state"),
  originLga: text("origin_lga"),
  originLabel: text("origin_label").notNull(),
  destState: text("dest_state"),
  destLga: text("dest_lga"),
  destLabel: text("dest_label").notNull(),
  destLat: doublePrecision("dest_lat").notNull(),
  destLon: doublePrecision("dest_lon").notNull(),
  expectedArrivalAt: timestamp("expected_arrival_at", { withTimezone: true }).notNull(),
  checkinEveryMin: integer("checkin_every_min").notNull().default(60),
  lastCheckinAt: timestamp("last_checkin_at", { withTimezone: true }),
  checkinPromptedAt: timestamp("checkin_prompted_at", { withTimezone: true }),
  shareTokenHash: text("share_token_hash"),
  shareExpiresAt: timestamp("share_expires_at", { withTimezone: true }),
  overdueRaisedAt: timestamp("overdue_raised_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("private_trips_owner").on(t.phoneHash, t.createdAt), uniqueIndex("private_trips_share").on(t.shareTokenHash)]);

export type AmbulanceChecks = Record<string, { at: string; by: string | null; note?: string | null }>;
/** Ambulance services that onboarded themselves at /ambulance/join. Verified ones get an "ambulance" organisation and role. */
export const ambulanceProviders = pgTable("ambulance_providers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  orgName: text("org_name").notNull(),
  /** government | private */
  providerType: text("provider_type").notNull(),
  contactName: text("contact_name").notNull(),
  contactEmail: text("contact_email").notNull(),
  phones: jsonb("phones").$type<string[]>().notNull().default([]),
  baseState: text("base_state").notNull(),
  baseLga: text("base_lga"),
  baseAddress: text("base_address"),
  baseLat: doublePrecision("base_lat").notNull(),
  baseLon: doublePrecision("base_lon").notNull(),
  routeIds: jsonb("route_ids").$type<string[]>().notNull().default([]),
  corridorIds: jsonb("corridor_ids").$type<string[]>().notNull().default([]),
  highways: text("highways"),
  coverageKm: integer("coverage_km").notNull().default(50),
  units: integer("units").notNull().default(1),
  is24h: boolean("is_24h").notNull().default(true),
  hours: text("hours"),
  licenceNo: text("licence_no"),
  /** pending | verified | rejected | suspended */
  status: text("status").notNull().default("pending"),
  checks: jsonb("checks").$type<AmbulanceChecks>().notNull().default({}),
  available: boolean("available").notNull().default(true),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  rejectReason: text("reject_reason"),
  isDemo: boolean("is_demo").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ambulance_providers_status").on(t.status, t.available), uniqueIndex("ambulance_providers_tenant").on(t.tenantId)]);

/** Licence and supporting documents uploaded with an ambulance application. AES-GCM encrypted; super admin download only. */
export const ambulanceDocuments = pgTable("ambulance_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  providerId: uuid("provider_id").notNull().references(() => ambulanceProviders.id, { onDelete: "cascade" }),
  label: text("label").notNull().default("licence"),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull(),
  dataEnc: bytea("data_enc").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ambulance_documents_provider").on(t.providerId)]);

/**
 * Custom geofence zones drawn by staff (polygon or circle) or picked from the bundled state / senatorial boundaries.
 * tenant_id null = platform-wide (central room / corridor admins); otherwise the operator's own zone.
 * kind: no_go | restricted | watch | custom. action: alarm (raise a "geofence" incident) | notify (control room only).
 * The outline is always stored as a ring (circles as a 64-point ring too) plus GeoJSON text for the optional PostGIS column.
 */
export const geofences = pgTable("geofences", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Stable key for sample zones, so re-seeding updates them in place (never set on real data). */
  seedKey: text("seed_key").unique(),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("watch"),
  action: text("action").notNull().default("notify"),
  /** polygon | circle | area (a state or senatorial district from the bundled boundaries). */
  shape: text("shape").notNull(),
  ring: jsonb("ring").$type<[number, number][]>().notNull(),
  centerLon: doublePrecision("center_lon").notNull(),
  centerLat: doublePrecision("center_lat").notNull(),
  radiusM: integer("radius_m"),
  areaRef: text("area_ref"),
  bbox: jsonb("bbox").$type<[number, number, number, number]>().notNull(),
  geojson: text("geojson").notNull(),
  alertEnter: boolean("alert_enter").notNull().default(true),
  alertExit: boolean("alert_exit").notNull().default(false),
  dwellMin: integer("dwell_min"),
  /** Active window in minutes after midnight, Africa/Lagos (e.g. 1320–300 = 22:00–05:00). Null = always. */
  activeFromMin: integer("active_from_min"),
  activeToMin: integer("active_to_min"),
  severity: severityEnum("severity").notNull().default("medium"),
  /** all | operator | route */
  appliesTo: text("applies_to").notNull().default("all"),
  appliesTenantId: uuid("applies_tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  appliesRouteId: uuid("applies_route_id").references(() => routes.id, { onDelete: "set null" }),
  notes: text("notes"),
  active: boolean("active").notNull().default(true),
  isDemo: boolean("is_demo").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("geofences_active").on(t.active, t.tenantId)]);

/**
 * Per vehicle and zone: inside or outside, since when, and a pending change that needs confirming fixes (debounce).
 * zone_key: "g:<geofence id>", "a:<advisory id>", "c:<risk corridor id>" or "p:<park id>" (origin park, auto-departure).
 */
export const zoneState = pgTable("zone_state", {
  zoneKey: text("zone_key").notNull(),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  inside: boolean("inside").notNull().default(false),
  enteredAt: timestamp("entered_at", { withTimezone: true }),
  pending: text("pending"),
  pendingCount: integer("pending_count").notNull().default(0),
  pendingSince: timestamp("pending_since", { withTimezone: true }),
  lastFixAt: timestamp("last_fix_at", { withTimezone: true }),
  dwellAlertedAt: timestamp("dwell_alerted_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ name: "zone_state_pk", columns: [t.zoneKey, t.vehicleId] })]);

/** Zone entry and exit history: geofences, advisory zones, risk corridors and the origin park (auto-departure). */
export const zoneEvents = pgTable("zone_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** geofence | advisory | corridor | park */
  zoneType: text("zone_type").notNull(),
  geofenceId: uuid("geofence_id").references(() => geofences.id, { onDelete: "cascade" }),
  zoneRef: uuid("zone_ref"),
  zoneName: text("zone_name").notNull(),
  zoneKind: text("zone_kind"),
  /** The vehicle's organisation (the trip's tenant): events are scoped like trips. */
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vehicleId: uuid("vehicle_id").notNull().references(() => vehicles.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  /** enter | exit | dwell | depart */
  event: text("event").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lat: doublePrecision("lat"),
  lon: doublePrecision("lon"),
  dwellMin: integer("dwell_min"),
  /** logged | alarm | notified | warned | suppressed | outside_hours | departed | not_released */
  outcome: text("outcome").notNull().default("logged"),
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
  messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("zone_events_geofence").on(t.geofenceId, t.at), index("zone_events_vehicle").on(t.vehicleId, t.at), index("zone_events_trip").on(t.tripId, t.at), index("zone_events_tenant").on(t.tenantId, t.at), index("zone_events_at").on(t.at)]);

/** Government trips: a convoy is several vehicles travelling together under one government group (each vehicle runs a trip). */
export const convoys = pgTable("convoys", {
  id: uuid("id").primaryKey().defaultRandom(),
  seedKey: text("seed_key").unique(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  routeId: uuid("route_id").references(() => routes.id, { onDelete: "set null" }),
  /** planned | moving | arrived | cancelled */
  status: text("status").notNull().default("planned"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
  departedAt: timestamp("departed_at", { withTimezone: true }),
  arrivedAt: timestamp("arrived_at", { withTimezone: true }),
  notes: text("notes"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("convoys_tenant").on(t.tenantId, t.scheduledAt)]);

/**
 * Private trips: zone warnings shown to the traveller in the passenger app (Acknowledge). The control room is only told
 * for a no-go zone, or when a warning is not acknowledged in time (escalatedAt / incidentId).
 */
export const travellerAlerts = pgTable("traveller_alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  zoneEventId: uuid("zone_event_id").references(() => zoneEvents.id, { onDelete: "set null" }),
  zoneKey: text("zone_key").notNull(),
  /** geofence | advisory | corridor */
  zoneType: text("zone_type").notNull(),
  zoneName: text("zone_name").notNull(),
  zoneKind: text("zone_kind"),
  severity: severityEnum("severity").notNull().default("medium"),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  ackAt: timestamp("ack_at", { withTimezone: true }),
  escalatedAt: timestamp("escalated_at", { withTimezone: true }),
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
}, (t) => [index("traveller_alerts_trip").on(t.tripId, t.createdAt)]);

export type Booking = typeof bookings.$inferSelect;
export type Tenant = typeof tenants.$inferSelect;
export type User = typeof users.$inferSelect;
export type Trip = typeof trips.$inferSelect;
export type Route = typeof routes.$inferSelect;
export type RiskCorridor = typeof riskCorridors.$inferSelect;
export type Incident = typeof incidents.$inferSelect;
export type Passenger = typeof passengers.$inferSelect;
export type Park = typeof parks.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type Advisory = typeof advisories.$inferSelect;
export type Landmark = typeof landmarks.$inferSelect;
export type RouteStop = typeof routeStops.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type TravelReport = typeof travelReports.$inferSelect;
export type FieldReport = typeof fieldReports.$inferSelect;
export type MovementAdvisory = typeof movementAdvisories.$inferSelect;
export type HotspotSuggestion = typeof hotspotSuggestions.$inferSelect;
export type AmbulanceProvider = typeof ambulanceProviders.$inferSelect;
export type PrivateTrip = typeof privateTrips.$inferSelect;
export type Dispatch = typeof dispatches.$inferSelect;
export type Geofence = typeof geofences.$inferSelect;
export type ZoneEvent = typeof zoneEvents.$inferSelect;

/** Trip status timeline for map replay. Written by a database trigger on trips.status (see migration 0013). */
export const tripEvents = pgTable("trip_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
}, (t) => [index("trip_events_at").on(t.at), index("trip_events_trip_at").on(t.tripId, t.at)]);

/**
 * Versioned geofence geometry and settings: one row per saved change, open-ended (valid_to null) for the current one.
 * Written by a database trigger on geofences; kept after a zone is deleted so replay can still draw it.
 */
export const geofenceRevisions = pgTable("geofence_revisions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  geofenceId: uuid("geofence_id").notNull(),
  tenantId: uuid("tenant_id"),
  rev: integer("rev").notNull(),
  validFrom: timestamp("valid_from", { withTimezone: true }).notNull().defaultNow(),
  validTo: timestamp("valid_to", { withTimezone: true }),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
}, (t) => [uniqueIndex("geofence_revisions_rev").on(t.geofenceId, t.rev), index("geofence_revisions_from").on(t.geofenceId, t.validFrom), index("geofence_revisions_window").on(t.validFrom, t.validTo)]);

/** Unguessable family / safety link for a trip (and optionally one passenger). Token stored as SHA-256. */
export const familyLinks = pgTable("family_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  passengerId: uuid("passenger_id").references(() => passengers.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  tokenEnc: text("token_enc"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("family_links_token").on(t.tokenHash), index("family_links_trip").on(t.tripId)]);

/** CisTech / non-FRSC agency requests to open a trip manifest. */
export const manifestRequests = pgTable("manifest_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  requesterUserId: uuid("requester_user_id").notNull().references(() => users.id),
  requesterTenantId: uuid("requester_tenant_id").references(() => tenants.id),
  reason: text("reason"),
  /** pending | approved | denied */
  status: text("status").notNull().default("pending"),
  decidedBy: uuid("decided_by").references(() => users.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("manifest_requests_trip").on(t.tripId, t.status)]);

/** Record that a sealed manifest was auto-sent to the driver, operator or FRSC at departure. */
export const manifestDispatches = pgTable("manifest_dispatches", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  audience: text("audience").notNull(),
  recipientUserId: uuid("recipient_user_id").references(() => users.id, { onDelete: "set null" }),
  recipientTenantId: uuid("recipient_tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("manifest_dispatches_trip").on(t.tripId)]);

export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  body: text("body").notNull(),
  href: text("href"),
  kind: text("kind").notNull().default("info"),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("notifications_user").on(t.userId, t.createdAt)]);

/** Trip update thread (notes, delays, checkpoints). No coordinates in the body. */
export const tripNotes = pgTable("trip_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
  authorLabel: text("author_label").notNull(),
  kind: text("kind").notNull().default("note"),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("trip_notes_trip").on(t.tripId, t.createdAt)]);

export const cashDeskCloses = pgTable("cash_desk_closes", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id),
  closedBy: uuid("closed_by").references(() => users.id),
  expectedCashKobo: integer("expected_cash_kobo").notNull(),
  countedKobo: integer("counted_kobo").notNull(),
  varianceKobo: integer("variance_kobo").notNull(),
  notes: text("notes"),
  closedAt: timestamp("closed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("cash_desk_trip").on(t.tripId)]);

/** Photo of a paper manifest; AI suggestion only until a clerk confirms the seats. */
export const manifestPhotos = pgTable("manifest_photos", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  uploadedBy: uuid("uploaded_by").references(() => users.id),
  suggestion: jsonb("suggestion"),
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("manifest_photos_trip").on(t.tripId)]);

/** A browser (or similar) holding up to 10 independent signed-in accounts. Token stored as SHA-256. */
export const deviceSessions = pgTable("device_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: text("token_hash").notNull(),
  activeUserId: uuid("active_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ipHash: text("ip_hash"),
  uaHash: text("ua_hash"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [uniqueIndex("device_sessions_token").on(t.tokenHash), index("device_sessions_active").on(t.activeUserId)]);

/** One account signed in on a device. Signing out one row must not touch the others. */
export const deviceAccounts = pgTable("device_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  deviceId: uuid("device_id").notNull().references(() => deviceSessions.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
  signedOutAt: timestamp("signed_out_at", { withTimezone: true }),
}, (t) => [index("device_accounts_device").on(t.deviceId), index("device_accounts_user").on(t.userId)]);

/* ---------------- Everyday movement (opt-in, NDPA consent) ---------------- */

/** One row per user: which signals they allow. Withdrawn = both off and withdrawnAt set. */
export const movementConsents = pgTable("movement_consents", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  location: boolean("location").notNull().default(false),
  motion: boolean("motion").notNull().default(false),
  /** Android app only: Wi-Fi scans (hashed BSSIDs) and nearby-phone Bluetooth IDs. Both need location. */
  wifi: boolean("wifi").notNull().default(false),
  nearby: boolean("nearby").notNull().default(false),
  version: text("version").notNull(),
  consentedAt: timestamp("consented_at", { withTimezone: true }),
  withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Append-only consent record (who, which signal, on/off, wording version, hashed IP). */
export const consentEvents = pgTable("consent_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  signal: text("signal").notNull(),
  granted: boolean("granted").notNull(),
  version: text("version").notNull(),
  ipHash: text("ip_hash"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("consent_events_user").on(t.userId, t.at)]);

/** Raw phone points, kept for movementRetentionDays (default 30). */
export const movementPoints = pgTable("movement_points", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  accuracyM: doublePrecision("accuracy_m"),
  speedKph: doublePrecision("speed_kph"),
  heading: doublePrecision("heading"),
  motion: doublePrecision("motion"),
  source: text("source").notNull().default("web"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("movement_points_user_at").on(t.userId, t.at), index("movement_points_at").on(t.at)]);

/** An auto-detected ride. The driver/vehicle match is a suggestion (matchStatus unconfirmed) until the rider confirms it. */
export const movementSegments = pgTable("movement_segments", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
  open: boolean("open").notNull().default(true),
  distanceM: integer("distance_m").notNull().default(0),
  avgKph: doublePrecision("avg_kph"),
  maxKph: doublePrecision("max_kph"),
  stops: integer("stops").notNull().default(0),
  startLat: doublePrecision("start_lat").notNull(),
  startLon: doublePrecision("start_lon").notNull(),
  endLat: doublePrecision("end_lat").notNull(),
  endLon: doublePrecision("end_lon").notNull(),
  startPlace: text("start_place"),
  endPlace: text("end_place"),
  path: jsonb("path").$type<[number, number][]>().notNull().default([]),
  /** ride | passenger | driving */
  mode: text("mode").notNull().default("ride"),
  /** auto | user */
  modeSource: text("mode_source").notNull().default("auto"),
  driverUserId: uuid("driver_user_id").references(() => users.id, { onDelete: "set null" }),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  /** null (no match) | unconfirmed | confirmed | dismissed */
  matchStatus: text("match_status"),
  matchM: integer("match_m"),
  matchEvidence: jsonb("match_evidence").$type<Record<string, unknown>>(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  hiddenAt: timestamp("hidden_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("movement_segments_user").on(t.userId, t.startedAt), index("movement_segments_driver").on(t.driverUserId, t.startedAt)]);

/** "I left something": a masked relay between the rider and the matched driver, open for 72 h after the ride. */
export const lostItemReports = pgTable("lost_item_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  segmentId: uuid("segment_id").references(() => movementSegments.id, { onDelete: "set null" }),
  reporterUserId: uuid("reporter_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  driverUserId: uuid("driver_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  rideAt: timestamp("ride_at", { withTimezone: true }).notNull(),
  item: text("item").notNull(),
  details: text("details"),
  photoId: uuid("photo_id").references(() => messageAttachments.id, { onDelete: "set null" }),
  /** open | replied | handover | returned | closed | reported */
  status: text("status").notNull().default("open"),
  phoneSharedAt: timestamp("phone_shared_at", { withTimezone: true }),
  abuseBy: uuid("abuse_by").references(() => users.id, { onDelete: "set null" }),
  abuseReason: text("abuse_reason"),
  abuseAt: timestamp("abuse_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("lost_item_reports_reporter").on(t.reporterUserId, t.createdAt), index("lost_item_reports_driver").on(t.driverUserId, t.createdAt), index("lost_item_reports_tenant").on(t.tenantId, t.createdAt)]);

/** Thread messages (body encrypted; kind text | phone | handover | status). */
export const lostItemMessages = pgTable("lost_item_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  reportId: uuid("report_id").notNull().references(() => lostItemReports.id, { onDelete: "cascade" }),
  fromUserId: uuid("from_user_id").references(() => users.id, { onDelete: "set null" }),
  kind: text("kind").notNull().default("text"),
  bodyEnc: text("body_enc").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("lost_item_messages_report").on(t.reportId, t.createdAt)]);

/* ---------------- Get a ride (cab) ---------------- */

/** A driver who can take ride requests: availability, last position while available, and rating. */
export const rideDrivers = pgTable("ride_drivers", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
  available: boolean("available").notNull().default(false),
  availableSince: timestamp("available_since", { withTimezone: true }),
  lastLat: doublePrecision("last_lat"),
  lastLon: doublePrecision("last_lon"),
  lastHeading: doublePrecision("last_heading"),
  lastAt: timestamp("last_at", { withTimezone: true }),
  ratingSum: integer("rating_sum").notNull().default(0),
  ratingCount: integer("rating_count").notNull().default(0),
  seedKey: text("seed_key"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ride_drivers_available").on(t.available, t.lastAt)]);

/** Operator fare for cab rides: base + per km (kobo), with an optional minimum. */
export const rideFares = pgTable("ride_fares", {
  tenantId: uuid("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  baseKobo: integer("base_kobo").notNull(),
  perKmKobo: integer("per_km_kobo").notNull(),
  minKobo: integer("min_kobo").notNull().default(0),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** searching | offered | accepted | arrived | in_progress | completed | cancelled | expired */
export const rideRequests = pgTable("ride_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  riderUserId: uuid("rider_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  pickupLat: doublePrecision("pickup_lat").notNull(),
  pickupLon: doublePrecision("pickup_lon").notNull(),
  pickupLabel: text("pickup_label").notNull(),
  dropLat: doublePrecision("drop_lat").notNull(),
  dropLon: doublePrecision("drop_lon").notNull(),
  dropLabel: text("drop_label").notNull(),
  distanceM: integer("distance_m").notNull(),
  fareKobo: integer("fare_kobo"),
  /** cash | transfer (Paystack later: payment_ref) */
  payment: text("payment").notNull().default("cash"),
  paymentRef: text("payment_ref"),
  status: text("status").notNull().default("searching"),
  offerDriverUserId: uuid("offer_driver_user_id").references(() => users.id, { onDelete: "set null" }),
  offerExpiresAt: timestamp("offer_expires_at", { withTimezone: true }),
  tried: jsonb("tried").$type<string[]>().notNull().default([]),
  driverUserId: uuid("driver_user_id").references(() => users.id, { onDelete: "set null" }),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  rating: integer("rating"),
  cancelReason: text("cancel_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  pickedUpAt: timestamp("picked_up_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ride_requests_rider").on(t.riderUserId, t.createdAt), index("ride_requests_offer").on(t.offerDriverUserId, t.status), index("ride_requests_driver").on(t.driverUserId, t.status), index("ride_requests_trip").on(t.tripId)]);

/** Browser push subscriptions (VAPID). Used to wake a driver's phone for a ride request or a left-item request. */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastOkAt: timestamp("last_ok_at", { withTimezone: true }),
}, (t) => [index("push_subscriptions_user").on(t.userId)]);

/** Phones running the Safe Corridor app (Android/iOS shell). */
export const nativeDevices = pgTable("native_devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  installId: text("install_id").notNull(),
  platform: text("platform").notNull(),
  appVersion: text("app_version"),
  model: text("model"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("native_devices_user_install").on(t.userId, t.installId)]);

/** Opt-in Wi-Fi scans: one row per access point seen. BSSID is a salted HMAC; the network name is never stored. */
export const wifiScans = pgTable("wifi_scans", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  scanId: uuid("scan_id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lat: doublePrecision("lat"),
  lon: doublePrecision("lon"),
  accuracyM: doublePrecision("accuracy_m"),
  bssidHash: text("bssid_hash").notNull(),
  rssi: integer("rssi"),
  freqMhz: integer("freq_mhz"),
}, (t) => [index("wifi_scans_user_at").on(t.userId, t.at), index("wifi_scans_bssid_at").on(t.bssidHash, t.at)]);

/** Rotating Bluetooth IDs the app advertises (15-minute windows); only the server can map one back to a user. */
export const bleTokens = pgTable("ble_tokens", {
  token: text("token").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
  validTo: timestamp("valid_to", { withTimezone: true }).notNull(),
}, (t) => [index("ble_tokens_user").on(t.userId, t.validTo)]);

/** Another Safe Corridor phone seen nearby over Bluetooth (co-presence evidence for ride matching). */
export const bleSightings = pgTable("ble_sightings", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  seenUserId: uuid("seen_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lat: doublePrecision("lat"),
  lon: doublePrecision("lon"),
  rssi: integer("rssi"),
}, (t) => [index("ble_sightings_user_at").on(t.userId, t.at), index("ble_sightings_seen_at").on(t.seenUserId, t.at)]);

/** Activity Recognition transitions from the phone (in_vehicle, walking, still, on_bicycle, running). */
export const activityEvents = pgTable("activity_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  at: timestamp("at", { withTimezone: true }).notNull(),
  activity: text("activity").notNull(),
  entering: boolean("entering").notNull().default(true),
}, (t) => [index("activity_events_user_at").on(t.userId, t.at)]);

/**
 * A passenger's own phone linked to a public or private trip. "pending" after a tap near the vehicle; "on_board" once the
 * phone has moved with the vehicle for about 2 km (or was auto-linked by co-movement, then unconfirmed); "expired" or "left"
 * otherwise. Pending links never show on maps, counts or alerts; the agent's check-in stays the boarded record.
 */
export const tripJoins = pgTable("trip_joins", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  passengerId: uuid("passenger_id").references(() => passengers.id, { onDelete: "set null" }),
  status: text("status").notNull().default("pending"),
  source: text("source").notNull().default("tap"),
  confirmed: boolean("confirmed").notNull().default(false),
  joinedLat: doublePrecision("joined_lat"),
  joinedLon: doublePrecision("joined_lon"),
  coMovedM: doublePrecision("co_moved_m").notNull().default(0),
  /** Recent phone positions sent while the join card is open (last 60), used only to check co-movement. */
  track: jsonb("track").$type<{ at: number; lat: number; lon: number }[]>().notNull().default([]),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  onBoardAt: timestamp("on_board_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  endReason: text("end_reason"),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("trip_joins_trip_user").on(t.tripId, t.userId), index("trip_joins_user").on(t.userId, t.status)]);
