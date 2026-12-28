import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { google } from "googleapis";

const {
  GEMINI_API_KEY,
  CF_ACCOUNT_ID,
  CF_API_TOKEN,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  YOUTUBE_REFRESH_TOKEN,
} = process.env;

const TMP_DIR = "tmp";
const FINAL_VIDEO = path.join(TMP_DIR, "final_short.mp4");

// Check that all 6 GitHub Secrets are present before running
function checkEnv() {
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
}

// Rotating original characters and lessons so episodes stay fresh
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

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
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
      "narration": "One simple cheerful sentence (8 to 14 words, no emojis).",
      "imagePrompt": "Cute 3D clay-shaded animated kids movie style, bright pastel lighting, centered subject, vertical composition, ${character}, [describe exact simple action and colorful background], no text, no watermark"
    }
  ]
}

Rules:
- Exactly 5 scenes.
- Do not mention copyrighted names like Disney, Pixar, Cocomelon, or Marvel.
- Keep the main character centered in every imagePrompt so vertical cropping looks clean.
- Keep words simple for young children.`;

  // Uses Gemini's x-goog-api-key header (works with AQ. and AIzaSy keys)
  const models = [
    process.env.GEMINI_MODEL,
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
  ].filter(Boolean);

  let lastError = "";
  for (const model of models) {
      const url =
    "https" +
    "://api.cloudflare.com/client/v4/accounts/" +
    CF_ACCOUNT_ID.trim() +
    "/ai/run/@cf/black-forest-labs/flux-1-schnell";

    const res = await fetch(url, {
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
    });

    const text = await res.text();
    if (!res.ok) {
      lastError = `[${model}] HTTP ${res.status}: ${text}`;
      console.warn(`Gemini model ${model} failed (${res.status}), trying next...`);
      if (res.status === 404) continue;
      throw new Error(lastError);
    }

    const data = JSON.parse(text);
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) throw new Error(`Empty response from Gemini (${model}): ${text}`);

    const cleaned = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    const story = JSON.parse(cleaned);
    if (!Array.isArray(story.scenes) || story.scenes.length < 3) {
      throw new Error("Gemini returned fewer than 3 scenes.");
    }
    console.log(`Story created with ${model}: "${story.title}"`);
    return story;
  }

  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}

// 2. Generate one 3D cartoon image with Cloudflare Workers AI (flux-1-schnell)
async function generateImage(imagePrompt, idx) {
  const url = `[https://api.cloudflare.com/client/v4/accounts/$](https://api.cloudflare.com/client/v4/accounts/$){CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CF_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: imagePrompt,
      steps: 4,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Cloudflare image ${idx} failed (HTTP ${res.status}): ${errBody}`);
  }

  const contentType = res.headers.get("content-type") || "";
  const ext = contentType.includes("png") ? "png" : "jpg";
  const imgPath = path.join(TMP_DIR, `scene_${idx}.${ext}`);

  if (contentType.includes("application/json")) {
    const json = await res.json();
    const b64 = json?.result?.image;
    if (!b64) {
      throw new Error(`Cloudflare returned JSON without image for scene ${idx}`);
    }
    fs.writeFileSync(imgPath, Buffer.from(b64, "base64"));
  } else {
    const arrayBuf = await res.arrayBuffer();
    fs.writeFileSync(imgPath, Buffer.from(arrayBuf));
  }

  return imgPath;
}

// 3. Create kids voiceover + subtitle timestamps using free edge-tts
function generateVoice(narration, idx) {
  const audioPath = path.join(TMP_DIR, `scene_${idx}.mp3`);
  const subsPath = path.join(TMP_DIR, `scene_${idx}.srt`);
  const cleanText = narration
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  execFileSync("edge-tts", [
    "--voice", "en-US-AnaNeural",
    "--text", cleanText,
    "--write-media", audioPath,
    "--write-subtitles", subsPath,
  ]);

  return { audioPath, subsPath };
}

// 4. Turn image + audio + captions into one smooth 1080x1920 vertical clip
function renderSceneClip(imgPath, audioPath, subsPath, idx) {
  const clipPath = path.join(TMP_DIR, `scene_${idx}.mp4`);
  const rawDuration = execFileSync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    audioPath,
  ])
    .toString()
    .trim();

  const duration = Math.max(2, Number(rawDuration) + 0.35);
  const frames = Math.ceil(duration * 30);

  // Upscale before zoompan so zooming looks smooth instead of shaky
  const hasSubs = fs.existsSync(subsPath) && fs.statSync(subsPath).size > 0;
  const filterParts = [
    "scale=2160:3840:force_original_aspect_ratio=increase",
    "crop=2160:3840",
    `zoompan=z='min(zoom+0.0010,1.12)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30`,
  ];
  if (hasSubs) {
    filterParts.push(
      `subtitles=${subsPath}:force_style='FontName=DejaVu Sans,FontSize=14,Bold=1,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=55,MarginL=25,MarginR=25'`
    );
  }

  execFileSync("ffmpeg", [
    "-y",
    "-i", imgPath,
    "-i", audioPath,
    "-vf", filterParts.join(","),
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

// 5. Stitch all scenes together and mix soft background music (if bgm.mp3 exists)
function mergeClips(clipPaths) {
  const listPath = path.join(TMP_DIR, "list.txt");
  const listContent = clipPaths
    .map((p) => `file '${path.basename(p)}'`)
    .join("\n");
  fs.writeFileSync(listPath, listContent);

  const mergedNoMusic = path.join(TMP_DIR, "merged.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listPath,
    "-c", "copy",
    mergedNoMusic,
  ]);

  if (fs.existsSync("bgm.mp3")) {
    execFileSync("ffmpeg", [
      "-y",
      "-i", mergedNoMusic,
      "-stream_loop", "-1",
      "-i", "bgm.mp3",
      "-filter_complex", "[1:a]volume=0.12[bgm];[0:a][bgm]amix=inputs=2:duration=first:normalize=0[aout]",
      "-map", "0:v",
      "-map", "[aout]",
      "-c:v", "copy",
      "-c:a", "aac",
      "-ar", "44100",
      "-ac", "2",
      "-shortest",
      FINAL_VIDEO,
    ]);
  } else {
    console.warn("bgm.mp3 not found — continuing without background music.");
    fs.copyFileSync(mergedNoMusic, FINAL_VIDEO);
  }
}

// 6. Upload the finished vertical MP4 to YouTube Shorts
async function uploadToYouTube(story) {
  const auth = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET
  );
  auth.setCredentials({ refresh_token: YOUTUBE_REFRESH_TOKEN });

  const youtube = google.youtube({ version: "v3", auth });

  const safeTitle = (story.title || "Cute Kids Moral Story #Shorts")
    .replace(/[<>]/g, "")
    .slice(0, 100);
  const safeDescription = (story.description || "#KidsStories #Shorts")
    .replace(/[<>]/g, "")
    .slice(0, 4900);

  const res = await youtube.videos.insert({
    part: ["snippet", "status"],
    notifySubscribers: true,
    requestBody: {
      snippet: {
        title: safeTitle,
        description: safeDescription,
        tags: Array.isArray(story.tags) ? story.tags.slice(0, 10) : ["kids", "shorts"],
        categoryId: "1", // 1 = Film & Animation
        defaultLanguage: "en",
      },
      status: {
        // Leave as "private" for your first 2-3 tests, then change to "public"
        privacyStatus: "private",
        selfDeclaredMadeForKids: true,
        containsSyntheticMedia: false,
      },
    },
    media: {
      body: fs.createReadStream(FINAL_VIDEO),
    },
  });

  return `[https://youtube.com/shorts/$](https://youtube.com/shorts/$){res.data.id}`;
}

async function main() {
  checkEnv();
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
    const { audioPath, subsPath } = generateVoice(scene.narration, i);

    console.log(`4/5 Scene ${i + 1}/${story.scenes.length}: rendering clip...`);
    const clipPath = renderSceneClip(imgPath, audioPath, subsPath, i);
    clipPaths.push(clipPath);
  }

  console.log("Merging scenes + music...");
  mergeClips(clipPaths);

  console.log("5/5 Uploading Short to YouTube...");
  const shortUrl = await uploadToYouTube(story);
  console.log("Done! Your Short is uploaded:", shortUrl);
}

main().catch((err) => {
  console.error("BOT FAILED:", err.message || err);
  process.exit(1);
});
