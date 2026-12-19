"use strict";

function normalizeLocalBaseUrl(rawUrl) {
  const fallback = "http://localhost:1234";
  if (!rawUrl || typeof rawUrl !== "string") return fallback;
  let cleaned = rawUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = "http://" + cleaned;
  }
  try {
    const parsed = new URL(cleaned);
    const allowedHosts = ["localhost", "127.0.0.1"];
    if (!allowedHosts.includes(parsed.hostname)) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "LM_LIST_MODELS") {
    const baseUrl = normalizeLocalBaseUrl(message.baseUrl);
    if (!baseUrl) {
      sendResponse({
        ok: false,
        error: "URL invalide. Utilisez une adresse locale (ex: http://localhost:1234).",
      });
      return false;
    }

    fetchWithTimeout(`${baseUrl}/v1/models`, { method: "GET" }, 6000)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} (${res.statusText || "Erreur serveur"})`);
        }
        const data = await res.json();
        const models = Array.isArray(data?.data)
          ? data.data.map((m) => m.id).filter(Boolean)
          : [];
        sendResponse({ ok: true, baseUrl, models });
      })
      .catch((err) => {
        const isAbort = err?.name === "AbortError";
        const msg = isAbort
          ? "Délai d'attente dépassé (LM Studio ne répond pas)."
          : "Impossible de joindre LM Studio. Vérifiez que le serveur local est démarré (port 1234 par défaut).";
        sendResponse({ ok: false, error: msg, details: String(err?.message || err) });
      });

    return true;
  }

  return false;
});

// ---------------------------------------------------------------------------
// Génération en streaming via un port long : les morceaux de texte qui arrivent
// maintiennent le service worker MV3 en vie (sinon il est tué après 30 s sans réponse).
// ---------------------------------------------------------------------------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "lm-stream") return;

  port.onMessage.addListener(async (message) => {
    if (!message || message.type !== "LM_CHAT_STREAM") return;

    let closed = false;
    const post = (obj) => {
      if (closed) return;
      try {
        port.postMessage(obj);
      } catch {
        closed = true;
      }
    };

    const baseUrl = normalizeLocalBaseUrl(message.baseUrl);
    if (!baseUrl) {
      post({ error: "URL LM Studio invalide. Utilisez http://localhost:1234 ou http://127.0.0.1:1234." });
      return;
    }

    const controller = new AbortController();
    port.onDisconnect.addListener(() => {
      closed = true;
      controller.abort();
    });
    const totalTimer = setTimeout(() => controller.abort(), 300000);
    const keepAlive = setInterval(() => {
      chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
      post({ ping: true });
    }, 20000);

    const payload = {
      model: message.model || undefined,
      messages: Array.isArray(message.messages) ? message.messages : [],
      temperature: typeof message.temperature === "number" ? message.temperature : 0.3,
      max_tokens: typeof message.max_tokens === "number" ? message.max_tokens : 2000,
      stream: true,
    };

    try {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) {
        let errBody = "";
        try {
          errBody = await res.text();
        } catch {
          // ignore
        }
        let hint = "";
        if (res.status === 400 && /context|token|length|n_ctx/i.test(errBody)) {
          hint = " Le contexte du modèle est trop court : augmentez « Context Length » dans LM Studio ou sélectionnez moins de devoirs.";
        }
        post({ error: `Erreur LM Studio : HTTP ${res.status}${errBody ? " - " + errBody.slice(0, 200) : ""}.${hint}` });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finishReason = null;
      let model = "";
      let total = 0;
      let streamEnded = false;

      while (!streamEnded) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            streamEnded = true;
            break;
          }
          try {
            const json = JSON.parse(data);
            model = json.model || model;
            const choice = json.choices && json.choices[0];
            const delta = choice && choice.delta && choice.delta.content;
            if (delta) {
              total += delta.length;
              post({ delta });
            }
            if (choice && choice.finish_reason) finishReason = choice.finish_reason;
          } catch {
            // ligne SSE incomplète ou non JSON : ignorée
          }
        }
      }

      if (total === 0) {
        post({ error: "Réponse vide reçue de LM Studio." });
      } else {
        post({ done: true, finish_reason: finishReason, model: model || message.model || "" });
      }
    } catch (err) {
      if (err?.name === "AbortError") {
        if (!closed) post({ error: "La génération a pris trop de temps (> 5 min). Essayez un modèle plus rapide ou une synthèse rapide." });
      } else {
        post({ error: `Erreur LM Studio : ${err?.message || "Connexion impossible."}` });
      }
    } finally {
      clearTimeout(totalTimer);
      clearInterval(keepAlive);
    }
  });
});
