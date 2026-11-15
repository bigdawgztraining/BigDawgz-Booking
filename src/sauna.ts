import { sendAdditionalBookingAlert } from "./notifications.js";
import { createHash } from "node:crypto";
import { Router } from "express";
import { addMinutes } from "date-fns";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { z } from "zod";
import { calendarClient } from "./googleCalendar.js";

import { config } from "./config.js";

export const saunaRouter = Router();
const calendarId = config.calendars.jharel;
const timezone = "America/Detroit";
const waiverUrl = "https://api.leadconnectorhq.com/widget/form/I4TJjJ1QWTf2bcMtrsYR";
const dateInput = z.string().date();
const durationInput = z.union([z.literal(20), z.literal(40)]);
const bookingInput = z.object({
  date: dateInput,
  duration: durationInput,
  saunaType: z.enum(["Steam", "Infrared", "Unsure"]).default("Unsure"),
  start: z.string().datetime(),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254).transform(value => value.toLowerCase()),
  phone: z.string().max(40).transform(value => value.replace(/\D/g, "")).pipe(z.string().min(7).max(15)),
  signedWaiver: z.boolean().default(false)
});

function slotsFor(date: string, duration: 20 | 40) {
  const block = duration === 20 ? 30 : 60;
  const opening = fromZonedTime(date + "T09:00:00", timezone);
  const closing = fromZonedTime(date + "T19:00:00", timezone);
  const slots = [];
  for (let start = opening; addMinutes(start, block) <= closing; start = addMinutes(start, block)) {
    if (start <= new Date()) continue;
    slots.push({
      start: start.toISOString(),
      end: addMinutes(start, duration).toISOString(),
      reservedUntil: addMinutes(start, block).toISOString(),
      label: formatInTimeZone(start, timezone, "h:mm a")
    });
  }
  return slots;
}

async function availableSlots(id: string, date: string, duration: 20 | 40) {
  const slots = slotsFor(date, duration);
  if (!slots.length) return [];
  const client = calendarClient();
  let pageToken: string | undefined;
  const busy: Array<{ start: number; end: number }> = [];
  do {
    const { data } = await client.events.list({
      calendarId: id,
      privateExtendedProperty: ["bigdawgzService=sauna"],
      timeMin: slots[0].start,
      timeMax: slots[slots.length - 1].reservedUntil,
      singleEvents: true,
      pageToken
    });
    for (const event of data.items ?? []) {
      if (event.status === "cancelled") continue;
      busy.push({
        start: Date.parse(event.start?.dateTime ?? ""),
        end: Date.parse(event.end?.dateTime ?? "")
      });
    }
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);

  return slots.filter(slot => !busy.some(period =>
    period.start < Date.parse(slot.reservedUntil) &&
    period.end > Date.parse(slot.start)
  ));
}

saunaRouter.get("/config", (_req, res) => {
  res.json({ enabled: Boolean(calendarId), today: formatInTimeZone(new Date(), timezone, "yyyy-MM-dd") });
});

saunaRouter.get("/slots", async (req, res, next) => {
  const date = dateInput.safeParse(req.query.date);
  const duration = durationInput.safeParse(Number(req.query.duration));
  if (!calendarId) return res.status(503).json({ message: "Sauna booking is currently unavailable." });
  if (!date.success || !duration.success) return res.status(400).json({ message: "Choose a date and session length." });
  try {
    return res.set("Cache-Control", "no-store").json(await availableSlots(calendarId, date.data, duration.data));
  } catch (error) {
    return next(error);
  }
});

let bookingQueue = Promise.resolve();
saunaRouter.post("/bookings", async (req, res, next) => {
  const id = calendarId;
  if (!id) return res.status(503).json({ message: "Sauna booking is currently unavailable." });
  const parsed = bookingInput.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: "Check the selected time and contact details." });
  const booking = parsed.data;

  const job = bookingQueue.then(async () => {
    const client = calendarClient();
    const waiverKey = createHash("sha256").update(JSON.stringify([
      booking.name.toLowerCase().replace(/\s+/g, " "), booking.email, booking.phone
    ])).digest("hex");
    if (!booking.signedWaiver) {
      const { data } = await client.events.list({
        calendarId: id, privateExtendedProperty: ["saunaWaiver=" + waiverKey], maxResults: 1
      });
      if (!data.items?.length) {
        res.status(422).json({ waiverUrl });
        return;
      }
    }

    const slot = (await availableSlots(id, booking.date, booking.duration))
      .find(candidate => candidate.start === booking.start);
    if (!slot) {
      res.status(409).json({ message: "That time is unavailable. Choose another sauna time." });
      return;
    }

    await client.events.insert({
      calendarId: id,
      requestBody: {
        summary: "Sauna · " + booking.name + " · " + booking.duration + " min",
        description: [
          "Sauna preference: " + booking.saunaType,
          "Session ends at " + formatInTimeZone(slot.end, timezone, "h:mm a z") + ". The remaining time is for cleaning.",
          "Email: " + booking.email,
          "Phone: " + booking.phone,
          "Sauna waiver completion reported by client. Signed form is held in LeadConnector."
        ].join("\n"),
        visibility: "private",
        transparency: "transparent",
        start: { dateTime: slot.start, timeZone: timezone },
        end: { dateTime: slot.reservedUntil, timeZone: timezone },
        extendedProperties: { private: { bigdawgzService: "sauna", saunaWaiver: waiverKey } }
      }
    });
    res.status(201).json({ label: slot.label, date: booking.date, duration: booking.duration, saunaType: booking.saunaType });
    return [
      `Client: ${booking.name}`,
      `Date: ${booking.date}`,
      `Start: ${slot.label} Eastern`,
      `Session: ${booking.duration} minutes`,
      `Sauna preference: ${booking.saunaType}`,
      `Email: ${booking.email}`,
      `Phone: ${booking.phone}`
    ];
  });
  bookingQueue = job.then(() => {}, () => {});
  const details = await job.catch(next);
  if (details) await sendAdditionalBookingAlert("Sauna", details);
});
