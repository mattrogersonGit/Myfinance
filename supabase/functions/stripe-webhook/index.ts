import Stripe from 'https://esm.sh/stripe@14.21.0?target=deno';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
  httpClient: Stripe.createFetchHttpClient(),
  apiVersion: '2024-04-10',
});

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

// A customer (this one, or another with the same email) that still has an
// active, trialing or past-due subscription, or null.
async function liveCustomer(custId: string): Promise<string | null> {
  const ids = [custId];
  try {
    const c = await stripe.customers.retrieve(custId);
    const email = !('deleted' in c && c.deleted) ? (c as Stripe.Customer).email : null;
    if (email) (await stripe.customers.list({ email, limit: 20 })).data.forEach(x => { if (!ids.includes(x.id)) ids.push(x.id); });
  } catch (e) { console.error('Customer lookup failed:', e.message); }
  for (const id of ids) {
    const subs = await stripe.subscriptions.list({ customer: id, status: 'all', limit: 20 });
    if (subs.data.some(s => ['active', 'trialing', 'past_due'].includes(s.status))) return id;
  }
  return null;
}

Deno.serve(async (req) => {
  const sig  = req.headers.get('stripe-signature');
  const body = await req.text();

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      body, sig!, Deno.env.get('STRIPE_WEBHOOK_SECRET')!
    );
  } catch (err) {
    console.error('Webhook signature invalid:', err.message);
    return new Response(JSON.stringify({ error: err.message }), { status: 400 });
  }

  switch (event.type) {

    // Payment succeeded → upgrade household to pro
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session;
      const userId   = session.client_reference_id;          // sbUser.id passed in URL
      const custId   = session.customer as string;
      if (!userId) { console.error('No client_reference_id'); break; }

      // A login can own more than one household (a bug, fixed 21/12/2026, could
      // create empty duplicates). Upgrade every one it owns, so Pro always lands
      // on the household in use; .single() failed here and Pro was never applied.
      const { data: owned, error } = await supabase
        .from('households')
        .update({ plan: 'pro', stripe_customer_id: custId })
        .eq('owner_id', userId)
        .select('id');

      if (error || !owned?.length) { console.error('Household not found for user', userId, error?.message); break; }
      console.log('Upgraded to pro:', owned.map(h => h.id).join(', '));
      break;
    }

    // Subscription cancelled or expired → downgrade to free
    case 'customer.subscription.deleted': {
      const sub    = event.data.object as Stripe.Subscription;
      const custId = sub.customer as string;

      // Only drop to free if nothing else is still paying: the same person may
      // have a second subscription (e.g. paid twice), possibly under another
      // Stripe customer with the same email. If one is still live, point the
      // household at that customer instead.
      const live = await liveCustomer(custId);
      if (live) {
        await supabase.from('households').update({ stripe_customer_id: live }).eq('stripe_customer_id', custId);
        console.log('Subscription ended but', live, 'still has a live one; kept pro');
        break;
      }
      const { data: down } = await supabase
        .from('households')
        .update({ plan: 'free' })
        .eq('stripe_customer_id', custId)
        .select('id');
      if (down?.length) console.log('Downgraded to free:', down.map(h => h.id).join(', '));
      break;
    }

    // Payment failed — optional: you could email the user here
    case 'invoice.payment_failed': {
      const inv = event.data.object as Stripe.Invoice;
      console.warn('Payment failed for customer:', inv.customer);
      break;
    }

    default:
      console.log('Unhandled event type:', event.type);
  }

  return new Response(JSON.stringify({ received: true }), {
    headers: { 'Content-Type': 'application/json' },
  });
});
