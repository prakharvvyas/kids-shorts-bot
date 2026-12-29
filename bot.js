import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { google } from "googleapis";

// Strip spaces, newlines, zero-width phone copy-paste chars, and quotes
function cleanSecret(name) {
  return (process.env[name] || "")
    .replace(/[\s\u200B-\u200D\uFEFF]+/g, "")
    .replace(/^["']|["']$/g, "");
}

const GEMINI_API_KEY = cleanSecret("GEMINI_API_KEY");
const CF_ACCOUNT_ID = cleanSecret("CF_ACCOUNT_ID");
const CF_API_TOKEN = cleanSecret("CF_API_TOKEN");
const GOOGLE_CLIENT_ID = cleanSecret("GOOGLE_CLIENT_ID");
const GOOGLE_CLIENT_SECRET = cleanSecret("GOOGLE_CLIENT_SECRET");
const YOUTUBE_REFRESH_TOKEN = cleanSecret("YOUTUBE_REFRESH_TOKEN");

// Built from arrays so phones/browsers can NEVER turn them into broken links
const HTTPS = ["https", "://"].join("");
const GEMINI_HOST = ["generativelanguage", "googleapis", "com"].join(".");
const CF_HOST = ["api", "cloudflare", "com"].join(".");
const YT_HOST = ["youtube", "com"].join(".");
const TRENDS_HOST = ["trends", "google", "com"].join(".");
const SUGGEST_HOST = ["suggestqueries", "google", "com"].join(".");
const GOOGLE_CLIENT_SUFFIX = ["", "apps", "googleusercontent", "com"].join(".");

const TMP_DIR = "tmp";
const FINAL_VIDEO = path.join(TMP_DIR, "final_short.mp4");
const UPLOADED_FLAG = path.join(TMP_DIR, "uploaded.ok");
const HISTORY_FILE = "history.json";

// 3 distinct daily slot styles so lunch, evening, and night Shorts feel completely different
const DAILY_SLOTS = [
  {
    id: "lunch_comedy",
    label: "Lunchtime Talking 3D Objects/Fruits Comedy",
    formatDirective:
      "Talking 3D fruits, veggies, snacks, or cute everyday objects in a fast, hilarious mini-story tied to today's India trend or season.",
    ytSeeds: ["talking fruits cartoon ", "funny kids cartoon shorts ", "3d fruit story hindi "],
  },
  {
    id: "evening_surprise",
    label: "Evening Surprise Reveal / Kids Challenge",
    formatDirective:
      "High-retention mystery reveal, glowing surprise egg/magic box, or playful color/count/guess-what twist tied to today's trending theme.",
    ytSeeds: ["surprise egg kids shorts ", "trending kids shorts ", "kids learning cartoon shorts "],
  },
  {
    id: "night_kahani",
    label: "Prime-Time 3D Animal Moral Kahani",
    formatDirective:
      "Heartwarming, clever 3D baby animal or jungle friendship story with a feel-good twist and gentle lesson tied to today's season or trend.",
    ytSeeds: ["hindi cartoon shorts ", "moral story hindi shorts ", "3d animal story kids "],
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Unicode-safe slice so emojis are NEVER split in half
function safeSlice(str, maxChars) {
  return Array.from(String(str || "")).slice(0, maxChars).join("");
}

function getIndiaClock() {
  const now = new Date();
  const dateDisplay = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(now);

  const dateKey = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  const hourRaw = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Kolkata",
      hour: "numeric",
      hourCycle: "h23",
    }).format(now)
  );

  return {
    dateDisplay,
    dateKey,
    hour: Number.isFinite(hourRaw) ? hourRaw % 24 : 12,
  };
}

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn(`Could not read ${HISTORY_FILE}, starting fresh: ${err.message}`);
    return [];
  }
}

function saveHistoryEntry(history, entry) {
  try {
    const updated = [...history, entry].slice(-40);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(updated, null, 2) + "\n", "utf8");
  } catch (err) {
    console.warn(`History save skipped (video already uploaded): ${err.message}`);
  }
}

