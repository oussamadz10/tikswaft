# TikSwaft – free video & photo downloader API

Backend of **[TikSwaft](https://tikswaft.com/)**, a free online downloader for TikTok, YouTube, Instagram, Facebook, X (Twitter), Pinterest, Snapchat, Threads and RedNote (Xiaohongshu). It saves videos without watermark as MP4, converts them to MP3, and downloads photos in original quality.

## Online tools

| Platform | Tool |
|---|---|
| TikTok | [TikTok Downloader without watermark](https://tikswaft.com/) · [TikTok to MP3](https://tikswaft.com/tikswaft/audio-download) · [TikTok Slideshow Photo Downloader](https://tikswaft.com/tikswaft/image-upload) · [Mute TikTok Video](https://tikswaft.com/tikswaft/mute-video) · [Trim TikTok Video](https://tikswaft.com/tikswaft/trim-video) |
| YouTube | [YouTube Video & Shorts Downloader](https://tikswaft.com/youswaft/youswaft) |
| Instagram | [Instagram Reels & Photo Downloader](https://tikswaft.com/inswaft/inswaft) |
| Facebook | [Facebook Video Downloader](https://tikswaft.com/faceswaft/faceswaft) |
| X (Twitter) | [Twitter Video & GIF Downloader](https://tikswaft.com/xswaft/xswaft) |
| Pinterest | [Pinterest Video & Image Downloader](https://tikswaft.com/pinswaft/pinswaft) |
| Snapchat | [Snapchat Video Downloader](https://tikswaft.com/snapswaft/snapswaft) |
| Threads | [Threads Video & Photo Downloader](https://tikswaft.com/threadswaft/threadswaft) |
| RedNote / 小红书 | [RedNote Downloader without watermark](https://tikswaft.com/redswaft/redswaft) |

## How it works

- **Node.js + Express** server deployed on Render.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** is downloaded as a standalone binary at install time and updated at every start.
- Each platform also has a lightweight fallback: tikwm (TikTok), vxtwitter / fxtwitter (X), Pinterest resource and widget APIs, the Instagram embed page, the Facebook page and the RedNote note page.
- **ffmpeg** handles MP3 conversion, muting and trimming.

### API

```
POST /api/media/info      { "url": "<post link>" }
POST /api/media/prepare   { "url": "...", "type": "video|audio|mute|trim|image|thumbnail", "quality": 720, "index": 0, "start": 5, "duration": 10 }
GET  /api/media/file/:token
GET  /api/media/direct?url=...&type=video
GET  /api/stats            -> { total, byPlatform, show, persistent, updatedAt }   (public download counter)
```

AI transcript (Google Gemini with `GEMINI_API_KEY`, or Groq with `GROQ_API_KEY`):

```
GET  /api/ai/quota                                       -> { remaining, daily, maxMinutes, enabled }
POST /api/ai/transcribe  { "url": "...", "modes": ["text","translate","summary","social"], "lang": "ar", "uiLang": "fr", "platform": "tiktok|reels|shorts" }
     -> { text, srt, language, duration, translation | null, summary: [{time, point}] | null, social: {title, description, hashtags} | null, remaining }
```

Gemini (`GEMINI_MODEL`, default `gemini-3.1-flash-lite`) transcribes and translates in one request; with Groq, speech to text uses `whisper-large-v3-turbo` and translation `llama-3.1-8b-instant`. 5 transcripts per visitor and per day
(`AI_DAILY_PER_IP`), 15 minutes per video (`AI_MAX_SECONDS`), site-wide daily cap `AI_DAILY_GLOBAL`. Audio and text are not stored.

Legacy TikTok routes used by the Android app are served at `/` and `/api/tiktok`.

### Security

- Outbound requests cannot reach private or internal addresses (`lib/netguard.js`, SSRF guard, redirects included).
- Per-IP rate limits on downloads, link analysis and images (`lib/limits.js`; `RL_HEAVY`, `RL_LIGHT`, `RL_IMAGES`, `RATE_LIMIT=off`).
- CORS limited to tikswaft.com (`CORS_ORIGINS`); the Android app and direct links are unaffected.
- `/image-direct` only fetches TikTok CDN images (`EXTRA_IMAGE_HOSTS` to add hosts); downloads are size-capped (`MAX_DOWNLOAD_BYTES`, `MAX_TIKTOK_BYTES`).
- Error details stay in the logs unless `DEBUG_ERRORS=1`.

### Environment variables (optional)

| Variable | Use |
|---|---|
| `COOKIES_YOUTUBE`, `COOKIES_INSTAGRAM`, `COOKIES_FACEBOOK` | Netscape `cookies.txt` content (plain or base64) for platforms that block servers |
| `YTDLP_PROXY` | Proxy URL for yt-dlp |
| `MAX_HEIGHT` | Highest video quality offered (default 1080) |
| `MAX_JOBS` | Concurrent heavy jobs (default 2) |
| `GEMINI_API_KEY` | Google Gemini key for the AI transcript (used first) |
| `GROQ_API_KEY` | Groq key, used when no Gemini key is set (the tool stays off without a key) |
| `AI_DAILY_PER_IP`, `AI_MAX_SECONDS`, `AI_DAILY_GLOBAL`, `AI_MAX_JOBS` | AI limits (defaults 5 / 900 / 1500 / 2) |
| `GEMINI_MODEL`, `GROQ_STT_MODEL`, `GROQ_TEXT_MODEL` | Override the models |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Where the public download counter is kept (Upstash Redis, free tier), so it survives deploys |
| `COUNTER_FILE` | Alternative to Upstash: a JSON file on a Render persistent disk, e.g. `/var/data/counter.json`. With neither, the counter restarts at zero on each deploy |
| `COUNTER_MIN` | The website shows the counter only from this total (default 1000) |
| `COUNTER_FLUSH_SECONDS`, `COUNTER_KEY`, `RL_STATS` | Write interval (default 30), Redis key (default `tikswaft:downloads`), requests per IP per 10 min to `/api/stats` (default 300) |

### Download counter

Successful video, audio, mute and trim downloads are counted per platform (photos, thumbnails, link analysis and failures are not; no links or IPs are stored). `GET /api/stats` serves the total from memory, and the website shows it live with the snippet in [`docs/download-counter.html`](docs/download-counter.html). The total also appears in `/api/media/report` as `downloadCounter`.

## Run locally

```bash
npm install
npm start
```

## Disclaimer

Only download content you own or have permission to use. TikSwaft is not affiliated with TikTok, YouTube, Instagram, Facebook, X, Pinterest or Xiaohongshu.
