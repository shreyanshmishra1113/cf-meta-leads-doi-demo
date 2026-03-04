// DOI Confirm Worker (DEMO): /send-doi → Mailjet template send → /confirm → list move + props + KV stats

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    /* ========================= I18N PACKS (sanitized) ========================= */
    const I18N = {
      en: {
        greetingText: "Hello,",
        introText: "We received a request to subscribe you to alerts. Click the button below to confirm.",
        ctaText: "Confirm subscription",
        disclaimerText: "If you didn’t make this request, you can ignore this email.",
        sincerelyText: "Kind regards,",
        teamText: "Example Alerts Team",
        subjectLine: "Please confirm your email",
        footerLegalInformation: "This is a demo project. Replace with your own legal footer if needed.",
        thankyouText: "Thank you for confirming your subscription!"
      },
      fr: {
        greetingText: "Bonjour,",
        introText: "Nous avons reçu une demande d’abonnement. Cliquez ci-dessous pour confirmer.",
        ctaText: "Confirmer l’inscription",
        disclaimerText: "Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.",
        sincerelyText: "Cordialement,",
        teamText: "Équipe Example Alerts",
        subjectLine: "Confirmez votre e-mail",
        footerLegalInformation: "Projet de démonstration. Remplacez par vos mentions légales si nécessaire.",
        thankyouText: "Merci d’avoir confirmé votre inscription !"
      },
      de: {
        greetingText: "Hallo,",
        introText: "Wir haben eine Anfrage zur Anmeldung erhalten. Bitte klicken Sie unten, um zu bestätigen.",
        ctaText: "Abonnement bestätigen",
        disclaimerText: "Wenn Sie diese Anfrage nicht gestellt haben, ignorieren Sie diese E-Mail.",
        sincerelyText: "Mit freundlichen Grüßen,",
        teamText: "Example Alerts Team",
        subjectLine: "Bestätigen Sie Ihre E-Mail",
        footerLegalInformation: "Demo-Projekt. Ersetzen Sie dies durch Ihre rechtlichen Hinweise.",
        thankyouText: "Danke für Ihre Bestätigung!"
      },
      pl: {
        greetingText: "Dzień dobry,",
        introText: "Otrzymaliśmy prośbę o subskrypcję. Kliknij poniżej, aby potwierdzić.",
        ctaText: "Potwierdź subskrypcję",
        disclaimerText: "Jeżeli to nie Ty wysłałeś prośbę, zignoruj tę wiadomość.",
        sincerelyText: "Z wyrazami szacunku,",
        teamText: "Zespół Example Alerts",
        subjectLine: "Potwierdź swój adres e-mail",
        footerLegalInformation: "Projekt demonstracyjny. Zastąp własnymi informacjami prawnymi.",
        thankyouText: "Dziękujemy za potwierdzenie subskrypcji!"
      }
    };
    const pickPack = (lang) => I18N[(lang || "en").split("-")[0]] || I18N.en;

    /* ============================ HELPERS ============================ */
    function b64url(u8) {
      let s = "";
      for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/,"");
    }
    async function newToken() {
      const u8 = new Uint8Array(32);
      crypto.getRandomValues(u8);
      return b64url(u8);
    }
    async function sha256Hex(txt) {
      const d = new TextEncoder().encode(txt);
      const h = await crypto.subtle.digest("SHA-256", d);
      return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2,"0")).join("");
    }
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    /* ============================ STATS ============================ */
    function statsKey(projectid, country, metric, dt = new Date()) {
      const ymd = dt.toISOString().slice(0, 10);
      const c = String(country || "").toUpperCase();
      return `d:${ymd}|p:${projectid}|c:${c}|m:${metric}`;
    }
    async function bump(env, projectid, metric, country = "") {
      try {
        if (!env.STATS) return;
        if (!projectid) return;
        const key = statsKey(projectid, country, metric);
        const cur = parseInt((await env.STATS.get(key)) || "0", 10);
        await env.STATS.put(key, String(cur + 1));
      } catch (_) {}
    }

    /* ============================ MAILJET ============================ */
    const mjAuth = (env) => "Basic " + btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_API_SECRET}`);

    async function readContactProps(env, email) {
      const headers = { authorization: mjAuth(env) };
      const cRes = await fetch(`https://api.mailjet.com/v3/REST/contact?Email=${encodeURIComponent(email)}`, { headers });
      const cJson = await cRes.json().catch(()=>({}));
      const id = cJson?.Data?.[0]?.ID;
      if (!id) return {};
      const dRes = await fetch(`https://api.mailjet.com/v3/REST/contactdata/${id}`, { headers });
      const dJson = await dRes.json().catch(()=>({}));
      const arr = Array.isArray(dJson?.Data) ? dJson.Data : [];
      const map = {};
      for (const item of arr) map[String(item?.Name || "").toLowerCase()] = item?.Value ?? "";
      return map;
    }

    async function ensureContactExists(env, email) {
      const headers = { authorization: mjAuth(env), "content-type":"application/json" };
      let r = await fetch(`https://api.mailjet.com/v3/REST/contact/${encodeURIComponent(email)}`, { headers });
      if (r.ok) return true;
      if (r.status === 404) {
        const c = await fetch(`https://api.mailjet.com/v3/REST/contact`, {
          method: "POST", headers, body: JSON.stringify({ Email: email, IsExcludedFromCampaigns: false })
        });
        return c.ok;
      }
      return false;
    }

    async function putContactDataByEmail(env, email, dataArr) {
      const headers = { authorization: mjAuth(env), "content-type":"application/json" };
      const body = JSON.stringify({ Data: dataArr });
      return fetch(`https://api.mailjet.com/v3/REST/contactdata/${encodeURIComponent(email)}`, { method: "PUT", headers, body });
    }

    /* ============================ ALERTS ============================ */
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

    /* =========================== DEBUG TOOLS =========================== */
    if (request.method === "POST" && url.pathname === "/lock-clear") {
      const k = url.searchParams.get("key") || "";
      if (!env.TEST_UNLOCK_KEY || k !== env.TEST_UNLOCK_KEY) return new Response("Unauthorized", { status: 401 });
      let b={}; try{ b = await request.json(); } catch {}
      const email = (b.email || "").trim().toLowerCase();
      const lang  = ((b.language || b.locale || "en").split("-")[0]).toLowerCase();
      if (!email) return new Response("Missing email", { status: 400 });
      const key = `sent:${await sha256Hex(email)}:${lang}`;
      await env.DOI_SENT.delete(key);
      return new Response(JSON.stringify({ cleared: key }), { headers: { "content-type":"application/json" } });
    }

    /* ============================= SEND DOI ============================= */
    if (request.method === "POST" && url.pathname === "/send-doi") {
      const key = request.headers.get("x-doi-key") || "";
      if (!env.DOI_AUTH_KEY || key !== env.DOI_AUTH_KEY) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 403, headers: { "content-type":"application/json" }
        });
      }

      let p = {}; try { p = await request.json(); } catch {}
      const email = (p.email || "").trim().toLowerCase();
      if (!emailOk.test(email)) {
        return new Response(JSON.stringify({ error: "email is required" }), {
          status: 400, headers: { "content-type":"application/json" }
        });
      }

      const existing = await readContactProps(env, email);
      const language  = ((p.language || existing["language"] || "en").split("-")[0]).toLowerCase();
      const country   = (p.country || existing["country"] || "").toUpperCase();
      const city      = p.city ?? (existing["city"] ?? "");
      const indication= p.indication ?? (existing["indication"] ?? "");
      const projectid = p.projectid ?? (existing["projectid"] ?? "");
      const datasource= p.datasource ?? (existing["datasource"] ?? "");

      // idempotency lock per email + language
      const lockKey = `sent:${await sha256Hex(email)}:${language}`;
      const lockVal = await env.DOI_SENT.get(lockKey);
      if (lockVal) {
        return new Response(JSON.stringify({ status: "ALREADY_PENDING" }), {
          headers: { "content-type":"application/json" }
        });
      }

      const token = await newToken();
      const nowIso = new Date().toISOString();
      const record = { email, language, country, city, indication, projectid, datasource, created_at: nowIso, used:false, used_at: null };
      await env.DOI_TOKENS.put(`tok:${token}`, JSON.stringify(record), { expirationTtl: 14*24*60*60 });

      await env.DOI_SENT.put(lockKey, JSON.stringify({ status:"INFLIGHT", at: nowIso, token }), { expirationTtl: 10*60 });

      const confirmLink = `${env.CONFIRM_BASE_URL}?t=${token}&lang=${language}`;
      const S = pickPack(language);
      const variables = { ...S, confirmationLink: confirmLink };

      const body = {
        Messages: [{
          From: { Email: env.FROM_EMAIL, Name: env.FROM_NAME },
          To: [{ Email: email }],
          TemplateID: Number(env.DOI_TEMPLATE_ID),
          TemplateLanguage: true,
          Variables: variables
        }]
      };

      const mjRes = await fetch("https://api.mailjet.com/v3.1/send", {
        method: "POST",
        headers: { authorization: mjAuth(env), "content-type": "application/json" },
        body: JSON.stringify(body)
      });

      let mjJson={}; try{ mjJson = await mjRes.json(); } catch {}
      const msg = Array.isArray(mjJson?.Messages) ? mjJson.Messages[0] : {};
      const errors = Array.isArray(msg?.Errors) ? msg.Errors : [];
      const ok = mjRes.ok && (msg.Status === "success") && (errors.length === 0);

      if (!ok) {
        await env.DOI_SENT.delete(lockKey);
        await bump(env, projectid, "send_fail", country);
        await alert(env, "DOI Mailjet send failed", { email, http: mjRes.status, mj_status: msg.Status || null, errors });
        return new Response(JSON.stringify({ status:"MJ_FAIL", http:mjRes.status, mj_status: msg.Status || null, errors }), {
          status: 502, headers: { "content-type":"application/json" }
        });
      }

      await env.DOI_SENT.put(lockKey, JSON.stringify({ status:"SENT", at: nowIso, token }), { expirationTtl: 24*60*60 });
      await bump(env, projectid, "sent", country);

      return new Response(JSON.stringify({ status:"DOI_EMAIL_SENT", language, previewConfirmationLink: confirmLink }), {
        status: 202, headers: { "content-type":"application/json" }
      });
    }

    /* ============================= CONFIRM ============================= */
    if (request.method === "GET" && url.pathname === "/confirm") {
      const t = url.searchParams.get("t") || "";
      const langHint = (url.searchParams.get("lang") || "en").split("-")[0].toLowerCase();

      const render = (headline, lang) =>
        new Response(`<!doctype html><html lang="${lang}">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DOI Confirmation</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:0;background:#f7fafc}
.card{max-width:560px;margin:48px auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 10px 30px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#475569}</style>
<body><main class="card"><h1>${headline}</h1></main></body></html>`,
          { headers: { "content-type":"text/html; charset=UTF-8" } });

      if (!t) return render("Link invalid.", langHint);

      const recStr = await env.DOI_TOKENS.get(`tok:${t}`);
      if (!recStr) {
        await alert(env, "DOI token invalid or expired", { t });
        return render("Link expired or invalid. Please request a new confirmation.", langHint);
      }

      const rec = JSON.parse(recStr);
      const language = (rec.language || langHint || "en").toLowerCase();
      const S = pickPack(language);

      const email = rec.email;
      const nowIso = new Date().toISOString();
      const headers = { authorization: mjAuth(env), "content-type":"application/json" };

      const addGlobal = () => fetch(`https://api.mailjet.com/v3/REST/contactslist/${env.NEWLEAF_GLOBAL_LIST_ID}/managecontact`, {
        method: "POST", headers, body: JSON.stringify({ Email: email, Action: "addforce" })
      });

      const removePre = () => fetch(`https://api.mailjet.com/v3/REST/contactslist/${env.MAILJET_PRE_DOI_LIST_ID}/managecontact`, {
        method: "POST", headers, body: JSON.stringify({ Email: email, Action: "remove" })
      }).catch(()=>{});

      const writeProps = async (ts) => {
        const data = [];
        const add = (Name, Value) => {
          if (Value === undefined || Value === null) return;
          const v = String(Value);
          if (v === "") return;
          data.push({ Name, Value });
        };
        add("doi_confirmed_at", ts);
        add("language", (rec.language || "").toLowerCase());
        add("country",  (rec.country  || "").toUpperCase());
        add("city",       rec.city       || "");
        add("indication", rec.indication || "");
        add("projectid",  rec.projectid  || "");
        add("datasource", rec.datasource || "");

        if (data.length === 0) return;
        if (!(await ensureContactExists(env, email))) return;

        let r = await putContactDataByEmail(env, email, data);
        if (r.status === 404) {
          if (await ensureContactExists(env, email)) {
            await new Promise(res => setTimeout(res, 150));
            r = await putContactDataByEmail(env, email, data);
          }
        }
      };

      if (!rec.used) {
        const addRes = await addGlobal();
        if (!addRes.ok) {
          await alert(env, "DOI confirm: add to final list failed", { email, http: addRes.status || null });
          return render("We could not complete your confirmation right now. Please try again later.", language);
        }

        await removePre();
        await writeProps(nowIso);

        rec.used = true;
        rec.used_at = nowIso;
        await env.DOI_TOKENS.put(`tok:${t}`, JSON.stringify(rec));
        await bump(env, rec.projectid, "confirmed", (rec.country || "").toUpperCase());

        return render(S.thankyouText || "Thank you for confirming!", language);
      }

      // Already confirmed → heal idempotently
      await addGlobal().catch(()=>{});
      await removePre();
      await writeProps(rec.used_at || nowIso);
      return render("Already confirmed.", language);
    }

    return new Response("Not found", { status: 404 });
  }
};