import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { google } from "googleapis";

// Strip accidental spaces, newlines, or surrounding quotes from GitHub Secrets
function cleanSecret(name) {
  return (process.env[name] || "").trim().replace(/^["']|["']$/g, "");
}

const GEMINI_API_KEY = cleanSecret("GEMINI_API_KEY");
const CF_ACCOUNT_ID = cleanSecret("CF_ACCOUNT_ID");
const CF_API_TOKEN = cleanSecret("CF_API_TOKEN");
const GOOGLE_CLIENT_ID = cleanSecret("GOOGLE_CLIENT_ID");
const GOOGLE_CLIENT_SECRET = cleanSecret("GOOGLE_CLIENT_SECRET");
const YOUTUBE_REFRESH_TOKEN = cleanSecret("YOUTUBE_REFRESH_TOKEN");

// Built from arrays so browsers/editors can NEVER auto-link them into broken URLs
const HTTPS = ["https", "://"].join("");
const GEMINI_HOST = ["generativelanguage", "googleapis", "com"].join(".");
const CF_HOST = ["api", "cloudflare", "com"].join(".");
const YT_HOST = ["youtube", "com"].join(".");
const GOOGLE_CLIENT_SUFFIX = ["", "apps", "googleusercontent", "com"].join(".");

const TMP_DIR = "tmp";
const FINAL_VIDEO = path.join(TMP_DIR, "final_short.mp4");

const CHARACTERS = [
  "Pip, a tiny blue baby elephant wearing a yellow scarf",
  "Milo, a fluffy orange baby fox with a green leaf hat",
  "Lulu, a chubby white baby panda wearing red overalls",
  "Bobo, a cheerful mint-green baby turtle with a polka-dot shell",
  "Zuzu, a tiny golden puppy with floppy ears and a blue bandana",
];

const LESSONS = [
  "sharing snacks with a friend",
  "telling the truth even when nervous",
  "saying thank you and please",
  "waiting patiently for your turn",
  "helping a smaller friend who dropped something",
  "trying again after making a mistake",
  "cleaning up toys before bedtime",
  "being kind to someone who feels left out",
  "listening carefully before rushing in",
  "brushing teeth and smiling bright",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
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

      if (res.status === 429 || res.status >= 500) {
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

// 0. Pre-flight check: verify all 6 secrets & YouTube login BEFORE doing heavy work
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
      "CF_ACCOUNT_ID format looks wrong (must be a 32-character hex Account ID from Cloudflare Workers AI page)."
    );
  }

  if (!GOOGLE_CLIENT_ID.endsWith(GOOGLE_CLIENT_SUFFIX)) {
    throw new Error(
      `GOOGLE_CLIENT_ID format looks wrong (must end with ${GOOGLE_CLIENT_SUFFIX}).`
    );
  }

  if (YOUTUBE_REFRESH_TOKEN.startsWith("ya29.")) {
    throw new Error(
      "YOUTUBE_REFRESH_TOKEN starts with 'ya29.' — you pasted the temporary access_token instead of refresh_token (which starts with '1//')."
    );
  }

  // Test YouTube OAuth token refresh right away so bad credentials fail in 2 seconds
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
      `YouTube OAuth login failed (${msg}). Fix: make sure GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and YOUTUBE_REFRESH_TOKEN are from the SAME OAuth client, and your app is published (or re-authorize if Testing token expired after 7 days).`
    );
  }

  return auth;
}

// Parse JSON even if the model wraps it in markdown fences or extra text
function extractJsonObject(rawText) {
  const cleaned = rawText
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

// 1. Write a 5-scene kids moral story with Gemini
async function generateStory() {
  const character = pickRandom(CHARACTERS);
  const lesson = pickRandom(LESSONS);

  const prompt = `Write an original, cheerful 30-second 3D animated kids moral story for YouTube Shorts.
Main character (keep exact appearance in every scene): ${character}.
Moral/theme: ${lesson}.

Return ONLY valid JSON matching this exact format (no markdown, no extra text):
{
  "title": "Catchy kid-friendly title under 65 characters #Shorts",
  "description": "2 short kid-friendly sentences plus 4 safe hashtags like #KidsStories #Shorts #MoralStory #Animation",
  "tags": ["kids", "shorts", "moral story", "3d animation", "kids stories"],
  "scenes": [
    {
      "narration": "One simple cheerful sentence (8 to 14 words, plain English, no emojis).",
      "imagePrompt": "Cute 3D clay-shaded animated kids movie style, bright pastel lighting, centered subject, vertical framing, ${character}, [describe exact simple action and colorful background], no text, no watermark"
    }
  ]
}

Rules:
- Exactly 5 scenes.
- Do not mention copyrighted names like Disney, Pixar, Cocomelon, or Marvel.
- Keep the main character centered in every imagePrompt so vertical cropping looks clean.
- Keep words simple for young children.`;

  const models = [
    process.env.GEMINI_MODEL,
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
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
                temperature: 0.9,
              },
            }),
          },
          `Gemini(${model})`
        );
      } catch (err) {
        lastError = err.message;
        break;
      }

      const text = await res.text();
      if (!res.ok) {
        lastError = `[${model}] HTTP ${res.status}: ${text.slice(0, 300)}`;
        console.warn(`Gemini model ${model} returned HTTP ${res.status}, trying next model...`);
        break;
      }

      try {
        const data = JSON.parse(text);
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) throw new Error("Empty candidate text.");

        const story = extractJsonObject(raw);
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

        if (validScenes.length < 3) {
          throw new Error("Fewer than 3 valid scenes returned.");
        }

        story.scenes = validScenes.slice(0, 6);
        console.log(`Story created with ${model}: "${story.title}" (${story.scenes.length} scenes)`);
        return story;
      } catch (parseErr) {
        lastError = `[${model}] JSON validation failed: ${parseErr.message}`;
        console.warn(`${lastError} (attempt ${tryNum}/2)`);
      }
    }
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}

