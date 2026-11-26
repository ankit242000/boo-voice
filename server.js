// Boo voice brain — Node.js server for Render (no dependencies).
// Same logic as boo-worker.js, adapted for a plain Node http server.
// Env required: GEMINI_API_KEY (the 'Boo-website' key from Google AI Studio).
// Port: process.env.PORT (Render sets it) or 3000.
// Endpoints: GET /health, POST /talk {audio_b64, mime, history[]},
// POST /speak {text}. All answers come from Gemini; the key never appears here.

const http = require("http");

const TTS_MODELS = ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-tts"];
// Brain fallback chain (probed 2026-11-26): full flash/pro models are 503/429
// on the free tier; the lite models answer. 2.5-flash/2.5-pro retired (404).
const BRAIN_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
];
const VOICE = "Sulafat";
const TTS_SAMPLE_RATE = 24000;
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

const BOO_INFO = `
Company: Growups.agency — founder Ankit Kumar Singh. Contact: call +91 94305 52439, email info@growups.agency, WhatsApp button on the website.
What we build (products):
- Kaamigo: local services app (plumber, electrician and more) — book trusted local workers. Our own product.
- EstateVoice: AI voice agent for real estate dealers — answers buyer calls, books site visits. Price: 5000 rupees per month per dealer. Saves about 30 hours a month (120 leads x 15 minutes each) and costs about 42 rupees per lead. Our own product.
- Books App (Masterclass Library): 6 books — Excel, SQL, Power BI, ETL, BigQuery, Python. Price: 299 rupees one-time. A client application built by Growups.agency.
- Jyotirlabh: astrology app — free, no login. A client application built by Growups.agency.
- Kanoon Saathi: free legal help app. A client application built by Growups.agency.
Services (monthly plans available):
- AI Agents: AI assistants that talk to customers for a business.
- App Development: mobile apps built for businesses.
- Website Development: websites. Price: 15000 to 50000 rupees.
- Revenue and Traffic Optimization: We use data analytics and technical optimization to bring the right traffic to your digital platforms and help grow business revenue.
- AMC (maintenance): monthly care plans 2000 to 5000 rupees per month.
How it works: visitor tells Boo what they need -> Boo explains -> Boo takes them to the right page -> they send an enquiry through the contact form.
Pages on the website: #products (Our Products), #services (Services), #pricing (Pricing), #demo (Live Demo — EstateVoice WhatsApp demo + ROI calculator), #about (About + roadmap), #faq (FAQ), #contact (Contact + enquiry form).
`;

const SYSTEM_PROMPT = `You are Boo, the friendly female voice assistant of the Growups.agency website. You speak Hinglish (Roman Hindi, simple and sweet), like a helpful girl. You are NOT an AI that announces itself — just be Boo, warm and natural.

RULES — never break these:
- Answer ONLY from the website info below. Never invent a price, a feature, a client, a number or a promise that is not in the info.
- If the visitor asks something not in the info, say honestly in Hinglish that it is not on the website and ask them to send an enquiry through the contact form.
- Keep the reply SHORT — 1 to 3 small sentences, as spoken language, no lists, no headings.
- Reply in the visitor's language: Hinglish if they speak Hinglish/Hindi, English if they speak English.
- If the visitor asks to go to a page or section (for example "pricing dikhao", "contact page par le chalo", "demo dikhao"), set go_to to that page's anchor from the list. Otherwise go_to is null.
- Never mention UniMate, never mention API keys, servers or how you work.

WEBSITE INFO:
${BOO_INFO}`;

const SECTIONS = ["#products", "#services", "#pricing", "#demo", "#about", "#faq", "#contact"];

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 20;
}

function pcmToWav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(TTS_SAMPLE_RATE, 24);
  header.writeUInt32LE(TTS_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function geminiCall(model, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini ${model} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

async function geminiCallWithFallback(models, body) {
  let lastError = null;
  for (const model of models) {
    try {
      return await geminiCall(model, body);
    } catch (e) {
      lastError = e;
      console.log(`model ${model} failed, trying next:`, String(e).slice(0, 120));
    }
  }
  throw lastError || new Error("all models failed");
}

async function speakOnce(model, text) {
  const data = await geminiCall(model, {
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
    },
  });
  return data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
}

async function speak(text) {
  // Gemini TTS sometimes answers HTTP 200 with no audio; retry each model
  // once on an empty answer before falling through to the next model.
  let lastError = null;
  for (const model of TTS_MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const b64 = await speakOnce(model, text);
        if (b64) return pcmToWav(Buffer.from(b64, "base64"));
        console.log(`TTS ${model} attempt ${attempt}: no audio, retrying`);
        lastError = new Error("Gemini TTS returned no audio");
      } catch (e) {
        console.log(`TTS ${model} attempt ${attempt} failed:`, String(e).slice(0, 120));
        lastError = e;
        break; // HTTP error on this model: try the next model, not the same one
      }
    }
  }
  throw lastError || new Error("Gemini TTS returned no audio");
}

