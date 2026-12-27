import { sendAdditionalBookingAlert } from "./notifications.js";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Router } from "express";
import { z } from "zod";

export const campSchedule = {
  "13U": ["2026-12-21", "2026-12-28"],
  "11–12U": ["2026-12-22", "2026-12-29"],
  "9–10U": ["2026-12-23", "2026-12-30"]
};
const signupSchedule = {
  "13U": campSchedule["13U"],
  "9–10U": campSchedule["9–10U"]
};
const bookingInput = z.object({
  id: z.string().uuid(),
  group: z.enum(["13U", "11–12U", "9–10U"]),
  dates: z.array(z.string()).min(1).max(2),
  athlete: z.string().trim().min(1).max(120),
  guardian: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(7).max(40).refine(value => /[0-9]{7,}/.test(value.replace(/\D/g, ""))),
  email: z.string().trim().email().max(254)
}).refine(({ group, dates }) =>
  new Set(dates).size === dates.length && dates.every(date => campSchedule[group].includes(date))
);

const paymentInput = z.enum(["venmo", "cash"]);
type Booking = z.infer<typeof bookingInput> & {
  payment: z.infer<typeof paymentInput> | null;
  createdAt: string;
};
const directory = process.env.WINTER_CAMP_DATA_DIR ??
  (process.env.RENDER === "true"
    ? "/var/data/winter-camp"
    : fileURLToPath(new URL("../data/winter-camp/", import.meta.url)));

function bookingPath(id: string) {
  return path.join(directory, id + ".json");
}

async function readBooking(id: string): Promise<Booking> {
  return JSON.parse(await readFile(bookingPath(id), "utf8"));
}

async function saveBooking(booking: Booking, create: boolean) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, randomUUID() + ".tmp");
  await writeFile(temporary, JSON.stringify(booking), { mode: 0o600, flag: "wx" });
  try {
    if (create) await link(temporary, bookingPath(booking.id));
    else await rename(temporary, bookingPath(booking.id));
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

const capacity = 22;
let bookingQueue = Promise.resolve();

function queueBookingChange<T>(change: () => Promise<T>) {
  const operation = bookingQueue.then(change);
  bookingQueue = operation.then(() => {}, () => {});
  return operation;
}

function remainingSpots(bookings: Booking[], dates = Object.values(campSchedule).flat()) {
  const remaining = Object.fromEntries(dates.map(date => [date, capacity]));
  for (const booking of bookings) {
    for (const date of booking.dates) {
      if (date in remaining) remaining[date] = Math.max(0, remaining[date] - 1);
    }
  }
  return remaining;
}

export const winterCampRouter = Router();
winterCampRouter.get("/schedule", (_req, res) => {
  res.set("Cache-Control", "no-store").json(signupSchedule);
});

winterCampRouter.get("/availability", async (_req, res, next) => {
  try {
    const dates = Object.values(signupSchedule).flat();
    res.set("Cache-Control", "no-store").json(remainingSpots(await listCampBookings(), dates));
  } catch (error) {
    next(error);
  }
});

winterCampRouter.post("/bookings", async (req, res, next) => {
  const input = bookingInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ message: "Check your contact details and select dates for your age group." });
    return;
  }

  const booking = { ...input.data, payment: null, createdAt: new Date().toISOString() };
  // Keep the capacity check and save together on this server instance.
  const registration = queueBookingChange(async () => {
    const bookings = await listCampBookings();
    const existing = bookings.find(entry => entry.id === booking.id);
    if (existing) {
      if (Object.entries(input.data).every(([key, value]) =>
        JSON.stringify(existing[key as keyof Booking]) === JSON.stringify(value)
      )) {
        res.json({ id: booking.id });
      } else {
        res.status(409).json({ message: "This booking reference has already been used." });
      }
      return;
    }

    if (!(booking.group in signupSchedule)) {
      res.status(409).json({ message: "11–12U registration is closed." });
      return;
    }

    const remaining = remainingSpots(bookings, Object.values(signupSchedule).flat());
    if (booking.dates.some(date => remaining[date] === 0)) {
      res.status(409).json({
        message: "A selected date is full. Choose an available date to continue.",
        remaining
      });
      return;
    }

    await saveBooking(booking, true);
    res.status(201).json({ id: booking.id });
    return [
      `Athlete: ${booking.athlete}`,
      `Age group: ${booking.group}`,
      `Camp dates: ${booking.dates.join(", ")}`,
      `Parent or guardian: ${booking.guardian}`,
      `Email: ${booking.email}`,
      `Phone: ${booking.phone}`,
      `Booking reference: ${booking.id}`
    ];
  });
  const details = await registration.catch(next);
  if (details) await sendAdditionalBookingAlert("Winter Camp", details);
});

winterCampRouter.put("/bookings/:id/payment", async (req, res, next) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const payment = paymentInput.safeParse(req.body?.payment);
  if (!id.success || !payment.success) {
    res.status(400).json({ message: "Choose a payment option." });
    return;
  }
  try {
    await queueBookingChange(async () => {
      const booking = await readBooking(id.data);
      await saveBooking({ ...booking, payment: payment.data }, false);
    });
    res.json({ payment: payment.data });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      res.status(404).json({ message: "Booking could not be found." });
      return;
    }
    next(error);
  }
});

export async function listCampBookings() {
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const bookings = await Promise.all(files.filter(file => file.endsWith(".json"))
    .map(file => readBooking(file.slice(0, -5)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    })));
  return bookings.filter(booking => booking !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function removeCampBooking(id: string) {
  return queueBookingChange(() => unlink(bookingPath(id)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  }));
}

export async function updateCampBooking(id: string, changes: unknown) {
  return queueBookingChange(async () => {
    const bookings = await listCampBookings();
    const existing = bookings.find(booking => booking.id === id);
    if (!existing) return { status: 404, message: "That registration no longer exists." };

    const fields = z.object({
      athlete: z.string(), guardian: z.string(), phone: z.string(), email: z.string(),
      group: z.string(), dates: z.array(z.string()), payment: paymentInput.nullable()
    }).safeParse(changes);
    if (!fields.success) return { status: 400, message: "Check the registration details." };
    const input = bookingInput.safeParse({ ...fields.data, id });
    if (!input.success) {
      return { status: 400, message: "Check the contact details and select dates for the age group." };
    }

    const remaining = remainingSpots(bookings.filter(booking => booking.id !== id));
    if (input.data.dates.some(date => !existing.dates.includes(date) && remaining[date] === 0)) {
      return { status: 409, message: "A newly selected date is full." };
    }

    await saveBooking({ ...input.data, createdAt: existing.createdAt, payment: fields.data.payment }, false);
    return { status: 204 };
  });
}