// 2. Generate one 3D cartoon image with Cloudflare Workers AI (flux-1-schnell)
async function generateImage(imagePrompt, idx) {
  const url = `${HTTPS}${CF_HOST}/client/v4/accounts/${encodeURIComponent(
    CF_ACCOUNT_ID
  )}/ai/run/@cf/black-forest-labs/flux-1-schnell`;

  // Cloudflare flux-1-schnell enforces prompt <= 2048 chars and steps <= 8
  const safePrompt = imagePrompt.replace(/\s+/g, " ").trim().slice(0, 1800);

  async function requestImage(token) {
    return fetchWithRetry(
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: safePrompt,
          steps: 4,
        }),
      },
      `Cloudflare(scene ${idx + 1})`
    );
  }

  let res = await requestImage(CF_API_TOKEN);

  // Auto-fix accidental phone auto-capitalization ("Cfut_..." -> "cfut_...")
  if (res.status === 401 && CF_API_TOKEN.startsWith("Cfut_")) {
    console.warn("CF_API_TOKEN started with capital 'Cfut_' — retrying with lowercase 'cfut_'...");
    res = await requestImage("cfut_" + CF_API_TOKEN.slice(5));
  }

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(
      `Cloudflare image ${idx + 1} failed (HTTP ${res.status}): ${errBody.slice(0, 350)}`
    );
  }

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  let imgBuffer;
  let ext = "jpg";

  if (contentType.includes("application/json")) {
    const json = await res.json();
    const b64 = json?.result?.image;
    if (!b64 || typeof b64 !== "string") {
      throw new Error(`Cloudflare returned JSON without image data for scene ${idx + 1}.`);
    }
    imgBuffer = Buffer.from(b64, "base64");
  } else {
    if (contentType.includes("png")) ext = "png";
    const arrayBuf = await res.arrayBuffer();
    imgBuffer = Buffer.from(arrayBuf);
  }

  if (!imgBuffer || imgBuffer.length < 1024) {
    throw new Error(`Cloudflare returned an empty/corrupt image for scene ${idx + 1}.`);
  }

  const imgPath = path.join(TMP_DIR, `scene_${idx}.${ext}`);
  fs.writeFileSync(imgPath, imgBuffer);
  return imgPath;
}

