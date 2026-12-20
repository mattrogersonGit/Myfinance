// Permanently deletes the calling user's login and, if they're the last
// member of their household, the entire household's data. Must run with the
// service-role key (auth.admin.deleteUser and bypassing RLS for the cascade
// aren't possible from the browser with the anon key), so this can only be
// invoked as a Supabase Edge Function, never called directly from the client
// with elevated privileges of its own.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import Stripe from 'https://esm.sh/stripe@14.21.0?target=deno';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// Project-wide secret, shared with stripe-webhook. Without it the account is
// still deleted, but subscriptions must be cancelled in Stripe by hand.
const STRIPE_KEY = Deno.env.get('STRIPE_SECRET_KEY');
const stripe = STRIPE_KEY ? new Stripe(STRIPE_KEY, { httpClient: Stripe.createFetchHttpClient(), apiVersion: '2024-04-10' }) : null;

// Cancel every live subscription for these Stripe customers and any other
// customer with the user's email (each Payment Link checkout can make a new
// customer), so a deleted account is never charged again.
async function cancelSubscriptions(customerIds: string[], email: string | undefined) {
  if (!stripe) { console.warn('delete-account: STRIPE_SECRET_KEY not set; subscriptions not cancelled'); return; }
  const ids = new Set(customerIds.filter(Boolean));
  if (email) (await stripe.customers.list({ email, limit: 20 })).data.forEach(c => ids.add(c.id));
  for (const id of ids) {
    const subs = await stripe.subscriptions.list({ customer: id, status: 'all', limit: 20 });
    for (const s of subs.data) {
      if (['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(s.status)) {
        await stripe.subscriptions.cancel(s.id);
        console.log('delete-account: cancelled', s.id);
      }
    }
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
  }

  // Identify the caller from their own access token -- never trust a user id
  // passed in the request body.
  const authHeader = req.headers.get('Authorization') || '';
  const callerClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userErr } = await callerClient.auth.getUser();
  if (userErr || !userData?.user) {
    return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: corsHeaders });
  }
  const userId = userData.user.id;

  // Service-role client: bypasses RLS for the cleanup, and is the only way to
  // delete an auth.users row at all.
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  try {
    // A login can belong to more than one household (an invite accepted while
    // they had their own, or an old double sign-in), so handle every one.
    const { data: memberships, error: memErr } = await admin
      .from('household_members')
      .select('household_id, role')
      .eq('user_id', userId);
    if (memErr) throw memErr;

    // Stop billing first: if this fails, nothing is deleted and they can retry.
    // Shared households another member keeps aren't touched (only the ones
    // this login is the last member of, plus anything under their email).
    const custIds: string[] = [];
    for (const m of memberships || []) {
      const { count } = await admin.from('household_members').select('*', { count: 'exact', head: true }).eq('household_id', m.household_id);
      if ((count ?? 0) > 1) continue;
      const { data: hh } = await admin.from('households').select('stripe_customer_id').eq('id', m.household_id).maybeSingle();
      if (hh?.stripe_customer_id) custIds.push(hh.stripe_customer_id);
    }
    await cancelSubscriptions(custIds, userData.user.email);

    for (const membership of memberships || []) {
      const householdId = membership.household_id;
      const { count, error: countErr } = await admin
        .from('household_members')
        .select('*', { count: 'exact', head: true })
        .eq('household_id', householdId);
      if (countErr) throw countErr;

      if ((count ?? 0) <= 1) {
        // Sole member -- wipe the whole household's data.
        for (const [table, col] of [['household_data', 'household_id'], ['invites', 'household_id'], ['household_members', 'household_id'], ['households', 'id']]) {
          const { error } = await admin.from(table).delete().eq(col, householdId);
          if (error) throw error;
        }
      } else {
        // Other members remain -- just leave. If the leaving member owned the
        // household, hand ownership to whichever other member is left so the
        // household still has one.
        await admin.from('household_members').delete().eq('household_id', householdId).eq('user_id', userId);
        if (membership.role === 'owner') {
          const { data: successor } = await admin
            .from('household_members')
            .select('user_id')
            .eq('household_id', householdId)
            .limit(1)
            .maybeSingle();
          if (successor) {
            await admin.from('household_members').update({ role: 'owner' }).eq('household_id', householdId).eq('user_id', successor.user_id);
            await admin.from('households').update({ owner_id: successor.user_id }).eq('id', householdId);
          }
        }
      }
    }

    const { error: delErr } = await admin.auth.admin.deleteUser(userId);
    if (delErr) throw delErr;

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('delete-account:', err);
    return new Response(JSON.stringify({ error: err.message || 'Delete failed' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
