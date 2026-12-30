import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { google } from "googleapis";

// Strip spaces, newlines, zero-width phone copy-paste chars, and quotes
function cleanSecret(name) {
  let val = (process.env[name] || "").replace(/[\s\u200B-\u200D\uFEFF]+/g, "");
  while (val.startsWith('"') || val.startsWith("'")) val = val.slice(1);
  while (val.endsWith('"') || val.endsWith("'")) val = val.slice(0, -1);
  return val;
}

const GEMINI_API_KEY = cleanSecret("GEMINI_API_KEY");
const CF_ACCOUNT_ID = cleanSecret("CF_ACCOUNT_ID");
const CF_API_TOKEN = cleanSecret("CF_API_TOKEN");
const GOOGLE_CLIENT_ID = cleanSecret("GOOGLE_CLIENT_ID");
const GOOGLE_CLIENT_SECRET = cleanSecret("GOOGLE_CLIENT_SECRET");
const YOUTUBE_REFRESH_TOKEN = cleanSecret("YOUTUBE_REFRESH_TOKEN");

// Built from arrays so phones/browsers can NEVER auto-link them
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

// One consistent channel mascot so viewers and YouTube recognize your series
const HERO_NAME = "Chiku Panda";
const HERO_LOOK =
  "Chiku, an ultra-cute chubby 3D baby panda with huge sparkling eyes, wearing a bright yellow cap and a red scarf";

// Rotates cleanly across days on a 1x/day schedule
const DAILY_SLOTS = [
  {
    id: "fruits_comedy",
    label: "Chiku + Talking 3D Fruits Comedy",
    formatDirective:
      "Chiku meets a funny talking 3D Indian fruit, snack, or kitchen object in a hilarious 15-second twist tied to today's season or India trend.",
    ytSeeds: ["talking fruits cartoon ", "funny hindi cartoon shorts ", "3d fruit story hindi "],
  },
  {
    id: "surprise_reveal",
    label: "Chiku Magic Surprise Reveal",
    formatDirective:
      "Chiku finds a giant glowing mystery egg, magic gift box, or secret door that opens fast into a cute hilarious reveal tied to today's theme.",
    ytSeeds: ["surprise egg hindi shorts ", "kids cartoon shorts hindi ", "magic box cartoon "],
  },
  {
    id: "jungle_kahani",
    label: "Chiku Mini Jungle Moral Kahani",
    formatDirective:
      "Chiku helps a cute tiny jungle friend with a clever 15-second twist and joyful happy ending tied to today's season or festival.",
    ytSeeds: ["hindi cartoon shorts ", "moral story hindi shorts ", "chidiya cartoon hindi "],
  },
];

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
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

  return {
    dateDisplay: dateDisplay,
    dateKey: dateKey,
  };
}

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn("Could not read " + HISTORY_FILE + ", starting fresh: " + err.message);
    return [];
  }
}

function saveHistoryEntry(history, entry) {
  try {
    const updated = history.concat([entry]).slice(-40);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(updated, null, 2) + "\n", "utf8");
  } catch (err) {
    console.warn("History save skipped (video already uploaded): " + err.message);
  }
}

function chooseSlot(_clock, history) {
  return DAILY_SLOTS[history.length % DAILY_SLOTS.length];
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
    throw new Error(cmd + " failed: " + (tail || err.message));
  }
}

async function fetchWithRetry(url, options, label, maxAttempts, timeoutMs) {
  const attempts = maxAttempts || 3;
  const timeout = timeoutMs || 90000;
  let lastErr;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(function () {
      controller.abort();
    }, timeout);

    try {
      const reqOpts = Object.assign({}, options || {}, { signal: controller.signal });
      const res = await fetch(url, reqOpts);
      clearTimeout(timer);

      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        const body = await res.text();
        lastErr = new Error(label + " HTTP " + res.status + ": " + body.slice(0, 300));
        if (attempt < attempts) {
          const wait = attempt * 3000;
          console.warn(label + " got HTTP " + res.status + ". Retrying in " + wait / 1000 + "s...");
          await sleep(wait);
          continue;
        }
        throw lastErr;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < attempts) {
        const wait = attempt * 3000;
        console.warn(label + " network error (" + err.message + "). Retrying in " + wait / 1000 + "s...");
        await sleep(wait);
      }
    }
  }
  throw lastErr;
}

