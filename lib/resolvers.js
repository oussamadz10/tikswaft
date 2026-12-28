// Turns a YouTube / Instagram / Facebook / X link into a normalized media description.
// yt-dlp is the main engine; each platform also has a lightweight fallback.
'use strict';

const axios = require('axios');
const ytdlp = require('./ytdlp');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const PLATFORMS = {
    youtube: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i,
    instagram: /(^|\.)(instagram\.com|instagr\.am|ddinstagram\.com)$/i,
    facebook: /(^|\.)(facebook\.com|fb\.watch|fb\.com|fb\.gg)$/i,
    x: /(^|\.)(twitter\.com|x\.com|t\.co|vxtwitter\.com|fxtwitter\.com|fixupx\.com|fixvx\.com)$/i,
    tiktok: /(^|\.)(tiktok\.com)$/i,
    xiaohongshu: /(^|\.)(xiaohongshu\.com|xhslink\.com|rednote\.com|xhs\.cn)$/i,
    snapchat: /(^|\.)(snapchat\.com)$/i,
    threads: /(^|\.)(threads\.net|threads\.com)$/i,
    pinterest: /(^|\.)(pinterest\.(com|ca|fr|de|es|it|pt|ch|at|se|nz|ie|jp|ph|cl|co\.uk|com\.au|com\.mx|co\.kr|ru|dk|nl|be|in)|pin\.it)$/i
};

