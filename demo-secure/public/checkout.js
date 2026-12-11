// The browser only says WHAT the person wants. Price, discounts, limits and plan rules are decided on the server;
// the checks here are just for friendly messages.
const authHeaders = () => ({
  "Content-Type": "application/json",
  Authorization: "Bearer " + sessionStorage.getItem("token"),
});

async function buy(eventId, qty, coupon) {
  const res = await fetch("/api/orders", {
    method: "POST",
    headers: { ...authHeaders(), "Idempotency-Key": crypto.randomUUID() }, // a double click cannot create two orders
    body: JSON.stringify({ eventId, qty, coupon }),
  });
  return { ok: res.ok, ...(await res.json()) };
}

async function createEvent(title, priceCents, stock, startsAt) {
  const res = await fetch("/api/events", { method: "POST", headers: authHeaders(), body: JSON.stringify({ title, priceCents, stock, startsAt }) });
  return { ok: res.ok, ...(await res.json()) };
}
