// A local webhook receiver for the Postman kit. It checks each delivery's
// Standard Webhooks signature, reports duplicates by webhook-id, and prints
// one line per delivery. Run from the repository root:
//
//   WEBHOOK_SECRET=whsec_... node tools/postman/webhook-receiver.mjs
//
// Options (environment):
//   WEBHOOK_SECRET   the endpoint's signing secret from Settings (required)
//   PORT             default 4500; the endpoint URL is
//                    http://127.0.0.1:<PORT>/webhooks
//   FAIL_FIRST       answer 500 to the first N deliveries, to watch retries
//   SHOW_PAYLOAD=1   also print each payload (test data only)
//
// SignuDoc only sends to http:// and local addresses when the app runs with
// WEBHOOK_ALLOW_PRIVATE_URLS=1 (see tools/postman/README.md).

import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.WEBHOOK_SECRET?.trim();
const port = Number(process.env.PORT ?? 4500);
let failFirst = Number(process.env.FAIL_FIRST ?? 0);
const showPayload = process.env.SHOW_PAYLOAD === "1";
const seen = new Map();

if (!secret?.startsWith("whsec_")) {
  console.error(
    "Set WEBHOOK_SECRET to the endpoint's signing secret (whsec_...), shown once when you add the endpoint in Settings.",
  );
  process.exit(2);
}

const key = Buffer.from(secret.slice("whsec_".length), "base64");

/** Standard Webhooks: v1,base64(HMAC-SHA256(id.timestamp.body)). */
function verify(headers, body) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];

  if (!id || !timestamp || !signatures) {
    return "missing headers";
  }

  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) {
    return "timestamp more than 5 minutes off";
  }

  const expected = Buffer.from(
    `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`,
  );
  const valid = String(signatures)
    .split(" ")
    .some((signature) => {
      const given = Buffer.from(signature);

      return (
        given.length === expected.length && timingSafeEqual(given, expected)
      );
    });

  return valid ? "valid" : "INVALID SIGNATURE";
}

createServer((request, response) => {
  if (request.method !== "POST" || request.url !== "/webhooks") {
    response.writeHead(404).end();
    return;
  }

  const chunks = [];

  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    // Checked against the raw body, before parsing.
    const body = Buffer.concat(chunks).toString("utf8");
    const signature = verify(request.headers, body);
    const id = String(request.headers["webhook-id"] ?? "?");
    const count = (seen.get(id) ?? 0) + 1;
    let event = {};

    try {
      event = JSON.parse(body);
    } catch {
      // Reported below as an unreadable body.
    }

    seen.set(id, count);

    const failing = failFirst > 0;
    const status = signature !== "valid" ? 401 : failing ? 500 : 204;

    if (failing && signature === "valid") {
      failFirst -= 1;
    }

    const envelope = event?.data?.envelope;

    console.log(
      [
        new Date().toISOString(),
        `${event?.type ?? "(unreadable body)"}`.padEnd(20),
        `envelope ${envelope?.id ?? "-"} (${envelope?.status ?? "-"})`,
        `webhook-id ${id}`,
        count > 1 ? `DUPLICATE #${String(count)}` : "first delivery",
        `signature ${signature}`,
        `answered ${String(status)}${failing ? " (FAIL_FIRST)" : ""}`,
      ].join("  "),
    );

    if (showPayload) {
      console.log(JSON.stringify(event, null, 2));
    }

    response.writeHead(status).end();
  });
}).listen(port, "127.0.0.1", () => {
  console.log(
    `Receiving on http://127.0.0.1:${String(port)}/webhooks${failFirst ? `; failing the first ${String(failFirst)}` : ""}`,
  );
});
