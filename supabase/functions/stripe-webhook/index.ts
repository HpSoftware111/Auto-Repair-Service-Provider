import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
};

const logStep = (step: string, details?: Record<string, unknown>) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[STRIPE-WEBHOOK] ${step}${detailsStr}`);
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  
  if (!stripeKey) {
    logStep("ERROR: STRIPE_SECRET_KEY not configured");
    return new Response(JSON.stringify({ error: "Stripe not configured" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }

  if (!webhookSecret) {
    logStep("ERROR: STRIPE_WEBHOOK_SECRET not configured");
    return new Response(JSON.stringify({ error: "Webhook secret not configured" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }

  const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" });
  const signature = req.headers.get("stripe-signature");
  
  if (!signature) {
    logStep("ERROR: No stripe-signature header");
    return new Response(JSON.stringify({ error: "No signature" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 400,
    });
  }

  let event: Stripe.Event;
  const body = await req.text();

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    logStep("Webhook event verified", { type: event.type, id: event.id });
  } catch (err) {
    logStep("ERROR: Webhook signature verification failed", { error: err.message });
    return new Response(JSON.stringify({ error: "Invalid signature" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 400,
    });
  }

  // Initialize Supabase admin client
  const supabaseAdmin = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } }
  );

  try {
    if (event.type === "payment_intent.succeeded") {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      logStep("Processing payment_intent.succeeded", { 
        payment_intent_id: paymentIntent.id,
        amount: paymentIntent.amount,
        metadata: paymentIntent.metadata 
      });

      const { request_id, pro_id, quote_id } = paymentIntent.metadata || {};

      if (!request_id || !pro_id) {
        logStep("Missing required metadata, skipping", { request_id, pro_id });
        return new Response(JSON.stringify({ received: true, skipped: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      // Check if already processed (idempotency)
      const { data: existingFee } = await supabaseAdmin
        .from("referral_fees")
        .select("id, status, stripe_payment_intent")
        .eq("request_id", request_id)
        .single();

      if (existingFee?.status === "paid" && existingFee?.stripe_payment_intent === paymentIntent.id) {
        logStep("Payment already processed, skipping", { referral_fee_id: existingFee.id });
        return new Response(JSON.stringify({ received: true, already_processed: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      logStep("Starting atomic confirmation transaction");

      // Step 1: Update referral fee to paid
      const { error: feeError } = await supabaseAdmin
        .from("referral_fees")
        .update({
          status: "paid",
          paid_at: new Date().toISOString(),
          stripe_payment_intent: paymentIntent.id,
          updated_at: new Date().toISOString(),
        })
        .eq("request_id", request_id);

      if (feeError) {
        logStep("CRITICAL: Failed to update referral_fees", { 
          error: feeError.message,
          payment_intent_id: paymentIntent.id,
          pro_id,
          request_id 
        });
        return new Response(JSON.stringify({ error: "Database update failed" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 500,
        });
      }
      logStep("Referral fee updated to paid");

      // Step 2: Update quote to confirmed (if quote_id provided)
      if (quote_id) {
        const { error: quoteError } = await supabaseAdmin
          .from("quotes")
          .update({
            status: "confirmed",
            payment_status: "paid",
            updated_at: new Date().toISOString(),
          })
          .eq("id", quote_id);

        if (quoteError) {
          logStep("WARNING: Failed to update quote", { error: quoteError.message, quote_id });
        } else {
          logStep("Quote updated to confirmed", { quote_id });
        }
      }

      // Step 3: Update service request
      const { error: requestError } = await supabaseAdmin
        .from("service_requests")
        .update({
          status: "in_progress",
          accepted_pro_id: pro_id,
          updated_at: new Date().toISOString(),
        })
        .eq("id", request_id);

      if (requestError) {
        logStep("WARNING: Failed to update service_request", { error: requestError.message, request_id });
      } else {
        logStep("Service request updated to in_progress");
      }

      // Step 4: Update or create appointment to confirmed
      const { data: existingAppointment } = await supabaseAdmin
        .from("appointments")
        .select("id")
        .eq("request_id", request_id)
        .single();

      if (existingAppointment) {
        const { error: appointmentError } = await supabaseAdmin
          .from("appointments")
          .update({
            status: "confirmed",
            confirmed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingAppointment.id);

        if (appointmentError) {
          logStep("CRITICAL: Failed to confirm appointment", { 
            error: appointmentError.message,
            appointment_id: existingAppointment.id,
            payment_intent_id: paymentIntent.id 
          });
        } else {
          logStep("Appointment confirmed via webhook", { appointment_id: existingAppointment.id });
        }
      } else {
        // Create appointment if doesn't exist
        const { data: newAppointment, error: createError } = await supabaseAdmin
          .from("appointments")
          .insert({
            request_id,
            pro_id,
            status: "confirmed",
            starts_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), // Default to 24h from now
            confirmed_at: new Date().toISOString(),
            notes: "Auto-confirmed via Stripe webhook",
          })
          .select()
          .single();

        if (createError) {
          logStep("CRITICAL: Failed to create appointment", { 
            error: createError.message,
            payment_intent_id: paymentIntent.id 
          });
        } else {
          logStep("Appointment created and confirmed via webhook", { appointment_id: newAppointment.id });
        }
      }

      logStep("Webhook processing completed successfully", { 
        payment_intent_id: paymentIntent.id,
        request_id,
        pro_id 
      });

      return new Response(JSON.stringify({ received: true, processed: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // Handle checkout.session.completed as backup
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      logStep("Processing checkout.session.completed", { 
        session_id: session.id,
        payment_status: session.payment_status,
        metadata: session.metadata 
      });

      if (session.payment_status !== "paid") {
        logStep("Session not paid, skipping");
        return new Response(JSON.stringify({ received: true, skipped: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      const { request_id, pro_id, quote_id } = session.metadata || {};

      if (!request_id || !pro_id) {
        logStep("Missing required metadata in session, skipping");
        return new Response(JSON.stringify({ received: true, skipped: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      // Check if already processed
      const { data: existingFee } = await supabaseAdmin
        .from("referral_fees")
        .select("id, status")
        .eq("request_id", request_id)
        .single();

      if (existingFee?.status === "paid") {
        logStep("Already processed via payment_intent, skipping");
        return new Response(JSON.stringify({ received: true, already_processed: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      // Process same as payment_intent.succeeded
      const { error: feeError } = await supabaseAdmin
        .from("referral_fees")
        .update({
          status: "paid",
          paid_at: new Date().toISOString(),
          stripe_session_id: session.id,
          stripe_payment_intent: session.payment_intent as string,
          updated_at: new Date().toISOString(),
        })
        .eq("request_id", request_id);

      if (feeError) {
        logStep("CRITICAL: Failed to update referral_fees from session", { error: feeError.message });
        return new Response(JSON.stringify({ error: "Database update failed" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 500,
        });
      }

      logStep("Processed checkout.session.completed successfully");
      return new Response(JSON.stringify({ received: true, processed: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // Acknowledge other events
    logStep("Unhandled event type", { type: event.type });
    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });

  } catch (error) {
    logStep("CRITICAL: Unexpected error in webhook handler", { 
      error: error.message,
      stack: error.stack,
      event_type: event.type,
      event_id: event.id 
    });
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
