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
- **TikTok** goes through one fair queue for tikwm (`lib/tikwm.js`): 1 call per ~1.1 s for the whole server, visitors take turns, the same link is answered from a 5-minute cache. Photo posts (`/photo/`) wait in that queue (yt-dlp can't read them); videos use yt-dlp when the queue is long.

### API

```
POST /api/media/info      { "url": "<post link>" }
POST /api/media/prepare   { "url": "...", "type": "video|audio|mute|trim|image|thumbnail", "quality": 720, "index": 0, "start": 5, "duration": 10 }
GET  /api/media/file/:token
GET  /api/media/direct?url=...&type=video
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
| `TIKWM_INTERVAL_MS`, `TIKWM_PER_IP`, `TIKTOK_YTDLP_MAX` | TikTok: gap between tikwm calls (default 1100 ms; tikwm allows 1/s per server), links one visitor may queue at once (5), parallel yt-dlp TikTok lookups when tikwm is busy (2) |

## Run locally

```bash
npm install
npm start
```

## Disclaimer

Only download content you own or have permission to use. TikSwaft is not affiliated with TikTok, YouTube, Instagram, Facebook, X, Pinterest or Xiaohongshu.
