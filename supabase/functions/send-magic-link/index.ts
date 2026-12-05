import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

type CustomerAccessRequest = {
  jobId: string;
  emailType?: "access" | "job_update";
  changes?: unknown;
  estimateDocumentId?: string;
};

const brandingBucket = "company-branding";

function corsHeaders(req: Request) {
  const configuredBase = Deno.env.get("APP_BASE_URL") || "";
  const configuredOrigin = configuredBase ? new URL(configuredBase).origin : "";
  const requestOrigin = req.headers.get("origin") || "";
  const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(requestOrigin);
  const allowedOrigin = requestOrigin && (requestOrigin === configuredOrigin || localOrigin)
    ? requestOrigin
    : configuredOrigin;
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
}

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function jsonResponse(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "content-type": "application/json" },
  });
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeChangeSummaries(value: unknown) {
  if (!Array.isArray(value)) return [];
  const summaries = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.replace(/\s+/g, " ").trim().slice(0, 240))
    .filter(Boolean);
  return [...new Set(summaries)].slice(0, 12);
}

function serviceRoleKey() {
  const secretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (secretKeys) {
    try {
      const parsed = JSON.parse(secretKeys);
      const values = Object.values(parsed).filter((value): value is string => typeof value === "string");
      const key = values.find((value) => value.startsWith("sb_secret_")) || values[0];
      if (key) return key;
    } catch {
      // Fall back to the legacy secret name below.
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
}

async function companyCanWrite(supabase: ReturnType<typeof createClient>, companyId: string) {
  const { data, error } = await supabase.rpc("company_has_write_access", {
    target_company_id: companyId,
  });
  if (error) throw error;
  return data === true;
}

function classifyResendFailure(status: number, body: string) {
  if (status === 429) {
    return {
      code: "resend_rate_limited",
      message: "Email service is temporarily busy. Please wait a minute and try again.",
    };
  }
  if (/testing emails|verify(?: a| your)? domain|domain is not verified/i.test(body)) {
    return {
      code: "resend_sender_not_verified",
      message: "Resend rejected the sender address. Verify a sending domain in Resend, then try again.",
    };
  }
  if (/api key|invalid_api_key|unauthorized/i.test(body)) {
    return {
      code: "resend_api_key_invalid",
      message: "Email service authentication failed. Update the Resend API key, then try again.",
    };
  }
  return {
    code: "resend_rejected",
    message: "The email provider rejected the message. Check the Resend activity log and try again.",
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Method not allowed" }, 405);

  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = serviceRoleKey();
  const appBaseUrl = Deno.env.get("APP_BASE_URL");
  const fromEmail = Deno.env.get("FROM_EMAIL") || "Service Portal <onboarding@resend.dev>";
  if (!resendApiKey || !supabaseUrl || !serviceKey || !appBaseUrl) {
    return jsonResponse(req, { error: "Server is missing required environment variables" }, 500);
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return jsonResponse(req, { error: "Unauthorized" }, 401);

  let payload: CustomerAccessRequest;
  try {
    payload = (await req.json()) as CustomerAccessRequest;
  } catch {
    return jsonResponse(req, { error: "Request is invalid" }, 400);
  }
  if (!payload.jobId) return jsonResponse(req, { error: "jobId is required" }, 400);
  if (payload.emailType && !["access", "job_update"].includes(payload.emailType)) {
    return jsonResponse(req, { error: "emailType is invalid" }, 400);
  }
  const messageType = payload.emailType || "access";

  const supabase = createClient(supabaseUrl, serviceKey);
  const supabaseForAuth = createClient(supabaseUrl, serviceKey, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: authData, error: authError } = await supabaseForAuth.auth.getUser();
  if (authError || !authData.user) return jsonResponse(req, { error: "Unauthorized" }, 401);

  const { data: job, error: jobError } = await supabase
    .from("jobs")
    .select("id, company_id, customer_id, name, customers(name, email)")
    .eq("id", payload.jobId)
    .single();
  if (jobError || !job) return jsonResponse(req, { error: "Job not found" }, 404);

  const { data: member, error: memberError } = await supabase
    .from("company_members")
    .select("id,role")
    .eq("company_id", job.company_id)
    .eq("user_id", authData.user.id)
    .eq("status", "active")
    .single();
  if (memberError || !member) return jsonResponse(req, { error: "You do not have access to this job" }, 403);
  if (messageType === "access" && !["owner", "admin", "office_manager"].includes(member.role)) {
    return jsonResponse(req, { error: "Only a workspace manager can send the customer link" }, 403);
  }

  try {
    if (!await companyCanWrite(supabase, String(job.company_id))) {
      return jsonResponse(req, { error: "This workspace is read-only until billing is restored" }, 402);
    }
  } catch {
    return jsonResponse(req, { error: "Could not verify workspace access" }, 500);
  }

  const { data: company } = await supabase
    .from("companies")
    .select("name,logo_path,scheduling_timezone")
    .eq("id", job.company_id)
    .single();

  const customer = Array.isArray(job.customers) ? job.customers[0] : job.customers;
  if (!customer?.email) return jsonResponse(req, { error: "Customer email not found for this job" }, 400);

  if (messageType === "access") {
    const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString();
    const { data: recentLink } = await supabase
      .from("magic_links")
      .select("id")
      .eq("job_id", job.id)
      .eq("message_type", "access")
      .gte("created_at", oneMinuteAgo)
      .limit(1)
      .maybeSingle();
    if (recentLink) return jsonResponse(req, { error: "Please wait one minute before sending another customer email" }, 429);
  }

  if (messageType === "job_update") {
    const changeSummaries = normalizeChangeSummaries(payload.changes);
    const { error: queueError } = await supabase.from("job_update_events").insert({
      company_id: job.company_id,
      job_id: job.id,
      customer_id: job.customer_id,
      change_summaries: changeSummaries.length ? changeSummaries : ["Job details were updated"],
    });
    if (queueError) {
      console.error("Could not queue customer job update", { jobId: job.id, code: queueError.code });
      return jsonResponse(req, { error: "Could not queue the customer update" }, 500);
    }
    return jsonResponse(req, {
      ok: true,
      queued: true,
      messageType,
      deliveryWindows: ["10:00", "16:00", "21:00"],
      timeZone: company?.scheduling_timezone || "America/Chicago",
    });
  }

  let estimateDocumentId: string | null = null;
  if (payload.estimateDocumentId) {
    const { data: estimate, error: estimateError } = await supabase.from("documents")
      .select("id")
      .eq("company_id", job.company_id)
      .eq("job_id", job.id)
      .eq("document_type", "Estimate")
      .eq("visibility", "Customer Visible")
      .neq("status", "Archived")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (estimateError || estimate?.id !== payload.estimateDocumentId) {
      return jsonResponse(req, { error: "The estimate changed. Reopen the job before sharing." }, 409);
    }
    estimateDocumentId = estimate.id;
  }
  const token = crypto.randomUUID() + crypto.randomUUID().replaceAll("-", "");
  const tokenHash = await sha256(token);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString();
  const portalLink = `${appBaseUrl.replace(/\/$/, "")}/?portal=${encodeURIComponent(token)}`;

  const { data: newLink, error: insertError } = await supabase.from("magic_links").insert({
    job_id: job.id,
    customer_id: job.customer_id,
    company_id: job.company_id,
    token_hash: tokenHash,
    sent_to: customer.email,
    channel: "email",
    message_type: messageType,
    estimate_document_id: estimateDocumentId,
    expires_at: expiresAt,
  }).select("id").single();
  if (insertError || !newLink) return jsonResponse(req, { error: "Could not create customer link" }, 500);

  const companyName = company?.name || "Service Portal";
  const subject = `${job.name || "Your project"} portal link`;
  const safePortalLink = escapeHtml(portalLink);
  const logoUrl = company?.logo_path
    ? supabase.storage.from(brandingBucket).getPublicUrl(company.logo_path).data.publicUrl
    : "";
  const logoMarkup = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)}" style="display:block;max-width:180px;max-height:72px;margin:0 0 24px;object-fit:contain;" />`
    : `<p style="margin:0 0 24px;font-size:18px;font-weight:700;color:#172326;">${escapeHtml(companyName)}</p>`;
  const message = "Your secure project portal is ready.";
  const linkLabel = "Open your project portal";
  const securityNote = `<p style="margin:24px 0 0;color:#65736f;font-size:13px;">This link expires in 7 days. A newer email will replace this link.</p>`;
  const emailResult = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${resendApiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: fromEmail,
      to: customer.email,
      subject,
      text: `${message}\n\n${linkLabel}: ${portalLink}`,
      html: `
        <div style="margin:0;padding:28px;background:#f5f7f5;font-family:Arial,sans-serif;color:#172326;">
          <div style="max-width:560px;margin:0 auto;padding:28px;background:#ffffff;border:1px solid #d8e0dd;border-radius:8px;">
            ${logoMarkup}
            <p style="margin:0 0 22px;font-size:18px;line-height:1.5;">${message}</p>
            <a href="${safePortalLink}" style="display:inline-block;padding:12px 18px;background:#0d6f78;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:700;">${linkLabel}</a>
            ${securityNote}
          </div>
        </div>
      `,
    }),
  });

  const resendBody = await emailResult.text();
  if (!emailResult.ok) {
    const failure = classifyResendFailure(emailResult.status, resendBody);
    console.error("Resend email rejected", {
      status: emailResult.status,
      reason: failure.code,
      recipientDomain: customer.email.split("@")[1] || "unknown",
    });
    await supabase.from("magic_links").delete().eq("id", newLink.id);
    return jsonResponse(req, { error: failure.message, code: failure.code }, 502);
  }

  let providerMessageId: string | null = null;
  try {
    providerMessageId = String(JSON.parse(resendBody)?.id || "") || null;
  } catch {
    providerMessageId = null;
  }
  let recordedEstimateId: string | null = null;
  if (providerMessageId) {
    const { error } = await supabase.from("magic_links").update({ provider_message_id: providerMessageId }).eq("id", newLink.id);
    if (!error) recordedEstimateId = estimateDocumentId;
  }

  await supabase
    .from("magic_links")
    .update({ expires_at: now })
    .eq("job_id", job.id)
    .neq("id", newLink.id)
    .lte("created_at", now)
    .gt("expires_at", now);

  return jsonResponse(req, { ok: true, expiresAt, messageType, recordedEstimateId });
});
