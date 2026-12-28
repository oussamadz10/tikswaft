const express = require('express');
const cors = require('cors');
const axios = require('axios');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffmpeg = require('fluent-ffmpeg');
const { limit } = require('./lib/limits');

// SSRF guard: no outbound request may reach a private or internal address
require('./lib/netguard').install(axios);

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Only our own pages may call the API from a browser. Requests without an Origin
// (Android app, direct download links, curl) and the app's file:// pages ("null") stay allowed.
const ORIGINS = (process.env.CORS_ORIGINS || 'https://tikswaft.com,https://www.tikswaft.com').split(',').map((s) => s.trim()).filter(Boolean);
const ORIGIN_RE = /^(https:\/\/([a-z0-9-]+--)?(tikswaft|cool-dragon-5102a0)\.netlify\.app|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i;
app.use(cors({
    exposedHeaders: ['Content-Disposition'],
    origin(origin, cb) {
        if (!origin || origin === 'null' || ORIGINS.includes(origin) || ORIGIN_RE.test(origin)) return cb(null, true);
        console.warn('[cors] refused origin ' + origin);
        cb(null, false);
    }
}));
app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    next();
});
app.use(express.json({ limit: '100kb' }));
app.use(require('./lib/stats').middleware);
const counter = require('./lib/counter');
app.use(counter.middleware);

if (ffmpegInstaller.path) ffmpeg.setFfmpegPath(ffmpegInstaller.path);

// Health check / wake-up ping (the website pings this when a page opens)
app.get('/', (req, res) => res.json({ success: true, service: 'TikSwaft API' }));
app.get('/healthz', (req, res) => res.send('ok'));

// Public download counter shown live on the website (see lib/counter.js). Served from memory.
app.get('/api/stats', limit({ name: 'stats', max: Number(process.env.RL_STATS || 300), windowMs: 10 * 60 * 1000 }), (req, res) => {
    res.set('Cache-Control', 'public, max-age=15');
    res.json(Object.assign({ success: true }, counter.snapshot()));
});

// ---------- rate limits (per visitor IP) ----------
const TEN_MIN = 10 * 60 * 1000;
const heavy = limit({ name: 'heavy', max: Number(process.env.RL_HEAVY || 40), windowMs: TEN_MIN });   // downloads and conversions
const light = limit({ name: 'light', max: Number(process.env.RL_LIGHT || 120), windowMs: TEN_MIN });  // link analysis
const images = limit({ name: 'img', max: Number(process.env.RL_IMAGES || 300), windowMs: TEN_MIN });  // slideshow photos
app.use(['/api/media/prepare', '/api/media/direct'], heavy);
app.use('/api/media/info', light);
app.use('/api/media/worker/register', limit({ name: 'worker', max: 30, windowMs: TEN_MIN }));
for (const base of ['', '/api/tiktok']) {
    app.use(['/process-video', '/mute-video', '/process-audio', '/download-video', '/mute-video-direct', '/audio-direct', '/trim-video-direct', '/instagram-download'].map((p) => base + p), heavy);
    app.use(['/images-web'].map((p) => base + p), light);
    app.use(['/download-image', '/image-direct'].map((p) => base + p), images);
}

// TikTok — kept at the root (used by tikswaft.com and the Android app) and under /api/tiktok
const tiktokRouter = require('./router/tiktok');
app.use('/', tiktokRouter);
app.use('/api/tiktok', tiktokRouter);

// AI tools (transcript + subtitles); also limited per day inside the router
app.use('/api/ai/transcribe', limit({ name: 'ai', max: Number(process.env.RL_AI || 10), windowMs: TEN_MIN }));
app.use('/api/ai', require('./router/ai'));

// YouTube, Instagram, Facebook, X (Twitter)
const mediaRouter = require('./router/media');
app.use('/api/media', mediaRouter);

app.use((err, req, res, next) => {
    console.error(err);
    if (!res.headersSent) res.status(err.status || 500).json({ success: false, error: err.status && err.status < 500 ? err.message : 'Server error' });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`TikSwaft server running on port ${PORT}`);
    // Make sure yt-dlp exists and is current (platform changes break old versions)
    require('./lib/ytdlp').selfUpdate();
});
server.requestTimeout = 25 * 60 * 1000;   // long downloads/conversions, but never unlimited
server.headersTimeout = 120000;
