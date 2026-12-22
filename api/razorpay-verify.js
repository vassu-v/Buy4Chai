// api/razorpay-verify.js
//
// Vercel serverless function: checks the signature Razorpay returns after checkout.
// The signature is an HMAC SHA256 of "order_id|payment_id" made with the Key Secret,
// so only a server that knows the secret can confirm it.

import { createHmac, timingSafeEqual } from "node:crypto";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    return res.status(503).json({ error: "not_configured" });
  }

  let body;
  try {
    body = req.body; // Vercel parses this lazily and throws on malformed JSON
  } catch {
    return res.status(400).json({ error: "invalid_body" });
  }

  const { orderId, paymentId, signature } = body || {};
  const wellFormed =
    typeof orderId === "string" && /^order_\w{1,40}$/.test(orderId) &&
    typeof paymentId === "string" && /^pay_\w{1,40}$/.test(paymentId) &&
    typeof signature === "string" && /^[0-9a-f]{64}$/.test(signature);
  if (!wellFormed) {
    return res.status(400).json({ verified: false, error: "invalid_request" });
  }

  const expected = createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest();
  // Constant-time compare. Both sides are always 32 bytes because of the check above.
  const verified = timingSafeEqual(expected, Buffer.from(signature, "hex"));

  return verified
    ? res.status(200).json({ verified: true })
    : res.status(400).json({ verified: false, error: "bad_signature" });
}