// 0. Pre-flight check: verify all 6 secrets & YouTube OAuth BEFORE heavy work
async function preflightCheck() {
  const required = {
    GEMINI_API_KEY: GEMINI_API_KEY,
    CF_ACCOUNT_ID: CF_ACCOUNT_ID,
    CF_API_TOKEN: CF_API_TOKEN,
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: GOOGLE_CLIENT_SECRET,
    YOUTUBE_REFRESH_TOKEN: YOUTUBE_REFRESH_TOKEN,
  };
  const missing = Object.entries(required)
    .filter(function (pair) {
      return !pair[1];
    })
    .map(function (pair) {
      return pair[0];
    });
  if (missing.length > 0) {
    throw new Error("Missing GitHub Secrets: " + missing.join(", "));
  }

  const isHex32 =
    CF_ACCOUNT_ID.length === 32 &&
    CF_ACCOUNT_ID.replace(/[a-fA-F0-9]/g, "").length === 0;
  if (!isHex32) {
    throw new Error(
      "CF_ACCOUNT_ID must be a 32-character hex Account ID from Cloudflare Workers AI."
    );
  }

  if (!GOOGLE_CLIENT_ID.endsWith(GOOGLE_CLIENT_SUFFIX)) {
    throw new Error("GOOGLE_CLIENT_ID must end with " + GOOGLE_CLIENT_SUFFIX + ".");
  }

  if (YOUTUBE_REFRESH_TOKEN.startsWith("ya29.")) {
    throw new Error(
      "YOUTUBE_REFRESH_TOKEN starts with 'ya29.' - paste refresh_token ('1//...') instead."
    );
  }

  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: YOUTUBE_REFRESH_TOKEN });
  try {
    const tokenRes = await auth.getAccessToken();
    if (!tokenRes || !tokenRes.token) {
      throw new Error("Empty access token returned by Google OAuth.");
    }
  } catch (err) {
    const errData = err && err.response && err.response.data;
    const msg =
      (errData && (errData.error_description || errData.error)) ||
      err.message;
    throw new Error(
      "YouTube OAuth login failed (" +
        msg +
        "). Verify your 3 Google secrets match the same client and your app is published."
    );
  }

  return auth;
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, function (_m, inner) {
      return inner;
    })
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
    const url = HTTPS + TRENDS_HOST + "/trending/rss?geo=IN";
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
    for (let i = 0; i < Math.min(items.length, 20); i++) {
      const m = items[i].match(/<title>([\s\S]*?)<\/title>/i);
      if (m && m[1]) {
        const clean = decodeXmlEntities(m[1]);
        if (clean) topics.push(clean);
      }
    }
    return topics;
  } catch (err) {
    console.warn("Google Trends RSS skipped: " + err.message);
    return [];
  }
}

async function fetchYouTubeIndiaKidsSuggest(slotSeeds) {
  const results = new Set();
  for (let i = 0; i < slotSeeds.length; i++) {
    const seed = slotSeeds[i];
    try {
      const url =
        HTTPS +
        SUGGEST_HOST +
        "/complete/search?client=firefox&ds=yt&gl=in&hl=hi&q=" +
        encodeURIComponent(seed);
      const res = await fetchWithRetry(
        url,
        { headers: { "User-Agent": "Mozilla/5.0" } },
        "YouTubeSuggest(IN)",
        2,
        12000
      );
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data && data[1])) {
        const list = data[1].slice(0, 6);
        for (let j = 0; j < list.length; j++) {
          if (typeof list[j] === "string" && list[j].trim()) {
            results.add(list[j].trim());
          }
        }
      }
    } catch (err) {
      console.warn('YouTube Suggest skipped for "' + seed.trim() + '": ' + err.message);
    }
  }
  return Array.from(results);
}

async function fetchLiveWebTrendBrief(todayDisplay, slotLabel) {
  const searchModels = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-2.5-flash"];
  const researchPrompt = [
    "Today is " + todayDisplay + " in India.",
    "Search the web and give 3 short bullet points about:",
    '1. Trending Hindi kids cartoon Shorts ideas in India right now fitting "' + slotLabel + '".',
    "2. Any current or upcoming kid-friendly Indian festival, holiday, or seasonal theme this week.",
    "Keep it strictly under 100 words, plain text, kid-safe only.",
  ].join("\n");

  for (let i = 0; i < searchModels.length; i++) {
    const model = searchModels[i];
    try {
      const url = HTTPS + GEMINI_HOST + "/v1beta/models/" + model + ":generateContent";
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
        "GeminiSearch(" + model + ")",
        1,
        25000
      );

      if (!res.ok) continue;
      const data = await res.json();
      const cand = data && data.candidates && data.candidates[0];
      const parts = (cand && cand.content && cand.content.parts) || [];
      const text = parts
        .map(function (p) {
          return p.text || "";
        })
        .join("\n")
        .trim();
      if (text.length > 30) return text.slice(0, 800);
    } catch (_err) {
      // Fall back silently to RSS + YouTube Suggest
    }
  }
  return "";
}