function detectPlatform(raw) {
    let u;
    try { u = new URL(String(raw).trim()); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    for (const [name, re] of Object.entries(PLATFORMS)) if (re.test(u.hostname)) return name;
    return null;
}

// Follow redirects of short/share links (fb.watch, facebook.com/share/..., t.co)
async function expandUrl(url, ua) {
    try {
        const res = await axios.get(url, {
            maxRedirects: 10, timeout: 15000, headers: { 'User-Agent': ua || BROWSER_UA },
            validateStatus: () => true, responseType: 'stream'
        });
        res.data.destroy();
        const finalUrl = res.request && res.request.res && res.request.res.responseUrl;
        return finalUrl || url;
    } catch (e) {
        return url;
    }
}

function pinterestId(url) {
    const m = String(url).match(/\/pin\/(?:[^/?#]*--)?(\d{5,})/);
    return m ? m[1] : null;
}

async function normalizeUrl(url, platform) {
    url = String(url).trim();
    const u = new URL(url);
    if (platform === 'xiaohongshu') {
        // Short links: xhslink.com/..., xhs.cn/..., and the new r.rednote.com/o/... (also any /o/, /a/, /m/ path)
        const isShort = !/(xiaohongshu|rednote)\.com$/i.test(u.hostname) || /^r\./i.test(u.hostname) || /^\/(o|a|m)\/[A-Za-z0-9]+\/?$/.test(u.pathname);
        if (isShort) {
            const short = url;
            // Follow the short link hop by hop: RedNote often sends a server to /404 or /login at the END,
            // but the note link (id + xsec_token) appears in the middle of the chain. Take it from there.
            let found = null;
            for (const ua of [MOBILE_UA, BROWSER_UA]) {
                const chain = await redirectChain(short, ua);
                found = xhsPickFromChain(chain);
                console.log('[xiaohongshu] short link (' + (ua === MOBILE_UA ? 'mobile' : 'desktop') + '): ' + chain.map(xhsLogUrl).join(' -> ') + ' => ' + (found ? 'note ' + xhsNoteId(found) + (/xsec_token=/.test(found) ? ' +token' : ' NO token') : 'no note id'));
                if (found) break;
            }
            url = found || xhsUnwrap(await expandUrl(short));
        }
        url = xhsUnwrap(url);
        // rednote.com and xiaohongshu.com serve the same notes; the latter works without login more often
        try { const v = new URL(url); if (/rednote\.com$/i.test(v.hostname)) { v.hostname = 'www.xiaohongshu.com'; url = v.toString(); } } catch (e) { /* keep */ }
        return url; // keep xsec_token: the note page needs it
    }
    if (platform === 'threads') {
        const m = u.pathname.match(/\/(@[^/]+)\/post\/([A-Za-z0-9_-]+)/) || u.pathname.match(/\/()t\/([A-Za-z0-9_-]+)/);
        if (m) return 'https://www.threads.com/' + (m[1] ? m[1] + '/post/' : 't/') + m[2];
        return url;
    }
    if (platform === 'snapchat') {
        if (/^t\.snapchat\.com$/i.test(u.hostname) || /\/t\//.test(u.pathname)) url = await expandUrl(url);
        return url;
    }
    if (platform === 'pinterest') {
        if (/pin\.it$/i.test(u.hostname)) url = await expandUrl(url);
        const id = pinterestId(url);
        if (id) return 'https://www.pinterest.com/pin/' + id + '/';
    }
    if (platform === 'x') {
        if (/t\.co$/i.test(u.hostname)) url = await expandUrl(url);
        const m = url.match(/status(?:es)?\/(\d+)/);
        if (m) return 'https://x.com/i/status/' + m[1];
    }
    if (platform === 'facebook' && (/fb\.watch$/i.test(u.hostname) || /\/share\//.test(u.pathname))) {
        for (const ua of [undefined, 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)']) {
            const expanded = await expandUrl(url, ua);
            if (expanded !== url && !/login/.test(expanded)) return expanded;
        }
    }
    if (platform === 'instagram') {
        const m = u.pathname.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
        if (m) return 'https://www.instagram.com/' + (m[1] === 'reels' ? 'reel' : m[1]) + '/' + m[2] + '/';
    }
    if (platform === 'youtube') {
        const id = youtubeId(url);
        if (id) return 'https://www.youtube.com/watch?v=' + id;
    }
    return url;
}

function youtubeId(url) {
    try {
        const u = new URL(url);
        if (/youtu\.be$/i.test(u.hostname)) return u.pathname.slice(1).split('/')[0] || null;
        if (u.searchParams.get('v')) return u.searchParams.get('v');
        const m = u.pathname.match(/\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{6,})/);
        return m ? m[2] : null;
    } catch (e) { return null; }
}

// ---------- normalize yt-dlp JSON ----------
function heightsFrom(formats) {
    const max = Number(process.env.MAX_HEIGHT || 1080);
    const set = new Set();
    (formats || []).forEach((f) => {
        if (f.vcodec && f.vcodec !== 'none' && f.height) {
            const std = [2160, 1440, 1080, 720, 480, 360, 240, 144].find((h) => f.height >= h * 0.9) || f.height;
            if (std <= max) set.add(std);
        }
    });
    return [...set].sort((a, b) => b - a).slice(0, 5);
}

function fromYtDlp(info, platform, url) {
    const entries = info._type === 'playlist' && Array.isArray(info.entries) ? info.entries.filter(Boolean) : [info];
    const media = entries.map((e, i) => {
        const isVideo = !!((e.formats && e.formats.some((f) => f.vcodec && f.vcodec !== 'none')) || e.duration);
        return {
            index: i,
            type: isVideo ? 'video' : 'image',
            url: e.url || null,
            pageUrl: e.webpage_url || e.original_url || url,
            thumbnail: e.thumbnail || null,
            width: e.width || null,
            height: e.height || null,
            duration: e.duration || null,
            qualities: heightsFrom(e.formats)
        };
    });
    const first = entries[0] || {};
    return {
        engine: 'ytdlp',
        platform,
        url,
        id: info.id || first.id || null,
        title: info.title || first.title || info.description || '',
        uploader: info.uploader || info.channel || first.uploader || '',
        thumbnail: info.thumbnail || first.thumbnail || null,
        duration: first.duration || info.duration || null,
        media
    };
}

// ---------- fallbacks ----------
async function xFallback(url) {
    const id = (url.match(/status(?:es)?\/(\d+)/) || [])[1];
    if (!id) {
        let kind = 'other';
        try { const p = new URL(url).pathname; kind = p === '/' || !p ? 'home' : /^\/i\/(spaces|broadcasts)\//.test(p) ? 'spaces/broadcast' : /^\/[^/]+\/?$/.test(p) ? 'profile' : /^\/search|^\/hashtag/.test(p) ? 'search' : 'other:' + p.split('/').slice(0, 3).join('/').replace(/\d{6,}/g, 'N'); } catch (e) { /* keep other */ }
        throw Object.assign(new Error('Please paste the link of a single post (x.com/<user>/status/<number>), not a profile or page link. [link type: ' + kind + ']'), { status: 400 });
    }
    // 1) vxtwitter
    try {
        const { data } = await axios.get('https://api.vxtwitter.com/Twitter/status/' + id, { timeout: 15000 });
        const list = (data && data.media_extended) || [];
        if (list.length) {
            return {
                engine: 'direct', platform: 'x', url, id,
                title: data.text || 'X post', uploader: data.user_name || data.user_screen_name || '',
                thumbnail: list[0].thumbnail_url || (list[0].type === 'image' ? list[0].url : null),
                duration: list[0].duration_millis ? list[0].duration_millis / 1000 : null,
                media: list.map((m, i) => ({
                    index: i, type: m.type === 'image' ? 'image' : 'video', url: m.url,
                    thumbnail: m.thumbnail_url || (m.type === 'image' ? m.url : null),
                    width: m.size && m.size.width, height: m.size && m.size.height,
                    duration: m.duration_millis ? m.duration_millis / 1000 : null, qualities: []
                }))
            };
        }
    } catch (e) { /* try next */ }
    // 2) fxtwitter
    const { data } = await axios.get('https://api.fxtwitter.com/status/' + id, { timeout: 15000 });
    const t = data && data.tweet;
    const all = (t && t.media && t.media.all) || [];
    if (!all.length) throw new Error('This post has no video or photo');
    return {
        engine: 'direct', platform: 'x', url, id,
        title: t.text || 'X post', uploader: (t.author && t.author.name) || '',
        thumbnail: all[0].thumbnail_url || all[0].url, duration: all[0].duration || null,
        media: all.map((m, i) => ({
            index: i, type: m.type === 'photo' ? 'image' : 'video', url: m.url,
            thumbnail: m.thumbnail_url || (m.type === 'photo' ? m.url : null),
            width: m.width, height: m.height, duration: m.duration || null, qualities: []
        }))
    };
}

function decodeHtml(s) {
    return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function unescapeJson(s) {
    try { return JSON.parse('"' + s + '"'); } catch (e) { return s.replace(/\\\//g, '/'); }
}
function metaTag(html, prop) {
    const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']*)', 'i');
    const m = html.match(re);
    return m ? decodeHtml(m[1]) : null;
}

let instagramGetUrl = null;
try { instagramGetUrl = require('instagram-url-direct'); } catch (e) { /* optional */ }

async function instagramFallback(url) {
    // 1) instagram-url-direct package
    const fn = typeof instagramGetUrl === 'function' ? instagramGetUrl : (instagramGetUrl && instagramGetUrl.instagramGetUrl);
    if (fn) {
        try {
            const r = await fn(url);
            const details = (r && r.media_details) || [];
            const list = details.length
                ? details.map((d) => ({ type: d.type === 'video' ? 'video' : 'image', url: d.url, thumbnail: d.thumbnail || (d.type !== 'video' ? d.url : null) }))
                : ((r && r.url_list) || []).map((u) => ({ type: /\.mp4|video/i.test(u) ? 'video' : 'image', url: u, thumbnail: null }));
            if (list.length) {
                const info = r.post_info || {};
                return {
                    engine: 'direct', platform: 'instagram', url, id: null,
                    title: info.caption || 'Instagram post', uploader: info.owner_username || '',
                    thumbnail: list[0].thumbnail || null, duration: null,
                    media: list.map((m, i) => Object.assign({ index: i, qualities: [] }, m))
                };
            }
        } catch (e) { /* try next */ }
    }
    // 2) public embed page
    const code = (url.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!code) throw new Error('Unsupported Instagram link');
    let html = '';
    for (const ua of [BROWSER_UA, 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)']) {
        try {
            const r = await axios.get('https://www.instagram.com/p/' + code + '/embed/captioned/', {
                timeout: 15000, headers: { 'User-Agent': ua, 'Accept-Language': 'en-US,en;q=0.9' }
            });
            html = String(r.data || '');
            if (/video_url|EmbeddedMediaImage/.test(html)) break;
        } catch (e) { /* next */ }
    }
    const media = [];
    const vids = [...String(html).matchAll(/\\?"video_url\\?"\s*:\s*\\?"([^"\\]*(?:\\.[^"\\]*)*?)\\?"/g)];
    vids.forEach((m) => {
        const u = unescapeJson(m[1].replace(/\\\\/g, '\\'));
        if (u.startsWith('http') && !media.some((x) => x.url === u)) media.push({ type: 'video', url: u, thumbnail: null });
    });
    if (!media.length) {
        const imgs = [...String(html).matchAll(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/g)].map((m) => decodeHtml(m[1]));
        imgs.forEach((u) => media.push({ type: 'image', url: u, thumbnail: u }));
    }
    if (!media.length) throw new Error('Could not find media. The post may be private or need login.');
    const thumb = metaTag(html, 'og:image') || (media[0].type === 'image' ? media[0].url : null);
    return {
        engine: 'direct', platform: 'instagram', url, id: code,
        title: 'Instagram post', uploader: '', thumbnail: thumb, duration: null,
        media: media.map((m, i) => Object.assign({ index: i, qualities: [] }, m, { thumbnail: m.thumbnail || thumb }))
    };
}

const CRAWLER_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

function facebookIds(url) {
    const m = url.match(/(?:\/reel\/|\/videos\/(?:[^/]+\/)?|[?&]v=|\/watch\/\?v=)(\d{6,})/);
    return m ? m[1] : null;
}

async function facebookFallback(url) {
    const id = facebookIds(url);
    // The public embed player usually works without login, so try it first
    const candidates = ['https://www.facebook.com/plugins/video.php?show_text=false&href=' + encodeURIComponent(id ? 'https://www.facebook.com/watch/?v=' + id : url), url];
    if (id) candidates.push('https://www.facebook.com/reel/' + id, 'https://m.facebook.com/watch/?v=' + id, 'https://www.facebook.com/watch/?v=' + id);
    const agents = [CRAWLER_UA, BROWSER_UA];
    let lastErr = null;
    for (const target of [...new Set(candidates)]) {
        for (const ua of agents) {
            try {
                const res = await axios.get(target, {
                    timeout: 20000, maxRedirects: 10, validateStatus: () => true,
                    headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9', 'Sec-Fetch-Mode': 'navigate' }
                });
                const s = String(res.data || '');
                const pick = (...keys) => {
                    for (const k of keys) {
                        const m = s.match(new RegExp('"' + k + '"\\s*:\\s*"([^"]+)"'));
                        if (m) return unescapeJson(m[1]);
                    }
                    return null;
                };
                const hd = pick('browser_native_hd_url', 'playable_url_quality_hd', 'hd_src', 'hd_src_no_ratelimit');
                const sd = pick('browser_native_sd_url', 'playable_url', 'sd_src', 'sd_src_no_ratelimit')
                    || metaTag(s, 'og:video:secure_url') || metaTag(s, 'og:video:url') || metaTag(s, 'og:video');
                const video = hd || sd;
                if (!video) { lastErr = new Error('no video url in page (' + res.status + ', ' + target + ')'); continue; }
                const thumb = metaTag(s, 'og:image');
                return {
                    engine: 'direct', platform: 'facebook', url, id,
                    title: metaTag(s, 'og:title') || metaTag(s, 'og:description') || 'Facebook video', uploader: '', thumbnail: thumb, duration: null,
                    media: [{ index: 0, type: 'video', url: video, sdUrl: sd, thumbnail: thumb, qualities: [] }]
                };
            } catch (e) { lastErr = e; }
        }
    }
    throw lastErr || new Error('Could not find the video. It may be private, or only visible to logged-in users.');
}

async function youtubeFallback(url) {
    // Only metadata (title + thumbnail) — the download itself needs yt-dlp
    const id = youtubeId(url);
    const { data } = await axios.get('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url), { timeout: 10000 });
    return {
        engine: 'none', platform: 'youtube', url, id,
        title: data.title || 'YouTube video', uploader: data.author_name || '',
        thumbnail: id ? 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg' : data.thumbnail_url, duration: null, media: []
    };
}

// ---------- Pinterest ----------
function pinVideo(videoList) {
    if (!videoList) return null;
    const order = ['V_720P', 'V_EXP7', 'V_EXP6', 'V_EXP5', 'V_EXP4', 'V_EXP3', 'V_480P', 'V_360P', 'V_240P'];
    const keys = [...order, ...Object.keys(videoList)];
    for (const k of keys) {
        const v = videoList[k];
        if (v && v.url && /\.mp4(\?|$)/i.test(v.url)) return v;
    }
    const any = Object.values(videoList).find((v) => v && v.url);
    return any ? Object.assign({}, any, { url: null, hls: any.url }) : null;
}

function pinImage(images) {
    if (!images) return null;
    const best = images.orig || images.originals || images['1200x'] || images['736x'] || images['564x'] || Object.values(images)[0];
    return best && best.url ? best : null;
}

function mediaFromPin(d) {
    const out = [];
    const pushVideo = (list, thumb) => {
        const v = pinVideo(list);
        if (v) out.push({ type: 'video', url: v.url, thumbnail: v.thumbnail || thumb || null, width: v.width, height: v.height, duration: v.duration ? v.duration / 1000 : null });
        return !!v;
    };
    const cover = pinImage(d.images);
    // Idea/story pins with several pages
    const pages = (d.story_pin_data && d.story_pin_data.pages) || [];
    pages.forEach((pg) => (pg.blocks || []).forEach((b) => {
        if (b.video && b.video.video_list) pushVideo(b.video.video_list, cover && cover.url);
        else if (b.image && b.image.images) {
            const img = pinImage(b.image.images);
            if (img) out.push({ type: 'image', url: img.url, thumbnail: img.url, width: img.width, height: img.height });
        }
    }));
    if (!out.length && d.videos && d.videos.video_list) pushVideo(d.videos.video_list, cover && cover.url);
    // Carousel pins
    const slots = (d.carousel_data && d.carousel_data.carousel_slots) || [];
    if (!out.length) slots.forEach((sl) => {
        const img = pinImage(sl.images);
        if (img) out.push({ type: 'image', url: img.url, thumbnail: img.url, width: img.width, height: img.height });
    });
    if (!out.length && cover) out.push({ type: 'image', url: cover.url, thumbnail: cover.url, width: cover.width, height: cover.height });
    return out;
}

async function pinterestFallback(url) {
    const id = pinterestId(url);
    if (!id) throw new Error('Please paste a link to a single Pinterest pin (pinterest.com/pin/... or pin.it/...).');
    let d = null;
    // 1) Pinterest web resource API
    try {
        const data = JSON.stringify({ options: { id, field_set_key: 'detailed' }, context: {} });
        const r = await axios.get('https://www.pinterest.com/resource/PinResource/get/?source_url=' + encodeURIComponent('/pin/' + id + '/') + '&data=' + encodeURIComponent(data), {
            timeout: 15000,
            headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/json, text/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest', 'X-Pinterest-PWS-Handler': 'www/pin/[id].js' }
        });
        d = r.data && r.data.resource_response && r.data.resource_response.data;
    } catch (e) { /* next */ }
    // 2) Public widget API (images only, but very reliable)
    if (!d) {
        try {
            const r = await axios.get('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=' + id, { timeout: 15000, headers: { 'User-Agent': BROWSER_UA } });
            const w = r.data && r.data.data && r.data.data[0];
            if (w) {
                const img = w.images && (w.images['564x'] || w.images['237x']);
                d = {
                    id, title: w.title || w.description, description: w.description,
                    pinner: w.pinner,
                    images: img ? { orig: { url: img.url.replace(/\/(564x|237x)\//, '/originals/'), width: null, height: null } } : null,
                    videos: w.videos || null, story_pin_data: w.story_pin_data || null
                };
            }
        } catch (e) { /* next */ }
    }
    if (!d) throw new Error('Pin not found. It may have been removed or is private.');
    const media = mediaFromPin(d).map((m, i) => Object.assign({ index: i, qualities: [], pageUrl: 'https://www.pinterest.com/pin/' + id + '/' }, m));
    if (!media.length) throw new Error('No image or video found in this pin');
    // If Pinterest only offers an HLS stream, let yt-dlp fetch it
    const needsYtdlp = media.some((m) => m.type === 'video' && !m.url);
    return {
        engine: needsYtdlp ? 'ytdlp-hls' : 'direct', platform: 'pinterest', url, id,
        title: (d.title || d.grid_title || d.description || 'Pinterest pin').toString().trim().slice(0, 200),
        uploader: (d.pinner && (d.pinner.full_name || d.pinner.username)) || '',
        thumbnail: (media[0] && media[0].thumbnail) || null,
        duration: (media.find((m) => m.duration) || {}).duration || null,
        media
    };
}

// ---------- Xiaohongshu / RedNote ----------
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

// A share link can land on the login page with the real note in ?redirectPath=... : take the note link back out
function xhsUnwrap(url) {
    try {
        const u = new URL(url);
        if (!/(xiaohongshu|rednote)\.com$/i.test(u.hostname) || !/login/i.test(u.pathname)) return url;
        const inner = u.searchParams.get('redirectPath') || u.searchParams.get('redirect_path') || u.searchParams.get('redirect');
        if (!inner) return url;
        const v = new URL(inner, 'https://www.xiaohongshu.com');
        if (!/(xiaohongshu|rednote)\.com$/i.test(v.hostname) || !/^https?:$/.test(v.protocol)) return url;
        v.protocol = 'https:';
        return v.toString();
    } catch (e) { return url; }
}

// Every URL of a redirect chain (manual hops), plus a note link found in the HTML of the last page
async function redirectChain(url, ua, maxHops = 8) {
    const chain = [url];
    let cur = url;
    for (let i = 0; i < maxHops; i++) {
        let res;
        try {
            res = await axios.get(cur, {
                maxRedirects: 0, timeout: 12000, validateStatus: () => true, responseType: 'text',
                headers: { 'User-Agent': ua || BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
            });
        } catch (e) { break; }
        const loc = res.headers && (res.headers.location || res.headers.Location);
        if (res.status >= 300 && res.status < 400 && loc) {
            try { cur = new URL(loc, cur).toString(); } catch (e) { break; }
            chain.push(cur);
            continue;
        }
        // 200 page: a JS / meta redirect or og:url can still carry the note link
        // (never on a 404 / login page: those list OTHER notes)
        if (xhsDeadEnd(cur)) break;
        const html = typeof res.data === 'string' ? res.data.slice(0, 200000) : '';
        const m = html.match(/https?:(?:\/|\\u002F){2}(?:www\.)?(?:xiaohongshu|rednote)\.com(?:\/|\\u002F)(?:discovery(?:\/|\\u002F)item|explore)(?:\/|\\u002F)[0-9a-f]{24}[^"'<>\s]*/i);
        if (m) chain.push(m[0].replace(/\\u002F/gi, '/').replace(/&amp;/g, '&'));
        break;
    }
    return chain;
}

// First URL of the chain that names a note (unwrapping login pages), as a clean xiaohongshu.com link
function xhsPickFromChain(chain) {
    for (const raw of chain) {
        const url = xhsUnwrap(raw);
        let u;
        try { u = new URL(url); } catch (e) { continue; }
        if (!/(xiaohongshu|rednote)\.com$/i.test(u.hostname)) continue;
        const id = xhsNoteId(url);
        if (!id) continue;
        const out = new URL('https://www.xiaohongshu.com/explore/' + id);
        for (const k of ['xsec_token', 'xsec_source']) if (u.searchParams.get(k)) out.searchParams.set(k, u.searchParams.get(k));
        if (!out.searchParams.get('xsec_source') && out.searchParams.get('xsec_token')) out.searchParams.set('xsec_source', 'pc_share');
        return out.toString();
    }
    return null;
}

// For logs: host + path only (no tokens)
function xhsLogUrl(url) {
    try { const u = new URL(url); return u.hostname + u.pathname + (u.searchParams.get('source') ? '?source=' + u.searchParams.get('source') : ''); } catch (e) { return '?'; }
}

function xhsDeadEnd(url) {
    try {
        const u = new URL(url);
        return /(xiaohongshu|rednote)\.com$/i.test(u.hostname) && /^\/(404|login)/i.test(u.pathname);
    } catch (e) { return false; }
}

function xhsNoteId(url) {
    const m = String(url).match(/\/(?:explore|discovery\/item|item|user\/profile\/[^/]+)\/([0-9a-f]{24})/i);
    return m ? m[1] : null;
}

// Image URL without watermark: rebuild it from the image token
function xhsCleanImage(img) {
    const src = img.urlDefault || img.url || (img.infoList && img.infoList.length && img.infoList[img.infoList.length - 1].url) || '';
    try {
        const parts = new URL(src).pathname.split('/').filter(Boolean);
        const token = (parts.length > 2 ? parts.slice(2) : parts.slice(-1)).join('/').split('!')[0];
        if (token) return { url: 'https://ci.xiaohongshu.com/' + token + '?imageView2/format/jpg', fallback: src };
    } catch (e) { /* use as is */ }
    return { url: src, fallback: null };
}

function xhsVideoUrl(video) {
    if (!video) return null;
    const key = video.consumer && video.consumer.originVideoKey;
    if (key) return 'https://sns-video-bd.xhscdn.com/' + key;
    const st = video.media && video.media.stream;
    const list = st ? [...(st.h264 || []), ...(st.h265 || []), ...(st.av1 || [])] : [];
    const best = list.sort((a, b) => (b.height || 0) - (a.height || 0))[0];
    return best ? (best.masterUrl || (best.backupUrls || [])[0]) : null;
}

async function xiaohongshuFallback(url) {
    const res = await axios.get(url, {
        timeout: 20000, maxRedirects: 10,
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8', 'Referer': 'https://www.xiaohongshu.com/' }
    });
    const html = String(res.data || '');
    const m = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
    if (!m) throw new Error('Note not found. The link may need its full xsec_token, or the note is private.');
    const state = JSON.parse(m[1]
        .replace(/:\s*undefined/g, ':null')
        .replace(/new (?:Set|Map)\(\[[^\]]*\]\)/g, '[]')
        .replace(/new (?:Set|Map)\(\)/g, '[]'));
    const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
    const map = (state.note && state.note.noteDetailMap) || {};
    const id = xhsNoteId(finalUrl) || xhsNoteId(url) || (state.note && state.note.firstNoteId) || Object.keys(map)[0];
    const entry = map[id] || Object.values(map)[0];
    const note = entry && entry.note;
    if (!note || (!note.imageList && !note.video)) throw new Error('Note not found or needs login.');
    const media = [];
    if (note.type === 'video' && note.video) {
        const v = xhsVideoUrl(note.video);
        const cover = note.imageList && note.imageList[0] ? xhsCleanImage(note.imageList[0]).url : null;
        if (v) media.push({ type: 'video', url: v, thumbnail: cover, duration: note.video.capa && note.video.capa.duration || null });
    } else {
        (note.imageList || []).forEach((img) => {
            const live = img.livePhoto && img.stream && xhsVideoUrl({ media: { stream: img.stream } });
            const clean = xhsCleanImage(img);
            media.push({ type: 'image', url: clean.url, altUrl: clean.fallback, thumbnail: img.urlDefault || clean.url, width: img.width, height: img.height });
            if (live) media.push({ type: 'video', url: live, thumbnail: img.urlDefault || clean.url, duration: null });
        });
    }
    if (!media.length) throw new Error('No image or video found in this note');
    return {
        engine: 'direct', platform: 'xiaohongshu', url: finalUrl, id,
        title: (note.title || note.desc || 'RedNote').trim().slice(0, 200),
        uploader: (note.user && (note.user.nickname || note.user.nickName)) || '',
        thumbnail: media[0].thumbnail, duration: media[0].duration || null,
        media: media.map((x, i) => Object.assign({ index: i, qualities: [] }, x))
    };
}

// ---------- TikTok (tikwm API, same source as the TikTok homepage) ----------
const tikwm = require('./tikwm');
const isTiktokPhoto = (u) => /tiktok\.com\/@[^/]*\/photo\/\d+/i.test(String(u || ''));
async function tiktokFallback(url, opts) {
    // shared fair queue: tikwm allows 1 request/second for the whole server (lib/tikwm.js)
    const d = await tikwm.get(url, { hd: true, maxWaitMs: (opts && opts.maxWaitMs) || 30000 });
    if (!d) throw new Error('Video not found');
    const abs = (u) => (u && u.startsWith('/') ? 'https://www.tikwm.com' + u : u);
    const media = [];
    if (Array.isArray(d.images) && d.images.length) {
        d.images.forEach((im) => media.push({ type: 'image', url: abs(im), thumbnail: abs(im) }));
    } else if (d.hdplay || d.play) {
        media.push({ type: 'video', url: abs(d.hdplay || d.play), sdUrl: abs(d.play), thumbnail: abs(d.origin_cover || d.cover), duration: d.duration || null });
    }
    if (!media.length) throw new Error('No video or photos found');
    return {
        engine: 'direct', platform: 'tiktok', url, id: d.id,
        title: (d.title || 'TikTok video').trim().slice(0, 200),
        uploader: (d.author && (d.author.nickname || d.author.unique_id)) || '',
        thumbnail: abs(d.origin_cover || d.cover), duration: d.duration || null,
        audioUrl: abs(d.music) || null,
        media: media.map((m, i) => Object.assign({ index: i, qualities: [] }, m))
    };
}

// ---------- Threads (post JSON is embedded in the page; og tags as last resort) ----------
function threadsBest(cands) {
    return (cands || []).filter((c) => c && c.url).sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0] || null;
}
function threadsMediaFromPost(post) {
    const one = (m) => {
        const img = threadsBest(m.image_versions2 && m.image_versions2.candidates);
        const vid = Array.isArray(m.video_versions) && m.video_versions.find((v) => v && v.url);
        if (vid) return { type: 'video', url: vid.url, thumbnail: img && img.url, duration: m.video_duration || null };
        if (img) return { type: 'image', url: img.url, thumbnail: img.url, width: img.width, height: img.height };
        return null;
    };
    const items = Array.isArray(post.carousel_media) && post.carousel_media.length ? post.carousel_media.map(one) : [one(post)];
    return items.filter(Boolean);
}
function threadsMediaFromHtml(html, code) {
    let found = null, any = null;
    const walk = (o, depth) => {
        if (found || !o || typeof o !== 'object' || depth > 60) return;
        if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
        if (typeof o.code === 'string' && (o.image_versions2 || o.video_versions || o.carousel_media)) {
            if (code && o.code === code) { found = o; return; }
            if (!any) any = o;
        }
        for (const k of Object.keys(o)) walk(o[k], depth + 1);
    };
    for (const m of html.matchAll(/<script[^>]+type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (!/image_versions2|video_versions/.test(m[1])) continue;
        try { walk(JSON.parse(m[1]), 0); } catch (e) { /* not json */ }
        if (found) break;
    }
    const post = found || any;
    return post ? { post, media: threadsMediaFromPost(post) } : null;
}

async function threadsFallback(url) {
    const code = (url.match(/\/(?:post|t)\/([A-Za-z0-9_-]+)/) || [])[1] || null;
    let lastErr = null;
    for (const ua of [BROWSER_UA, 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)']) {
        try {
            const res = await axios.get(url, {
                timeout: 20000, maxRedirects: 10, validateStatus: () => true,
                headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9', 'Sec-Fetch-Mode': 'navigate' }
            });
            const html = String(res.data || '');
            const r = threadsMediaFromHtml(html, code);
            let media = r ? r.media : [];
            if (!media.length) {
                const v = metaTag(html, 'og:video:secure_url') || metaTag(html, 'og:video');
                const img = metaTag(html, 'og:image');
                if (v) media = [{ type: 'video', url: v, thumbnail: img }];
                else if (img && /\/post\//.test(url) && !/threads-logo|static\.cdninstagram\.com\/rsrc/i.test(img)) media = [{ type: 'image', url: img, thumbnail: img }];
            }
            if (!media.length) { lastErr = new Error('No video or photo found in this post (' + res.status + ')'); continue; }
            const p = r && r.post;
            const caption = (p && p.caption && p.caption.text) || metaTag(html, 'og:description') || metaTag(html, 'og:title') || 'Threads post';
            return {
                engine: 'direct', platform: 'threads', url, id: code,
                title: String(caption).trim().slice(0, 200),
                uploader: (p && p.user && p.user.username) || '',
                thumbnail: media[0].thumbnail || null, duration: media[0].duration || null,
                media: media.slice(0, 50).map((m, i) => Object.assign({ index: i, qualities: [] }, m))
            };
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('No video or photo found in this post');
}

// ---------- Snapchat (Spotlight + public stories: data is in the page's __NEXT_DATA__) ----------
const SNAP_IMG = /\.(jpe?g|png|webp|gif)(\?|$)/i;
function snapMediaFromHtml(html) {
    const media = [];
    const seen = new Set();
    const add = (type, url, thumbnail, duration) => {
        if (!url || seen.has(url) || !/^https?:\/\//.test(url)) return;
        seen.add(url);
        media.push({ type, url, thumbnail: thumbnail || null, duration: duration || null });
    };
    const walk = (o, depth) => {
        if (!o || typeof o !== 'object' || depth > 40) return;
        if (Array.isArray(o)) { o.forEach((x) => walk(x, depth + 1)); return; }
        // story snaps: { snapMediaType: 0|1, snapUrls: { mediaUrl, mediaPreviewUrl } }
        if (o.snapUrls && typeof o.snapUrls.mediaUrl === 'string') {
            const isVideo = o.snapMediaType === 1 || (o.snapMediaType == null && !SNAP_IMG.test(o.snapUrls.mediaUrl));
            const prev = o.snapUrls.mediaPreviewUrl && (o.snapUrls.mediaPreviewUrl.value || o.snapUrls.mediaPreviewUrl);
            add(isVideo ? 'video' : 'image', o.snapUrls.mediaUrl, typeof prev === 'string' ? prev : null);
        }
        // spotlight / JSON-LD VideoObject: { contentUrl, thumbnailUrl, duration }
        if (typeof o.contentUrl === 'string') {
            const dur = typeof o.durationMs === 'number' ? o.durationMs / 1000 : null;
            add(SNAP_IMG.test(o.contentUrl) ? 'image' : 'video', o.contentUrl, typeof o.thumbnailUrl === 'string' ? o.thumbnailUrl : null, dur);
        }
        for (const k of Object.keys(o)) walk(o[k], depth + 1);
    };
    const next = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (next) { try { walk(JSON.parse(next[1]), 0); } catch (e) { /* bad json */ } }
    for (const m of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
        try { walk(JSON.parse(m[1]), 0); } catch (e) { /* ignore */ }
    }
    if (!media.length) {
        const v = metaTag(html, 'og:video:secure_url') || metaTag(html, 'og:video:url') || metaTag(html, 'og:video');
        if (v) add('video', v, metaTag(html, 'og:image'));
    }
    return media;
}

async function snapchatFallback(url) {
    const res = await axios.get(url, {
        timeout: 20000, maxRedirects: 10, validateStatus: () => true,
        headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' }
    });
    const html = String(res.data || '');
    const media = snapMediaFromHtml(html);
    if (!media.length) throw new Error(res.status === 404 ? 'This snap is unavailable or was removed (404)' : 'No video or photo found (' + res.status + '). Only public Spotlight snaps and public stories can be downloaded.');
    const thumb = metaTag(html, 'og:image') || media[0].thumbnail;
    const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
    return {
        engine: 'direct', platform: 'snapchat', url: finalUrl, id: (finalUrl.match(/\/(?:spotlight|p)\/([^/?#]+)/) || [])[1] || null,
        title: (metaTag(html, 'og:title') || metaTag(html, 'og:description') || 'Snapchat').trim().slice(0, 200),
        uploader: '', thumbnail: thumb, duration: media[0].duration || null,
        media: media.slice(0, 100).map((m, i) => Object.assign({ index: i, qualities: [] }, m, { thumbnail: m.thumbnail || thumb }))
    };
}

const FALLBACKS = { x: xFallback, instagram: instagramFallback, facebook: facebookFallback, youtube: youtubeFallback, pinterest: pinterestFallback, xiaohongshu: xiaohongshuFallback, tiktok: tiktokFallback, snapchat: snapchatFallback, threads: threadsFallback };

// Friendly error text from yt-dlp messages
function friendlyError(msg, platform) {
    const m = String(msg || '').replace(/ \[link type: [^\]]*\]$/, '');
    if (/TikTok downloads are busy|Too many TikTok links|Free Api Limit/i.test(m)) return /Too many/.test(m) ? m : 'TikTok downloads are busy right now. Please try again in a few seconds.';
    if (/confirm you.?re not a bot|Sign in to confirm/i.test(m)) return 'YouTube is temporarily blocking our server. Please try again in a few minutes.';
    if (/private/i.test(m)) return 'This content is private. Only public posts can be downloaded.';
    if (/login|log in|cookies|authentication|rate.?limit/i.test(m)) return 'This content needs a login or the platform is limiting requests. Please try again later.';
    if (/age/i.test(m) && platform === 'youtube') return 'This video is age-restricted and cannot be downloaded.';
    if (platform === 'youtube' && /unavailable|not available/i.test(m)) return 'YouTube did not allow our server to access this video (it may be region-blocked, a music video with restrictions, or temporarily blocked). Please try again later or try another video.';
    if (/not available|unavailable|removed|deleted|does not exist|404/i.test(m)) return 'This content is unavailable or was removed.';
    if (/Cannot parse data|Unable to extract/i.test(m)) return 'The platform blocked our server for this link. Please try again later.';
    if (/Unsupported URL/i.test(m)) return 'This link type is not supported. Please paste a direct link to a video or post.';
    if (/no video|no media|There is no video/i.test(m)) return 'No video was found in this post.';
    if (/status code 40[13]/i.test(m)) return 'The platform refused the download from our server. Please try again in a minute.';
    return m.length && m.length < 200 ? m : 'Could not process this link. Make sure it is public and try again.';
}

// ---------- main entry ----------
const cache = new Map();
const CACHE_MS = 15 * 60 * 1000;
let tiktokYtdlpRunning = 0;
const TIKTOK_YTDLP_MAX = Math.max(1, Number(process.env.TIKTOK_YTDLP_MAX) || 2);

async function resolve(rawUrl) {
    const platform = detectPlatform(rawUrl);
    if (!platform) {
        const e = new Error('Please paste a valid TikTok, YouTube, Instagram, Facebook, X (Twitter), Pinterest, Snapchat, Threads or RedNote link.');
        e.status = 400;
        throw e;
    }
    const url = await normalizeUrl(rawUrl, platform);
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;

    let info = null;
    let firstError = null;
    const details = [];

    // X: the fxtwitter/vxtwitter APIs are fast and include photos, so try them first
    let order = (platform === 'x' || platform === 'pinterest' || platform === 'xiaohongshu' || platform === 'snapchat' || platform === 'threads') ? ['fallback', 'ytdlp'] : ['ytdlp', 'fallback'];
    // TikTok: tikwm only allows 1 request/second for the whole server.
    //  - photo posts: only tikwm can read them (yt-dlp says "Unsupported URL"), so wait in its queue;
    //  - videos: use tikwm if the line is short, otherwise yt-dlp, and only then wait for tikwm.
    if (platform === 'tiktok') order = isTiktokPhoto(url) ? ['fallback'] : ['tikwmQuick', 'ytdlp', 'fallback'];
    let tikwmAnswered = false;
    for (const step of order) {
        try {
            if (step === 'tikwmQuick') {
                try { info = await tiktokFallback(url, { maxWaitMs: 3000 }); }
                catch (e) { if (e.code !== 'TIKWM_BUSY') tikwmAnswered = true; throw e; }
            } else if (step === 'fallback' && platform === 'tiktok' && tikwmAnswered) {
                continue;   // tikwm already gave a real answer for this link
            } else if (step === 'ytdlp' && platform === 'tiktok' && tiktokYtdlpRunning >= TIKTOK_YTDLP_MAX) {
                throw new Error('yt-dlp busy');   // protect the 512 MB server: go to the tikwm queue
            } else if (step === 'ytdlp' && platform === 'tiktok') {
                tiktokYtdlpRunning++;
                try { info = fromYtDlp(await ytdlp.getInfo(url, platform), platform, url); }
                finally { tiktokYtdlpRunning--; }
            } else if (step === 'ytdlp') {
                try {
                    info = fromYtDlp(await ytdlp.getInfo(url, platform), platform, url);
                } catch (e) {
                    if (platform !== 'youtube') throw e;
                    // YouTube often refuses one client but accepts another: retry once
                    details.push('ytdlp(default): ' + e.message);
                    info = fromYtDlp(await ytdlp.getInfo(url, platform, ['--extractor-args', 'youtube:player_client=tv,web_safari,mweb,android_vr']), platform, url);
                }
            }
            else info = await FALLBACKS[platform](url);
            if (info && (info.media.length || info.engine === 'none')) break;
        } catch (e) {
            const handOff = (step === 'tikwmQuick' && e.code === 'TIKWM_BUSY') || e.message === 'yt-dlp busy';   // normal hand-over, not a failure
            if (!handOff) console.warn('[' + platform + '] ' + step + ' failed: ' + e.message);
            details.push(step + ': ' + e.message);
            if (e.status === 400 && platform === 'x') { firstError = e; break; }   // not a post link: nothing else can help
            if (!firstError || step === 'ytdlp' || (platform === 'tiktok' && step === 'fallback')) firstError = e;
            info = null;
        }
    }
    if (!info) {
        const e = new Error(friendlyError(firstError && firstError.message, platform));
        e.status = firstError && (firstError.status === 400 || firstError.status === 503) ? firstError.status : 422;
        e.detail = details.join(' | ').slice(0, 900);
        throw e;
    }
    if (info.engine === 'none') {
        // metadata only (YouTube blocked) — report the yt-dlp error but keep thumbnail/title
        info.error = friendlyError(firstError && firstError.message, platform);
        info.detail = details.join(' | ').slice(0, 900);
    }
    if (info.engine !== 'none') cache.set(url, { at: Date.now(), info });
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return info;
}

module.exports = { xhsUnwrap, xhsDeadEnd, xhsPickFromChain, redirectChain, threadsMediaFromHtml, snapMediaFromHtml, xhsCleanImage, xhsVideoUrl, xhsNoteId, mediaFromPin, pinterestId, resolve, detectPlatform, normalizeUrl, friendlyError, youtubeId, BROWSER_UA };
