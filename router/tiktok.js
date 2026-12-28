// Legacy TikTok routes, still used by the Android app (and old links).
// Same behaviour as before, with input checks, private temp files and size limits.
const express = require('express');
const router = express.Router();
const axios = require('axios');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { detectPlatform } = require('../lib/resolvers');
const { capStream } = require('../lib/limits');
const tikwmQueue = require('../lib/tikwm');

if (ffmpegInstaller.path) ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const TMP = path.join(os.tmpdir(), 'tikswaft-legacy');
fs.mkdirSync(TMP, { recursive: true });
const MAX_VIDEO_BYTES = Number(process.env.MAX_TIKTOK_BYTES || 300 * 1024 * 1024);
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_TRIM_SECONDS = Number(process.env.MAX_TRIM_SECONDS || 600);

// Images can only come from TikTok's own CDNs (and tikwm, which mirrors them).
// Anything else would turn this route into an open proxy.
const IMAGE_HOSTS = /(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|tiktokv\.com|tiktokv\.us|tiktokv\.eu|tiktok\.com|ibyteimg\.com|byteimg\.com|ibytedtos\.com|bytedtos\.com|muscdn\.com|tikwm\.com)$/i;
const EXTRA_HOSTS = (process.env.EXTRA_IMAGE_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function tmpFile(tag) { return path.join(TMP, tag + '_' + crypto.randomBytes(8).toString('hex') + '.mp4'); }
function cleanupFiles(files) {
    files.forEach((file) => { fs.rm(file, { force: true }, () => {}); });
}
function tiktokUrlOk(u) { return typeof u === 'string' && u.length < 2000 && detectPlatform(u) === 'tiktok'; }
function imageUrlOk(u) {
    let url;
    try { url = new URL(String(u)); } catch (e) { return false; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    const ok = IMAGE_HOSTS.test(host) || EXTRA_HOSTS.some((h) => host === h || host.endsWith('.' + h));
    if (!ok) console.warn('[image] refused host ' + host);
    return ok;
}
function safeIndex(v) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n < 1000 ? n : Date.now(); }
function seconds(v) { const n = Number(String(v === undefined ? '' : v).replace(',', '.')); return Number.isFinite(n) ? n : NaN; }
function trimArgs(startTime, duration) {
    const start = seconds(startTime), len = seconds(duration);
    if (!(start >= 0) || !(len > 0) || len > MAX_TRIM_SECONDS) return null;
    return { start, len };
}

// Ask tikwm for the post; returns its data block or throws
// (through the shared fair queue: tikwm allows 1 request/second for the whole server, see lib/tikwm.js)
async function tikwm(tiktokUrl) {
    let d;
    try { d = await tikwmQueue.get(tiktokUrl, { maxWaitMs: 30000 }); }
    catch (e) {
        if (e.status === 503) throw e;
        throw Object.assign(new Error('Video not found'), { status: 400 });
    }
    if (!d) throw Object.assign(new Error('Video not found'), { status: 400 });
    return d;
}

// Download a URL to a file with a size limit
async function saveTo(url, dest, maxBytes) {
    const r = await axios({ method: 'get', url, responseType: 'stream', timeout: 60000 });
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(dest);
        capStream(r.data, maxBytes).on('error', reject).pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
    });
}

// Stream a remote file straight to the visitor, with a size limit
async function streamTo(res, url, maxBytes, headers) {
    const r = await axios({ method: 'get', url, responseType: 'stream', timeout: 60000 });
    res.set(headers);
    capStream(r.data, maxBytes).on('error', () => res.destroy()).pipe(res);
}

function fail(res, e, text) {
    if (e && e.status === 400) return res.status(400).send(e.message);
    if (e && e.status === 503) { res.set('Retry-After', '5'); return res.status(503).send(e.message); }
    console.error('[tiktok] ' + (e && e.message));
    if (!res.headersSent) res.status(e && e.status === 413 ? 413 : 500).send(text || 'Error');
}

// ==========================================================================
// Website routes (POST) — kept for old links
// ==========================================================================

