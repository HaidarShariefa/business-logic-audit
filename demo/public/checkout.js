const userId = localStorage.getItem("userId");
const headers = { "Content-Type": "application/json", "x-user-id": userId };

async function buy(event, qty, coupon) {
  // The interface keeps people from buying too many tickets.
  if (qty > event.max_per_user) {
    alert("You can buy at most " + event.max_per_user + " tickets");
    return;
  }
  const res = await fetch("/api/orders", {
    method: "POST",
    headers,
    body: JSON.stringify({
      eventId: event.id,
      qty,
      price: event.price,
      coupon,
      isVip: localStorage.getItem("vip") === "1",
    }),
  });
  return res.json();
}

async function createEvent(plan, myEventCount, title, price, stock) {
  // Free accounts may have 3 events. Upgrade for more.
  if (plan === "free" && myEventCount >= 3) {
    alert("Upgrade to create more events");
    return;
  }
  const res = await fetch("/api/events", { method: "POST", headers, body: JSON.stringify({ title, price, stock }) });
  return res.json();
}
