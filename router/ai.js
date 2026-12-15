// AI tools
//   GET  /api/ai/quota                         -> { success, remaining, daily, maxMinutes }
//   POST /api/ai/transcribe { url, index, modes: [text|translate|summary|social], lang, uiLang, platform: tiktok|reels|shorts }
//        -> { success, language, duration, text, srt, translation | null, summary: [{time, point}] | null, social: {title, description, hashtags} | null, remaining }
'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');

const ai = require('../lib/ai');
const media = require('./media');
const worker = require('../lib/worker');
const { clientIp, capStream } = require('../lib/limits');
const { detectPlatform } = require('../lib/resolvers');

const router = express.Router();
const MAX_SECONDS = Number(process.env.AI_MAX_SECONDS || 900);   // 15 minutes per video
let running = 0;
const MAX_AI_JOBS = Number(process.env.AI_MAX_JOBS || 2);

function fail(res, e) {
    const status = e.status || 500;
    if (status >= 500 && status !== 502 && status !== 503) console.error('[ai] ' + (e.stack || e.message));
    res.status(status).json({ success: false, error: e.status ? e.message : 'Server error, please try again.', remaining: e.remaining });
}

// Small mono 16 kHz MP3 (Whisper works at 16 kHz anyway): 15 min ≈ 3.6 MB, far under the 25 MB limit
function shrink(src, out) {
    return new Promise((ok, ko) => {
        ffmpeg(src).noVideo().audioChannels(1).audioFrequency(16000).audioCodec('libmp3lame').audioBitrate(32)
            .outputOptions(['-t', String(MAX_SECONDS), '-threads', '1'])
            .on('error', (e) => ko(Object.assign(new Error('Could not read the audio of this video.'), { status: 422 })))
            .on('end', () => ok(out)).save(out);
    });
}

// YouTube is downloaded by the home worker; fetch its MP3 here
async function audioFromWorker(url, index) {
    const r = await worker.forward('/api/media/prepare', { url, type: 'audio', index });
    if (!r) return null;
    if (!r.data.success) throw Object.assign(new Error(r.data.error || 'Download failed'), { status: r.status < 500 ? r.status : 502 });
    const base = worker.active();
    if (!base || !String(r.data.downloadUrl).startsWith(base + '/api/media/file/')) throw new Error('Unexpected worker answer');
    const dir = fs.mkdtempSync(path.join(media.WORK_DIR, 'ai'));
    const file = path.join(dir, 'src.mp3');
    const res = await axios({ method: 'get', url: r.data.downloadUrl, responseType: 'stream', timeout: 10 * 60000 });
    await new Promise((ok, ko) => {
        const out = fs.createWriteStream(file);
        capStream(res.data, 300 * 1024 * 1024).on('error', ko).pipe(out);
        out.on('finish', ok); out.on('error', ko);
    });
    return { file, dir };
}

router.get('/quota', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, enabled: ai.configured(), remaining: ai.quota(clientIp(req)), daily: ai.DAILY, maxMinutes: Math.round(MAX_SECONDS / 60), languages: Object.keys(ai.LANGS) });
});

router.post('/transcribe', async (req, res) => {
    req.setTimeout(15 * 60000);
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const url = typeof body.url === 'string' ? body.url.trim().slice(0, 2000) : '';
    const index = Math.min(50, Math.max(0, parseInt(body.index, 10) || 0));
    const modes = new Set((Array.isArray(body.modes) ? body.modes : ['text', 'translate']).filter((m) => ['text', 'translate', 'summary', 'social'].includes(m)));
    if (!modes.size) modes.add('text');
    const lang = modes.has('translate') && typeof body.lang === 'string' && ai.LANGS[body.lang] ? body.lang : '';
    const opts = {
        to: lang, summary: modes.has('summary'), social: modes.has('social'),
        uiLang: typeof body.uiLang === 'string' && ai.LANGS[body.uiLang] ? body.uiLang : 'en',
        platform: ai.PLATFORM[body.platform] ? body.platform : 'tiktok'
    };
    if (!ai.configured()) return fail(res, Object.assign(new Error('The AI service is not available yet.'), { status: 503 }));
    if (!/^https?:\/\//i.test(url) || !detectPlatform(url)) return fail(res, Object.assign(new Error('Paste a valid TikTok, YouTube, Instagram, Facebook, X, Threads, Snapchat, Pinterest or RedNote link.'), { status: 400 }));
    if (running >= MAX_AI_JOBS) return fail(res, Object.assign(new Error('Many people are using the AI right now. Please try again in a minute.'), { status: 503 }));

    const ip = clientIp(req);
    let refund;
    try { refund = ai.take(ip); } catch (e) { return fail(res, e); }

    running++;
    let got = null;
    try {
        if (detectPlatform(url) === 'youtube' && worker.active()) got = await audioFromWorker(url, index);
        if (!got) got = await media.prepareAudio(url, index, MAX_SECONDS);
        const small = await shrink(got.file, path.join(got.dir, 'ai.mp3'));
        const gem = ai.provider() === 'gemini';
        const tr = gem ? await ai.geminiTranscribe(small, opts) : await ai.transcribe(small);
        if (!tr.text) throw Object.assign(new Error('No speech was found in this video.'), { status: 422 });

        let translation = null;
        if (lang && lang !== tr.language && tr.segments.length) {
            const t = gem ? tr.translated : await ai.translate(tr.segments, lang);
            if (t) translation = { lang, text: t.texts.join(' ').replace(/\s+/g, ' ').trim(), srt: ai.toSrt(tr.segments, t.texts), partial: t.partial };
        }
        const extras = gem ? { summary: tr.summary, social: tr.social } : await ai.textExtras(tr.segments, opts);
        res.json({
            success: true, language: tr.language, duration: Math.round(tr.duration), truncated: tr.duration >= MAX_SECONDS - 1,
            text: tr.text, srt: ai.toSrt(tr.segments), translation, summary: extras.summary, social: extras.social, remaining: ai.quota(ip)
        });
    } catch (e) {
        refund();
        fail(res, e);
    } finally {
        running--;
        if (got) media.rmDir(got.dir);
    }
});

module.exports = router;
