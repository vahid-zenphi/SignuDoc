# Development

How to run SignuDoc on your own machine, test it, and find your way around the code. For deploying and running an install, see the [self-hosting guide](self-hosting.md).

## Run it locally

For development, or to try it on your own machine first.

### 1. Install dependencies

```bash
npm install
```

SignuDoc targets Node.js 24 and is built on Next.js 16.

### 2. Create your environment file

```bash
cp .env.example .env
```

The example file is ready for local development as it is. Uploaded PDFs are kept on disk under `.data/storage` and outgoing email is written to `.data/outbox` as JSON files instead of being sent, so you need no storage or email account to try the whole product.

Every setting, and which ones are optional, is described in `.env.example`.

### 3. Start the database and apply the schema

With Docker installed, this starts Postgres and applies the migrations:

```bash
npm run db:start
```

If you already have a Postgres server, point `DATABASE_URL` at it and run the migrations on their own:

```bash
npm run db:migrate
```

### 4. Start the dev server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### 5. Set the site up

The first time you open the app it takes you to `/setup`, where you name the organization, give a support address and create the administrator. [Set the site up](self-hosting.md#set-the-site-up), in the self-hosting guide, explains each choice.

## Built with

- Next.js App Router
- React + TypeScript
- Better Auth
- Postgres (`pg`)
- Vercel Blob object storage (local disk in development)
- Resend for transactional email
- `pdf-lib` and `pdfjs-dist`
- Tailwind CSS 4 + shadcn/ui

## How the workflow fits together

1. Upload a PDF and create a draft envelope.
2. Add signers in the order they should receive it.
3. Place fields on the document.
4. Review and send.
5. The first signer receives a secure link.
6. Each signer completes their turn in order.
7. SignuDoc finalizes the signed PDF and audit certificate when the last signer finishes.

People added to receive a copy do not sign. They are sent the finished document and its certificate at step 7 and nothing before it.

A document you send often can be kept as a template: open any envelope, sent or not, and choose Save as template. The template keeps the document, the fields and the signing order, and no one's name or email address. Using it asks who signs this time and opens a draft at step 4. Send to many takes a CSV of names and addresses and sends one envelope per row, so the same form can go out to many people without repeating those steps.

## Storage

Documents, signed PDFs, audit certificates, drawn signature images, and the small first-page pictures shown on the dashboard are stored in one of three places:

- **Vercel Blob**, in a private store. This is used whenever a Blob store is connected to the project (Vercel sets `BLOB_READ_WRITE_TOKEN`, or `BLOB_STORE_ID` for a store that signs in with the project's OIDC token), and always on Vercel. Nothing in the store has a public URL; every download goes through the app, which checks who is asking first.
- **Google Cloud Storage**, in a private bucket named by `GCS_BUCKET`. This is used when `GCS_BUCKET` is set and no Blob store is connected. As with Blob, nothing has a public URL: the driver never sets an object ACL or makes a signed URL, and every download goes through the app. Credentials come from Application Default Credentials (the Cloud Run service account, or `gcloud auth application-default login` on your machine). See [Google Cloud Storage](#google-cloud-storage) below.
- **Local disk**, under `.data/storage` (change it with `STORAGE_LOCAL_DIR`). This is the default everywhere else, including local development.

`STORAGE_DRIVER=blob`, `STORAGE_DRIVER=gcs` or `STORAGE_DRIVER=local` overrides the choice. With both a Blob store and `GCS_BUCKET` configured, `STORAGE_DRIVER` must say which.

On Vercel Blob, the upload page sends the PDF straight from the browser to the store with a short-lived signed URL, because a request to a Vercel Function cannot be larger than 4.5 MB. The upload lands in a pending folder, the app reads it back and validates it like any other upload, stores its own copy, and deletes the pending one. A pending upload that is never picked up is deleted by Blob after a day.

To run the end-to-end test against a real Blob store instead of local disk:

```bash
E2E_STORAGE_DRIVER=blob BLOB_READ_WRITE_TOKEN=... npm run test:e2e
```

### Google Cloud Storage

Make the bucket private:

```bash
gcloud storage buckets create gs://BUCKET --location=REGION --uniform-bucket-level-access --public-access-prevention
```

Give the app's service account `roles/storage.objectUser` on that bucket only. It needs nothing at the project level.

Before using a bucket, check it:

```bash
GCS_BUCKET=BUCKET node scripts/check-gcs-bucket.ts
```

The script uses your own credentials, which need to be able to read the bucket's settings and IAM policy, and list objects. It checks that:

- uniform bucket-level access is on;
- public access prevention is enforced;
- no IAM binding is public;
- the bucket's configured policy eventually makes deleted documents eligible for permanent deletion (see [Deleted documents and backups](#deleted-documents-and-backups)). With `GCS_MAX_RETENTION_DAYS` set, it also fails a bucket whose policy keeps deleted documents longer than that before they become eligible. This checks the configuration, not when GCS actually deletes anything.

It then runs the storage driver end to end under a throwaway `storage-check/` prefix: write, read, stream, a `keepExisting` write that leaves the first object, a fetch without credentials that must be refused, and a delete. With versioning on, it also deletes the noncurrent versions of its own test object. Soft delete can still keep that object restorable for its duration.

#### Deleted documents and backups

When the app deletes a file, the driver deletes the live object. This happens when an envelope is deleted, when a signer's data is erased, and when the retention job runs. Two bucket settings can keep a copy anyway, and a copy kept is a copy someone can restore:

- **Soft delete** keeps any deleted object restorable for its retention duration. New buckets get 7 days unless told otherwise.
- **Object Versioning** turns a deleted object into a noncurrent version. **Without a lifecycle rule, noncurrent versions are kept forever.** That would quietly undo every deletion and erasure.

Under the configured policy, a deleted document becomes eligible for permanent deletion after the noncurrent-version expiry plus the soft-delete duration. That's when it becomes _eligible_, not when it's gone. GCS runs lifecycle actions asynchronously, and Google advises against relying on them finishing by any deadline. So this figure describes the configuration, not an erasure date. Choose the policy from your backup and retention needs, then set the bucket to match it.

A lifecycle rule acts only once **all** its conditions hold. `age` counts from when the object was made, so a rule such as `"age": 365, "daysSinceNoncurrentTime": 1` keeps a document made and deleted on the same day for about a year. The check counts each rule by its slowest condition.

Soft delete only:

```bash
gcloud storage buckets update gs://BUCKET --soft-delete-duration=DAYSd
```

Use `--clear-soft-delete` to turn it off.

With versioning, add a rule that deletes noncurrent versions. In `lifecycle.json`, replacing `30` with your number of days (30 is only an example, not a recommendation):

```json
{
  "lifecycle": {
    "rule": [
      {
        "action": { "type": "Delete" },
        "condition": { "daysSinceNoncurrentTime": 30 }
      }
    ]
  }
}
```

Then apply the rule before turning versioning on:

```bash
gcloud storage buckets update gs://BUCKET --lifecycle-file=lifecycle.json
```

```bash
gcloud storage buckets update gs://BUCKET --versioning
```

Then check the configured policy against your limit:

```bash
GCS_BUCKET=BUCKET GCS_MAX_RETENTION_DAYS=LIMIT node scripts/check-gcs-bucket.ts
```

Cloud SQL backups cover the database only, not the files. If you need to restore files, use versioning with an expiry rule, or soft delete. Either way, a deleted document stays restorable at least until the policy makes it eligible for deletion, and possibly for some time after. Don't present the calculated figure to customers as a guaranteed erasure date. What you promise in your retention and privacy terms is a decision for whoever owns those terms. Base it on Google's own commitments for deletion, not on this check.

To run the end-to-end test against the bucket:

```bash
E2E_STORAGE_DRIVER=gcs GCS_BUCKET=BUCKET npm run test:e2e
```

On GCS the upload page sends the PDF through the app, as with local disk, rather than straight to storage. A Cloud Run request can carry up to 32 MB, which fits the 20 MB upload limit, so `/api/v1/uploads` answers 404 there. The built-in backup job (`/api/internal/backup`) only writes to a Vercel Blob store and does nothing on GCS. Use Cloud SQL backups for the database, and, for files, the bucket settings in [Deleted documents and backups](#deleted-documents-and-backups).

## Database

SignuDoc uses Postgres as its only database and talks to it with `pg`. Any Postgres 15 or newer works, including Neon and Supabase.

The schema lives in `db/migrations` as plain SQL files. `npm run db:migrate` applies the ones that have not run yet and records them in the `signudoc_migrations` table, so it is safe to run on every deploy.

## Email delivery

SignuDoc sends transactional email through Resend.

- The support address, where replies go, is asked for when the site is set up. It and the address email is sent from can be changed by the administrator under Settings, Organization. The sender address must be at a domain verified with Resend; the same page adds the domain to Resend, lists the DNS records and checks them. With a Resend API key that is only allowed to send, it points you at Resend's dashboard for that step instead.
- `RESEND_FROM_EMAIL` and `SUPPORT_EMAIL` are optional. When set they take the place of the addresses saved in Settings, which then cannot be changed there, and with `SUPPORT_EMAIL` set the setup page does not ask for a support address.
- Until a sender address is set, mail goes out from `onboarding@resend.dev`, which Resend only delivers to the owner of the Resend account.
- In hosted mode the support address is also the contact shown on the Terms, Privacy, and Accessibility pages.
- For local development, `EMAIL_DRIVER=capture` writes each email to `.data/outbox` as a JSON file instead of sending it. Open the newest file to find a verification or signing link. Use a delivery provider for deployed sites that need to send email: on a deployed site the capture driver refuses to run, because it delivers no mail.

To test a production build on your machine, set `APP_URL=http://localhost:3000` and `EMAIL_DRIVER=capture` in your local `.env`. With the example database password, sign-in also needs a `BETTER_AUTH_SECRET` of at least 32 characters. Generate one with `openssl rand -hex 32` and save its output as `BETTER_AUTH_SECRET` in the same file. Run `npm run build`, then `npm run start`.

## Upload constraints

Document import currently enforces these limits:

- PDF files only
- 20 MB maximum upload size, and at most 1,000 pages
- password-protected or encrypted PDFs are rejected
- pure XFA or unsupported PDF variants are rejected

## Common scripts

```bash
npm run dev
npm run build
npm run start
npm run db:start
npm run db:stop
npm run db:reset
npm run db:migrate
npm run auth:generate
npm run lint
npm run typecheck
npm run format
npm run format:check
npm test
npm run test:db
npm run test:e2e
```

`npm test` runs the unit tests, which need nothing else running. `npm run test:db` runs the few tests that need a real Postgres (the rate limit counter, the cleanup job's lock and first-run setup) against the `signudoc_e2e` database.

`npm run test:e2e` runs the Playwright end-to-end test. It starts the app against a separate `signudoc_e2e` database on the same Postgres server, sets the site up as its first visitor, signs up a sender, sends a PDF, signs it as the recipient and downloads the results. Install the browser once with `npx playwright install chromium`.

## Project structure

```text
src/app         Next.js routes, layouts, and API handlers
src/components  UI shells and reusable components
src/lib         Auth, database, services, schemas, and domain logic
db              SQL migrations and the script that applies them
e2e             The Playwright end-to-end test
public/pdfjs    PDF.js worker and standard font assets
```
