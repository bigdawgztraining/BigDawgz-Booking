const form = document.querySelector("#sauna-form");
const status = document.querySelector("#sauna-status");
const { date, duration, start, signedWaiver } = form.elements;
const submit = form.querySelector("button");
const waiver = document.querySelector("#sauna-waiver");
let slotRequest = 0;
let booking = false;

async function api(route, options) {
  const response = await fetch("/api/sauna/" + route, options);
  return { response, data: await response.json() };
}

async function loadSlots() {
  const request = ++slotRequest;
  submit.disabled = true;
  start.disabled = true;
  start.replaceChildren(new Option("Loading times…", ""));
  status.textContent = "";
  if (!date.value || !date.checkValidity()) {
    start.replaceChildren(new Option("Choose a date", ""));
    return;
  }

  try {
    const query = new URLSearchParams({ date: date.value, duration: duration.value });
    const { response, data } = await api("slots?" + query);
    if (request !== slotRequest) return;
    if (!response.ok) throw new Error(data.message);
    start.replaceChildren(new Option(data.length ? "Choose a time" : "No available times", ""));
    for (const slot of data) start.add(new Option(slot.label, slot.start));
    start.disabled = !data.length;
    submit.disabled = !data.length;
  } catch {
    if (request === slotRequest) {
      start.replaceChildren(new Option("Times unavailable", ""));
      status.textContent = "Couldn’t load sauna times. Choose another date or try again.";
    }
  }
}

date.addEventListener("change", loadSlots);
duration.addEventListener("change", loadSlots);
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (booking) return;
  const data = Object.fromEntries(new FormData(form));
  data.duration = Number(data.duration);
  data.signedWaiver = signedWaiver.checked;
  const controls = [...form.querySelectorAll("input, select, button")];
  controls.forEach(control => { control.disabled = true; });
  booking = true;
  status.textContent = "Booking your sauna session…";
  let refreshSlots = false;

  try {
    const result = await api("bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    if (result.response.status === 422 && result.data.waiverUrl) {
      document.querySelector("#sauna-waiver-link").href = result.data.waiverUrl;
      signedWaiver.required = true;
      waiver.hidden = false;
      status.textContent = "Sign the sauna waiver and confirm it here to continue.";
    } else if (result.response.ok) {
      const selectedSession = duration.selectedOptions[0].textContent;
      const price = selectedSession.split(" · ")[1];
      form.hidden = true;
      const paymentLink = document.querySelector("#sauna-venmo");
      paymentLink.textContent = "Pay " + price + " with Venmo";
      paymentLink.hidden = false;
      const session = result.data;
      const day = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" })
        .format(new Date(session.date));
      status.textContent = "Booked: " + session.duration + "-minute sauna session on " +
        day + " at " + session.label + " Eastern. Sauna preference: " + session.saunaType + ".";
    } else {
      refreshSlots = result.response.status === 409;
      status.textContent = result.data.message || "Couldn’t save the booking.";
    }
  } catch {
    status.textContent = "Couldn’t confirm the booking. Contact BigDawgz if you’re unsure it went through.";
  } finally {
    booking = false;
    controls.forEach(control => { control.disabled = false; });
  }
  if (refreshSlots) {
    const message = status.textContent;
    await loadSlots();
    if (!status.textContent) status.textContent = message;
  }
});

for (const field of [form.elements.name, form.elements.email, form.elements.phone]) {
  field.addEventListener("input", () => {
    signedWaiver.checked = false;
    signedWaiver.required = false;
    waiver.hidden = true;
  });
}

api("config").then(({ data }) => {
  if (!data.enabled) {
    status.textContent = "Sauna booking is currently unavailable.";
    return;
  }
  date.min = data.today;
  date.value = data.today;
  form.hidden = false;
  return loadSlots();
}).catch(() => {
  status.textContent = "Couldn’t load sauna booking. Please reload to try again.";
});
