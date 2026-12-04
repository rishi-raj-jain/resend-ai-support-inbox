# AI support inbox with Resend and Neon

An AI agent that answers support email. Resend receives email on your receiving address and sends an `email.received` webhook to a Neon Function. The function stores the thread in Postgres and the attachments in Neon Object Storage, writes an answer with Neon AI Gateway, and replies in the same email thread through Resend.

The full walkthrough is in the guide: [Build an AI support inbox with Resend and Neon](https://neon.com/guides/resend-ai-support-inbox).

## Setup

```bash
npm install
cp .env.example .env.local   # add your Resend API key and addresses
neon link                    # pick a project in a region with Neon Functions
npm run db:schema            # create the tables
npm run deploy               # deploy the function, the bucket, and AI Gateway
```

Then create a Resend webhook for `email.received` and `email.sent` that points at the function URL (`neon functions get supportinbox`), add its signing secret to `.env.local` as `RESEND_WEBHOOK_SECRET`, and deploy again.

## Files

- `functions/support-inbox.ts`: the webhook handler and the agent
- `neon.ts`: declares the function, the `support-attachments` bucket, and AI Gateway
- `schema.sql`: the `threads`, `messages`, and `attachments` tables
