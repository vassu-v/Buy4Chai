// Tests for the two serverless functions. Razorpay is mocked: no network, no real keys.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import order, { MIN_AMOUNT, MAX_AMOUNT } from "../api/razorpay-order.js";
import verify from "../api/razorpay-verify.js";

const KEY_ID = "rzp_test_unit";
const SECRET = "unit-test-secret-value";
const realFetch = globalThis.fetch;
const realError = console.error;

let calls;   // requests made to the mocked Razorpay API
let logs;    // everything the functions logged
let replies; // every response body, checked for the secret after each test

beforeEach(() => {
  process.env.RAZORPAY_KEY_ID = KEY_ID;
  process.env.RAZORPAY_KEY_SECRET = SECRET;
  calls = [];
  logs = [];
  replies = [];
  console.error = (...args) => logs.push(args.join(" "));
  mockRazorpay(200, { id: "order_abc123", amount: 41800, currency: "INR", status: "created", notes: [] });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
  const basic = Buffer.from(`${KEY_ID}:${SECRET}`).toString("base64");
  for (const text of [...replies, ...logs]) {
    assert.ok(!text.includes(SECRET), "secret leaked");
    assert.ok(!text.includes(basic), "auth header leaked");
  }
});

function mockRazorpay(status, data) {
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(typeof data === "string" ? data : JSON.stringify(data), { status });
  };
}

async function call(handler, body, method = "POST") {
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.data = data; replies.push(JSON.stringify([data, this.headers])); return this; },
  };
  const req = { method, get body() { if (body instanceof Error) throw body; return body; } };
  await handler(req, res);
  return res;
}

/* ---- create order ---- */

test("order: sends the right amount, currency and auth, returns only what checkout needs", async () => {
  const res = await call(order, { amount: 41800, currency: "INR" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, { orderId: "order_abc123", amount: 41800, currency: "INR", keyId: KEY_ID });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.razorpay.com/v1/orders");
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].options.body), { amount: 41800, currency: "INR" });
  const [scheme, token] = calls[0].options.headers.Authorization.split(" ");
  assert.equal(scheme, "Basic");
  assert.equal(Buffer.from(token, "base64").toString(), `${KEY_ID}:${SECRET}`);
});

test("order: only POST is allowed", async () => {
  for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
    const res = await call(order, undefined, method);
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers.Allow, "POST");
  }
  assert.equal(calls.length, 0);
});

test("order: rejects bad amounts without calling Razorpay", async () => {
  const bad = [undefined, null, 0, -100, MIN_AMOUNT - 1, MAX_AMOUNT + 1, 100.5, "41800", NaN, Infinity, [500], {}];
  for (const amount of bad) {
    const res = await call(order, { amount, currency: "INR" });
    assert.equal(res.statusCode, 400, String(amount));
    assert.equal(res.data.error, "invalid_amount");
  }
  assert.equal(calls.length, 0);
});

test("order: accepts the minimum and maximum", async () => {
  for (const amount of [MIN_AMOUNT, MAX_AMOUNT]) {
    assert.equal((await call(order, { amount, currency: "INR" })).statusCode, 200);
  }
});

test("order: rejects bad currencies without calling Razorpay", async () => {
  for (const currency of [undefined, "", "inr", "RUPEE", "JPY", "KWD", ["INR"], 1]) {
    const res = await call(order, { amount: 5000, currency });
    assert.equal(res.statusCode, 400, String(currency));
    assert.equal(res.data.error, "invalid_currency");
  }
  assert.equal(calls.length, 0);
});

test("order: missing or malformed body is a 400", async () => {
  for (const body of [undefined, null, "text", new Error("Invalid JSON")]) {
    assert.equal((await call(order, body)).statusCode, 400);
  }
  assert.equal(calls.length, 0);
});

test("order: missing environment variables give not_configured", async () => {
  for (const name of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"]) {
    const saved = process.env[name];
    delete process.env[name];
    const res = await call(order, { amount: 5000, currency: "INR" });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.data, { error: "not_configured" });
    process.env[name] = saved;
  }
  assert.equal(calls.length, 0);
});

test("order: Razorpay errors, odd replies and network failures give a plain 502", async () => {
  const cases = [
    () => mockRazorpay(401, { error: { code: "BAD_REQUEST_ERROR", description: `Authentication failed ${SECRET}` } }),
    () => mockRazorpay(500, "<html>oops</html>"),
    () => mockRazorpay(200, {}),
    () => { globalThis.fetch = async () => { throw new Error(`connect failed ${SECRET}`); }; },
  ];
  for (const setup of cases) {
    setup();
    const res = await call(order, { amount: 5000, currency: "INR" });
    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.data, { error: "order_failed" });
  }
  assert.equal(logs.length, cases.length);
});

/* ---- verify signature ---- */

const sign = (orderId, paymentId, secret = SECRET) =>
  createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
const valid = { orderId: "order_abc123", paymentId: "pay_xyz789", signature: sign("order_abc123", "pay_xyz789") };

test("verify: accepts a valid signature", async () => {
  const res = await call(verify, valid);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, { verified: true });
});

test("verify: rejects tampered values", async () => {
  const flipped = (valid.signature[0] === "0" ? "1" : "0") + valid.signature.slice(1);
  const tampered = [
    { ...valid, orderId: "order_other" },
    { ...valid, paymentId: "pay_other" },
    { ...valid, signature: flipped },
    { ...valid, signature: sign(valid.orderId, valid.paymentId, "wrong-secret") },
    { ...valid, signature: sign(valid.paymentId, valid.orderId) },
  ];
  for (const body of tampered) {
    const res = await call(verify, body);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.data, { verified: false, error: "bad_signature" });
  }
});

test("verify: rejects malformed input", async () => {
  const malformed = [
    undefined, null, "text", {}, new Error("Invalid JSON"),
    { ...valid, signature: "" },
    { ...valid, signature: valid.signature.slice(2) },
    { ...valid, signature: "z".repeat(64) },
    { ...valid, signature: [valid.signature] },
    { ...valid, orderId: undefined },
    { ...valid, orderId: "order_abc123|pay_xyz789" },
    { ...valid, paymentId: { $ne: null } },
  ];
  for (const body of malformed) {
    const res = await call(verify, body);
    assert.equal(res.statusCode, 400);
    assert.notEqual(res.data.verified, true);
  }
});

test("verify: only POST, and not_configured without the secret", async () => {
  assert.equal((await call(verify, undefined, "GET")).statusCode, 405);
  delete process.env.RAZORPAY_KEY_SECRET;
  const res = await call(verify, valid);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.data, { error: "not_configured" });
});