// Helper: format seconds into SRT timestamp (HH:MM:SS,mmm)
function toSrtTime(totalSeconds) {
  const msTotal = Math.max(0, Math.round(totalSeconds * 1000));
  const ms = msTotal % 1000;
  const s = Math.floor(msTotal / 1000) % 60;
  const m = Math.floor(msTotal / 60000) % 60;
  const h = Math.floor(msTotal / 3600000);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

// Helper: guarantee valid SRT captions even if edge-tts writes VTT or an empty file
function ensureValidSrt(subsPath, cleanText, duration) {
  if (fs.existsSync(subsPath)) {
    let raw = fs.readFileSync(subsPath, "utf8").replace(/^\uFEFF/, "").trim();
    if (raw.includes("-->")) {
      if (raw.startsWith("WEBVTT")) {
        // Convert WebVTT timestamps (dots) to SRT (commas) and strip header
        const blocks = raw
          .replace(/^WEBVTT[^\n]*\n+/, "")
          .split(/\n{2,}/)
          .map((b) => b.trim())
          .filter((b) => b.includes("-->"));
        const srtBlocks = blocks.map((block, i) => {
          const lines = block.split("\n");
          const timeIdx = lines.findIndex((l) => l.includes("-->"));
          const timeLine = lines[timeIdx].replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2");
          const captionText = lines.slice(timeIdx + 1).join("\n").trim();
          return `${i + 1}\n${timeLine}\n${captionText}`;
        });
        if (srtBlocks.length > 0) {
          fs.writeFileSync(subsPath, srtBlocks.join("\n\n") + "\n", "utf8");
          return;
        }
      } else {
        return; // Already valid SRT
      }
    }
  }

  // Fallback: split narration into 2 short timed cues across the audio duration
  const words = cleanText.split(/\s+/).filter(Boolean);
  const mid = Math.ceil(words.length / 2);
  const part1 = words.slice(0, mid).join(" ");
  const part2 = words.slice(mid).join(" ");
  const half = Math.max(0.8, duration / 2);

  let srt = `1\n${toSrtTime(0.05)} --> ${toSrtTime(part2 ? half : Math.max(0.5, duration - 0.1))}\n${part1}\n`;
  if (part2) {
    srt += `\n2\n${toSrtTime(half)} --> ${toSrtTime(Math.max(half + 0.4, duration - 0.1))}\n${part2}\n`;
  }
  fs.writeFileSync(subsPath, srt, "utf8");
}

// 3. Create kids voiceover + subtitle timestamps using free edge-tts (with retries & fallback voice)
async function generateVoice(narration, idx) {
  const audioPath = path.join(TMP_DIR, `scene_${idx}.mp3`);
  const subsPath = path.join(TMP_DIR, `scene_${idx}.srt`);

  const cleanText = narration
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^-+\s*/, "")
    .trim();

  if (!cleanText) {
    throw new Error(`Scene ${idx + 1} narration was empty after cleaning.`);
  }

  const voices = ["en-US-AnaNeural", "en-US-JennyNeural"];
  let lastErr;

  for (const voice of voices) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        runCmd("edge-tts", [
          `--voice=${voice}`,
          `--text=${cleanText}`,
          `--write-media=${audioPath}`,
          `--write-subtitles=${subsPath}`,
        ]);
        if (fs.existsSync(audioPath) && fs.statSync(audioPath).size > 500) {
          return { audioPath, subsPath, cleanText };
        }
        throw new Error("edge-tts created an empty audio file.");
      } catch (err) {
        lastErr = err;
        console.warn(`edge-tts (${voice}, attempt ${attempt}/2) failed: ${err.message}`);
        await sleep(2000);
      }
    }
  }

  throw new Error(`Voice generation failed for scene ${idx + 1}: ${lastErr?.message}`);
}