async function gatherLiveIndiaTrends(clock, slot) {
  const results = await Promise.all([
    fetchGoogleTrendsIndia(),
    fetchYouTubeIndiaKidsSuggest(slot.ytSeeds),
    fetchLiveWebTrendBrief(clock.dateDisplay, slot.label),
  ]);
  const googleTrends = results[0];
  const ytSuggestions = results[1];
  const webBrief = results[2];

  console.log("Slot: " + slot.label + " (" + clock.dateDisplay + ")");
  console.log(" - Google Trends India items: " + googleTrends.length);
  console.log(" - YouTube India kids searches: " + ytSuggestions.length);
  console.log(
    " - Live web trend brief: " + (webBrief ? "OK" : "Skipped (using RSS + YT Suggest)")
  );

  return {
    todayDisplay: clock.dateDisplay,
    googleTrends: googleTrends,
    ytSuggestions: ytSuggestions,
    webBrief: webBrief,
  };
}

function extractJsonObject(rawText) {
  const fence = String.fromCharCode(96).repeat(3);
  let cleaned = String(rawText || "").trim();
  if (cleaned.startsWith(fence)) {
    const firstNewline = cleaned.indexOf("\n");
    cleaned = firstNewline !== -1 ? cleaned.slice(firstNewline + 1) : cleaned.slice(3);
  }
  if (cleaned.endsWith(fence)) {
    cleaned = cleaned.slice(0, -3);
  }
  cleaned = cleaned.trim();

  try {
    return JSON.parse(cleaned);
  } catch (_err) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON from Gemini output.");
  }
}

