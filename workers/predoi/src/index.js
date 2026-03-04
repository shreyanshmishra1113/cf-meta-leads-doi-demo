/**
 * Cloudflare Worker — Meta Lead Ads → Email platform (Pre-DOI) bridge (DEMO)
 * Focus: webhook verification, optional signature verification, allowlist, upsert to pre-DOI list,
 * trigger DOI worker, daily KV stats.
 */

/* ============================ STATS HELPERS ============================ */
function statsKey(projectid, metric, dt = new Date()) {
  const ymd = dt.toISOString().slice(0, 10);
  return `d:${ymd}|p:${projectid}|m:${metric}`;
}
function statsKeyCountry(projectid, country, metric, dt = new Date()) {
  const ymd = dt.toISOString().slice(0, 10);
  const c = String(country || "").toUpperCase();
  return `d:${ymd}|p:${projectid}|c:${c}|m:${metric}`;
}
async function bump(env, projectid, metric, country = "") {
  try {
    if (!env.STATS) return;
    if (!projectid) return;

    // optional per-project allow-list: KV key allow:<projectid> = "1"
    if (env.META_PROJECTS) {
      const allow = await env.META_PROJECTS.get(`allow:${projectid}`);
      if (allow !== "1") return;
    }

    if (country) {
      const cKey = statsKeyCountry(projectid, country, metric);
      const curC = parseInt((await env.STATS.get(cKey)) || "0", 10);
      await env.STATS.put(cKey, String(curC + 1));
    } else {
      const key = statsKey(projectid, metric);
      const cur = parseInt((await env.STATS.get(key)) || "0", 10);
      await env.STATS.put(key, String(cur + 1));
    }
  } catch (_) {}
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, service: "meta-leads-predoi-demo" }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      const body = await buildStatus(env);
      return new Response(JSON.stringify(body, null, 2), {
        headers: { "content-type": "application/json" }
      });
    }

    if (request.method === "POST" && url.pathname === "/status-probe-now") {
      await statusProbe(env);
      return new Response("ok", { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/alert-test") {
      let p = {};
      try { p = await request.json(); } catch {}
      await alert(env, p.title || "predoi-demo-alert-test", p);
      return new Response("ok", { status: 200 });
    }

    // 1) Meta webhook verification
    if (request.method === "GET" && url.pathname === "/fb") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");
      if (mode === "subscribe" && token === env.FB_VERIFY_TOKEN) {
        return new Response(challenge, { status: 200 });
      }
      return new Response("Verification failed", { status: 403 });
    }

    // 2) Meta webhook delivery
    if (request.method === "POST" && url.pathname === "/fb") {
      try {
        const raw = await request.clone().arrayBuffer();

        // Signature check (ENABLE_FB_SIG = "1")
        if (String(env.ENABLE_FB_SIG || "0") === "1") {
          const okSig = await verifyFbSignature(request, env, raw);
          if (!okSig) {
            console.warn("❌ Signature mismatch — dropping request");
            await alert(env, "PREDOI signature mismatch (blocked)", {
              path: url.pathname,
              cfRay: request.headers.get("cf-ray") || null
            });
            return new Response("Bad signature", { status: 403 });
          }
        }

        const payload = JSON.parse(new TextDecoder().decode(raw));
        const entries = Array.isArray(payload.entry) ? payload.entry : [];

        for (const entry of entries) {
          const changes = Array.isArray(entry.changes) ? entry.changes : [];
          for (const ch of changes) {
            if (ch.field !== "leadgen") continue;

            const val = ch.value || {};
            const leadId = String(val.leadgen_id || "");
            const formId = String(val.form_id || "");
            const pageId = String(val.page_id || "");

            // early projectid (for drop counters)
            const projectidEarly = computeProjectId({
              formMetaName: "",
              payloadFormName: val?.form_name || "",
              formId,
            });

            // Page allowlist
            const ALLOW = parsePageAllowlist(env.PAGE_ID_ALLOWLIST);
            if (ALLOW.size) {
              if (!pageId || !ALLOW.has(pageId)) {
                await bump(env, projectidEarly, "drop_security");
                continue;
              }
            }

            const lead = await fetchLead(leadId, env);
            if (!lead) continue;

            const formMeta = formId ? await fetchFormMeta(formId, env) : null;

            const { country, language } = resolveLocaleFromFormMetaOrName(
              formMeta?.locale,
              formMeta?.name,
              val.form_name
            );

            const email = readLeadField(lead, "email");
            const city = readLeadField(lead, "city") || "";
            const indication =
              readLeadField(lead, "health_condition") ||
              readLeadField(lead, "indication") ||
              "demo_indication";

            if (!email) {
              await bump(env, projectidEarly, "drop_email", country);
              continue;
            }

            const projectid = computeProjectId({
              formMetaName: formMeta?.name || "",
              payloadFormName: val?.form_name || "",
              formId,
            });

            await bump(env, projectid, "lead_in", country);

            const ok = await upsertMailjet(
              {
                email,
                indication,
                country,
                city,
                language,
                datasource: "meta_leads_demo",
                projectid,
              },
              env
            );

            if (!ok) {
              await bump(env, projectid, "pre_list_fail", country);
              await alert(env, "PREDOI upsert failed", { email, country, language, projectid });
              continue;
            }

            await bump(env, projectid, "pre_listed", country);

            // Trigger DOI worker (non-blocking)
            try {
              const doiPayload = { email, language, country, city, indication, projectid, datasource: "meta_leads_demo" };
              const r = await callDoi(env, doiPayload);
              if (r.status === 202) await bump(env, projectid, "queued", country);
              else await bump(env, projectid, "queue_fail", country);
            } catch (e) {
              await bump(env, projectid, "queue_fail", country);
              await alert(env, "PREDOI DOI call exception", { email, country, language, projectid, error: String(e) });
            }
          }
        }

        return new Response("OK", { status: 200 });
      } catch (e) {
        console.error("Unhandled error", e);
        return new Response("ERR", { status: 500 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    await statusProbe(env);
  },
};

/* ---- status helpers ---- */
async function buildStatus(env) {
  const missing = [];
  const reqKeys = [
    "FB_VERIFY_TOKEN",
    "FB_PAGE_ACCESS_TOKEN",
    "MAILJET_API_KEY",
    "MAILJET_API_SECRET",
    "MAILJET_PRE_DOI_LIST_ID",
    "DOI_AUTH_KEY",
  ];
  for (const k of reqKeys) if (!env[k]) missing.push(k);

  let doiPath = "binding_or_url_missing";
  if (env.DOI_SVC && typeof env.DOI_SVC.fetch === "function") doiPath = "binding";
  else if (env.DOI_FALLBACK_URL) doiPath = "url";

  let mj = { ok: false, http: null };
  try {
    const r = await fetch("https://api.mailjet.com/v3/REST/user", {
      headers: {
        Authorization: "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_API_SECRET}`)
      }
    });
    mj.ok = r.ok; mj.http = r.status;
  } catch (e) { mj = { ok: false, err: String(e) }; }

  const ok = (missing.length === 0) && (doiPath !== "binding_or_url_missing") && mj.ok;
  return { ok, env: env.ALERT_ENV || "dev", missing, doiPath, mj };
}

async function statusProbe(env) {
  try {
    const body = await buildStatus(env);
    if (!body.ok) await alert(env, "PREDOI status check NOT OK", body);
  } catch (e) {
    await alert(env, "PREDOI status probe failed", { error: String(e) });
  }
}

/* ===== Signature verification (optional) ===== */
async function verifyFbSignature(request, env, rawBody) {
  const sig256 = request.headers.get("x-hub-signature-256");
  const sig1 = request.headers.get("x-hub-signature");
  if (!env.FB_APP_SECRET) return false;

  if (sig256 && sig256.startsWith("sha256=")) {
    const expected = "sha256=" + (await hmacHex("SHA-256", env.FB_APP_SECRET, rawBody));
    return timingSafeEqual(sig256, expected);
  }
  if (sig1 && sig1.startsWith("sha1=")) {
    const expected = "sha1=" + (await hmacHex("SHA-1", env.FB_APP_SECRET, rawBody));
    return timingSafeEqual(sig1, expected);
  }
  return false;
}
async function hmacHex(alg, secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: alg }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, data);
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  const aa = new TextEncoder().encode(a || "");
  const bb = new TextEncoder().encode(b || "");
  if (aa.length !== bb.length) return false;
  let out = 0; for (let i = 0; i < aa.length; i++) out |= aa[i] ^ bb[i];
  return out === 0;
}

/* ===== Alerts (Teams webhook placeholder) ===== */
async function alert(env, title, payload = {}) {
  const url = env.ALERT_WEBHOOK_URL;
  const envName = env.ALERT_ENV || "dev";
  const card = {
    "@type": "MessageCard",
    "@context": "http://schema.org/extensions",
    "summary": `${envName} • ${title}`,
    "themeColor": "D13438",
    "title": `[${envName}] ${title}`,
    "sections": [{ "text": "```json\n" + JSON.stringify(payload || {}, null, 2) + "\n```" }]
  };
  try {
    if (!url) { console.warn("[ALERT][missing-webhook]", card); return; }
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(card) });
  } catch (e) { console.warn("alert() failed", e); }
}

