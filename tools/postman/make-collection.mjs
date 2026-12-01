// Builds signudoc.postman_collection.json and
// signudoc-local.postman_environment.json from this one readable source,
// so the request bodies and test scripts are reviewed as code rather than
// as escaped JSON. Run from the repository root after editing:
//
//   node tools/postman/make-collection.mjs

import { writeFile } from "node:fs/promises";

import { format } from "prettier";

const here = (name) => new URL(`./${name}`, import.meta.url);

// The fields sit on the boxes drawn by make-sample-pdf.mjs.
const FIELDS = [
  {
    height: 0.07,
    page: 1,
    signer: "client",
    type: "signature",
    width: 0.35,
    x: 0.1,
    y: 0.72,
  },
  {
    height: 0.04,
    page: 1,
    signer: "client",
    type: "date",
    width: 0.25,
    x: 0.55,
    y: 0.75,
  },
];

function envelopeData({
  send = true,
  title = "Postman kit: sample agreement",
} = {}) {
  return JSON.stringify(
    {
      fields: FIELDS,
      metadata: { source: "postman-kit" },
      ...(send
        ? { send: { expiresInDays: 7, permittedUseConfirmed: true } }
        : {}),
      signers: [
        { email: "{{signerEmail}}", name: "{{signerName}}", ref: "client" },
      ],
      title,
    },
    null,
    2,
  );
}

/** A Postman script from lines of JavaScript. */
const script = (type, lines) => ({
  listen: type,
  script: { exec: lines, type: "text/javascript" },
});

const tests = (...lines) => script("test", lines);
const prerequest = (...lines) => script("prerequest", lines);

function request({
  auth,
  body,
  description,
  events = [],
  headers = [],
  method,
  name,
  path,
}) {
  return {
    event: events,
    name,
    request: {
      ...(auth ? { auth } : {}),
      ...(body ? { body } : {}),
      description,
      header: headers,
      method,
      url: {
        host: ["{{baseUrl}}"],
        path: path.split("/").filter(Boolean),
        raw: `{{baseUrl}}${path}`,
      },
    },
    response: [],
  };
}

const multipartEnvelope = (data) => ({
  formdata: [
    {
      description:
        "The PDF. Postman resolves this path against its working directory (Settings, General): set that to the tools/postman folder of the repository, or pick the file again here.",
      key: "file",
      src: "sample.pdf",
      type: "file",
    },
    { key: "data", type: "text", value: data },
  ],
  mode: "formdata",
});

const json = (value) => ({
  mode: "raw",
  options: { raw: { language: "json" } },
  raw: JSON.stringify(value, null, 2),
});

const idempotencyHeader = {
  description: 'Set by the pre-request script of "Create and send".',
  key: "Idempotency-Key",
  value: "{{idempotencyKey}}",
};

const noAuth = { type: "noauth" };

