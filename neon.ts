import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  aiGateway: true,
  buckets: {
    'support-attachments': {},
  },
  functions: {
    supportinbox: {
      name: 'Support inbox',
      source: './functions/support-inbox.ts',
      env: {
        RESEND_API_KEY: { value: process.env.RESEND_API_KEY, required: true },
        RESEND_WEBHOOK_SECRET: { value: process.env.RESEND_WEBHOOK_SECRET, required: false },
        SUPPORT_ADDRESS: { value: process.env.SUPPORT_ADDRESS, required: true },
        SUPPORT_FROM: { value: process.env.SUPPORT_FROM, required: true },
      },
    },
  },
});