// 1. Write a tight 15-20s high-retention Hindi Short starring Chiku Panda
async function generateTrendingStory(trendData, slot, history) {
  const recent = history.slice(-25);
  const avoidBlock =
    recent.length > 0
      ? recent
          .map(function (h) {
            const trendName = h.trendUsed || "N/A";
            return (
              "- [" +
              h.date +
              '] Title: "' +
              h.title +
              '" - Theme: "' +
              trendName +
              '"'
            );
          })
          .join("\n")
      : "None yet (this is the first episode).";

  const trendSections = [
    "Today's Date in India: " + trendData.todayDisplay,
    "EPISODE FORMAT: " + slot.label + " - " + slot.formatDirective,
  ];
  if (trendData.webBrief) {
    trendSections.push("Live Web Research on India Kids Trends:\n" + trendData.webBrief);
  }
  if (trendData.ytSuggestions.length > 0) {
    trendSections.push(
      "Live YouTube India Kids Searches right now:\n- " + trendData.ytSuggestions.join("\n- ")
    );
  }
  if (trendData.googleTrends.length > 0) {
    trendSections.push(
      "Live Google Trends India headlines today (STRICTLY IGNORE politics, crime, death, finance, or adult news - ONLY borrow kid-safe festivals, seasons, sports joy, food, animals, or wholesome events):\n- " +
        trendData.googleTrends.join(", ")
    );
  }
  const trendContext = trendSections.join("\n\n");

  const prompt = [
    "You are an expert Indian Hindi kids YouTube Shorts writer focused on 100% viewer retention.",
    "Write ONE ultra-tight 15-to-20-second 3D animated Hindi Short starring our channel hero: " + HERO_LOOK + ".",
    "",
    "=== LIVE INDIA TREND DATA ===",
    trendContext,
    "=============================",
    "",
    "=== RECENT EPISODES (DO NOT REPEAT THESE PLOTS OR TITLES) ===",
    avoidBlock,
    "=============================================================",
    "",
    "Return ONLY valid JSON matching this exact structure (no markdown, no extra text):",
    "{",
    '  "trendUsed": "1 short phrase naming the seasonal or trending theme used",',
    '  "title": "Curiosity Hinglish title under 55 characters + 1 emoji (NO hashtags in title)",',
    '  "description": "1 cheerful Hinglish line about Chiku Panda story + exactly 3 hashtags: #hindicartoon #kidsstories #shorts",',
    '  "tags": ["chiku panda", "hindi cartoon", "kids stories hindi", "3d cartoon kids", "hindi kahani"],',
    '  "scenes": [',
    "    {",
    '      "narration": "Fast, punchy spoken Hindi sentence in Devanagari script (6 to 10 words ONLY, NO emojis).",',
    '      "caption": "Ultra-short Hinglish caption matching narration (3 to 6 words, ASCII letters ONLY, NO emojis).",',
    '      "imagePrompt": "Vibrant ultra-cute 3D animated kids movie render, bright sunny lighting, expressive wide eyes, centered subject, vertical 9:16 composition, ' +
      HERO_LOOK +
      ', [exact exciting visual action and colorful background], no text, no watermark"',
    "    }",
    "  ]",
    "}",
    "",
    "STRICT HIGH-RETENTION RULES:",
    "1. EXACTLY 4 SCENES (total duration ~16 seconds so viewers finish and replay!).",
    "   - Scene 1 (0-4s): INSTANT visual surprise or mystery hook right in frame 1 (NEVER start with 'Ek samay ki baat hai').",
    "   - Scene 2 (4-8s): Funny escalation or curious twist.",
    "   - Scene 3 (8-12s): Big colorful surprise reveal.",
    "   - Scene 4 (12-16s): Hilarious or heartwarming payoff with a quick playful question.",
    "2. HINDI ONLY: Write simple everyday spoken Hindi that Indian kids aged 4-9 love.",
    "3. CLEAN METADATA: NEVER put #viral, #trending, or #ytshorts anywhere in title, description, or tags.",
    "4. HERO CONSISTENCY: Keep " + HERO_LOOK + " big, cute, and centered in ALL 4 imagePrompts.",
    "5. 100% ORIGINAL & SAFE: No copyrighted names (Disney, Pixar, Chhota Bheem, Motu Patlu, Peppa, Cocomelon, Marvel) and zero scary/sad/violent content.",
  ].join("\n");

  const models = [
    process.env.GEMINI_MODEL,
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
  ].filter(Boolean);

  let lastError = "";
  for (let m = 0; m < models.length; m++) {
    const model = models[m];
    const url = HTTPS + GEMINI_HOST + "/v1beta/models/" + model + ":generateContent";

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
                temperature: 0.9,
              },
            }),
          },
          "GeminiStory(" + model + ")"
        );
      } catch (err) {
        lastError = err.message;
        break;
      }

      const text = await res.text();
      if (!res.ok) {
        lastError = "[" + model + "] HTTP " + res.status + ": " + text.slice(0, 300);
        console.warn("Gemini model " + model + " returned HTTP " + res.status + ", trying next model...");
        break;
      }

      try {
        const data = JSON.parse(text);
        const cand = data && data.candidates && data.candidates[0];
        const raw =
          cand &&
          cand.content &&
          cand.content.parts &&
          cand.content.parts[0] &&
          cand.content.parts[0].text;
        if (!raw) throw new Error("Empty candidate text.");

        const story = extractJsonObject(raw);
        story.title = typeof story.title === "string" ? story.title : "";
        story.description = typeof story.description === "string" ? story.description : "";
        story.trendUsed = typeof story.trendUsed === "string" ? story.trendUsed : slot.label;

        const validScenes = Array.isArray(story.scenes)
          ? story.scenes.filter(function (s) {
              return (
                s &&
                typeof s.narration === "string" &&
                s.narration.trim().length > 2 &&
                typeof s.imagePrompt === "string" &&
                s.imagePrompt.trim().length > 5
              );
            })
          : [];

        if (validScenes.length < 3) {
          throw new Error("Fewer than 3 valid scenes returned.");
        }

        // Cap at 4 tight scenes so total runtime stays around 15-20 seconds
        story.scenes = validScenes.slice(0, 4);
        const baseTags = Array.isArray(story.tags) ? story.tags : [];
        story.tags = baseTags.concat([
          "chiku panda",
          "hindi cartoon",
          "kids stories hindi",
          "3d animation kids",
        ]);

        console.log("Theme selected: " + story.trendUsed);
        console.log(
          'Story created [HI] with ' +
            model +
            ': "' +
            story.title +
            '" (' +
            story.scenes.length +
            " scenes)"
        );
        return story;
      } catch (parseErr) {
        lastError = "[" + model + "] JSON validation failed: " + parseErr.message;
        console.warn(lastError + " (attempt " + tryNum + "/2)");
      }
    }
  }

  throw new Error("All Gemini models failed. Last error: " + lastError);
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
  const parts = dims.split("x").map(Number);
  const w = parts[0];
  const h = parts[1];
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 100 || h < 100) {
    throw new Error("Invalid image dimensions: " + dims);
  }
}