function chooseSlot(clock, history) {
  let slotIdx = 0; // < 3 PM IST
  if (clock.hour >= 15 && clock.hour < 19) slotIdx = 1; // 3 PM – 7 PM IST
  else if (clock.hour >= 19) slotIdx = 2; // 7 PM+ IST

  const usedToday = new Set(
    history.filter((h) => h && h.date === clock.dateKey).map((h) => h.slot)
  );

  if (usedToday.has(DAILY_SLOTS[slotIdx].id)) {
    const unused = DAILY_SLOTS.find((s) => !usedToday.has(s.id));
    if (unused) return unused;
    return DAILY_SLOTS[history.length % DAILY_SLOTS.length];
  }

  return DAILY_SLOTS[slotIdx];
}

function runCmd(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 25 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err.stderr || "").toString().trim();
    const tail = stderr.split("\n").slice(-12).join("\n");
    throw new Error(`${cmd} failed: ${tail || err.message}`);
  }
}

async function fetchWithRetry(url, options, label, maxAttempts = 3, timeoutMs = 90000) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        const body = await res.text();
        lastErr = new Error(`${label} HTTP ${res.status}: ${body.slice(0, 300)}`);
        if (attempt < maxAttempts) {
          const wait = attempt * 3000;
          console.warn(`${label} got HTTP ${res.status}. Retrying in ${wait / 1000}s...`);
          await sleep(wait);
          continue;
        }
        throw lastErr;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts) {
        const wait = attempt * 3000;
        console.warn(`${label} network error (${err.message}). Retrying in ${wait / 1000}s...`);
        await sleep(wait);
      }
    }
  }
  throw lastErr;
}

// 0. Pre-flight check: verify all 6 secrets & YouTube OAuth BEFORE heavy work
async function preflightCheck() {
  const required = {
    GEMINI_API_KEY,
    CF_ACCOUNT_ID,
    CF_API_TOKEN,
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    YOUTUBE_REFRESH_TOKEN,
  };
  const missing = Object.entries(required)
    .filter(([, val]) => !val)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(`Missing GitHub Secrets: ${missing.join(", ")}`);
  }

  if (!/^[a-f0-9]{32}$/i.test(CF_ACCOUNT_ID)) {
    throw new Error(
      "CF_ACCOUNT_ID must be a 32-character hex Account ID from Cloudflare Workers AI."
    );
  }

  if (!GOOGLE_CLIENT_ID.endsWith(GOOGLE_CLIENT_SUFFIX)) {
    throw new Error(`GOOGLE_CLIENT_ID must end with ${GOOGLE_CLIENT_SUFFIX}.`);
  }

  if (YOUTUBE_REFRESH_TOKEN.startsWith("ya29.")) {
    throw new Error(
      "YOUTUBE_REFRESH_TOKEN starts with 'ya29.' — paste refresh_token ('1//...') instead."
    );
  }

  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: YOUTUBE_REFRESH_TOKEN });
  try {
    const tokenRes = await auth.getAccessToken();
    if (!tokenRes?.token) {
      throw new Error("Empty access token returned by Google OAuth.");
    }
  } catch (err) {
    const msg = err?.response?.data?.error_description || err?.response?.data?.error || err.message;
    throw new Error(
      `YouTube OAuth login failed (${msg}). Verify your 3 Google secrets match the same client and your app is published.`
    );
  }

  return auth;
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchGoogleTrendsIndia() {
  try {
    const url = `${HTTPS}${TRENDS_HOST}/trending/rss?geo=IN`;
    const res = await fetchWithRetry(
      url,
      { headers: { "User-Agent": "Mozilla/5.0" } },
      "GoogleTrends(IN)",
      2,
      15000
    );
    if (!res.ok) return [];
    const xml = await res.text();
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    const topics = [];
    for (const item of items.slice(0, 20)) {
      const m = item.match(/<title>([\s\S]*?)<\/title>/i);
      if (m && m[1]) {
        const clean = decodeXmlEntities(m[1]);
        if (clean) topics.push(clean);
      }
    }
    return topics;
  } catch (err) {
    console.warn(`Google Trends RSS skipped: ${err.message}`);
    return [];
  }
}

async function fetchYouTubeIndiaKidsSuggest(slotSeeds) {
  const results = new Set();
  for (const seed of slotSeeds) {
    try {
      const url = `${HTTPS}${SUGGEST_HOST}/complete/search?client=firefox&ds=yt&gl=in&hl=hi&q=${encodeURIComponent(
        seed
      )}`;
      const res = await fetchWithRetry(
        url,
        { headers: { "User-Agent": "Mozilla/5.0" } },
        "YouTubeSuggest(IN)",
        2,
        12000
      );
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data?.[1])) {
        for (const item of data[1].slice(0, 6)) {
          if (typeof item === "string" && item.trim()) results.add(item.trim());
        }
      }
    } catch (err) {
      console.warn(`YouTube Suggest skipped for "${seed.trim()}": ${err.message}`);
    }
  }
  return Array.from(results);
}

