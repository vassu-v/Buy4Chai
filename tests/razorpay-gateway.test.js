// Tests for the browser side of the Razorpay gateway, with /api and the Razorpay SDK stubbed.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { initPayment } from "../src/gateways/razorpay.js";

const config = { name: "Arjun", gatewayKey: "rzp_test_unit", currency: "INR", upi: { enabled: true, id: "a@upi" } };
const ORDER = { orderId: "order_abc123", amount: 41800, currency: "INR", keyId: "rzp_test_unit" };
const PAID = { razorpay_payment_id: "pay_xyz789", razorpay_order_id: "order_abc123", razorpay_signature: "f".repeat(64) };
const realFetch = globalThis.fetch;

let api;      // replies per endpoint: [status, body], or an Error for a network failure
let requests; // requests sent to /api
let opened;   // options of every checkout that opened
let act;      // what the "supporter" does once checkout is open

beforeEach(() => {
  api = { "/api/razorpay-order": [200, ORDER], "/api/razorpay-verify": [200, { verified: true }] };
  requests = [];
  opened = [];
  act = (options) => options.handler(PAID);

  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    if (api[url] instanceof Error) throw api[url];
    const [status, body] = api[url];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  globalThis.document = { querySelector: () => ({}) }; // pretend the SDK script tag exists
  globalThis.window = {
    Razorpay: class {
      constructor(options) { this.options = options; this.events = {}; }
      on(name, fn) { this.events[name] = fn; }
      open() { opened.push(this.options); setTimeout(() => act(this.options, this.events)); }
    },
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete globalThis.document;
  delete globalThis.window;
});

test("creates an order, opens checkout with it, then verifies", async () => {
  assert.deepEqual(await initPayment(41800, config), PAID);
  assert.deepEqual(requests[0], { url: "/api/razorpay-order", body: { amount: 41800, currency: "INR" } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].order_id, "order_abc123");
  assert.equal(opened[0].key, "rzp_test_unit");
  assert.equal(opened[0].amount, 41800);
  assert.equal(opened[0].currency, "INR");
  assert.deepEqual(requests[1], {
    url: "/api/razorpay-verify",
    body: { orderId: "order_abc123", paymentId: "pay_xyz789", signature: PAID.razorpay_signature },
  });
});

test("never opens checkout when the order call fails", async () => {
  const cases = [
    [[503, { error: "not_configured" }], /not set up.*UPI/],
    [[404, "<html>Not found</html>"], /not set up.*UPI/],
    [[200, "<!doctype html>"], /not set up.*UPI/],
    [[405, ""], /not set up.*UPI/],
    [[400, { error: "invalid_amount" }], /different amount.*UPI/],
    [[502, { error: "order_failed" }], /nothing was charged.*UPI/],
    [[200, { amount: 41800 }], /nothing was charged.*UPI/],
    [new TypeError("Failed to fetch"), /nothing was charged.*UPI/],
  ];
  for (const [reply, message] of cases) {
    api["/api/razorpay-order"] = reply;
    await assert.rejects(initPayment(41800, config), { message });
  }
  assert.equal(opened.length, 0);
});

test("points to a payment link when UPI is off", async () => {
  api["/api/razorpay-order"] = [503, { error: "not_configured" }];
  await assert.rejects(initPayment(41800, { ...config, upi: { enabled: false } }), /ask Arjun for a UPI ID or a payment link/i);
});

test("rejects when the payment cannot be verified, and shows the payment ID", async () => {
  const replies = [
    [400, { verified: false, error: "bad_signature" }],
    [200, { verified: false }],
    [200, "<!doctype html>"],
    new TypeError("Failed to fetch"),
  ];
  for (const reply of replies) {
    api["/api/razorpay-verify"] = reply;
    await assert.rejects(initPayment(41800, config), /could not confirm.*do not pay again.*pay_xyz789/i);
  }
});

test("closing checkout is a cancel and is never verified", async () => {
  act = (options) => options.modal.ondismiss();
  await assert.rejects(initPayment(41800, config), { message: "Payment cancelled by user" });
  assert.equal(requests.length, 1);
});

test("a failed attempt shows its reason once checkout is closed", async () => {
  act = (options, events) => {
    events["payment.failed"]({ error: { description: "Card declined" } });
    options.modal.ondismiss();
  };
  await assert.rejects(initPayment(41800, config), { message: "Card declined" });
});

test("a retry that succeeds after a failed attempt counts as paid", async () => {
  act = (options, events) => {
    events["payment.failed"]({ error: { description: "Card declined" } });
    options.handler(PAID);
    options.modal.ondismiss();
  };
  assert.deepEqual(await initPayment(41800, config), PAID);
});

test("the dummy key still simulates a payment without any request", async () => {
  const result = await initPayment(41800, { ...config, gatewayKey: "rzp_test_XXXXXXXXXXXX" });
  assert.equal(result.razorpay_payment_id, "pay_dummy_123");
  assert.equal(requests.length, 0);
  assert.equal(opened.length, 0);
});
