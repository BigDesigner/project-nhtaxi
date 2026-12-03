import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import {
  BreadcrumbResponseSchema,
  CancelTripRequestSchema,
  CreateTripRequestSchema,
  ErrorResponseSchema,
  RecordBreadcrumbsRequestSchema,
  RecordBreadcrumbsResponseSchema,
  EstimateTripRequestSchema,
  EstimateTripResponseSchema,
  SubmitRatingRequestSchema,
  TripEventResponseSchema,
  TripPathVerificationResponseSchema,
  TripRatingResponseSchema,
  TripRatingStatusSchema,
  TripResponseSchema,
  UpdateTripStatusRequestSchema,
} from "@gnncab/contract";
import {
  createDb,
  customerProfilesTable,
  driverProfilesTable,
  driverTripCommissionsTable,
  paymentsTable,
  tripBreadcrumbsTable,
  tripEventsTable,
  tripRatingsTable,
  tripsTable,
  usersTable,
} from "@gnncab/db";
import type { AppBindings } from "../env";
import { AuditAction, logAudit } from "../lib/audit";
import { MAX_SEARCH_ROUNDS } from "../lib/dispatch";
import { getDriverUsageRates } from "../lib/driver-sessions";
import { estimateFare } from "../lib/fare";
import { RoutingUnavailableError, roadDistanceMiles } from "../lib/routing";
import { sendPushToDriver, sendPushToUser } from "../lib/fcm";
import { clientIp } from "../lib/request";
import { customerTripNotification, TRIP_CANCELLED_NOTIFICATION } from "../lib/trip-notifications";
import { sendTripCompletedEmails } from "../lib/trip-emails";
import { recordTripPathVerification } from "../lib/path-verification";
import { overallOf, recomputeDriverRatingStatement } from "../lib/ratings";
import { authenticate } from "../middlewares/auth";

const trips = new OpenAPIHono<AppBindings>();
trips.use("*", authenticate);

// Faz 3b: dispatch (find-nearest, 60s accept window, redispatch on
// reject/timeout, max 3 attempts) lives in DispatchCoordinator — one
// instance per trip, keyed by tripId via idFromName.
const VALID_TRANSITIONS: Record<string, string[]> = {
  REQUESTED: ["DRIVER_ASSIGNED", "TRIP_CANCELLED"],
  DRIVER_ASSIGNED: ["DRIVER_ACCEPTED", "DRIVER_REJECTED", "DRIVER_NO_RESPONSE"],
  DRIVER_ACCEPTED: ["DRIVER_EN_ROUTE", "TRIP_CANCELLED"],
  DRIVER_REJECTED: ["REQUESTED"],
  DRIVER_EN_ROUTE: ["DRIVER_ARRIVED", "TRIP_CANCELLED"],
  DRIVER_ARRIVED: ["TRIP_STARTED", "TRIP_CANCELLED"],
  TRIP_STARTED: ["TRIP_COMPLETED"],
  DRIVER_NO_RESPONSE: ["REQUESTED", "TIMEOUT"],
  TIMEOUT: [],
  TRIP_CANCELLED: [],
  TRIP_COMPLETED: [],
};
const DRIVER_ONLY_STATUSES = new Set([
  "DRIVER_ACCEPTED",
  "DRIVER_REJECTED",
  "DRIVER_EN_ROUTE",
  "DRIVER_ARRIVED",
  "TRIP_STARTED",
  "TRIP_COMPLETED",
]);
const ACTIVE_TRIP_STATUSES = [
  "REQUESTED",
  "DRIVER_ASSIGNED",
  "DRIVER_ACCEPTED",
  "DRIVER_EN_ROUTE",
  "DRIVER_ARRIVED",
  "TRIP_STARTED",
] as const;
// Cancelling is free right up to the moment a driver actually sets off:
// plans change, and a driver who has only accepted has spent nothing but a
// tap. Once they're EN_ROUTE they're burning fuel and turning down other
// work, so from there it's a phone call (the dispatch number is on screen)
// rather than a silent button — that keeps a real person in the loop instead
// of stranding the passenger behind a driver who never answers an in-app
// approval. Every cancellation is recorded either way, so patterns are
// visible to the admin via GET /api/admin/reports/trips?status=TRIP_CANCELLED.
// TIMEOUT is deliberately absent: a search that gave up is exactly the state
// a passenger most wants to close out (and re-open, see /retry).
const CUSTOMER_NON_CANCELLABLE = new Set([
  "DRIVER_EN_ROUTE",
  "DRIVER_ARRIVED",
  "TRIP_STARTED",
  "TRIP_COMPLETED",
  "TRIP_CANCELLED",
]);
// Genuinely finished — nothing left to cancel. TIMEOUT stays cancellable so
// the trip can be closed rather than lingering in the passenger's list.
const TERMINAL_STATUSES = new Set(["TRIP_COMPLETED", "TRIP_CANCELLED"]);