router.post('/process-video', async (req, res) => {
    const { tiktokUrl, action, startTime, duration } = req.body || {};
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    const trim = action === 'trim' ? trimArgs(startTime, duration) : null;
    if (action === 'trim' && !trim) return res.status(400).send('Invalid start time or duration');
    const inputPath = tmpFile('in'), outputPath = tmpFile('out');
    try {
        const d = await tikwm(tiktokUrl);
        if (!d.play) return res.status(400).send('Video not found');
        await saveTo(d.play, inputPath, MAX_VIDEO_BYTES);
        const cmd = ffmpeg(inputPath);
        if (action === 'mute') cmd.outputOptions(['-an', '-c:v copy']);
        else if (trim) cmd.setStartTime(trim.start).setDuration(trim.len).outputOptions(['-c:v copy', '-c:a copy']);
        cmd.on('error', () => { cleanupFiles([inputPath, outputPath]); if (!res.headersSent) res.status(500).send('FFmpeg Error'); })
            .on('end', () => { res.download(outputPath, 'tikswaft_processed.mp4', () => cleanupFiles([inputPath, outputPath])); })
            .save(outputPath);
    } catch (e) {
        cleanupFiles([inputPath, outputPath]);
        fail(res, e, 'Server Error');
    }
});

router.post('/mute-video', async (req, res) => {
    const { tiktokUrl } = req.body || {};
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    const inputPath = tmpFile('in_m'), outputPath = tmpFile('out_m');
    try {
        const d = await tikwm(tiktokUrl);
        await saveTo(d.play, inputPath, MAX_VIDEO_BYTES);
        ffmpeg(inputPath).outputOptions(['-an', '-c:v copy'])
            .on('error', () => { cleanupFiles([inputPath, outputPath]); if (!res.headersSent) res.status(500).send('Error'); })
            .on('end', () => { res.download(outputPath, 'tikswaft-muted.mp4', () => cleanupFiles([inputPath, outputPath])); })
            .save(outputPath);
    } catch (e) { cleanupFiles([inputPath, outputPath]); fail(res, e); }
});

router.post('/process-audio', async (req, res) => {
    const { tiktokUrl } = req.body || {};
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    try {
        const d = await tikwm(tiktokUrl);
        await streamTo(res, d.music, MAX_VIDEO_BYTES, { 'Content-Type': 'audio/mpeg', 'Content-Disposition': 'attachment; filename="tiktok_audio.mp3"' });
    } catch (e) { fail(res, e); }
});

router.post('/download-image', async (req, res) => {
    const { imageUrl, index } = req.body || {};
    if (!imageUrlOk(imageUrl)) return res.status(400).send('Invalid image link');
    try {
        await streamTo(res, imageUrl, MAX_IMAGE_BYTES, { 'Content-Type': 'image/jpeg', 'Content-Disposition': `attachment; filename="tikswaft_img_${safeIndex(index)}.jpg"` });
    } catch (e) { fail(res, e); }
});

let instagramGetUrl = null;
try { instagramGetUrl = require('instagram-url-direct'); } catch (e) { console.warn('instagram-url-direct not installed'); }

router.post('/instagram-download', async (req, res) => {
    const { instagramUrl } = req.body || {};
    if (typeof instagramUrl !== 'string' || detectPlatform(instagramUrl) !== 'instagram') return res.status(400).json({ error: 'A valid Instagram link is required' });
    try {
        const fetchFunction = typeof instagramGetUrl === 'function' ? instagramGetUrl : (instagramGetUrl && instagramGetUrl.instagramGetUrl);
        if (!fetchFunction) throw new Error('Instagram function extraction failed');
        const links = await fetchFunction(instagramUrl);
        if (links && links.url_list && links.url_list.length > 0) res.json({ videoUrl: links.url_list[0] });
        else throw new Error('No media found on this link');
    } catch (error) {
        console.error('Instagram Control Error:', error.message);
        res.status(500).json({ error: 'Failed to process link' });
    }
});

// ==========================================================================
// Android app routes (GET)
// ==========================================================================