// 4. Turn image + audio + captions into one smooth 1080x1920 vertical clip
function renderSceneClip(imgPath, audioPath, subsPath, cleanText, idx) {
  const clipPath = path.join(TMP_DIR, `scene_${idx}.mp4`);

  const rawDuration = runCmd("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    audioPath,
  ]).trim();

  const audioDur = Number(rawDuration);
  if (!Number.isFinite(audioDur) || audioDur <= 0) {
    throw new Error(`Could not read duration of ${audioPath}`);
  }

  const duration = Math.max(2.0, audioDur + 0.35);
  const frames = Math.ceil(duration * 30);

  ensureValidSrt(subsPath, cleanText, audioDur);

  const safeSubPath = subsPath.replace(/\\/g, "/");
  const filterChain = [
    "scale=1440:2560:force_original_aspect_ratio=increase",
    "crop=1440:2560",
    `zoompan=z='min(zoom+0.0009,1.10)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30`,
    `subtitles=${safeSubPath}:force_style='FontName=DejaVu Sans,FontSize=14,Bold=1,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=55,MarginL=25,MarginR=25'`,
  ].join(",");

  runCmd("ffmpeg", [
    "-y",
    "-i", imgPath,
    "-i", audioPath,
    "-vf", filterChain,
    "-af", "apad",
    "-t", duration.toFixed(2),
    "-r", "30",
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

// 5. Stitch all scenes together and mix soft background music (only if bgm.mp3 is valid)
function mergeClips(clipPaths) {
  const listPath = path.join(TMP_DIR, "list.txt");
  const listContent = clipPaths
    .map((p) => `file '${path.basename(p)}'`)
    .join("\n");
  fs.writeFileSync(listPath, listContent, "utf8");

  const mergedNoMusic = path.join(TMP_DIR, "merged.mp4");
  runCmd("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listPath,
    "-c", "copy",
    mergedNoMusic,
  ]);

  let hasValidBgm = false;
  if (fs.existsSync("bgm.mp3") && fs.statSync("bgm.mp3").size > 1024) {
    try {
      const bgmDur = Number(
        runCmd("ffprobe", [
          "-v", "error",
          "-show_entries", "format=duration",
          "-of", "default=noprint_wrappers=1:nokey=1",
          "bgm.mp3",
        ]).trim()
      );
      hasValidBgm = Number.isFinite(bgmDur) && bgmDur > 0.5;
    } catch {
      hasValidBgm = false;
    }
  }

  if (hasValidBgm) {
    runCmd("ffmpeg", [
      "-y",
      "-i", mergedNoMusic,
      "-stream_loop", "-1",
      "-i", "bgm.mp3",
      "-filter_complex",
      "[1:a]volume=0.12[bgm];[0:a][bgm]amix=inputs=2:duration=first:normalize=0[aout]",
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
  } else {
    console.warn("bgm.mp3 missing or invalid — continuing cleanly without background music.");
    runCmd("ffmpeg", [
      "-y",
      "-i", mergedNoMusic,
      "-c", "copy",
      "-movflags", "+faststart",
      FINAL_VIDEO,
    ]);
  }

  if (!fs.existsSync(FINAL_VIDEO) || fs.statSync(FINAL_VIDEO).size < 10000) {
    throw new Error("Final rendered video file is missing or too small.");
  }
}

// Helper: obey YouTube's strict 500-char combined tags limit and disallow < >
function sanitizeTags(rawTags) {
  const fallback = ["kids", "shorts", "moral story", "animation"];
  const list = Array.isArray(rawTags) && rawTags.length > 0 ? rawTags : fallback;
  const result = [];
  let totalLen = 0;

  for (const tag of list) {
    if (typeof tag !== "string") continue;
    const clean = tag.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!clean) continue;
    if (totalLen + clean.length + 2 > 420) break;
    result.push(clean);
    totalLen += clean.length + 2;
  }

  return result.length > 0 ? result : fallback;
}

// 6. Upload the finished vertical MP4 to YouTube Shorts
async function uploadToYouTube(auth, story) {
  const youtube = google.youtube({ version: "v3", auth });

  let safeTitle = (story.title || "Cute Kids Moral Story #Shorts")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!safeTitle.toLowerCase().includes("#shorts")) {
    safeTitle = `${safeTitle.slice(0, 88)} #Shorts`;
  }
  safeTitle = safeTitle.slice(0, 98);

  const safeDescription = (story.description || "#KidsStories #Shorts")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 4800);

  const safeTags = sanitizeTags(story.tags);

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await youtube.videos.insert({
        part: ["snippet", "status"],
        notifySubscribers: true,
        requestBody: {
          snippet: {
            title: safeTitle,
            description: safeDescription,
            tags: safeTags,
            categoryId: "1",
            defaultLanguage: "en",
          },
          status: {
            // Keep "private" for your first 2-3 tests, then change to "public"
            privacyStatus: "private",
            selfDeclaredMadeForKids: true,
            containsSyntheticMedia: false,
          },
        },
        media: {
          body: fs.createReadStream(FINAL_VIDEO),
        },
      });

      return `${HTTPS}${YT_HOST}/shorts/${res.data.id}`;
    } catch (err) {
      const status = err?.code || err?.response?.status;
      const apiMsg = err?.response?.data?.error?.message || err.message;
      if (status === 403 && /quota/i.test(apiMsg)) {
        throw new Error("YouTube daily API quota exceeded. Wait until midnight Pacific Time.");
      }
      if (attempt < 2 && (!status || status >= 500)) {
        console.warn(`YouTube upload attempt ${attempt} failed (${apiMsg}). Retrying in 5s...`);
        await sleep(5000);
        continue;
      }
      throw new Error(`YouTube upload failed (HTTP ${status || "unknown"}): ${apiMsg}`);
    }
  }
}

async function main() {
  console.log("0/5 Checking secrets and YouTube login...");
  const auth = await preflightCheck();

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  console.log("1/5 Writing kids story with Gemini...");
  const story = await generateStory();

  const clipPaths = [];
  for (let i = 0; i < story.scenes.length; i++) {
    const scene = story.scenes[i];
    console.log(`2/5 Scene ${i + 1}/${story.scenes.length}: painting 3D image...`);
    const imgPath = await generateImage(scene.imagePrompt, i);

    console.log(`3/5 Scene ${i + 1}/${story.scenes.length}: creating kids voice...`);
    const { audioPath, subsPath, cleanText } = await generateVoice(scene.narration, i);

    console.log(`4/5 Scene ${i + 1}/${story.scenes.length}: rendering clip...`);
    const clipPath = renderSceneClip(imgPath, audioPath, subsPath, cleanText, i);
    clipPaths.push(clipPath);

    if (i < story.scenes.length - 1) await sleep(1000);
  }

  console.log("Merging scenes + music...");
  mergeClips(clipPaths);

  console.log("5/5 Uploading Short to YouTube...");
  const shortUrl = await uploadToYouTube(auth, story);
  console.log("SUCCESS! Your Short is uploaded:", shortUrl);
}

main().catch((err) => {
  console.error("BOT FAILED:", err.message || err);
  process.exit(1);
});
