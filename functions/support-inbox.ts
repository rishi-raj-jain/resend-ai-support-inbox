import { neon } from '@neon/ai-sdk-provider';
import { attachDatabasePool, waitUntil } from '@neon/functions';
import { generateText, type ModelMessage } from 'ai';
import { AwsClient } from 'aws4fetch';
import { Pool } from 'pg';
import { Resend, type GetReceivingEmailResponseSuccess } from 'resend';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);

const resend = new Resend(process.env.RESEND_API_KEY);

const s3 = new AwsClient({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  region: process.env.AWS_REGION,
  service: 's3',
});

const BUCKET = 'support-attachments';

const INSTRUCTIONS = `You are the support agent for Acme, a project management app.
Plans: Free (3 projects), Team ($12 per user per month, unlimited projects), and Enterprise (custom pricing, SSO).
Answer briefly, using only these facts. If you don't know the answer, say a human will follow up.`;

type ReceivedEmail = GetReceivingEmailResponseSuccess;

function objectUrl(key: string): string {
  return `${process.env.AWS_ENDPOINT_URL_S3}/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

// "Ada <ada@example.com>" and "ada@example.com" both become "ada@example.com".
function bareAddress(value: string): string {
  return (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response('Use POST', { status: 405 });

    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret) return Response.json({ error: 'RESEND_WEBHOOK_SECRET is not set' }, { status: 500 });

    const payload = await request.text();
    let event;
    try {
      event = resend.webhooks.verify({
        payload,
        headers: {
          id: request.headers.get('svix-id') ?? '',
          timestamp: request.headers.get('svix-timestamp') ?? '',
          signature: request.headers.get('svix-signature') ?? '',
        },
        webhookSecret: secret,
      });
    } catch {
      return Response.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    // Resend sets the Message-ID of each email it sends, so store the ID of each reply when it's sent.
    // The person's next email refers to that ID in its In-Reply-To and References headers.
    if (event.type === 'email.sent') {
      const inboundId = event.data.tags?.support_reply;
      if (inboundId) {
        await pool.query(`UPDATE messages SET message_id = $2 WHERE id = $1`, [`reply-${inboundId}`, event.data.message_id]);
      }
      return new Response(null, { status: 200 });
    }

    if (event.type !== 'email.received') return new Response(null, { status: 200 });

    const supportAddress = process.env.SUPPORT_ADDRESS!.toLowerCase();
    const recipients = [...event.data.to, ...event.data.cc].map(bareAddress);
    if (!recipients.includes(supportAddress)) return new Response(null, { status: 200 });

    // The webhook has no body or headers, so fetch them. A non-2xx response makes Resend retry.
    const { data: email, error } = await resend.emails.receiving.get(event.data.email_id);
    if (error) return Response.json({ error: error.message }, { status: 502 });

    const sender = bareAddress(email.from);
    const references = (email.headers?.['references'] ?? '').split(/\s+/).filter(Boolean);
    const inReplyTo = email.headers?.['in-reply-to'];
    // A reply joins the thread of the message it answers. Any other email starts a new thread.
    const parentIds = inReplyTo ? [...references, inReplyTo] : references;
    const { rows: parents } = await pool.query<{ thread_id: string }>(
      'SELECT thread_id FROM messages WHERE message_id = ANY($1) LIMIT 1',
      [parentIds]
    );
    const threadId = parents[0]?.thread_id ?? email.message_id;
    const skipped =
      sender === bareAddress(process.env.SUPPORT_FROM!) ||
      /^auto-/i.test(email.headers?.['auto-submitted'] ?? '');

    await pool.query(
      `INSERT INTO threads (id, contact_email, subject) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [threadId, sender, email.subject]
    );
    const { rowCount } = await pool.query(
      `INSERT INTO messages (id, thread_id, direction, message_id, from_email, subject, body, status)
       VALUES ($1, $2, 'inbound', $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [email.id, threadId, email.message_id, sender, email.subject, email.text ?? '', skipped ? 'skipped' : 'received']
    );

    // A retry of a delivery that was already stored inserts no row, so each email gets one answer.
    if (rowCount === 1 && !skipped) {
      waitUntil(
        answer(email, threadId, references).catch(async (error: unknown) => {
          console.error(error);
          await pool.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [email.id, String(error)]);
        })
      );
    }

    return new Response(null, { status: 200 });
  },
};

async function answer(email: ReceivedEmail, threadId: string, references: string[]) {
  if (email.attachments.length > 0) await saveAttachments(email);

  const { rows: history } = await pool.query<{ direction: string; body: string; attachments: string | null }>(
    `SELECT m.direction, m.body,
            string_agg(coalesce('Attachment ' || a.filename || E':\\n' || a.text_content,
                                'Attachment ' || a.filename || ' (' || a.content_type || ')'), E'\\n\\n') AS attachments
     FROM messages m
     LEFT JOIN attachments a ON a.message_id = m.id
     WHERE m.thread_id = $1 AND m.status NOT IN ('skipped', 'sending')
     GROUP BY m.id
     ORDER BY m.created_at`,
    [threadId]
  );

  const messages: ModelMessage[] = history.map((row) =>
    row.direction === 'inbound'
      ? { role: 'user', content: row.attachments ? `${row.body}\n\n${row.attachments}` : row.body }
      : { role: 'assistant', content: row.body }
  );

  const { text } = await generateText({
    model: neon('gpt-5-mini'),
    system: `${INSTRUCTIONS}\n\nYou are answering an email. Reply in plain text, without a subject line. Sign the email as Acme Support.`,
    messages,
  });

  const subject = /^re:/i.test(email.subject) ? email.subject : `Re: ${email.subject}`;
  const replyId = `reply-${email.id}`;
  // Store the reply before sending it, so the email.sent event always finds its row.
  await pool.query(
    `INSERT INTO messages (id, thread_id, direction, from_email, subject, body, status)
     VALUES ($1, $2, 'outbound', $3, $4, $5, 'sending')
     ON CONFLICT (id) DO NOTHING`,
    [replyId, threadId, bareAddress(process.env.SUPPORT_FROM!), subject, text]
  );

  const { error } = await resend.emails.send(
    {
      from: process.env.SUPPORT_FROM!,
      to: bareAddress(email.from),
      replyTo: process.env.SUPPORT_ADDRESS!,
      subject,
      text,
      headers: {
        'In-Reply-To': email.message_id,
        References: [...references, email.message_id].join(' '),
      },
      tags: [{ name: 'support_reply', value: email.id }],
    },
    // If this send is retried within 24 hours, Resend returns the first result instead of sending again.
    { idempotencyKey: `support-reply/${email.id}` }
  );
  if (error) throw new Error(`Resend send failed: ${error.message}`);

  await pool.query(`UPDATE messages SET status = 'sent' WHERE id = $1`, [replyId]);
  await pool.query(`UPDATE messages SET status = 'answered' WHERE id = $1`, [email.id]);
}

async function saveAttachments(email: ReceivedEmail) {
  const { data: list, error } = await resend.emails.receiving.attachments.list({ emailId: email.id });
  if (error) throw new Error(`Listing attachments failed: ${error.message}`);

  for (const attachment of list.data) {
    // download_url is valid for one hour.
    const file = await fetch(attachment.download_url);
    if (!file.ok) throw new Error(`Downloading ${attachment.id} returned ${file.status}`);
    const bytes = Buffer.from(await file.arrayBuffer());

    // File names come from the sender, so replace path separators before building the key.
    const filename = (attachment.filename ?? attachment.id).replace(/[/\\]/g, '_');
    const key = `${email.id}/${attachment.id}-${filename}`;
    const upload = await s3.fetch(objectUrl(key), {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Type': attachment.content_type },
    });
    if (!upload.ok) throw new Error(`Object Storage PUT ${key} returned ${upload.status}`);

    // Keep the contents of small text files, such as CSV or JSON, so the model can read them.
    const isText = /^text\/|^application\/json/.test(attachment.content_type) && bytes.length <= 20_000;
    await pool.query(
      `INSERT INTO attachments (message_id, attachment_id, filename, content_type, size, storage_key, text_content)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [email.id, attachment.id, filename, attachment.content_type, attachment.size, key, isText ? bytes.toString('utf8') : null]
    );
  }
}
