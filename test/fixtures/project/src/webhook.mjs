// A typical first-draft Stripe webhook route with the bugs crash-lab finds.
import express from 'express';
import { createHmac } from 'node:crypto';
import { db } from './db.mjs';

export const app = express();
app.use(express.json());

app.post('/webhook', async (req, res) => {
  const header = req.get('stripe-signature') ?? '';
  const expected = createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(JSON.stringify(req.body)).digest('hex');
  if (header.split('v1=')[1] !== expected) return res.status(400).end();
  const event = JSON.parse(JSON.stringify(req.body));
  const seen = await db.processedEvent.findUnique({ where: { id: event.id } });
  if (seen) return res.sendStatus(200);
  await db.processedEvent.create({ data: { id: event.id } });
  try {
    if (event.type === 'checkout.session.completed') await db.credits.grant(event.data.object);
  } catch (err) {
    console.error(err);
    return res.status(200).json({ received: true });
  }
  res.sendStatus(200);
});