async function fetchLiveWebTrendBrief(todayDisplay, slotLabel) {
  const searchModels = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-2.5-flash"];
  const researchPrompt = `Today is ${todayDisplay} in India.
Search the web and give 4 short bullet points about:
1. Trending kids YouTube Shorts concepts in India right now that fit "${slotLabel}".
2. Any current or upcoming kid-friendly Indian festival, holiday, season, or wholesome viral buzz this week.
Keep it strictly under 120 words, plain text, kid-safe only.`;

  for (const model of searchModels) {
    try {
      const url = `${HTTPS}${GEMINI_HOST}/v1beta/models/${model}:generateContent`;
      const res = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": GEMINI_API_KEY,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: researchPrompt }] }],
            tools: [{ google_search: {} }],
            generationConfig: { temperature: 0.5 },
          }),
        },
        `GeminiSearch(${model})`,
        1,
        25000
      );

      if (!res.ok) continue;
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts
        .map((p) => p.text || "")
        .join("\n")
        .trim();
      if (text.length > 30) return text.slice(0, 900);
    } catch {
      // Fall back silently to RSS + YouTube Suggest
    }
  }
  return "";
}

async function gatherLiveIndiaTrends(clock, slot) {
  const [googleTrends, ytSuggestions, webBrief] = await Promise.all([
    fetchGoogleTrendsIndia(),
    fetchYouTubeIndiaKidsSuggest(slot.ytSeeds),
    fetchLiveWebTrendBrief(clock.dateDisplay, slot.label),
  ]);

  console.log(`Slot: ${slot.label} (${clock.dateDisplay})`);
  console.log(` - Google Trends India items: ${googleTrends.length}`);
  console.log(` - YouTube India kids searches: ${ytSuggestions.length}`);
  console.log(` - Live web trend brief: ${webBrief ? "OK" : "Skipped (using RSS + YT Suggest)"}`);

  return { todayDisplay: clock.dateDisplay, googleTrends, ytSuggestions, webBrief };
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON from Gemini output.");
  }
}

