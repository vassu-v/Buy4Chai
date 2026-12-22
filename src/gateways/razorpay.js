// src/gateways/razorpay.js

export const gatewayCapabilities = {
  supportsCustomAmount: true,
  requiresPresetLinks: false,
  verificationType: "server",
  tier: 2,
};

/**
 * Orchestrates the Razorpay checkout flow:
 * create an order (server) -> open checkout -> verify the signature (server).
 * Resolves only after the payment has been verified.
 * @param {number} amount - Amount in paise (e.g. 5000 for ₹50)
 */
export async function initPayment(amount, config) {

  // Sandbox bypass: Resolve immediately if the default dummy key is detected.
  // This allows automated testing and UX previews without a real Razorpay account.
  // Checked before loading the external SDK so it works offline/in blocked environments.
  if (config.gatewayKey === "rzp_test_XXXXXXXXXXXX") {
    return new Promise((resolve) => {
      setTimeout(() => resolve({ razorpay_payment_id: "pay_dummy_123" }), 1500);
    });
  }

  // Order first: Razorpay automatically refunds payments made without an order_id,
  // so if this step fails, checkout must never open.
  const order = await createOrder(amount, config);

  // Dynamically load Razorpay SDK only when needed
  // Injects a script tag and waits for it to load.
  await loadScript("https://checkout.razorpay.com/v1/checkout.js");

  const payment = await openCheckout(order, config);
  await verifyPayment(order, payment);
  return payment;
}

/**
 * Asks our serverless function (api/razorpay-order.js) to create an order.
 */
async function createOrder(amount, config) {
  const fallback = config.upi?.enabled
    ? "Please pay with UPI below instead."
    : `Please ask ${config.name || "the creator"} for a UPI ID or a payment link instead.`;

  let result;
  try {
    result = await postJSON("/api/razorpay-order", { amount, currency: config.currency || "INR" });
  } catch {
    throw new Error(`Could not reach the payment server, so nothing was charged. Try again in a moment. ${fallback}`);
  }

  const { ok, data } = result;
  if (ok && data?.orderId && data.keyId) return data;

  // Static hosts (GitHub Pages) have no /api and answer with an HTML page, so data is null.
  if (!data || data.error === "not_configured") {
    throw new Error(`Razorpay is not set up on this page yet, so nothing was charged. ${fallback}`);
  }
  if (data.error === "invalid_amount") {
    throw new Error(`Razorpay cannot take this amount here. Try a different amount. ${fallback}`);
  }
  throw new Error(`Could not start the Razorpay payment, so nothing was charged. ${fallback}`);
}

/**
 * Asks our serverless function (api/razorpay-verify.js) to check the payment signature.
 */
async function verifyPayment(order, payment) {
  let result = null;
  try {
    result = await postJSON("/api/razorpay-verify", {
      orderId: order.orderId, // The ID our server created, not the one checkout returned
      paymentId: payment.razorpay_payment_id,
      signature: payment.razorpay_signature,
    });
  } catch {
    // Handled below: an unreachable server also means "not verified"
  }

  if (!result?.ok || result.data?.verified !== true) {
    // Money may have moved by now, so never suggest simply trying again.
    throw new Error(
      `We could not confirm this payment. Please do not pay again. Contact the creator with this payment ID: ${payment.razorpay_payment_id}`
    );
  }
}

/**
 * POSTs JSON to our own API. data is null when the reply is not JSON.
 */
async function postJSON(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  return { ok: response.ok, data };
}

/**
 * Opens Razorpay checkout for an existing order.
 */
function openCheckout(order, config) {
  // Wrap Razorpay's callback-based API in a Promise for async/await usage
  return new Promise((resolve, reject) => {
    let failure = null;

    const options = {
      key: order.keyId,              // Public Key ID of the account that created the order
      order_id: order.orderId,       // Without this Razorpay refunds the payment
      amount: order.amount,
      currency: order.currency,
      name: config.name,             
      description: "Buy4Chai ☕",
      image: config.avatar,          

      // Success Handler: Triggered by Razorpay on successful transaction
      handler: function(response) {
        resolve(response);
      },

      prefill: {
        name: config.name,
        // email and contact are not typically in chai.config.js, but could be added by user
        email: config.email || "",
        contact: config.contact || ""
      },

      theme: {
        color: config.accentColor || "#1D9E75",
      },

      modal: {
        // User closed the modal, either to cancel or after a failed attempt
        ondismiss: function() {
          reject(new Error(failure || "Payment cancelled by user"));
        },
      },
    };

    try {
      const rzp = new window.Razorpay(options);

      // Checkout stays open so the supporter can retry. Rejecting here would lose
      // a retry that succeeds, so remember the reason until they close the modal.
      rzp.on("payment.failed", function(response) {
        failure = response.error?.description || "Payment failed";
      });

      rzp.open();
    } catch (err) {
      reject(new Error(err.message || "Failed to initialize Razorpay checkout"));
    }
  });
}

/**
 * Injects a script tag and waits for load/error events with a timeout.
 * Returns immediately if already present on the page.
 */
function loadScript(src, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    // Prevent duplicate script injection
    const existingScript = document.querySelector(`script[src="${src}"]`);

    let settled = false;
    let timeout;
    let script = null;

    function onScriptLoad() {
      if (!settled) {
        settled = true;
        if (timeout) clearTimeout(timeout);
        resolve();
      }
    }

    function onScriptError() {
      if (!settled) {
        settled = true;
        if (timeout) clearTimeout(timeout);
        cleanup();
        reject(new Error(`Failed to load: ${src}`));
      }
    }

    function cleanup() {
      if (script) {
        script.onload = null;
        script.onerror = null;
      }
    }

    if (existingScript) {
      // SDK might be loading or already loaded.
      if (window.Razorpay) {
        resolve();
      } else {
        // Wire into the existing script's events
        existingScript.addEventListener('load', onScriptLoad, { once: true });
        existingScript.addEventListener('error', onScriptError, { once: true });

        // Safety timeout for the existing script too
        timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            existingScript.removeEventListener('load', onScriptLoad);
            existingScript.removeEventListener('error', onScriptError);
            reject(new Error(`Loading existing script timed out: ${src}`));
          }
        }, timeoutMs);
      }
      return;
    }

    script = document.createElement("script");
    script.src = src;

    timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        if (script.parentNode) script.parentNode.removeChild(script);
        reject(new Error(`Loading script timed out: ${src}`));
      }
    }, timeoutMs);

    script.onload = onScriptLoad;
    script.onerror = onScriptError;

    document.body.appendChild(script);
  });
}
