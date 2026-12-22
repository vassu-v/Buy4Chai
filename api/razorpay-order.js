// api/razorpay-order.js
//
// Vercel serverless function: creates a Razorpay order before checkout opens.
// Razorpay automatically refunds payments made without an order_id, and orders
// can only be created with the Key Secret, so this step has to run on a server.
//
// Needs two environment variables: RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.

const ORDERS_URL = "https://api.razorpay.com/v1/orders";

// Limits in the smallest currency unit (paise for INR).
export const MIN_AMOUNT = 100;       // 1.00, the minimum Razorpay accepts for INR
export const MAX_AMOUNT = 10000000;  // 1,00,000.00, plenty for a tip

// The supporter page always sends amount * 100, so only two-decimal currencies are safe here.
export const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AUD", "CAD", "SGD", "AED"];

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    return res.status(503).json({ error: "not_configured" });
  }

  let body;
  try {
    body = req.body; // Vercel parses this lazily and throws on malformed JSON
  } catch {
    return res.status(400).json({ error: "invalid_body" });
  }

  const { amount, currency } = body || {};
  if (!Number.isInteger(amount) || amount < MIN_AMOUNT || amount > MAX_AMOUNT) {
    return res.status(400).json({ error: "invalid_amount" });
  }
  if (!CURRENCIES.includes(currency)) {
    return res.status(400).json({ error: "invalid_currency" });
  }

  try {
    const response = await fetch(ORDERS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
      },
      body: JSON.stringify({ amount, currency }),
      signal: AbortSignal.timeout(8000),
    });
    const order = await response.json();

    if (!response.ok || !order.id) {
      // Log only the status and Razorpay's error code, never the request.
      console.error("Razorpay order failed:", response.status, order.error?.code);
      return res.status(502).json({ error: "order_failed" });
    }

    // The Key ID is public. Sending it back keeps checkout on the same account as the order.
    return res.status(200).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
    });
  } catch (err) {
    console.error("Razorpay order failed:", err.name);
    return res.status(502).json({ error: "order_failed" });
  }
}