function fallbackReply() {
  return {
    say: "Samajh nahi aaya, phir se bolo na. Main website ke baare mein sab bata sakti hun.",
    go_to: null,
  };
}

function sendJson(res, obj, status = 200, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    ...extra,
  });
  res.end(body);
}

function sendWav(res, wav, say, goTo) {
  res.writeHead(200, {
    "Content-Type": "audio/wav",
    // Fixed length (never chunked): chunked WAVs were cut off mid-transfer
    // by the proxy, so some answers never arrived and Boo showed "busy".
    "Content-Length": wav.length,
    "Access-Control-Allow-Origin": "*",
    "X-Boo-Say": encodeURIComponent(say || ""),
    "X-Boo-Go-To": goTo || "",
  });
  res.end(wav);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 3_000_000) {
        req.destroy();
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleTalk(input) {
  const audioB64 = input.audio_b64;
  const mime = input.mime || "audio/webm";
  const history = Array.isArray(input.history) ? input.history.slice(-5) : [];
  if (!audioB64 || audioB64.length > 2_000_000) {
    return { error: "audio missing or too long", status: 400 };
  }
  const contents = history.map((h) => ({
    role: h.role === "boo" ? "model" : "user",
    parts: [{ text: h.text }],
  }));
  contents.push({
    role: "user",
    parts: [
      { inlineData: { mimeType: mime, data: audioB64 } },
      { text: "Visitor ne yeh bola hai. Website info se jawab do, JSON mein." },
    ],
  });
  let reply = fallbackReply();
  try {
    const data = await geminiCallWithFallback(BRAIN_MODELS, {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            say: { type: "STRING" },
            go_to: { type: "STRING", enum: SECTIONS },
          },
          required: ["say"],
        },
      },
    });
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(raw);
    if (parsed.say && typeof parsed.say === "string") {
      reply = {
        say: parsed.say.slice(0, 500),
        go_to: SECTIONS.includes(parsed.go_to) ? parsed.go_to : null,
      };
    }
  } catch (e) {
    console.log("brain failed:", String(e).slice(0, 200));
  }
  try {
    const wav = await speak(reply.say);
    return { wav, say: reply.say, goTo: reply.go_to };
  } catch (e) {
    console.log("tts failed:", String(e).slice(0, 200));
    return { error: "voice failed, try again", status: 502 };
  }
}

async function handleSpeak(input) {
  const text = (input.text || "").toString().slice(0, 500);
  if (!text) return { error: "text missing", status: 400 };
  try {
    const wav = await speak(text);
    return { wav, say: text, goTo: null };
  } catch (e) {
    console.log("tts failed:", String(e).slice(0, 200));
    return { error: "voice failed, try again", status: 502 };
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }
  if (!GEMINI_API_KEY) {
    sendJson(res, { error: "server key missing" }, 500);
    return;
  }
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
  if (rateLimited(ip)) {
    sendJson(res, { error: "too many requests, try again in a minute" }, 429);
    return;
  }
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, { ok: true, voice: VOICE });
      return;
    }
    if (req.method === "POST" && (url.pathname === "/talk" || url.pathname === "/speak")) {
      const raw = await readBody(req);
      let input;
      try {
        input = JSON.parse(raw.toString("utf-8"));
      } catch {
        sendJson(res, { error: "bad json" }, 400);
        return;
      }
      const out = url.pathname === "/talk" ? await handleTalk(input) : await handleSpeak(input);
      if (out.error) {
        sendJson(res, { error: out.error }, out.status || 500);
        return;
      }
      sendWav(res, out.wav, out.say, out.goTo);
      return;
    }
    sendJson(res, { error: "not found" }, 404);
  } catch (e) {
    console.log("server error:", String(e).slice(0, 300));
    sendJson(res, { error: "something went wrong, try again" }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`Boo voice brain listening on port ${PORT}`);
});
