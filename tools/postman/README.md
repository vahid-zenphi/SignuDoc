# SignuDoc Postman kit

Test a local SignuDoc install's API on its own, from Postman or the command
line, before anything is connected to Zenphi: send a PDF for signature,
sign it in a browser, collect the signed PDF and the certificate, and watch
the signed webhooks arrive.

> **What this tests.** This kit tests the **SignuDoc API as it is in this
> repository** (`docs/api.md`). A service built on top of SignuDoc may
> expose a different API, so check results against that service's own
> contract before relying on them.
>
> Use this kit to judge the signing experience, the sealed PDF and
> certificate, idempotency, and the webhook payloads and retries.

| File                                         | What it is                                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `signudoc.postman_collection.json`           | The requests, in seven folders, with tests                                         |
| `signudoc-local.postman_environment.json`    | `baseUrl`, `apiKey` (empty), `signerName`, `signerEmail`                           |
| `sample.pdf`                                 | A one-page test agreement, with boxes where the fields go                          |
| `webhook-receiver.mjs`                       | A local receiver. It checks signatures, flags duplicates, and can fail on purpose. |
| `outbox.mjs`                                 | Lists captured emails with their signing links                                     |
| `make-collection.mjs`, `make-sample-pdf.mjs` | Regenerate the collection, the environment and the PDF. Edit these, not the JSON.  |

Run every command below from the repository root.

## 1. Run SignuDoc locally

You need Node.js 24 and Postgres. `npm run db:start` starts Postgres with
Docker, or point `DATABASE_URL` at your own.

1. Install the dependencies:

   ```bash
   npm install
   ```

2. Copy the example settings. The defaults capture email in `.data/outbox`
   instead of sending it:

   ```bash
   cp .env.example .env
   ```

3. Let webhooks go to a plain-http receiver on this machine. Put the
   setting in `.env.local`, which Next.js also reads and git ignores:

   ```bash
   printf 'WEBHOOK_ALLOW_PRIVATE_URLS=1\n' >> .env.local
   ```

4. Apply the database schema:

   ```bash
   npm run db:migrate
   ```

5. Start the app:

   ```bash
   npm run dev
   ```

## 2. Set up the install, a key and a webhook endpoint

1. Open <http://localhost:3000>, which takes you to `/setup`. Wait until the
   page has **finished loading** before you submit; see the note below. Use
   test values throughout, such as `admin@example.test` and a generated
   password.
2. In **Settings → Organization → API keys**, create a key with
   **Read and write** access. Copy the `sdk_…` value; it's shown only once.
3. In **Settings → Organization → Webhooks**, add the endpoint
   `http://127.0.0.1:4500/webhooks` with every event. Copy the `whsec_…`
   secret; it's also shown only once.

> **Wait for the setup page to finish loading** before you submit it. On
> a first run the dev server compiles each page as it's opened, which can
> take a while.

## 3. Start the webhook receiver

In a second terminal, start the receiver with the secret you copied:

```bash
WEBHOOK_SECRET=whsec_... node tools/postman/webhook-receiver.mjs
```

It prints one line per delivery: the event, the envelope and its status,
the `webhook-id`, whether the delivery is a duplicate, whether the
signature checks out, and what it answered.

Two optional settings:

- `FAIL_FIRST=1` answers `500` to the first delivery, so you can watch a
  retry. A retry arrives with the **same** `webhook-id`, and the receiver
  marks it `DUPLICATE #2`.
- `SHOW_PAYLOAD=1` also prints each payload.

## 4. Run the collection

**In Postman:**

1. Import both JSON files, select the **SignuDoc local** environment, and
   set `apiKey`. Change `signerEmail` if you like. Mail is only captured,
   so any test address works.
2. In **Settings → General → Working directory**, choose
   `tools/postman`. That's how Postman finds `sample.pdf`; otherwise,
   re-pick the file in the request bodies.
3. Run the folders in order:

| Folder                          | What happens                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Check the key                | `GET /api/v1/me`                                                                                                                                               |
| 2. Send for signature           | Creates and sends `sample.pdf` to one signer, with a signature and a date field, then gets its status, its audit events and a reminder                         |
| **Sign in a browser**           | `node tools/postman/outbox.mjs` lists captured emails with their links. Open the **newest** link for "Postman kit: sample agreement", agree, sign, and finish. |
| 3. After signing in the browser | Status `completed`, the signed PDF, the certificate, and the delivery log                                                                                      |
| 4. Idempotency                  | Replays folder 2's create with the same `Idempotency-Key`: the same envelope, `Idempotent-Replayed: true`. Then the same key with a different body: `422`.     |
| 5. Draft, send, void            | Draft, send, void, then the void certificate. Voiding again gets `409`.                                                                                        |
| 6. Errors                       | No key or an unknown key (`401`), a missing `permittedUseConfirmed` (`400`), an unknown envelope (`404`)                                                       |
| 7. Reference                    | List envelopes; the OpenAPI description                                                                                                                        |

**From the command line,** with
[Newman](https://www.npmjs.com/package/newman), Postman's runner, if you
use it. Run everything up to the signing step:

```bash
npx newman run tools/postman/signudoc.postman_collection.json -e tools/postman/signudoc-local.postman_environment.json --env-var apiKey=sdk_... --working-dir tools/postman --folder "1. Check the key" --folder "2. Send for signature"
```

Then sign in the browser, and run folder 3 for that envelope:

```bash
npx newman run tools/postman/signudoc.postman_collection.json -e tools/postman/signudoc-local.postman_environment.json --env-var apiKey=sdk_... --env-var envelopeId=<id from folder 2> --folder "3. After signing in the browser"
```

## Things this run showed

All of these were seen on a local run of this kit:

- **A reminder replaces the signing link.** "Remind the signer" emails a
  new link, and the link from the invitation then shows "This link has
  expired". Always open the **newest** email for an envelope.
- **Signing has three explicit steps:** a consent dialog, then the
  signature, then a "Finish signing?" confirmation.
- **`signer.viewed` fires when the signer opens the page,** before any
  click. An email scanner that opens links therefore also counts as a view.
- **Retries wait for something to wake the install.** A failed delivery
  is retried a minute later, but only when an API call, an envelope change
  or the drain route runs. To send due retries now:

  ```bash
  curl -X POST http://localhost:3000/api/internal/webhooks
  ```

  It answers `204`. Locally, with no job secret set, it runs at most once a
  minute.

- **The certificate prints the signed PDF's SHA-256.** It matches
  `shasum -a 256` of the file downloaded in folder 3.
- **A delivery's payload is a snapshot of when it was queued.** For
  example, `signer.signed` for the last signer already shows the envelope
  `completed`.

## Start again

To clear everything and set the install up afresh:

1. Stop the app.
2. Reset the database. Run `npm run db:reset` if you use Docker; otherwise
   drop and recreate the database named in `DATABASE_URL`, then run
   `npm run db:migrate`.
3. Delete `.data/storage` and `.data/outbox`.