// Names are passed in rather than read off the trip row: the trip only stores
// ids, and joining users is done by the callers that actually show history
// (list + detail). Everywhere else leaves them null — a trip-create response
// has no need to name anyone.
function toTripResponse(
  t: typeof tripsTable.$inferSelect,
  names?: { driverName?: string | null; customerName?: string | null }
) {
  return {
    id: t.id,
    customerId: t.customerId,
    guestName: t.guestName,
    guestPhone: t.guestPhone,
    driverId: t.driverId,
    // Who drove, and who rode — so both sides can see the other in their
    // history instead of a bare "trip". customerName falls back to the
    // guest name for a phoned-in booking with no account.
    driverName: names?.driverName ?? null,
    customerName: names?.customerName ?? t.guestName ?? null,
    cityId: t.cityId,
    pickupLat: t.pickupLat,
    pickupLng: t.pickupLng,
    pickupAddress: t.pickupAddress,
    dropoffLat: t.dropoffLat,
    dropoffLng: t.dropoffLng,
    dropoffAddress: t.dropoffAddress,
    status: t.status,
    origin: t.origin,
    referralSource: t.referralSource,
    commissionPercent: t.commissionPercent,
    searchAttempts: t.searchAttempts,
    nextSearchAt: t.nextSearchAt?.toISOString() ?? null,
    maxSearchAttempts: MAX_SEARCH_ROUNDS,
    distanceMiles: t.distanceMiles,
    estimatedFare: t.estimatedFareCents != null ? t.estimatedFareCents / 100 : null,
    finalFare: t.finalFareCents != null ? t.finalFareCents / 100 : null,
    currency: t.currency,
    paymentMethod: t.paymentMethod,
    cancellationReason: t.cancellationReason,
    notes: t.notes,
    requestedAt: t.requestedAt.toISOString(),
    assignedAt: t.assignedAt?.toISOString() ?? null,
    startedAt: t.startedAt?.toISOString() ?? null,
    completedAt: t.completedAt?.toISOString() ?? null,
  };
}

// Two aliases of `users` so one query can join both the driver's user row and
// the customer's user row without them colliding.
const driverUser = alias(usersTable, "driver_user");
const customerUser = alias(usersTable, "customer_user");

// The four join columns → the trip, its driver's name, its rider's name. A
// history row on either side needs the *other* party's name; both come from
// one query rather than a lookup per row.
function tripWithNamesSelect() {
  return {
    trip: tripsTable,
    driverFirst: driverUser.firstName,
    driverLast: driverUser.lastName,
    customerFirst: customerUser.firstName,
    customerLast: customerUser.lastName,
  };
}

function namesFromJoin(r: {
  driverFirst: string | null;
  driverLast: string | null;
  customerFirst: string | null;
  customerLast: string | null;
}) {
  return {
    driverName: r.driverFirst ? `${r.driverFirst} ${r.driverLast}` : null,
    customerName: r.customerFirst ? `${r.customerFirst} ${r.customerLast}` : null,
  };
}

async function assertOwnsTrip(
  db: ReturnType<typeof createDb>,
  trip: typeof tripsTable.$inferSelect,
  authUser: { userId: string; role: string }
): Promise<boolean> {
  if (authUser.role === "admin") return true;
  if (authUser.role === "customer") return trip.customerId === authUser.userId;
  if (authUser.role === "driver") {
    if (!trip.driverId) return false;
    const [dp] = await db
      .select({ id: driverProfilesTable.id })
      .from(driverProfilesTable)
      .where(eq(driverProfilesTable.userId, authUser.userId))
      .limit(1);
    return dp?.id === trip.driverId;
  }
  return false;
}