// 2. Generate bright 3D cartoon image with Cloudflare (with safe-prompt + backup model fallbacks)
async function generateImage(imagePrompt, idx) {
  const safeOriginal = String(imagePrompt || "").replace(/\s+/g, " ").trim().slice(0, 1800);
  const safeFallbackPrompt =
    "Vibrant ultra-cute 3D animated kids movie render, glossy bright lighting, centered subject, " +
    HERO_LOOK +
    " smiling joyfully in a sunny colorful garden, no text, no watermark";

  const plans = [
    {
      model: "@cf/black-forest-labs/flux-1-schnell",
      body: { prompt: safeOriginal, steps: 4 },
      label: "Flux(scene " + (idx + 1) + ")",
    },
    {
      model: "@cf/black-forest-labs/flux-1-schnell",
      body: { prompt: safeFallbackPrompt, steps: 4 },
      label: "Flux-SafeFallback(scene " + (idx + 1) + ")",
    },
    {
      model: "@cf/bytedance/stable-diffusion-xl-lightning",
      body: { prompt: safeFallbackPrompt },
      label: "SDXL-Backup(scene " + (idx + 1) + ")",
    },
  ];

  let lastErr;
  for (let p = 0; p < plans.length; p++) {
    const plan = plans[p];
    try {
      const url =
        HTTPS +
        CF_HOST +
        "/client/v4/accounts/" +
        encodeURIComponent(CF_ACCOUNT_ID) +
        "/ai/run/" +
        plan.model;

      async function callCf(token) {
        return fetchWithRetry(
          url,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(plan.body),
          },
          plan.label
        );
      }

      let res = await callCf(CF_API_TOKEN);
      if (res.status === 401 && CF_API_TOKEN.startsWith("Cfut_")) {
        console.warn("CF_API_TOKEN started with capital 'Cfut_' - retrying with lowercase 'cfut_'...");
        res = await callCf("cfut_" + CF_API_TOKEN.slice(5));
      }

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error("HTTP " + res.status + ": " + errBody.slice(0, 300));
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      let imgBuffer;
      let ext = "jpg";

      if (contentType.includes("application/json")) {
        const json = await res.json();
        const b64 = json && json.result && json.result.image;
        if (!b64 || typeof b64 !== "string") {
          throw new Error("JSON response missing image base64.");
        }
        imgBuffer = Buffer.from(b64, "base64");
      } else {
        if (contentType.includes("png")) ext = "png";
        const arrayBuf = await res.arrayBuffer();
        imgBuffer = Buffer.from(arrayBuf);
      }

      const imgPath = path.join(TMP_DIR, "scene_" + idx + "." + ext);
      fs.writeFileSync(imgPath, imgBuffer);
      verifyImageFile(imgPath);
      return imgPath;
    } catch (err) {
      lastErr = err;
      console.warn(plan.label + " failed (" + err.message + "), trying fallback...");
      await sleep(1500);
    }
  }

  throw new Error(
    "All Cloudflare image attempts failed for scene " +
      (idx + 1) +
      ": " +
      (lastErr ? lastErr.message : "unknown error")
  );
}

function cleanHindiForTts(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\u0900-\u097FA-Za-z0-9\s.,!?'"-]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^-+\s*/, "")
    .trim();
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
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  return h + ":" + pad(m) + ":" + pad(s) + "." + pad(cs);
}

// Fast-changing 2-3 word Hinglish captions safely above YouTube Shorts buttons
function writeTimedAssCaptions(assPath, captionText, audioDur) {
  const clean = cleanCaptionAscii(captionText);
  if (!clean) return false;

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 1080",
    "PlayResY: 1920",
    "WrapStyle: 0",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Kids,DejaVu Sans,76,&H0000FFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,6,2,2,70,130,430,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");

  const words = clean.split(/\s+/).filter(Boolean);
  const chunks = [];
  for (let i = 0; i < words.length; i += 3) {
    chunks.push(words.slice(i, i + 3).join(" "));
  }

  const slotDur = Math.max(0.45, audioDur / Math.max(1, chunks.length));
  const eventLines = [];
  for (let c = 0; c < chunks.length; c++) {
    const start = c === 0 ? 0.04 : c * slotDur;
    const end = c === chunks.length - 1 ? Math.max(start + 0.35, audioDur) : (c + 1) * slotDur;
    eventLines.push(
      "Dialogue: 0," +
        toAssTime(start) +
        "," +
        toAssTime(end) +
        ",Kids,,0,0,0,," +
        chunks[c]
    );
  }

  fs.writeFileSync(assPath, header + "\n" + eventLines.join("\n") + "\n", "utf8");
  return true;
}

