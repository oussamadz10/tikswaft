// Small in-memory rate limiter (one Render instance, so memory is enough).
// Protects the free server from a single visitor or bot starting hundreds of heavy jobs.
'use strict';

const buckets = new Map();   // key -> { n, reset }

setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 60 * 1000).unref();

function clientIp(req) {
    return String(req.ip || req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim();
}

// limit({ name, max, windowMs }) -> express middleware
function limit({ name, max, windowMs }) {
    return (req, res, next) => {
        if (process.env.RATE_LIMIT === 'off') return next();
        const key = name + '|' + clientIp(req);
        const now = Date.now();
        let b = buckets.get(key);
        if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
        b.n++;
        if (b.n <= max) return next();
        const wait = Math.ceil((b.reset - now) / 1000);
        res.set('Retry-After', String(wait));
        const msg = 'Too many requests. Please wait ' + Math.ceil(wait / 60) + ' minute(s) and try again.';
        if (req.method === 'GET' && !/json/.test(String(req.headers.accept || ''))) return res.status(429).type('text').send(msg);
        return res.status(429).json({ success: false, error: msg });
    };
}

// Hard cap on the size of a streamed download (protects the disk and the bandwidth)
function capStream(stream, maxBytes, onTooBig) {
    let seen = 0;
    stream.on('data', (chunk) => {
        seen += chunk.length;
        if (seen > maxBytes) { stream.destroy(Object.assign(new Error('File too large'), { status: 413 })); if (onTooBig) onTooBig(); }
    });
    return stream;
}

module.exports = { limit, clientIp, capStream, _buckets: buckets };