// ─── POST / — request a trip (customer only) ───────────────────────────────
const createTripRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["trips"],
  summary: "Request a new trip",
  request: { body: { required: true, content: { "application/json": { schema: CreateTripRequestSchema } } } },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: TripResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    409: { description: "Already has an active trip", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(createTripRoute, async (c) => {
  const authUser = c.get("user")!;
  if (authUser.role !== "customer") {
    return c.json({ error: "Forbidden", message: "Only passengers can request a trip" }, 403);
  }
  const body = c.req.valid("json");
  const db = createDb(c.env.DB);

  const tripId = crypto.randomUUID();
  const otherActiveTrip = () => db
    .select({ id: tripsTable.id })
    .from(tripsTable)
    .where(and(eq(tripsTable.customerId, authUser.userId), ne(tripsTable.id, tripId),
      inArray(tripsTable.status, ACTIVE_TRIP_STATUSES)))
    .limit(1);
  if ((await otherActiveTrip()).length) {
    return c.json({ error: "Conflict", message: "You already have an active trip" }, 409);
  }

  const roadMiles = await roadDistanceMiles(c.env, 
    { lat: body.pickupLat, lng: body.pickupLng },
    { lat: body.dropoffLat, lng: body.dropoffLng }
  );
  const { distanceMiles, estimatedFareCents, currency } = await estimateFare(db, roadMiles);

  const result = await db.batch([
    db.insert(tripsTable).values({
      id: tripId,
      customerId: authUser.userId,
      pickupLat: body.pickupLat,
      pickupLng: body.pickupLng,
      pickupAddress: body.pickupAddress,
      dropoffLat: body.dropoffLat,
      dropoffLng: body.dropoffLng,
      dropoffAddress: body.dropoffAddress,
      paymentMethod: body.paymentMethod,
      notes: body.notes,
      distanceMiles,
      estimatedFareCents,
      currency,
      status: "REQUESTED",
    }).returning(),
    // The event requires a non-null trip ID. A concurrent booking rolls back
    // this entire batch instead of leaving a second trip or payment.
    db.insert(tripEventsTable).values({
      tripId: sql`(SELECT ${tripId} WHERE NOT EXISTS (${otherActiveTrip().getSQL()}))`,
      status: "REQUESTED",
      actorId: authUser.userId,
      actorRole: "customer",
    }),
    db.insert(paymentsTable).values({
      tripId, amountCents: estimatedFareCents, currency, method: body.paymentMethod, status: "PENDING",
    }),
  ]).catch(async (error: unknown) => {
    if ((await otherActiveTrip()).length) return null;
    throw error;
  });
  if (!result) return c.json({ error: "Conflict", message: "You already have an active trip" }, 409);
  const [trip] = result[0];
  if (!trip) throw new Error("Insert into trips returned no row");

  c.executionCtx.waitUntil(
    logAudit(db, {
      entity: "trip",
      entityId: trip.id,
      action: AuditAction.TRIP_REQUESTED,
      actorId: authUser.userId,
      actorRole: "customer",
      ipAddress: clientIp(c),
    })
  );

  const doId = c.env.DISPATCH_COORDINATOR.idFromName(trip.id);
  const coordinator = c.env.DISPATCH_COORDINATOR.get(doId);
  await coordinator.fetch("http://dispatch-coordinator/dispatch", {
    method: "POST",
    // The passenger's map pick, when they made one. Kept in the coordinator's
    // own state rather than a trips column: it only matters for the first
    // offer, and a retried search should start clean.
    body: JSON.stringify({ tripId: trip.id, preferredDriverId: body.preferredDriverId }),
  });

  const [finalTrip] = await db.select().from(tripsTable).where(eq(tripsTable.id, trip.id)).limit(1);
  c.executionCtx.waitUntil(
    logAudit(db, {
      entity: "trip",
      entityId: trip.id,
      action:
        finalTrip!.status === "DRIVER_ASSIGNED" ? AuditAction.TRIP_DRIVER_ASSIGNED : AuditAction.TRIP_NO_DRIVER_AVAILABLE,
      metadata: { driverId: finalTrip!.driverId },
    })
  );

  return c.json(toTripResponse(finalTrip!), 201);
});

// ─── POST /estimate — quote a fare before booking (Faz 7, plan §4.9) ──────
// Registered before the /{tripId} routes so the literal path always wins.
// Open to any authenticated role rather than customers only: it writes
// nothing and exposes nothing secret (the fare table is public pricing), and
// admins need the same quote when hand-assigning a trip.
const estimateTripRoute = createRoute({
  method: "post",
  path: "/estimate",
  tags: ["trips"],
  summary: "Estimate distance and fare for a pickup/dropoff pair, without creating a trip",
  request: { body: { required: true, content: { "application/json": { schema: EstimateTripRequestSchema } } } },
  responses: {
    200: { description: "Estimate", content: { "application/json": { schema: EstimateTripResponseSchema } } },
  },
});

trips.openapi(estimateTripRoute, async (c) => {
  const body = c.req.valid("json");
  const db = createDb(c.env.DB);

  const roadMiles = await roadDistanceMiles(c.env, 
    { lat: body.pickupLat, lng: body.pickupLng },
    { lat: body.dropoffLat, lng: body.dropoffLng }
  );
  const { distanceMiles, estimatedFareCents, currency } = await estimateFare(db, roadMiles);

  return c.json({ distanceMiles, estimatedFare: estimatedFareCents / 100, currency }, 200);
});

// ─── GET / — list, role-scoped ──────────────────────────────────────────────
const listTripsRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["trips"],
  summary: "List trips (own trips for passenger/driver, all for admin)",
  request: {
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).default(0),
    }),
  },
  responses: { 200: { description: "Trips", content: { "application/json": { schema: z.array(TripResponseSchema) } } } },
});

trips.openapi(listTripsRoute, async (c) => {
  const authUser = c.get("user")!;
  const { limit, offset } = c.req.valid("query");
  const db = createDb(c.env.DB);

  let where;
  if (authUser.role === "customer") {
    where = eq(tripsTable.customerId, authUser.userId);
  } else if (authUser.role === "driver") {
    const [dp] = await db
      .select({ id: driverProfilesTable.id })
      .from(driverProfilesTable)
      .where(eq(driverProfilesTable.userId, authUser.userId))
      .limit(1);
    if (!dp) return c.json([], 200);
    where = eq(tripsTable.driverId, dp.id);
  }

  const rows = await db
    .select(tripWithNamesSelect())
    .from(tripsTable)
    .leftJoin(driverProfilesTable, eq(driverProfilesTable.id, tripsTable.driverId))
    .leftJoin(driverUser, eq(driverUser.id, driverProfilesTable.userId))
    .leftJoin(customerUser, eq(customerUser.id, tripsTable.customerId))
    .where(where)
    .orderBy(desc(tripsTable.createdAt))
    .limit(limit)
    .offset(offset);
  return c.json(rows.map((r) => toTripResponse(r.trip, namesFromJoin(r))), 200);
});