function getMediaDuration(filePath) {
  const raw = runCmd("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]).trim();
  const dur = Number(raw);
  return Number.isFinite(dur) && dur > 0 ? dur : 0;
}

// 3. Create lively Indian Hindi voiceover via edge-tts + automatic gTTS backup
async function generateVoice(narration, idx) {
  const audioPath = path.join(TMP_DIR, "scene_" + idx + ".mp3");
  const textPath = path.join(TMP_DIR, "scene_" + idx + ".txt");
  const cleanText = cleanHindiForTts(narration);

  if (!cleanText) {
    throw new Error("Scene " + (idx + 1) + " Hindi narration was empty after cleaning.");
  }

  fs.writeFileSync(textPath, cleanText, "utf8");

  const voices = ["hi-IN-SwaraNeural", "hi-IN-MadhurNeural"];
  let lastErr;
  for (let v = 0; v < voices.length; v++) {
    const voice = voices[v];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        runCmd("edge-tts", [
          "--voice=" + voice,
          "--rate=+10%",
          "--file=" + textPath,
          "--write-media=" + audioPath,
        ]);
        if (fs.existsSync(audioPath) && getMediaDuration(audioPath) > 0.3) {
          return audioPath;
        }
        throw new Error("edge-tts produced invalid audio.");
      } catch (err) {
        lastErr = err;
        console.warn("edge-tts (" + voice + ", attempt " + attempt + "/2) failed: " + err.message);
        await sleep(2000);
      }
    }
  }

  console.warn("Switching to backup gTTS Hindi voice for scene " + (idx + 1) + "...");
  try {
    runCmd("gtts-cli", [
      "-f", textPath,
      "-l", "hi",
      "-t", "co.in",
      "-o", audioPath,
    ]);
    if (fs.existsSync(audioPath) && getMediaDuration(audioPath) > 0.3) {
      return audioPath;
    }
  } catch (gErr) {
    throw new Error(
      "Both edge-tts and gTTS failed for scene " +
        (idx + 1) +
        ": " +
        (lastErr ? lastErr.message : "unknown") +
        " / " +
        gErr.message
    );
  }

  throw new Error(
    "Voice generation failed for scene " + (idx + 1) + ": " + (lastErr ? lastErr.message : "unknown")
  );
}

// 4. Turn image + Hindi voice + punchy captions into a snappy 1080x1920 vertical clip
function renderSceneClip(imgPath, audioPath, captionText, idx) {
  const clipPath = path.join(TMP_DIR, "scene_" + idx + ".mp4");
  const assPath = path.join(TMP_DIR, "scene_" + idx + ".ass");

  const audioDur = getMediaDuration(audioPath);
  if (audioDur <= 0) {
    throw new Error("Could not read duration of " + audioPath);
  }

  // Tight 0.12s beat between scenes eliminates dead air and prevents swipes
  const frames = Math.max(48, Math.ceil((audioDur + 0.12) * 30));
  const duration = frames / 30;
  const hasSubs = writeTimedAssCaptions(assPath, captionText, audioDur);

  const zoomExpr =
    idx % 2 === 0
      ? "min(1.0+0.15*on/" + frames + ",1.18)"
      : "max(1.15-0.15*on/" + frames + ",1.0)";

  const filterParts = [
    "scale=1440:2560:force_original_aspect_ratio=increase",
    "crop=1440:2560",
    "zoompan=z='" +
      zoomExpr +
      "':d=" +
      frames +
      ":x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30",
  ];

  if (hasSubs) {
    filterParts.push("ass=" + assPath.replace(/\\/g, "/"));
  }

  runCmd("ffmpeg", [
    "-y",
    "-i", imgPath,
    "-i", audioPath,
    "-vf", filterParts.join(","),
    "-af", "aresample=44100,apad",
    "-t", duration.toFixed(4),
    "-r", "30",
    "-video_track_timescale", "30000",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-ar", "44100",
    "-ac", "2",
    clipPath,
  ]);

  return clipPath;
}

