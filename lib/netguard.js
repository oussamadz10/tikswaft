// Outbound request guard (SSRF protection).
// Every axios request of the server resolves host names through safeLookup, which refuses
// loopback, private, link-local and other non-public addresses — also after redirects.
// Without it, a pasted link (or a redirect behind it) could make the server fetch
// internal addresses such as 127.0.0.1 or the cloud metadata endpoint 169.254.169.254.
'use strict';

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

function v4ToInt(ip) { return ip.split('.').reduce((a, p) => (a << 8) + Number(p), 0) >>> 0; }
const V4_BLOCKS = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].map(([base, bits]) => [v4ToInt(base), bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0]);

function isPrivateIp(ip) {
    ip = String(ip || '').trim().toLowerCase();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);                 // IPv4-mapped IPv6
    if (net.isIPv4(ip)) {
        const n = v4ToInt(ip);
        return V4_BLOCKS.some(([base, mask]) => ((n & mask) >>> 0) === base);
    }
    if (net.isIPv6(ip)) {
        return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip) || ip.startsWith('64:ff9b:') || ip.startsWith('2001:db8');
    }
    return true;                                                     // not an IP at all: refuse
}

function blocked(host) {
    const e = new Error('Blocked address for ' + host);
    e.code = 'EBLOCKED';
    return e;
}

function safeLookup(hostname, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    if (typeof options === 'number') options = { family: options };
    dns.lookup(hostname, Object.assign({}, options, { all: true }), (err, addrs) => {
        if (err) return cb(err);
        if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return cb(blocked(hostname));
        if (options && options.all) return cb(null, addrs);
        cb(null, addrs[0].address, addrs[0].family);
    });
}

const httpAgent = new http.Agent({ keepAlive: true, lookup: safeLookup });
const httpsAgent = new https.Agent({ keepAlive: true, lookup: safeLookup });

// Use the guarded agents for every axios request (redirects included)
// Host names go through safeLookup; IP addresses written in the URL skip DNS, so they are checked here
function checkHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '');
    if (net.isIP(h) && isPrivateIp(h)) throw blocked(h);
    if (/^localhost$/i.test(h)) throw blocked(h);
}

function install(axios) {
    if (process.env.ALLOW_PRIVATE_FETCH === '1') return;              // local tests only
    axios.defaults.httpAgent = httpAgent;
    axios.defaults.httpsAgent = httpsAgent;
    axios.defaults.beforeRedirect = (options) => checkHost(options.hostname);   // redirects too
    axios.interceptors.request.use((config) => {
        let u;
        try { u = new URL(config.url, config.baseURL); } catch (e) { return config; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw blocked(u.protocol);
        checkHost(u.hostname);
        return config;
    });
}

module.exports = { install, checkHost, isPrivateIp, safeLookup, httpAgent, httpsAgent };