// ─── GET /{tripId} ──────────────────────────────────────────────────────────
const getTripRoute = createRoute({
  method: "get",
  path: "/{tripId}",
  tags: ["trips"],
  summary: "Get a trip",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Trip", content: { "application/json": { schema: TripResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(getTripRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [row] = await db
    .select(tripWithNamesSelect())
    .from(tripsTable)
    .leftJoin(driverProfilesTable, eq(driverProfilesTable.id, tripsTable.driverId))
    .leftJoin(driverUser, eq(driverUser.id, driverProfilesTable.userId))
    .leftJoin(customerUser, eq(customerUser.id, tripsTable.customerId))
    .where(eq(tripsTable.id, tripId))
    .limit(1);
  if (!row) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, row.trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }
  return c.json(toTripResponse(row.trip, namesFromJoin(row)), 200);
});

// ─── GET /{tripId}/events ───────────────────────────────────────────────────
const listEventsRoute = createRoute({
  method: "get",
  path: "/{tripId}/events",
  tags: ["trips"],
  summary: "Get a trip's status history",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Events", content: { "application/json": { schema: z.array(TripEventResponseSchema) } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(listEventsRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }

  const events = await db.select().from(tripEventsTable).where(eq(tripEventsTable.tripId, tripId));
  return c.json(
    events.map((e) => ({
      id: e.id,
      tripId: e.tripId,
      status: e.status,
      actorId: e.actorId,
      actorRole: e.actorRole,
      createdAt: e.createdAt.toISOString(),
    })),
    200
  );
});