// 5. Stitch all scenes cleanly and mix soft background music (with safe fallback)
function mergeClips(clipPaths) {
  const listPath = path.join(TMP_DIR, "list.txt");
  const listContent = clipPaths
    .map(function (p) {
      return "file '" + path.basename(p) + "'";
    })
    .join("\n");
  fs.writeFileSync(listPath, listContent, "utf8");

  const mergedNoMusic = path.join(TMP_DIR, "merged.mp4");
  runCmd("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listPath,
    "-c:v", "copy",
    "-c:a", "aac",
    "-ar", "44100",
    "-ac", "2",
    mergedNoMusic,
  ]);

  let mixedWithBgm = false;
  if (fs.existsSync("bgm.mp3") && fs.statSync("bgm.mp3").size > 1024) {
    try {
      if (getMediaDuration("bgm.mp3") > 0.5) {
        runCmd("ffmpeg", [
          "-y",
          "-i", mergedNoMusic,
          "-stream_loop", "-1",
          "-i", "bgm.mp3",
          "-filter_complex",
          "[0:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[voice];" +
            "[1:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.14[bgm];" +
            "[voice][bgm]amix=inputs=2:duration=first:normalize=0[aout]",
          "-map", "0:v",
          "-map", "[aout]",
          "-c:v", "copy",
          "-c:a", "aac",
          "-ar", "44100",
          "-ac", "2",
          "-movflags", "+faststart",
          "-shortest",
          FINAL_VIDEO,
        ]);
        mixedWithBgm = true;
      }
    } catch (err) {
      console.warn("bgm.mp3 mix skipped (" + err.message + ") - falling back to clean voice track.");
    }
  }

  if (!mixedWithBgm) {
    runCmd("ffmpeg", [
      "-y",
      "-i", mergedNoMusic,
      "-c", "copy",
      "-movflags", "+faststart",
      FINAL_VIDEO,
    ]);
  }

  const finalDur = getMediaDuration(FINAL_VIDEO);
  if (!fs.existsSync(FINAL_VIDEO) || fs.statSync(FINAL_VIDEO).size < 10000 || finalDur < 5) {
    throw new Error("Final video validation failed (duration: " + finalDur + "s).");
  }
  if (finalDur >= 178) {
    throw new Error("Final video is " + finalDur.toFixed(1) + "s, exceeding the 180s Shorts limit.");
  }
  console.log("Final Short ready: " + finalDur.toFixed(1) + "s (1080x1920)");
}