router.get('/download-video', async (req, res) => {
    const { tiktokUrl } = req.query;
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    try {
        const d = await tikwm(tiktokUrl);
        if (!d.play) return res.status(400).send('Video not found or link is invalid');
        await streamTo(res, d.play, MAX_VIDEO_BYTES, { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="tikswaft_hd.mp4"' });
    } catch (e) { fail(res, e, 'Error fetching video'); }
});

router.get('/mute-video-direct', async (req, res) => {
    const { tiktokUrl } = req.query;
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    const inputPath = tmpFile('in_md');
    try {
        const d = await tikwm(tiktokUrl);
        await saveTo(d.play, inputPath, MAX_VIDEO_BYTES);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', 'attachment; filename="tikswaft-muted.mp4"');
        ffmpeg(inputPath).outputOptions(['-an', '-c:v copy', '-movflags frag_keyframe+empty_moov']).toFormat('mp4')
            .on('error', () => { cleanupFiles([inputPath]); if (!res.headersSent) res.status(500).send('Error'); })
            .on('end', () => { setTimeout(() => cleanupFiles([inputPath]), 5000); })
            .pipe(res, { end: true });
    } catch (e) { cleanupFiles([inputPath]); fail(res, e); }
});

router.get('/audio-direct', async (req, res) => {
    const { tiktokUrl } = req.query;
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    try {
        const d = await tikwm(tiktokUrl);
        await streamTo(res, d.music, MAX_VIDEO_BYTES, { 'Content-Type': 'audio/mpeg', 'Content-Disposition': 'attachment; filename="tikswaft_audio.mp3"' });
    } catch (e) { fail(res, e); }
});

router.get('/trim-video-direct', async (req, res) => {
    const { tiktokUrl, startTime, duration } = req.query;
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).send('A valid TikTok link is required');
    const trim = trimArgs(startTime, duration);
    if (!trim) return res.status(400).send('Invalid start time or duration');
    const inputPath = tmpFile('in_td');
    try {
        const d = await tikwm(tiktokUrl);
        await saveTo(d.play, inputPath, MAX_VIDEO_BYTES);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', 'attachment; filename="tikswaft_trimmed.mp4"');
        ffmpeg(inputPath).setStartTime(trim.start).setDuration(trim.len)
            .outputOptions(['-c:v copy', '-c:a copy', '-movflags frag_keyframe+empty_moov']).toFormat('mp4')
            .on('error', () => { cleanupFiles([inputPath]); if (!res.headersSent) res.status(500).send('Error'); })
            .on('end', () => { setTimeout(() => cleanupFiles([inputPath]), 5000); })
            .pipe(res, { end: true });
    } catch (e) { cleanupFiles([inputPath]); fail(res, e); }
});

router.get('/images-web', async (req, res) => {
    const { tiktokUrl } = req.query;
    if (!tiktokUrlOk(tiktokUrl)) return res.status(400).json({ error: 'A valid TikTok link is required' });
    try {
        const data = await tikwm(tiktokUrl);
        if (data.images && data.images.length > 0) {
            res.json({ success: true, title: data.title || 'TikTok Images', images: data.images, music: data.music || null });
        } else {
            res.status(400).json({ error: 'This TikTok link does not contain images.' });
        }
    } catch (error) {
        console.error('[images-web] ' + error.message);
        if (error.status === 503) { res.set('Retry-After', '5'); return res.status(503).json({ error: error.message }); }
        res.status(error.status === 400 ? 404 : 500).json({ error: error.status === 400 ? 'Data not found' : 'Error fetching images' });
    }
});

// Single image download (GET) - used by the Android app and the website fallback
router.get('/image-direct', async (req, res) => {
    const { imageUrl, index } = req.query;
    if (!imageUrlOk(imageUrl)) return res.status(400).send('Invalid image link');
    try {
        await streamTo(res, imageUrl, MAX_IMAGE_BYTES, { 'Content-Type': 'image/jpeg', 'Content-Disposition': `attachment; filename="tikswaft_img_${safeIndex(index)}.jpg"` });
    } catch (e) { fail(res, e, 'Error fetching image'); }
});

module.exports = router;
module.exports._test = { tiktokUrlOk, imageUrlOk, trimArgs, safeIndex };