// ─── PUT /{tripId}/status ───────────────────────────────────────────────────
const updateStatusRoute = createRoute({
  method: "put",
  path: "/{tripId}/status",
  tags: ["trips"],
  summary: "Transition a trip's status",
  request: {
    params: z.object({ tripId: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: UpdateTripStatusRequestSchema } } },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: TripResponseSchema } } },
    400: { description: "Invalid transition", content: { "application/json": { schema: ErrorResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(updateStatusRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const { status, dropoffLat, dropoffLng, dropoffAddress, gnnReferred } = c.req.valid("json");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);

  if (DRIVER_ONLY_STATUSES.has(status)) {
    if (authUser.role === "customer") {
      return c.json({ error: "Forbidden", message: "Customers cannot perform driver actions" }, 403);
    }
    if (authUser.role === "driver" && !(await assertOwnsTrip(db, trip, authUser))) {
      return c.json({ error: "Forbidden", message: "You are not the assigned driver for this trip" }, 403);
    }
  }

  if (!VALID_TRANSITIONS[trip.status]?.includes(status)) {
    return c.json({ error: "InvalidTransition", message: `Cannot transition from ${trip.status} to ${status}` }, 400);
  }
  if (status === "TRIP_COMPLETED" && trip.origin === "DRIVER_REFERRAL") {
    return c.json({ error: "InvalidTransition", message: "Use referral completion to price and close this trip" }, 400);
  }

  const now = new Date();
  const updates: Partial<typeof tripsTable.$inferInsert> = { status: status as any, updatedAt: now };

  // The driver ticked "GNN LLC referred this job" on the accept screen.
  //
  // Deliberately one-way: it can only turn a referral on. A driver clearing
  // one the office already set would be opting themselves out of commission,
  // which is exactly what the office needs to be able to rely on. The rate is
  // snapshotted here so a later change to the global percentage cannot
  // retroactively alter what the driver was shown before they accepted.
  if (status === "DRIVER_ACCEPTED" && gnnReferred === true && trip.referralSource === "NONE") {
    const { commissionPercent } = await getDriverUsageRates(db);
    updates.referralSource = "DRIVER_DECLARED";
    updates.commissionPercent = commissionPercent;
  }

  // Every mutation this transition performs is collected here and executed
  // as ONE D1 batch (a single implicit transaction) at the end. Running them
  // as sequential awaits risked a partially-applied transition if the isolate
  // died mid-way — most damagingly, a commission row could be inserted while
  // the trip stayed TRIP_STARTED, letting a retry insert a *second* one and
  // double-charge the driver. D1 has no interactive transactions, so batch()
  // is the atomicity primitive here (drizzle's .transaction() emits
  // BEGIN/COMMIT as separate round trips, which D1 does not honour).
  const writes: BatchItem<"sqlite">[] = [
    // A stale transition selects no trip ID. The event's NOT NULL constraint
    // then aborts the batch before any driver, commission, or payment writes.
    db.insert(tripEventsTable).values({
      tripId: sql`(SELECT id FROM trips WHERE id = ${tripId} AND status = ${trip.status})`,
      status,
      actorId: authUser.userId,
      actorRole: authUser.role,
    }),
  ];

  if (status === "TRIP_STARTED") {
    updates.startedAt = now;

    // Faz 5c — an admin-assigned trip may not have a dropoff yet (the
    // passenger tells the driver in person); the driver supplies it here.
    if (trip.dropoffLat == null) {
      if (dropoffLat == null || dropoffLng == null || !dropoffAddress) {
        return c.json({ error: "ValidationError", message: "Dropoff location is required to start this trip" }, 400);
      }
      const roadMiles = await roadDistanceMiles(c.env,
        { lat: trip.pickupLat, lng: trip.pickupLng },
        { lat: dropoffLat, lng: dropoffLng }
      );
      const fare = await estimateFare(db, roadMiles);
      updates.dropoffLat = dropoffLat;
      updates.dropoffLng = dropoffLng;
      updates.dropoffAddress = dropoffAddress;
      updates.distanceMiles = fare.distanceMiles;
      updates.estimatedFareCents = fare.estimatedFareCents;
      updates.currency = fare.currency;

      // The fare (and so the payments record) couldn't be created at
      // admin-assignment time since the dropoff wasn't known yet.
      const [existingPayment] = await db
        .select({ id: paymentsTable.id })
        .from(paymentsTable)
        .where(eq(paymentsTable.tripId, trip.id))
        .limit(1);
      if (!existingPayment) {
        writes.push(
          db.insert(paymentsTable).values({
            tripId: trip.id,
            amountCents: fare.estimatedFareCents,
            currency: fare.currency,
            method: trip.paymentMethod,
            status: "PENDING",
          })
        );
      }
    }
  }

  // Recorded here, logged only after the batch actually commits.
  let chargedCommissionCents: number | null = null;

  if (status === "TRIP_COMPLETED") {
    updates.completedAt = now;
    updates.finalFareCents = updates.estimatedFareCents ?? trip.estimatedFareCents;
    if (trip.driverId) {
      writes.push(
        db
          .update(driverProfilesTable)
          .set({ status: "AVAILABLE", totalTrips: sql`total_trips + 1`, updatedAt: now })
          .where(eq(driverProfilesTable.id, trip.driverId))
      );
      if (trip.customerId) {
        writes.push(db.update(customerProfilesTable).set({ updatedAt: now }).where(eq(customerProfilesTable.userId, trip.customerId)));
      }
      // Commission follows referralSource, not origin. Drivers pay rent for
      // time on the app and ordinary dispatch work is what that rent buys —
      // only jobs GNN LLC actually referred owe a cut, and a referral can
      // reach a driver by several routes that all look like different origins.
      if (trip.referralSource !== "NONE" && trip.commissionPercent != null && updates.finalFareCents != null) {
        chargedCommissionCents = Math.round((updates.finalFareCents * trip.commissionPercent) / 100);
        writes.push(
          db.insert(driverTripCommissionsTable).values({
            driverId: trip.driverId,
            tripId: trip.id,
            fareCents: updates.finalFareCents,
            commissionPercent: trip.commissionPercent,
            commissionCents: chargedCommissionCents,
          })
        );
      }
    }
    writes.push(db.update(paymentsTable).set({ status: "COMPLETED", updatedAt: now }).where(eq(paymentsTable.tripId, trip.id)));
  }

  if (status === "DRIVER_REJECTED" && trip.driverId) {
    writes.push(db.update(driverProfilesTable).set({ status: "AVAILABLE", updatedAt: now }).where(eq(driverProfilesTable.id, trip.driverId)));
  }

  const tripUpdateIndex = writes.length;
  writes.push(db.update(tripsTable).set(updates).where(eq(tripsTable.id, tripId)).returning());

  const results = await db.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]).catch(async (error: unknown) => {
    const [current] = await db
      .select({ status: tripsTable.status })
      .from(tripsTable)
      .where(eq(tripsTable.id, tripId))
      .limit(1);
    if (!current || current.status !== trip.status) return null;
    throw error;
  });
  if (!results) {
    return c.json({ error: "InvalidTransition", message: "Trip status changed. Refresh the trip and try again." }, 400);
  }
  const [updated] = results[tripUpdateIndex] as (typeof tripsTable.$inferSelect)[];

  if (chargedCommissionCents != null && trip.driverId) {
    c.executionCtx.waitUntil(
      logAudit(db, {
        entity: "driver_trip_commission",
        entityId: trip.id,
        action: AuditAction.DRIVER_COMMISSION_CHARGED,
        metadata: { driverId: trip.driverId, fareCents: updates.finalFareCents, commissionCents: chargedCommissionCents },
      })
    );
  }

  c.executionCtx.waitUntil(
    logAudit(db, {
      entity: "trip",
      entityId: tripId,
      action: AuditAction.TRIP_STATUS_CHANGED,
      actorId: authUser.userId,
      actorRole: authUser.role,
      metadata: { from: trip.status, to: status },
      ipAddress: clientIp(c),
    })
  );

  // Tell the coordinator: accepted cancels its 60s Alarm; rejected makes it
  // immediately try the next nearest driver (see durable-objects/dispatch-coordinator.ts).
  if (status === "DRIVER_ACCEPTED" || status === "DRIVER_REJECTED") {
    const doId = c.env.DISPATCH_COORDINATOR.idFromName(tripId);
    const coordinator = c.env.DISPATCH_COORDINATOR.get(doId);
    const path = status === "DRIVER_ACCEPTED" ? "accepted" : "rejected";
    c.executionCtx.waitUntil(
      coordinator.fetch(`http://dispatch-coordinator/${path}`, { method: "POST", body: JSON.stringify({ tripId }) })
    );
  }

  // Faz 6 — DRIVER_ASSIGNED is sent from wherever it's actually set (dispatch
  // or admin.ts) since it's never a client-settable status here; this covers
  // the remaining customer-facing transitions (EN_ROUTE/ARRIVED/STARTED/
  // COMPLETED). ACCEPTED/REJECTED intentionally have no customer push.
  if (trip.customerId) {
    const notification = customerTripNotification(status);
    if (notification) c.executionCtx.waitUntil(sendPushToUser(db, c.env.FCM_SERVICE_ACCOUNT_KEY, trip.customerId, notification));
  }

  // Whether the car's own recorded path actually reached this trip's
  // pickup/dropoff — pure DB work, so awaited rather than backgrounded like
  // the network calls below, and driver/admin-only (see the schema comment).
  if (status === "TRIP_COMPLETED") {
    await recordTripPathVerification(db, tripId);
  }

  // Trip detail, by email, to whoever was in the car and to the office —
  // best-effort, same as the push above.
  if (status === "TRIP_COMPLETED") {
    c.executionCtx.waitUntil(
      sendTripCompletedEmails(db, c.env.BREVO_API_KEY, {
        id: updated!.id,
        pickupAddress: updated!.pickupAddress,
        dropoffAddress: updated!.dropoffAddress,
        distanceMiles: updated!.distanceMiles,
        finalFareCents: updated!.finalFareCents,
        currency: updated!.currency,
        driverId: updated!.driverId,
        customerId: updated!.customerId,
        guestName: updated!.guestName,
      })
    );
  }

  return c.json(toTripResponse(updated!), 200);
});