// Remove generic spam tags like viral/trending/ytshorts
function sanitizeTags(rawTags) {
  const blocked = new Set(["viral", "trending", "ytshorts", "trending shorts", "viral shorts"]);
  const fallback = ["chiku panda", "hindi cartoon", "kids stories hindi", "3d animation kids"];
  const list = Array.isArray(rawTags) && rawTags.length > 0 ? rawTags : fallback;
  const seen = new Set();
  const result = [];
  let totalLen = 0;

  for (let i = 0; i < list.length; i++) {
    const tag = list[i];
    if (typeof tag !== "string") continue;
    const clean = safeSlice(tag.replace(/[<>#]/g, "").replace(/\s+/g, " ").trim(), 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (blocked.has(key) || seen.has(key)) continue;
    if (totalLen + clean.length + 2 > 380) break;
    seen.add(key);
    result.push(clean);
    totalLen += clean.length + 2;
  }

  return result.length > 0 ? result : fallback;
}

function cleanDescription(rawDesc) {
  const base = String(rawDesc || "Chiku Panda ki nayi mazedar kahani!")
    .replace(/[<>]/g, "")
    .replace(/#(viral|trending|ytshorts)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const hasCoreTags =
    base.toLowerCase().includes("#hindicartoon") && base.toLowerCase().includes("#shorts");
  const full = hasCoreTags ? base : base + "\n\n#hindicartoon #kidsstories #shorts";
  return safeSlice(full, 4500);
}

// 6. Schedule 45 minutes ahead (lets YouTube index fully before hitting the Shorts feed)
async function uploadToYouTube(auth, story) {
  const youtube = google.youtube({ version: "v3", auth: auth });

  const safeTitle = safeSlice(
    (story.title || "Chiku Panda ka Jaadui Surprise!")
      .replace(/[<>]/g, "")
      .replace(/#(viral|trending|ytshorts|shorts)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim(),
    90
  );

  const safeDescription = cleanDescription(story.description);
  const safeTags = sanitizeTags(story.tags);

  // Schedule 45 minutes ahead (YouTube requires privacyStatus: "private" with publishAt)
  const publishAtIso = new Date(Date.now() + 45 * 60 * 1000).toISOString();

  const uploadModes = [
    {
      label: "Scheduled (+45 min)",
      status: {
        privacyStatus: "private",
        publishAt: publishAtIso,
        selfDeclaredMadeForKids: true,
        containsSyntheticMedia: false,
      },
    },
    {
      label: "Direct Public Fallback",
      status: {
        privacyStatus: "public",
        selfDeclaredMadeForKids: true,
        containsSyntheticMedia: false,
      },
    },
  ];

  let lastErr;
  for (let modeIdx = 0; modeIdx < uploadModes.length; modeIdx++) {
    const mode = uploadModes[modeIdx];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log("Uploading mode: " + mode.label + "...");
        const res = await youtube.videos.insert({
          part: ["snippet", "status"],
          requestBody: {
            snippet: {
              title: safeTitle,
              description: safeDescription,
              tags: safeTags,
              categoryId: "1",
              defaultLanguage: "hi",
              defaultAudioLanguage: "hi",
            },
            status: mode.status,
          },
          media: {
            body: fs.createReadStream(FINAL_VIDEO),
          },
        });

        fs.writeFileSync(UPLOADED_FLAG, String(res.data.id || "ok"), "utf8");

        return {
          videoId: res.data.id,
          url: HTTPS + YT_HOST + "/shorts/" + res.data.id,
          title: safeTitle,
          mode: mode.label,
        };
      } catch (err) {
        lastErr = err;
        const status = Number((err && (err.code || (err.response && err.response.status))) || 0);
        const apiMsg =
          (err &&
            err.response &&
            err.response.data &&
            err.response.data.error &&
            err.response.data.error.message) ||
          err.message;
        if (status === 403 && /quota/i.test(apiMsg)) {
          throw new Error("YouTube daily API quota exceeded. Resets at midnight Pacific Time.");
        }
        if (attempt < 2 && status >= 500 && status < 600) {
          console.warn("YouTube server error (" + status + ": " + apiMsg + "). Retrying in 5s...");
          await sleep(5000);
          continue;
        }
        console.warn(mode.label + " failed (HTTP " + (status || "unknown") + "): " + apiMsg);
        break;
      }
    }
  }

  throw new Error("YouTube upload failed: " + (lastErr ? lastErr.message : "unknown error"));
}

async function main() {
  console.log("0/6 Checking secrets and YouTube login...");
  const auth = await preflightCheck();

  const clock = getIndiaClock();
  const history = loadHistory();
  const slot = chooseSlot(clock, history);

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  console.log("1/6 Checking live India trends for [" + slot.label + "]...");
  const trendData = await gatherLiveIndiaTrends(clock, slot);

  console.log(
    "2/6 Writing tight 15-20s Hindi Short for " +
      HERO_NAME +
      " (avoiding " +
      history.length +
      " past uploads)..."
  );
  const story = await generateTrendingStory(trendData, slot, history);

  const clipPaths = [];
  for (let i = 0; i < story.scenes.length; i++) {
    const scene = story.scenes[i];
    console.log("3/6 Scene " + (i + 1) + "/" + story.scenes.length + ": painting 3D image...");
    const imgPath = await generateImage(scene.imagePrompt, i);

    console.log("4/6 Scene " + (i + 1) + "/" + story.scenes.length + ": creating Hindi voice...");
    const audioPath = await generateVoice(scene.narration, i);

    console.log("5/6 Scene " + (i + 1) + "/" + story.scenes.length + ": rendering clip...");
    const clipPath = renderSceneClip(imgPath, audioPath, scene.caption || scene.narration, i);
    clipPaths.push(clipPath);

    if (i < story.scenes.length - 1) await sleep(1000);
  }

  console.log("Merging scenes + music...");
  mergeClips(clipPaths);

  console.log("6/6 Uploading Short to YouTube (scheduled +45 min for clean indexing)...");
  const uploaded = await uploadToYouTube(auth, story);

  saveHistoryEntry(history, {
    date: clock.dateKey,
    slot: slot.id,
    title: uploaded.title,
    characterName: HERO_NAME,
    trendUsed: story.trendUsed,
    language: "hi",
    videoId: uploaded.videoId,
  });

  console.log("SUCCESS (" + uploaded.mode + ")! Short URL: " + uploaded.url);
}

main().catch(function (err) {
  console.error("BOT FAILED:", err.message || err);
  process.exit(1);
});