// 1. Write a unique trend-matched Short that never repeats recent history
async function generateTrendingStory(trendData, slot, history) {
  const recent = history.slice(-25);
  const avoidBlock =
    recent.length > 0
      ? recent
          .map(
            (h) =>
              `- [${h.date}] Title: "${h.title}" | Character: "${h.characterName \vert{}\vert{} "N/A"}" \vert{} Trend: "${h.trendUsed || "N/A"}"`
          )
          .join("\n")
      : "None yet (this is the first upload).";

  const trendContext = [
    `Today's Date in India: ${trendData.todayDisplay}`,
    `REQUIRED SLOT STYLE FOR THIS UPLOAD: ${slot.label} —${slot.formatDirective}`,
    trendData.webBrief ? `Live Web Research on India Kids Trends:\n${trendData.webBrief}` : "",
    trendData.ytSuggestions.length > 0
      ? `Live YouTube India Kids Searches right now:\n- ${trendData.ytSuggestions.join("\n- ")}`
      : "",
    trendData.googleTrends.length > 0
      ? `Live Google Trends India headlines today (STRICTLY IGNORE politics, crime, death, finance, or adult news — ONLY borrow kid-safe festivals, seasons, sports joy, food, animals, or wholesome events):\n- ${trendData.googleTrends.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const prompt = `You are a viral Indian YouTube Shorts kids creative director.
We publish 3 DIFFERENT Shorts every day, so this video MUST feel completely fresh compared to our recent uploads while matching the required slot style and live India trends.

=== LIVE INDIA TREND DATA ===
${trendContext}
=============================

=== ALREADY UPLOADED RECENTLY (DO NOT REPEAT THESE CHARACTERS, PLOTS, OR ANGLES) ===
${avoidBlock}
===================================================================================

Return ONLY valid JSON matching this exact structure (no markdown, no extra text):
{
  "trendUsed": "1 short line naming the live trend or seasonal hook adapted",
  "characterName": "Short name + species/object of your brand-new main character (e.g. Golu Strawberry, Tinku Penguin)",
  "language": "hi",
  "title": "Curiosity-driven catchy title under 65 characters + 1 emoji + #shorts",
  "description": "2 cheerful lines about the Short + 6 trending Indian kids hashtags like #shorts #hindicartoon #kidsstory #trending #viral #animation",
  "tags": ["kids shorts", "hindi cartoon", "trending shorts", "3d animation", "indian kids"],
  "scenes": [
    {
      "narration": "Short energetic spoken sentence (7 to 13 words, NO emojis). If language is 'hi', write natural everyday Hindi in Devanagari script. If language is 'en', write simple playful English.",
      "caption": "Punchy short caption (4 to 8 words, ASCII English/Hinglish letters ONLY, NO emojis).",
      "imagePrompt": "Vibrant ultra-cute 3D animated kids movie render, glossy lighting, bright saturated colors, centered subject, vertical 9:16 composition, [EXACT LOCKED ORIGINAL CHARACTER APPEARANCE repeated identically in every scene], [exciting scene action + expressive big eyes + colorful background], no text, no watermark"
    }
  ]
}

CRITICAL RULES FOR MAXIMUM REACH & SAFETY:
1. ZERO REPETITION: Do NOT reuse any character, fruit/animal species, plot twist, or title pattern from the ALREADY UPLOADED list above.
2. Follow the REQUIRED SLOT STYLE (${slot.label}) so morning, evening, and night Shorts feel distinct.
3. Language: Pick "hi" (spoken Hindi + Hinglish captions) ~80% of the time for maximum Indian reach, or "en" when an English kids trend clearly fits better.
4. Instant 1-second hook: NEVER start with "Ek samay ki baat hai" or "Once upon a time". Start Scene 1 with immediate surprise, action, or curiosity.
5. Exactly 6 scenes: Scene 1 = instant hook, Scenes 2-4 = fun twist & build-up, Scene 5 = big colorful reveal/climax, Scene 6 = joyful ending.
6. 100% original & Made-for-Kids safe: No copyrighted characters (Disney, Pixar, Chhota Bheem, Motu Patlu, Peppa, Cocomelon, Marvel), no violent/scary words, zero sadness or distress.`;

  const models = [
    process.env.GEMINI_MODEL,
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
  ].filter(Boolean);

  let lastError = "";
  for (const model of models) {
    const url = `${HTTPS}${GEMINI_HOST}/v1beta/models/${model}:generateContent`;

    for (let tryNum = 1; tryNum <= 2; tryNum++) {
      let res;
      try {
        res = await fetchWithRetry(
          url,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": GEMINI_API_KEY,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.95,
              },
            }),
          },
          `GeminiStory(${model})` ); } catch (err) { lastError = err.message; break; }  const text = await res.text(); if (!res.ok) { lastError = `[${model}] HTTP ${res.status}:${text.slice(0, 300)}`;
        console.warn(`Gemini model ${model} returned HTTP${res.status}, trying next model...`);
        break;
      }

      try {
        const data = JSON.parse(text);
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) throw new Error("Empty candidate text.");

        const story = extractJsonObject(raw);
        story.language = story.language === "en" ? "en" : "hi";
        story.title = typeof story.title === "string" ? story.title : "";
        story.description = typeof story.description === "string" ? story.description : "";
        story.trendUsed = typeof story.trendUsed === "string" ? story.trendUsed : slot.label;
        story.characterName =
          typeof story.characterName === "string" ? story.characterName : "Original 3D Character";

        const validScenes = Array.isArray(story.scenes)
          ? story.scenes.filter(
              (s) =>
                s &&
                typeof s.narration === "string" &&
                s.narration.trim().length > 2 &&
                typeof s.imagePrompt === "string" &&
                s.imagePrompt.trim().length > 5
            )
          : [];

        if (validScenes.length < 4) {
          throw new Error("Fewer than 4 valid scenes returned.");
        }

        story.scenes = validScenes.slice(0, 6);
        story.tags = [
          ...(Array.isArray(story.tags) ? story.tags : []),
          "shorts",
          "ytshorts",
          "trending",
          story.language === "hi" ? "hindi cartoon" : "kids cartoon",
          "indian kids",
        ];

        console.log(`Trend selected: ${story.trendUsed}`); console.log(`Character: ${story.characterName}`);
        console.log(
          `Story created [${story.language.toUpperCase()}] with${model}: "${story.title}" (${story.scenes.length} scenes)`
        );
        return story;
      } catch (parseErr) {
        lastError = `[${model}] JSON validation failed:${parseErr.message}`;
        console.warn(`${lastError} (attempt${tryNum}/2)`);
      }
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}

function verifyImageFile(filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 1024) {
    throw new Error("Generated image file is empty or too small.");
  }
  const dims = runCmd("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-of", "csv=s=x:p=0",
    filePath,
  ]).trim();
  const [w, h] = dims.split("x").map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 100 || h < 100) {
    throw new Error(`Invalid image dimensions: ${dims}`);
  }
}

// 2. Generate bright 3D cartoon image with Cloudflare (with safe-prompt + backup model fallbacks)
async function generateImage(imagePrompt, characterName, idx) {
  const safeOriginal = String(imagePrompt || "").replace(/\s+/g, " ").trim().slice(0, 1800);
  const safeFallbackPrompt = `Cute colorful 3D animated kids cartoon character (${characterName}) smiling joyfully in a bright sunny pastel wonderland, glossy 3D animation style, centered subject, no text, no watermark`;

  const plans = [
    {
      model: "@cf/black-forest-labs/flux-1-schnell",
      body: { prompt: safeOriginal, steps: 4 },
      label: `Flux(scene ${idx + 1})`, }, { model: "@cf/black-forest-labs/flux-1-schnell", body: { prompt: safeFallbackPrompt, steps: 4 }, label: `Flux-SafeFallback(scene ${idx + 1})`,
    },
    {
      model: "@cf/bytedance/stable-diffusion-xl-lightning",
      body: { prompt: safeFallbackPrompt },
      label: `SDXL-Backup(scene ${idx + 1})`, }, ];  let lastErr; for (const plan of plans) { try { const url = `${HTTPS}${CF_HOST}/client/v4/accounts/${encodeURIComponent(
        CF_ACCOUNT_ID
      )}/ai/run/${plan.model}`;  async function callCf(token) { return fetchWithRetry( url, { method: "POST", headers: { Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(plan.body),
          },
          plan.label
        );
      }

      let res = await callCf(CF_API_TOKEN);
      if (res.status === 401 && CF_API_TOKEN.startsWith("Cfut_")) {
        console.warn("CF_API_TOKEN started with capital 'Cfut_' — retrying with lowercase 'cfut_'...");
        res = await callCf("cfut_" + CF_API_TOKEN.slice(5));
      }

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`HTTP ${res.status}:${errBody.slice(0, 300)}`);
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      let imgBuffer;
      let ext = "jpg";

      if (contentType.includes("application/json")) {
        const json = await res.json();
        const b64 = json?.result?.image;
        if (!b64 || typeof b64 !== "string") {
          throw new Error("JSON response missing image base64.");
        }
        imgBuffer = Buffer.from(b64, "base64");
      } else {
        if (contentType.includes("png")) ext = "png";
        const arrayBuf = await res.arrayBuffer();
        imgBuffer = Buffer.from(arrayBuf);
      }

      const imgPath = path.join(TMP_DIR, `scene_${idx}.${ext}`);
      fs.writeFileSync(imgPath, imgBuffer);
      verifyImageFile(imgPath);
      return imgPath;
    } catch (err) {
      lastErr = err;
      console.warn(`${plan.label} failed (${err.message}), trying fallback...`);
      await sleep(1500);
    }
  }

  throw new Error(`All Cloudflare image attempts failed for scene ${idx + 1}:${lastErr?.message}`);
}

function cleanTextForTts(text, lang) {
  const base = String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
  const filtered =
    lang === "hi"
      ? base.replace(/[^\u0900-\u097FA-Za-z0-9\s.,!?'"-]/g, " ")
      : base.replace(/[^\x20-\x7E]/g, " ");
  return filtered.replace(/\s+/g, " ").replace(/^-+\s*/, "").trim();
}

function cleanCaptionAscii(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/[{}<>\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function toAssTime(totalSeconds) {
  const csTotal = Math.max(0, Math.round(totalSeconds * 100));
  const cs = csTotal % 100;
  const s = Math.floor(csTotal / 100) % 60;
  const m = Math.floor(csTotal / 6000) % 60;
  const h = Math.floor(csTotal / 360000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

// Write exact 1080x1920 ASS captions safely above Shorts UI and clear of right-side buttons
function writeTimedAssCaptions(assPath, captionText, audioDur) {
  const clean = cleanCaptionAscii(captionText);
  if (!clean) return false;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 