// ─── POST /{tripId}/cancel ───────────────────────────────────────────────────
const cancelTripRoute = createRoute({
  method: "post",
  path: "/{tripId}/cancel",
  tags: ["trips"],
  summary: "Cancel a trip",
  request: {
    params: z.object({ tripId: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: CancelTripRequestSchema } } },
  },
  responses: {
    200: { description: "Cancelled", content: { "application/json": { schema: TripResponseSchema } } },
    400: { description: "Cannot cancel", content: { "application/json": { schema: ErrorResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(cancelTripRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }
  if (authUser.role === "customer" && CUSTOMER_NON_CANCELLABLE.has(trip.status)) {
    return c.json(
      {
        error: "InvalidState",
        message: "Your driver is already on the way — please call dispatch to cancel.",
      },
      400
    );
  }
  if (TERMINAL_STATUSES.has(trip.status)) {
    return c.json({ error: "InvalidState", message: `Trip cannot be cancelled — current status is ${trip.status}` }, 400);
  }

  const now = new Date();
  const [updated] = await db
    .update(tripsTable)
    .set({ status: "TRIP_CANCELLED", cancellationReason: reason, updatedAt: now })
    .where(eq(tripsTable.id, tripId))
    .returning();

  if (trip.driverId) {
    await db.update(driverProfilesTable).set({ status: "AVAILABLE", updatedAt: now }).where(eq(driverProfilesTable.id, trip.driverId));
  }
  await db.insert(tripEventsTable).values({ tripId, status: "TRIP_CANCELLED", actorId: authUser.userId, actorRole: authUser.role, metadata: { reason } });
  await db.update(paymentsTable).set({ status: "FAILED", updatedAt: now }).where(eq(paymentsTable.tripId, tripId));

  // Stop the coordinator's search loop — otherwise its Alarm keeps sweeping
  // for a driver for a trip the passenger has already called off.
  const cancelDoId = c.env.DISPATCH_COORDINATOR.idFromName(tripId);
  c.executionCtx.waitUntil(
    c.env.DISPATCH_COORDINATOR.get(cancelDoId)
      .fetch("http://dispatch-coordinator/cancelled", { method: "POST", body: JSON.stringify({ tripId }) })
  );

  // A driver who was already assigned needs to know immediately — otherwise
  // they keep heading to a pickup that no longer exists.
  if (trip.driverId && authUser.role !== "driver") {
    c.executionCtx.waitUntil(
      sendPushToDriver(db, c.env.FCM_SERVICE_ACCOUNT_KEY, trip.driverId, TRIP_CANCELLED_NOTIFICATION)
    );
  }

  c.executionCtx.waitUntil(
    logAudit(db, {
      entity: "trip",
      entityId: tripId,
      action: AuditAction.TRIP_CANCELLED,
      actorId: authUser.userId,
      actorRole: authUser.role,
      metadata: { reason },
      ipAddress: clientIp(c),
    })
  );

  return c.json(toTripResponse(updated!), 200);
});

// ─── POST /{tripId}/retry — search again after the search gave up ─────────
// The coordinator stops after MAX_SEARCH_ROUNDS so a passenger who walked
// away isn't searched for forever. This is how they opt back in.
const retryTripRoute = createRoute({
  method: "post",
  path: "/{tripId}/retry",
  tags: ["trips"],
  summary: "Restart the driver search for a trip that timed out",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Searching again", content: { "application/json": { schema: TripResponseSchema } } },
    400: { description: "Not in a retryable state", content: { "application/json": { schema: ErrorResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(retryTripRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }
  if (trip.status !== "TIMEOUT") {
    return c.json({ error: "InvalidState", message: `Only a timed-out trip can be retried (this one is ${trip.status})` }, 400);
  }

  const now = new Date();
  await db
    .update(tripsTable)
    .set({ status: "REQUESTED", searchAttempts: 0, nextSearchAt: null, updatedAt: now })
    .where(eq(tripsTable.id, tripId));
  await db
    .insert(tripEventsTable)
    .values({ tripId, status: "REQUESTED", actorId: authUser.userId, actorRole: authUser.role, metadata: { retried: true } });

  const doId = c.env.DISPATCH_COORDINATOR.idFromName(tripId);
  await c.env.DISPATCH_COORDINATOR.get(doId)
    .fetch("http://dispatch-coordinator/restart", { method: "POST", body: JSON.stringify({ tripId }) });

  c.executionCtx.waitUntil(
    logAudit(db, {
      entity: "trip",
      entityId: tripId,
      action: AuditAction.TRIP_SEARCH_RESTARTED,
      actorId: authUser.userId,
      actorRole: authUser.role,
      ipAddress: clientIp(c),
    })
  );

  const [updated] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  return c.json(toTripResponse(updated!), 200);
});

// ─── POST /{tripId}/breadcrumbs — where the car actually went ─────────────
// Written by the driver's app every ~30s while a passenger is aboard.
//
// This is evidence, not billing. The fare is priced from a routing engine
// asked what the journey *should* cost, and that stays true no matter what
// arrives here: summing raw GPS would let jitter and a wandering route both
// inflate the charge, and would make the price depend on the quality of a
// phone's signal. What breadcrumbs answer is the question routing cannot —
// where was this car, and when — which is what matters when a passenger
// disputes a trip or the office needs to know why a job took an hour.
const recordBreadcrumbsRoute = createRoute({
  method: "post",
  path: "/{tripId}/breadcrumbs",
  tags: ["trips"],
  summary: "Record the driver's positions during a trip",
  request: {
    params: z.object({ tripId: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: RecordBreadcrumbsRequestSchema } } },
  },
  responses: {
    201: { description: "Recorded", content: { "application/json": { schema: RecordBreadcrumbsResponseSchema } } },
    400: { description: "Trip not in progress", content: { "application/json": { schema: ErrorResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(recordBreadcrumbsRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const { points } = c.req.valid("json");
  const db = createDb(c.env.DB);

  if (authUser.role !== "driver") {
    return c.json({ error: "Forbidden", message: "Only the assigned driver records a trip's path" }, 403);
  }

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You are not the assigned driver for this trip" }, 403);
  }
  // A finished trip's path is a record, so it stops accepting new points —
  // otherwise a phone uploading a stale backlog hours later could append to
  // the very trip the office is looking at to settle a dispute. TERMINAL is
  // the line rather than "not TRIP_STARTED": a backlog that arrives a few
  // seconds after a pickup still belongs to this trip.
  if (TERMINAL_STATUSES.has(trip.status)) {
    return c.json({ error: "InvalidState", message: `Trip is ${trip.status} — its path is closed` }, 400);
  }

  await db.insert(tripBreadcrumbsTable).values(
    points.map((p) => ({
      tripId,
      lat: p.lat,
      lng: p.lng,
      recordedAt: new Date(p.recordedAt),
    }))
  );

  return c.json({ recorded: points.length }, 201);
});

// ─── GET /{tripId}/breadcrumbs ─────────────────────────────────────────────
// Same access rule as the trip itself: the admin reviewing a complaint, the
// driver who drove it, and the passenger who rode it. Ordered by when the
// device recorded each point, not when the server received it, so a backlog
// uploaded after a dead spot still draws the route in the order it was driven.
const listBreadcrumbsRoute = createRoute({
  method: "get",
  path: "/{tripId}/breadcrumbs",
  tags: ["trips"],
  summary: "Get the path a trip actually took",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Path", content: { "application/json": { schema: z.array(BreadcrumbResponseSchema) } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(listBreadcrumbsRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }

  const rows = await db
    .select()
    .from(tripBreadcrumbsTable)
    .where(eq(tripBreadcrumbsTable.tripId, tripId))
    .orderBy(tripBreadcrumbsTable.recordedAt);

  return c.json(
    rows.map((r) => ({ id: r.id, lat: r.lat, lng: r.lng, recordedAt: r.recordedAt.toISOString() })),
    200
  );
});

// ─── GET /{tripId}/path-verification ───────────────────────────────────────
// Driver/admin only — deliberately narrower than the breadcrumbs endpoint
// above, which a passenger can also read. See the schema comment
// (packages/db/src/schema/trips.ts) for why this stays off the passenger's
// own trip response instead of just being another field there.
const getPathVerificationRoute = createRoute({
  method: "get",
  path: "/{tripId}/path-verification",
  tags: ["trips"],
  summary: "Whether the car's recorded path matched this trip's booked pickup/dropoff",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Result", content: { "application/json": { schema: TripPathVerificationResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(getPathVerificationRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);

  const isAdmin = authUser.role === "admin";
  const isOwningDriver = authUser.role === "driver" && (await assertOwnsTrip(db, trip, authUser));
  if (!isAdmin && !isOwningDriver) {
    return c.json({ error: "Forbidden", message: "Only the assigned driver or an admin can see this" }, 403);
  }

  return c.json({ status: trip.pathVerification, deviationMiles: trip.pathDeviationMiles }, 200);
});

function toRatingResponse(r: typeof tripRatingsTable.$inferSelect) {
  return {
    id: r.id,
    tripId: r.tripId,
    courtesy: r.courtesy,
    safety: r.safety,
    punctuality: r.punctuality,
    communication: r.communication,
    cleanliness: r.cleanliness,
    overall: r.overall,
    comment: r.comment,
    createdAt: r.createdAt.toISOString(),
  };
}

// ─── POST /{tripId}/rating — the passenger rates their completed trip ───────
const submitRatingRoute = createRoute({
  method: "post",
  path: "/{tripId}/rating",
  tags: ["trips"],
  summary: "Rate a completed trip (passenger only)",
  request: {
    params: z.object({ tripId: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: SubmitRatingRequestSchema } } },
  },
  responses: {
    201: { description: "Rated", content: { "application/json": { schema: TripRatingResponseSchema } } },
    400: { description: "Trip is not in a rateable state", content: { "application/json": { schema: ErrorResponseSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
    409: { description: "Already rated", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(submitRatingRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const body = c.req.valid("json");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);

  // Only the passenger who took the trip rates it — not the driver, not an
  // admin, and not a passenger who merely knows the trip id.
  if (authUser.role !== "customer" || trip.customerId !== authUser.userId) {
    return c.json({ error: "Forbidden", message: "Only the passenger on this trip can rate it" }, 403);
  }
  if (trip.status !== "TRIP_COMPLETED") {
    return c.json({ error: "InvalidState", message: "You can only rate a completed trip" }, 400);
  }
  // A trip can end without a driver (a timed-out search the passenger closed
  // out) — there is nobody to rate there.
  if (!trip.driverId) {
    return c.json({ error: "InvalidState", message: "This trip had no driver to rate" }, 400);
  }

  const [existing] = await db
    .select({ id: tripRatingsTable.id })
    .from(tripRatingsTable)
    .where(eq(tripRatingsTable.tripId, tripId))
    .limit(1);
  if (existing) {
    return c.json({ error: "Conflict", message: "You have already rated this trip" }, 409);
  }

  const overall = overallOf(body);

  // The insert and the recomputed driver average must land together — a rating
  // that counted but didn't move the average, or vice versa, would leave the
  // headline figure wrong. batch() is the only atomicity primitive on D1.
  const [inserted] = (await db.batch([
    db
      .insert(tripRatingsTable)
      .values({
        tripId,
        driverId: trip.driverId,
        customerId: authUser.userId,
        courtesy: body.courtesy,
        safety: body.safety,
        punctuality: body.punctuality,
        communication: body.communication,
        cleanliness: body.cleanliness,
        overall,
        comment: body.comment ?? null,
      })
      .returning(),
    recomputeDriverRatingStatement(db, trip.driverId),
  ]))[0] as (typeof tripRatingsTable.$inferSelect)[];

  return c.json(toRatingResponse(inserted!), 201);
});

// ─── GET /{tripId}/rating — has this trip been rated? ──────────────────────
const getRatingRoute = createRoute({
  method: "get",
  path: "/{tripId}/rating",
  tags: ["trips"],
  summary: "Whether a trip has been rated, and the rating if so",
  request: { params: z.object({ tripId: z.string().uuid() }) },
  responses: {
    200: { description: "Status", content: { "application/json": { schema: TripRatingStatusSchema } } },
    403: { description: "Forbidden", content: { "application/json": { schema: ErrorResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorResponseSchema } } },
  },
});

trips.openapi(getRatingRoute, async (c) => {
  const authUser = c.get("user")!;
  const { tripId } = c.req.valid("param");
  const db = createDb(c.env.DB);

  const [trip] = await db.select().from(tripsTable).where(eq(tripsTable.id, tripId)).limit(1);
  if (!trip) return c.json({ error: "NotFound", message: "Trip not found" }, 404);
  // Same access rule as the trip itself — the passenger, the driver, or admin.
  if (!(await assertOwnsTrip(db, trip, authUser))) {
    return c.json({ error: "Forbidden", message: "You do not have access to this trip" }, 403);
  }

  const [rating] = await db.select().from(tripRatingsTable).where(eq(tripRatingsTable.tripId, tripId)).limit(1);
  return c.json({ rated: rating != null, rating: rating ? toRatingResponse(rating) : null }, 200);
});

export default trips;
export { toTripResponse };