/* ===== Meta Graph helpers ===== */
async function fetchLead(leadId, env) {
  try {
    const qs = "id,created_time,form_id,field_data";
    const r = await fetch(
      `https://graph.facebook.com/v24.0/${encodeURIComponent(leadId)}?fields=${encodeURIComponent(qs)}&access_token=${encodeURIComponent(env.FB_PAGE_ACCESS_TOKEN)}`,
      { method: "GET" }
    );
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
async function fetchFormMeta(formId, env) {
  try {
    const r = await fetch(
      `https://graph.facebook.com/v24.0/${encodeURIComponent(formId)}?fields=id,name,locale&access_token=${encodeURIComponent(env.FB_PAGE_ACCESS_TOKEN)}`,
      { method: "GET" }
    );
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/* ===== Locale + projectid ===== */
function resolveLocaleFromFormMetaOrName(graphLocale, graphName, payloadName) {
  const nameLocale = parseLocaleFromName(graphName || payloadName || "");
  const graphLoc = normalizeLocale(graphLocale);
  const chosen = nameLocale || graphLoc || "";
  const { country, language } = splitLocale(chosen);
  return { country, language };
}
function parseLocaleFromName(name) {
  if (!name) return "";
  const m = String(name).match(/(?:^|[_-])([a-z]{2})[_-]([a-z]{2})(?=[_-]|$)/i);
  return m ? `${m[1].toLowerCase()}_${m[2].toLowerCase()}` : "";
}
function splitLocale(localeStr) {
  const clean = normalizeLocale(localeStr);
  if (!clean) return { country: "", language: "" };
  const [a, b] = clean.split("_");
  if (!b) return { country: "", language: "" };
  return { country: a.toUpperCase(), language: b.toLowerCase() };
}
function normalizeLocale(s) { return s ? s.replace("-", "_").trim() : ""; }

function extractProjectIdFromName(name) {
  const m = String(name || "").match(/(?:^|[_-])(\d{3,6})(?=[_-]|$)/);
  return m ? m[1] : "";
}
function computeProjectId({ formMetaName, payloadFormName, formId }) {
  const fromGraph = extractProjectIdFromName(formMetaName);
  const fromPayload = extractProjectIdFromName(payloadFormName);
  return fromGraph || fromPayload || "";
}

/* ===== Lead fields ===== */
function readLeadField(lead, key) {
  const arr = Array.isArray(lead.field_data) ? lead.field_data : [];
  const item = arr.find((f) => String(f.name || "").toLowerCase() === String(key).toLowerCase());
  const values = Array.isArray(item?.values) ? item.values : [];
  return values[0] || "";
}

/* ===== DOI trigger helper ===== */
async function callDoi(env, payload) {
  const req = new Request("https://service/send-doi", {
    method: "POST",
    headers: { "content-type": "application/json", "x-doi-key": env.DOI_AUTH_KEY || "" },
    body: JSON.stringify(payload),
  });

  try {
    if (env.DOI_SVC && typeof env.DOI_SVC.fetch === "function") {
      const r = await env.DOI_SVC.fetch(req);
      if (r) return r;
    }
  } catch {}

  const url = String(env.DOI_FALLBACK_URL || "").trim();
  if (!url) throw new Error("No DOI binding and no DOI_FALLBACK_URL configured");

  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-doi-key": env.DOI_AUTH_KEY || "" },
    body: JSON.stringify(payload),
  });
}

/* ===== Mailjet helpers (kept to demonstrate integration patterns) ===== */
async function upsertMailjet({ email, indication, country, city, language, datasource, projectid }, env) {
  try {
    const listId = String(env.MAILJET_PRE_DOI_LIST_ID || "").trim();
    if (!listId) throw new Error("MAILJET_PRE_DOI_LIST_ID missing");

    const addForceBody = { Action: "addforce", Contacts: [{ Email: email }] };
    const m1 = await mj(`/v3/REST/contactslist/${encodeURIComponent(listId)}/managemanycontacts`, env, addForceBody);
    if (!m1.ok) await ensureContactExists(email, env);

    await sleep(150);

    const dataBody = {
      Data: [
        { Name: "indication", Value: indication || "" },
        { Name: "country", Value: (country || "").toUpperCase() },
        { Name: "city", Value: city || "" },
        { Name: "language", Value: (language || "").toLowerCase() },
        { Name: "datasource", Value: datasource || "" },
        { Name: "projectid", Value: String(projectid || "") },
      ],
    };

    let m2 = await mjPut(`/v3/REST/contactdata/${encodeURIComponent(email)}`, env, dataBody);
    if (m2.status === 404) {
      await ensureContactExists(email, env);
      await sleep(150);
      m2 = await mjPut(`/v3/REST/contactdata/${encodeURIComponent(email)}`, env, dataBody);
    }
    return m2.ok;
  } catch { return false; }
}
async function mj(path, env, body) {
  const url = "https://api.mailjet.com" + path;
  const auth = "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_API_SECRET}`);
  return fetch(url, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
async function mjPut(path, env, body) {
  const url = "https://api.mailjet.com" + path;
  const auth = "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_API_SECRET}`);
  return fetch(url, { method: "PUT", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
async function mjGet(path, env) {
  const url = "https://api.mailjet.com" + path;
  const auth = "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_API_SECRET}`);
  return fetch(url, { method: "GET", headers: { Authorization: auth } });
}
async function ensureContactExists(email, env) {
  const r = await mjGet(`/v3/REST/contact/${encodeURIComponent(email)}`, env);
  if (r.ok) return true;
  if (r.status === 404) {
    const create = await mj("/v3/REST/contact", env, { Email: email, IsExcludedFromCampaigns: false });
    return create.ok;
  }
  return false;
}
function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }
function parsePageAllowlist(csv) { return new Set(String(csv || "").split(",").map(s => s.trim()).filter(Boolean)); }