const collection = {
  auth: {
    bearer: [{ key: "token", type: "string", value: "{{apiKey}}" }],
    type: "bearer",
  },
  event: [],
  info: {
    description: [
      "Exercise a local SignuDoc install's v1 API (docs/api.md) without Zenphi.",
      "",
      "Setup is in tools/postman/README.md: run the app, make an API key and a webhook endpoint in Settings, then set apiKey and signerEmail in the environment.",
      "",
      "Run the folders in order. After folder 2, sign in a browser: the signing link is in the captured email (node tools/postman/outbox.mjs). Then run folder 3.",
      "",
      "This tests the SignuDoc API as it is in this repository. A service built on top of SignuDoc may expose a different API.",
    ].join("\n"),
    name: "SignuDoc local API kit",
    schema:
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  },
  item: [
    {
      item: [
        request({
          description:
            "Which key this is and whom it acts as. A first check that baseUrl and apiKey are right.",
          events: [
            tests(
              'pm.test("200: the key works", () => pm.response.to.have.status(200));',
              'pm.test("the key can write", () => pm.expect(pm.response.json().key.scope).to.eql("write"));',
            ),
          ],
          method: "GET",
          name: "Who am I",
          path: "/api/v1/me",
        }),
      ],
      name: "1. Check the key",
    },
    {
      item: [
        request({
          body: multipartEnvelope(envelopeData()),
          description:
            "Uploads sample.pdf, names one signer, places a signature and a date field, and sends it. The signer's invitation is captured in .data/outbox: list it with `node tools/postman/outbox.mjs`, open the signing link, and sign. Then run the next requests.",
          events: [
            prerequest(
              "// A fresh key per run, kept so the replay in folder 3 can reuse it.",
              'pm.collectionVariables.set("idempotencyKey", "postman-" + Date.now());',
            ),
            tests(
              'pm.test("201: created", () => pm.response.to.have.status(201));',
              "const envelope = pm.response.json();",
              'pm.test("sent", () => pm.expect(envelope.status).to.eql("sent"));',
              'pm.test("one signer, notified", () => pm.expect(envelope.signers[0].status).to.eql("notified"));',
              'pm.collectionVariables.set("envelopeId", envelope.id);',
              'pm.collectionVariables.set("signerId", envelope.signers[0].id);',
              'console.log("Envelope " + envelope.id + " sent. Sign it: node tools/postman/outbox.mjs");',
            ),
          ],
          headers: [idempotencyHeader],
          method: "POST",
          name: "Create and send",
          path: "/api/v1/envelopes",
        }),
        request({
          description:
            "The envelope as the API sees it. Run it before and after signing: status goes from sent to completed, and files.signed and files.certificate appear.",
          events: [
            tests(
              'pm.test("200", () => pm.response.to.have.status(200));',
              "const envelope = pm.response.json();",
              'console.log("status " + envelope.status + ", signer " + envelope.signers[0].status);',
              'pm.test("status is sent or completed", () => pm.expect(["sent", "completed"]).to.include(envelope.status));',
            ),
          ],
          method: "GET",
          name: "Get the envelope",
          path: "/api/v1/envelopes/{{envelopeId}}",
        }),
        request({
          description:
            "The audit trail, oldest first: created, sent, viewed (when the signer opens it), signed, completed.",
          events: [
            tests('pm.test("200", () => pm.response.to.have.status(200));'),
          ],
          method: "GET",
          name: "Audit events",
          path: "/api/v1/envelopes/{{envelopeId}}/events",
        }),
        request({
          description:
            "At most once a day per signer, as in the web app. Right after sending it is usually too soon: 429 with Retry-After is the expected answer then.",
          events: [
            tests(
              'pm.test("200, or 429 when too soon", () => pm.expect([200, 429]).to.include(pm.response.code));',
              'if (pm.response.code === 429) pm.test("Retry-After is set", () => pm.response.to.have.header("Retry-After"));',
            ),
          ],
          method: "POST",
          name: "Remind the signer",
          path: "/api/v1/envelopes/{{envelopeId}}/remind",
        }),
      ],
      name: "2. Send for signature",
    },
    {
      item: [
        request({
          description:
            "Run after the signer has signed in the browser. The envelope is completed, and files.signed and files.certificate are set.",
          events: [
            tests(
              'pm.test("200", () => pm.response.to.have.status(200));',
              "const envelope = pm.response.json();",
              'pm.test("completed: sign it first if this fails", () => pm.expect(envelope.status).to.eql("completed"));',
              'pm.test("the files are listed", () => { pm.expect(envelope.files.signed).to.be.a("string"); pm.expect(envelope.files.certificate).to.be.a("string"); });',
            ),
          ],
          method: "GET",
          name: "Check it is completed",
          path: "/api/v1/envelopes/{{envelopeId}}",
        }),
        request({
          description:
            "The signed, sealed PDF. Available once the envelope is completed: sign first. Use Send and Download to save it.",
          events: [
            tests(
              'pm.test("200: completed and downloadable", () => pm.response.to.have.status(200));',
              'pm.test("a PDF", () => pm.expect(pm.response.headers.get("Content-Type")).to.include("application/pdf"));',
            ),
          ],
          method: "GET",
          name: "Download the signed PDF",
          path: "/api/v1/envelopes/{{envelopeId}}/files/signed",
        }),
        request({
          description:
            "The certificate of completion. It prints the signed PDF's SHA-256.",
          events: [
            tests(
              'pm.test("200", () => pm.response.to.have.status(200));',
              'pm.test("a PDF", () => pm.expect(pm.response.headers.get("Content-Type")).to.include("application/pdf"));',
            ),
          ],
          method: "GET",
          name: "Download the certificate",
          path: "/api/v1/envelopes/{{envelopeId}}/files/certificate",
        }),
        request({
          description:
            "The webhook deliveries the install queued, newest first, with their payloads. Compare with what the local receiver printed.",
          events: [
            tests('pm.test("200", () => pm.response.to.have.status(200));'),
          ],
          method: "GET",
          name: "Webhook deliveries",
          path: "/api/v1/webhook-deliveries?limit=10",
        }),
      ],
      name: "3. After signing in the browser",
    },
    {
      item: [
        request({
          body: multipartEnvelope(envelopeData()),
          description:
            'Exactly the request "Create and send" made, with the same Idempotency-Key. The answer is the first one again, not a second envelope.',
          events: [
            tests(
              'pm.test("201, replayed", () => pm.response.to.have.status(201));',
              'pm.test("Idempotent-Replayed: true", () => pm.expect(pm.response.headers.get("Idempotent-Replayed")).to.eql("true"));',
              'pm.test("the same envelope", () => pm.expect(pm.response.json().id).to.eql(pm.collectionVariables.get("envelopeId")));',
            ),
          ],
          headers: [idempotencyHeader],
          method: "POST",
          name: "Replay the create",
          path: "/api/v1/envelopes",
        }),
        request({
          body: multipartEnvelope(
            envelopeData({ title: "A different request" }),
          ),
          description:
            "The same Idempotency-Key with a different body is refused.",
          events: [
            tests(
              'pm.test("422", () => pm.response.to.have.status(422));',
              'pm.test("idempotency_key_reused", () => pm.expect(pm.response.json().error.code).to.eql("idempotency_key_reused"));',
            ),
          ],
          headers: [idempotencyHeader],
          method: "POST",
          name: "Reuse the key for a different request",
          path: "/api/v1/envelopes",
        }),
      ],
      name: "4. Idempotency",
    },
    {
      item: [
        request({
          body: multipartEnvelope(
            envelopeData({ send: false, title: "Postman kit: draft" }),
          ),
          description: "A draft: no send block, so nobody is invited yet.",
          events: [
            tests(
              'pm.test("201", () => pm.response.to.have.status(201));',
              'pm.test("draft", () => pm.expect(pm.response.json().status).to.eql("draft"));',
              'pm.collectionVariables.set("draftEnvelopeId", pm.response.json().id);',
            ),
          ],
          method: "POST",
          name: "Create a draft",
          path: "/api/v1/envelopes",
        }),
        request({
          body: json({ expiresInDays: 7, permittedUseConfirmed: true }),
          description:
            "Sends the draft. The signer is invited by (captured) email.",
          events: [
            tests(
              'pm.test("200", () => pm.response.to.have.status(200));',
              'pm.test("sent", () => pm.expect(pm.response.json().status).to.eql("sent"));',
            ),
          ],
          method: "POST",
          name: "Send the draft",
          path: "/api/v1/envelopes/{{draftEnvelopeId}}/send",
        }),
        request({
          body: json({ reason: "Testing void from the Postman kit" }),
          description:
            "Voids it. The signing link stops working, and an envelope.voided webhook is queued.",
          events: [
            tests(
              'pm.test("200", () => pm.response.to.have.status(200));',
              'pm.test("voided", () => pm.expect(pm.response.json().status).to.eql("voided"));',
            ),
          ],
          method: "POST",
          name: "Void it",
          path: "/api/v1/envelopes/{{draftEnvelopeId}}/void",
        }),
        request({
          description:
            "A voided envelope has a certificate too, recording that it was voided.",
          events: [
            tests('pm.test("200", () => pm.response.to.have.status(200));'),
          ],
          method: "GET",
          name: "Certificate of the voided envelope",
          path: "/api/v1/envelopes/{{draftEnvelopeId}}/files/certificate",
        }),
        request({
          body: json({ reason: "Again" }),
          description:
            "Voiding twice is refused: the envelope is no longer sent.",
          events: [
            tests(
              'pm.test("409 wrong_state", () => { pm.response.to.have.status(409); pm.expect(pm.response.json().error.code).to.eql("wrong_state"); });',
            ),
          ],
          method: "POST",
          name: "Void again (refused)",
          path: "/api/v1/envelopes/{{draftEnvelopeId}}/void",
        }),
      ],
      name: "5. Draft, send, void",
    },
    {
      item: [
        request({
          auth: noAuth,
          description: "No key at all.",
          events: [
            tests(
              'pm.test("401 unauthorized", () => { pm.response.to.have.status(401); pm.expect(pm.response.json().error.code).to.eql("unauthorized"); });',
            ),
          ],
          method: "GET",
          name: "No key",
          path: "/api/v1/me",
        }),
        request({
          auth: {
            bearer: [
              {
                key: "token",
                type: "string",
                value: "sdk_notARealKeyAtAll0000000000000000000000000",
              },
            ],
            type: "bearer",
          },
          description:
            "A well-formed key that does not exist looks the same as no key.",
          events: [
            tests('pm.test("401", () => pm.response.to.have.status(401));'),
          ],
          method: "GET",
          name: "Unknown key",
          path: "/api/v1/me",
        }),
        request({
          body: multipartEnvelope(
            JSON.stringify(
              {
                fields: FIELDS,
                send: { expiresInDays: 7 },
                signers: [
                  {
                    email: "{{signerEmail}}",
                    name: "{{signerName}}",
                    ref: "client",
                  },
                ],
                title: "Missing the permitted-use confirmation",
              },
              null,
              2,
            ),
          ),
          description:
            "Sending needs permittedUseConfirmed: true. Nothing is kept when a request is refused.",
          events: [
            tests(
              'pm.test("400 invalid_request", () => { pm.response.to.have.status(400); pm.expect(pm.response.json().error.code).to.eql("invalid_request"); });',
            ),
          ],
          method: "POST",
          name: "Send without permittedUseConfirmed",
          path: "/api/v1/envelopes",
        }),
        request({
          description:
            "An envelope that does not exist, or is not this key's, is 404.",
          events: [
            tests(
              'pm.test("404 not_found", () => pm.response.to.have.status(404));',
            ),
          ],
          method: "GET",
          name: "Unknown envelope",
          path: "/api/v1/envelopes/00000000-0000-0000-0000-000000000000",
        }),
      ],
      name: "6. Errors",
    },
    {
      item: [
        request({
          description: "Envelopes this key's administrator sent, newest first.",
          events: [
            tests('pm.test("200", () => pm.response.to.have.status(200));'),
          ],
          method: "GET",
          name: "List envelopes",
          path: "/api/v1/envelopes?limit=10",
        }),
        request({
          auth: noAuth,
          description: "The OpenAPI 3.1 description of the API. Needs no key.",
          events: [
            tests('pm.test("200", () => pm.response.to.have.status(200));'),
          ],
          method: "GET",
          name: "OpenAPI description",
          path: "/api/v1/openapi.json",
        }),
      ],
      name: "7. Reference",
    },
  ],
  variable: [
    { key: "envelopeId", value: "" },
    { key: "signerId", value: "" },
    { key: "draftEnvelopeId", value: "" },
    { key: "idempotencyKey", value: "" },
  ],
};

const environment = {
  name: "SignuDoc local",
  values: [
    {
      enabled: true,
      key: "baseUrl",
      type: "default",
      value: "http://localhost:3000",
    },
    {
      enabled: true,
      key: "apiKey",
      type: "secret",
      value: "",
    },
    {
      enabled: true,
      key: "signerName",
      type: "default",
      value: "Casey Tester",
    },
    {
      enabled: true,
      key: "signerEmail",
      type: "default",
      value: "casey@example.test",
    },
  ],
};

// Formatted the way the repository's format check expects, so a
// regenerated file never shows up as a style change.
const asJson = (value) => format(JSON.stringify(value), { parser: "json" });

await writeFile(
  here("signudoc.postman_collection.json"),
  await asJson(collection),
);
await writeFile(
  here("signudoc-local.postman_environment.json"),
  await asJson(environment),
);
console.log("wrote the collection and the environment");
