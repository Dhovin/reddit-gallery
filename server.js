const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const archiver = require('archiver');
const { DatabaseSync } = require('node:sqlite');

const log = {
    info: (msg, ...args) => console.log(`[${new Date().toISOString()}] [INFO] ${msg}`, ...args),
    warn: (msg, ...args) => console.warn(`[${new Date().toISOString()}] [WARN] ${msg}`, ...args),
    error: (msg, ...args) => console.error(`[${new Date().toISOString()}] [ERROR] ${msg}`, ...args),
};

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'settings.db');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const CACHE_LIMIT = (parseInt(process.env.CACHE_LIMIT_GB) || 2) * 1024 * 1024 * 1024; // Default 2 GB

// Disable server software fingerprinting
app.disable('x-powered-by');

// Request & Error Logging Middleware
app.use((req, res, next) => {
    const start = Date.now();
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    res.on('finish', () => {
        const duration = Date.now() - start;
        const status = res.statusCode;
        const msg = `${req.method} ${req.originalUrl || req.url} ${status} - ${duration}ms [${ip}]`;
        if (status >= 500) {
            log.error(msg);
        } else if (status >= 400) {
            log.warn(msg);
        } else {
            log.info(msg);
        }
    });
    next();
});

// Input parsing with secure payload limits
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Ensure data and cache directories exist
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// Initialize SQLite database
const db = new DatabaseSync(DB_FILE);

// Setup settings table
db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
    )
`);

// Auto-Migration from settings.json (if table is empty and JSON exists)
const checkStmt = db.prepare('SELECT COUNT(*) as count FROM settings');
if (checkStmt.get().count === 0) {
    const oldSettingsPath = path.join(DATA_DIR, 'settings.json');
    if (fs.existsSync(oldSettingsPath)) {
        try {
            log.info('Found old settings.json. Migrating to SQLite settings.db...');
            const oldSettings = JSON.parse(fs.readFileSync(oldSettingsPath, 'utf8'));
            
            const insertStmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
            
            db.exec('BEGIN TRANSACTION');
            if (oldSettings.subreddits) insertStmt.run('subreddits', JSON.stringify(oldSettings.subreddits));
            if (oldSettings.blockedUsers) insertStmt.run('blockedUsers', JSON.stringify(oldSettings.blockedUsers));
            if (oldSettings.favorites) insertStmt.run('favorites', JSON.stringify(oldSettings.favorites));
            if (oldSettings.presets) insertStmt.run('presets', JSON.stringify(oldSettings.presets));
            db.exec('COMMIT');
            
            log.info('Migration complete. Renaming settings.json to settings.json.bak');
            fs.renameSync(oldSettingsPath, oldSettingsPath + '.bak');
        } catch (migrationErr) {
            log.error('Settings migration failed:', migrationErr);
            db.exec('ROLLBACK');
        }
    }
}

// Security Headers Middleware
app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; " +
        "style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob: https:; " +
        "media-src 'self' blob: https:; " +
        "connect-src 'self' https://oauth.reddit.com https://www.reddit.com https://*.redgifs.com https://*.imgur.com; " +
        "frame-ancestors 'self';"
    );
    next();
});

// Serve frontend static files
app.use(express.static(path.join(__dirname, 'public')));

// GET Health Check (Used by Docker HEALTHCHECK and monitoring)
app.get('/api/health', (req, res) => {
    try {
        const stmt = db.prepare('SELECT 1 as healthy');
        const dbStatus = stmt.get().healthy === 1 ? 'ok' : 'degraded';
        const mem = process.memoryUsage();
        res.json({
            status: 'healthy',
            uptimeSeconds: Math.floor(process.uptime()),
            db: dbStatus,
            memory: {
                rssMB: Math.round(mem.rss / 1024 / 1024),
                heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
                heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024)
            }
        });
    } catch (err) {
        log.error('Health check failed:', err);
        res.status(500).json({ status: 'unhealthy', error: err.message });
    }
});

// GET Settings
app.get('/api/settings', (req, res) => {
    try {
        const selectStmt = db.prepare('SELECT key, value FROM settings');
        const rows = selectStmt.all();
        
        const settings = {};
        rows.forEach(row => {
            settings[row.key] = JSON.parse(row.value);
        });

        res.json({
            subreddits: settings.subreddits || [],
            blockedUsers: settings.blockedUsers || [],
            favorites: settings.favorites || [],
            presets: settings.presets || {}
        });
    } catch (err) {
        log.error('GET /api/settings failed:', err);
        res.status(500).json({ error: 'Failed to retrieve settings' });
    }
});

// POST Settings
app.post('/api/settings', (req, res) => {
    const { subreddits, blockedUsers, favorites, presets } = req.body || {};

    if (subreddits !== undefined && !Array.isArray(subreddits)) {
        log.warn('POST /api/settings: "subreddits" must be an array');
        return res.status(400).json({ error: '"subreddits" must be an array' });
    }
    if (blockedUsers !== undefined && !Array.isArray(blockedUsers)) {
        log.warn('POST /api/settings: "blockedUsers" must be an array');
        return res.status(400).json({ error: '"blockedUsers" must be an array' });
    }
    if (favorites !== undefined && !Array.isArray(favorites)) {
        log.warn('POST /api/settings: "favorites" must be an array');
        return res.status(400).json({ error: '"favorites" must be an array' });
    }
    if (presets !== undefined && (typeof presets !== 'object' || presets === null || Array.isArray(presets))) {
        log.warn('POST /api/settings: "presets" must be an object');
        return res.status(400).json({ error: '"presets" must be an object' });
    }

    const insertStmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');

    db.exec('BEGIN TRANSACTION');
    try {
        if (subreddits !== undefined) insertStmt.run('subreddits', JSON.stringify(subreddits));
        if (blockedUsers !== undefined) insertStmt.run('blockedUsers', JSON.stringify(blockedUsers));
        if (favorites !== undefined) insertStmt.run('favorites', JSON.stringify(favorites));
        if (presets !== undefined) insertStmt.run('presets', JSON.stringify(presets));
        
        db.exec('COMMIT');
        res.json({ success: true });
    } catch (err) {
        db.exec('ROLLBACK');
        log.error('POST /api/settings failed:', err);
        res.status(500).json({ error: 'Failed to save settings' });
    }
});

// LRU cache pruning logic
function pruneCache() {
    if (!fs.existsSync(CACHE_DIR)) return;
    try {
        const files = fs.readdirSync(CACHE_DIR);
        let cacheFiles = [];
        let totalSize = 0;
        
        files.forEach(file => {
            if (file.endsWith('.json') || file.endsWith('.tmp')) return;
            const filePath = path.join(CACHE_DIR, file);
            try {
                const stats = fs.statSync(filePath);
                if (stats.isDirectory()) return;
                totalSize += stats.size;
                cacheFiles.push({
                    name: file,
                    path: filePath,
                    size: stats.size,
                    mtime: stats.mtimeMs
                });
            } catch (statErr) {
                log.warn(`Cache prune: Could not stat file ${filePath}: ${statErr.message}`);
            }
        });

        if (totalSize <= CACHE_LIMIT) return;

        log.info(`Cache size (${(totalSize / 1024 / 1024).toFixed(2)} MB) exceeds limit (${(CACHE_LIMIT / 1024 / 1024).toFixed(2)} MB). Pruning...`);
        
        // Sort by modification time (oldest first)
        cacheFiles.sort((a, b) => a.mtime - b.mtime);

        for (const file of cacheFiles) {
            try {
                fs.unlinkSync(file.path);
                const metaPath = file.path + '.json';
                if (fs.existsSync(metaPath)) {
                    fs.unlinkSync(metaPath);
                }
                totalSize -= file.size;
                invalidateCacheIndex();
                log.info(`Deleted cache file: ${file.name}`);
                if (totalSize <= CACHE_LIMIT) break;
            } catch (delErr) {
                log.error(`Failed to delete cache file ${file.name}:`, delErr);
            }
        }
    } catch (err) {
        log.error('Failed to prune cache:', err);
    }
}

// --- Local Cache Index & Browser Helpers ---
let cacheIndex = null;
let cacheIndexBuiltAt = 0;
const CACHE_INDEX_TTL_MS = 15000;
const CACHE_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

function invalidateCacheIndex() {
    cacheIndex = null;
    cacheIndexBuiltAt = 0;
}

// Post-context fields persisted into cache metadata for offline feed reconstruction
const META_FIELD_LIMITS = {
    author: 64,
    subreddit: 100,
    title: 200,
    permalink: 300,
    postId: 32
};

function sanitizeMetaString(value, maxLen) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function extractCacheContext(source) {
    const context = {};
    if (!source || typeof source !== 'object') return context;
    for (const [key, maxLen] of Object.entries(META_FIELD_LIMITS)) {
        const value = sanitizeMetaString(source[key], maxLen);
        if (value) context[key] = value;
    }
    return context;
}

function computeCacheFacets(allItems) {
    const subCounts = new Map();
    const authorCounts = new Map();
    for (const item of allItems) {
        if (item.subreddit) subCounts.set(item.subreddit, (subCounts.get(item.subreddit) || 0) + 1);
        if (item.author) authorCounts.set(item.author, (authorCounts.get(item.author) || 0) + 1);
    }
    const topN = (map) => Array.from(map.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 300);
    return { subreddits: topN(subCounts), authors: topN(authorCounts) };
}

function seededHash(seed, str) {
    const input = `${seed}:${str}`;
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function getCacheIndex(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cacheIndex && (now - cacheIndexBuiltAt < CACHE_INDEX_TTL_MS)) {
        return cacheIndex;
    }

    if (!fs.existsSync(CACHE_DIR)) {
        cacheIndex = [];
        cacheIndexBuiltAt = now;
        return cacheIndex;
    }

    const items = [];
    const entries = fs.readdirSync(CACHE_DIR);
    for (const name of entries) {
        if (name.endsWith('.json') || name.endsWith('.tmp')) continue;
        if (!CACHE_ID_REGEX.test(name)) continue;

        const filePath = path.join(CACHE_DIR, name);
        let stat;
        try {
            stat = fs.statSync(filePath);
        } catch (_) {
            continue;
        }
        if (!stat.isFile() || stat.size === 0) continue;

        let meta = {};
        const metaPath = filePath + '.json';
        try {
            if (fs.existsSync(metaPath)) {
                meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            }
        } catch (_) {}

        const contentType = typeof meta.contentType === 'string'
            ? meta.contentType.split(';')[0].trim().toLowerCase()
            : '';
        if (!contentType.startsWith('image/') && !contentType.startsWith('video/')) {
            continue;
        }

        const targetUrl = typeof meta.targetUrl === 'string' ? meta.targetUrl : '';
        if (/DASH_AUDIO|\/audio(?:[?#]|$)/i.test(targetUrl)) {
            continue;
        }

        const type = contentType.startsWith('video/') ? 'video' : 'image';
        const savedAt = (typeof meta.savedAt === 'number' && Number.isFinite(meta.savedAt) && meta.savedAt > 0)
            ? meta.savedAt
            : stat.mtimeMs;

        let host = 'local';
        let label = name.slice(0, 12);
        if (targetUrl) {
            try {
                const parsed = new URL(targetUrl);
                host = parsed.hostname || 'local';
                const leaf = parsed.pathname.split('/').filter(Boolean).pop();
                if (leaf) {
                    const cleanLeaf = decodeURIComponent(leaf).replace(/[^a-zA-Z0-9._-]/g, '_');
                    if (cleanLeaf) label = cleanLeaf.slice(0, 80);
                }
            } catch (_) {}
        }

        const cacheItem = {
            id: name,
            url: `/api/cache/${name}`,
            targetUrl,
            contentType,
            type,
            size: stat.size,
            savedAt,
            host,
            label
        };
        // Post context (author/subreddit/title/permalink/postId) enables offline feed reconstruction
        if (typeof meta.author === 'string' && meta.author) cacheItem.author = meta.author;
        if (typeof meta.subreddit === 'string' && meta.subreddit) cacheItem.subreddit = meta.subreddit;
        if (typeof meta.title === 'string' && meta.title) cacheItem.title = meta.title;
        if (typeof meta.permalink === 'string' && meta.permalink) cacheItem.permalink = meta.permalink;
        if (typeof meta.postId === 'string' && meta.postId) cacheItem.postId = meta.postId;

        items.push(cacheItem);
    }

    cacheIndex = items;
    cacheIndexBuiltAt = now;
    return cacheIndex;
}

// In-Memory Sliding-Window Rate Limiter
function createRateLimiter(windowMs, maxRequests) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [ip, record] of hits.entries()) {
            if (now > record.resetAt) {
                hits.delete(ip);
            }
        }
    }, 5 * 60 * 1000).unref();

    return (req, res, next) => {
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        let record = hits.get(ip);
        if (!record || now > record.resetAt) {
            record = { count: 0, resetAt: now + windowMs };
            hits.set(ip, record);
        }
        record.count++;
        if (record.count > maxRequests) {
            log.warn(`Rate limit exceeded for IP ${ip} on ${req.method} ${req.path}`);
            res.setHeader('Retry-After', Math.ceil((record.resetAt - now) / 1000));
            return res.status(429).json({ error: 'Too many requests, please try again later.' });
        }
        next();
    };
}

const proxyRateLimiter = createRateLimiter(60 * 1000, 180); // 180 requests per minute
const downloadRateLimiter = createRateLimiter(60 * 1000, 15); // 15 downloads per minute

// Allowed target hosts for proxying
const ALLOWED_PROXY_HOSTS = [
    'reddit.com', 'redditmedia.com', 'redd.it',
    'oauth.reddit.com', 'i.redd.it', 'preview.redd.it', 'external-preview.redd.it', 'v.redd.it',
    'redgifs.com', 'media.redgifs.com', 'v3.redgifs.com', 'thumbs2.redgifs.com', 'i.redgifs.com',
    'imgur.com', 'i.imgur.com'
];

function isPrivateIpOrHost(hostname) {
    const lower = (hostname || '').toLowerCase();
    if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '0.0.0.0') return true;
    const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
        const b0 = parseInt(ipv4Match[1], 10);
        const b1 = parseInt(ipv4Match[2], 10);
        if (b0 === 10) return true;
        if (b0 === 127) return true;
        if (b0 === 169 && b1 === 254) return true;
        if (b0 === 192 && b1 === 168) return true;
        if (b0 === 172 && (b1 >= 16 && b1 <= 31)) return true;
    }
    return false;
}

function isHostAllowed(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const host = hostname.toLowerCase().replace(/\.$/, '');
    if (isPrivateIpOrHost(host)) return false;
    return ALLOWED_PROXY_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed));
}

// --- Reddit OAuth & API Token Manager ---
// Uses Reddit's official public installed_client ID as fallback for zero-configuration deployments (e.g. unRaid)
// Can be overridden via REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET environment variables.
const REDDIT_DEFAULT_CLIENT_ID = 'ohXpoqrZYub1kg';
const REDDIT_CLIENT_ID = (process.env.REDDIT_CLIENT_ID || REDDIT_DEFAULT_CLIENT_ID).trim();
const REDDIT_CLIENT_SECRET = (process.env.REDDIT_CLIENT_SECRET || '').trim();
// Optional: log in as a real account (script-type app required) so NSFW subreddits are visible.
const REDDIT_USERNAME = (process.env.REDDIT_USERNAME || '').trim();
const REDDIT_PASSWORD = process.env.REDDIT_PASSWORD || '';
const REDDIT_USER_LOGIN = Boolean(REDDIT_USERNAME && REDDIT_PASSWORD && REDDIT_CLIENT_SECRET);
const REDDIT_MOBILE_USER_AGENT = 'Reddit/Version 2024.37.0/Build 1888053/Android 14';
const REDDIT_CUSTOM_USER_AGENT = process.env.REDDIT_USER_AGENT || 'reddit-gallery:v1.2.15 (by /u/reddit-gallery-app)';

const redditDeviceId = crypto.randomUUID();
let cachedRedditAuth = null;
let tokenExpiresAt = 0;
let tokenFetchPromise = null;

async function getRedditAuth(forceRefresh = false) {
    if (!REDDIT_CLIENT_ID) {
        log.warn('REDDIT_CLIENT_ID is not configured. Reddit API calls will fail without authentication.');
        throw new Error('REDDIT_CLIENT_ID environment variable is missing.');
    }

    const now = Date.now();
    if (!forceRefresh && cachedRedditAuth && tokenExpiresAt > now + 60000) {
        return cachedRedditAuth;
    }

    if (tokenFetchPromise) {
        return tokenFetchPromise;
    }

    tokenFetchPromise = (async () => {
        try {
            log.info('Acquiring Reddit OAuth access token...');
            const isCustomAuth = Boolean(REDDIT_CLIENT_SECRET);
            const authHeader = 'Basic ' + Buffer.from(`${REDDIT_CLIENT_ID}:${REDDIT_CLIENT_SECRET}`).toString('base64');

            let token;
            let expiresInSec = 86400;
            let headers = {};

            if (isCustomAuth) {
                const params = REDDIT_USER_LOGIN
                    ? new URLSearchParams({ grant_type: 'password', username: REDDIT_USERNAME, password: REDDIT_PASSWORD })
                    : new URLSearchParams({ grant_type: 'client_credentials' });
                if (REDDIT_USERNAME && REDDIT_PASSWORD && !REDDIT_CLIENT_SECRET) {
                    log.warn('REDDIT_USERNAME/REDDIT_PASSWORD set but REDDIT_CLIENT_SECRET is missing; a script-type app is required. Using anonymous access (NSFW subreddits will be empty).');
                }
                const tokenRes = await fetch('https://www.reddit.com/api/v1/access_token', {
                    method: 'POST',
                    headers: {
                        'Authorization': authHeader,
                        'User-Agent': REDDIT_CUSTOM_USER_AGENT,
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    body: params.toString(),
                    signal: AbortSignal.timeout(10000)
                });

                if (!tokenRes.ok) {
                    const errText = await tokenRes.text().catch(() => '');
                    throw new Error(`Reddit token endpoint returned HTTP ${tokenRes.status}: ${errText.slice(0, 200)}`);
                }

                const tokenData = await tokenRes.json();
                if (!tokenData.access_token) {
                    const errMsg = tokenData.error || 'Token response missing access_token';
                    throw new Error(`Reddit API token acquisition failed: ${errMsg}${REDDIT_USER_LOGIN ? ' (check REDDIT_USERNAME/REDDIT_PASSWORD; 2FA accounts must use "password:123456")' : ''}`);
                }

                if (REDDIT_USER_LOGIN) log.info(`Authenticated to Reddit as u/${REDDIT_USERNAME}`);
                token = tokenData.access_token;
                expiresInSec = tokenData.expires_in || 3600;
                headers = { 'User-Agent': REDDIT_CUSTOM_USER_AGENT };
            } else {
                // Official mobile app OAuth spoofing flow with LOID tracking
                const mobileHeaders = {
                    'User-Agent': REDDIT_MOBILE_USER_AGENT,
                    'Authorization': authHeader,
                    'Content-Type': 'application/json',
                    'x-reddit-retry': 'algo=no-retries',
                    'x-reddit-compression': '1',
                    'x-reddit-qos': '12.345',
                    'x-reddit-media-codecs': 'available-codecs=video/avc, video/hevc',
                    'client-vendor-id': redditDeviceId,
                    'X-Reddit-Device-Id': redditDeviceId
                };

                const tokenRes = await fetch('https://www.reddit.com/auth/v2/oauth/access-token/loid', {
                    method: 'POST',
                    headers: mobileHeaders,
                    body: JSON.stringify({ scopes: ['*', 'email', 'pii'] }),
                    signal: AbortSignal.timeout(10000)
                });

                if (!tokenRes.ok) {
                    const errText = await tokenRes.text().catch(() => '');
                    throw new Error(`Reddit token endpoint returned HTTP ${tokenRes.status}: ${errText.slice(0, 200)}`);
                }

                const loid = tokenRes.headers.get('x-reddit-loid');
                const session = tokenRes.headers.get('x-reddit-session');
                const tokenData = await tokenRes.json();
                if (!tokenData.access_token) {
                    const errMsg = tokenData.error || 'Token response missing access_token';
                    throw new Error(`Reddit API token acquisition failed: ${errMsg}`);
                }

                token = tokenData.access_token;
                expiresInSec = tokenData.expires_in || 86400;

                headers = {
                    'User-Agent': REDDIT_MOBILE_USER_AGENT,
                    'x-reddit-retry': 'algo=no-retries',
                    'x-reddit-compression': '1',
                    'x-reddit-qos': '12.345',
                    'x-reddit-media-codecs': 'available-codecs=video/avc, video/hevc',
                    'client-vendor-id': redditDeviceId,
                    'X-Reddit-Device-Id': redditDeviceId
                };
                if (loid) headers['x-reddit-loid'] = loid;
                if (session) headers['x-reddit-session'] = session;
            }

            cachedRedditAuth = { token, headers };
            tokenExpiresAt = Date.now() + (expiresInSec * 1000);
            log.info(`Reddit OAuth token acquired successfully (expires in ${expiresInSec}s)`);
            return cachedRedditAuth;
        } catch (err) {
            log.error('Failed to obtain Reddit OAuth token:', err.message);
            throw err;
        } finally {
            tokenFetchPromise = null;
        }
    })();

    return tokenFetchPromise;
}

// Non-Blocking Sequential Dispatch Pacer for Reddit API
let lastRedditDispatchTime = 0;
const REDDIT_MIN_DISPATCH_INTERVAL_MS = 250; // Guaranteed minimum 250ms spacing between outbound request starts
let pacerQueue = Promise.resolve();

function paceRedditApiRequest(requestFn) {
    const ready = pacerQueue.then(async () => {
        const now = Date.now();
        const waitTime = Math.max(0, (lastRedditDispatchTime + REDDIT_MIN_DISPATCH_INTERVAL_MS) - now);
        if (waitTime > 0) {
            await new Promise(r => setTimeout(r, waitTime));
        }
        lastRedditDispatchTime = Date.now();
    });
    // Keep pacer chain moving even if an individual task fails
    pacerQueue = ready.catch(() => {});
    return ready.then(() => requestFn());
}

function isRedditApiRequest(parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase();
    const isReddit = host === 'reddit.com' || host.endsWith('.reddit.com');
    if (!isReddit) return false;
    const path = parsedUrl.pathname.toLowerCase();
    return path.endsWith('.json') || path.includes('/r/') || path.includes('/user/') || path.includes('/api/');
}

function parseRangeHeader(rangeHeader, fileSize) {
    if (!rangeHeader || typeof rangeHeader !== 'string') return null;
    if (fileSize <= 0 || rangeHeader.includes(',')) return { invalid: true };
    const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) return { invalid: true };

    const [, startStr, endStr] = match;
    if (!startStr && !endStr) return { invalid: true };

    let start;
    let end;
    if (!startStr) {
        const suffixLength = parseInt(endStr, 10);
        if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { invalid: true };
        start = Math.max(0, fileSize - suffixLength);
        end = fileSize - 1;
    } else {
        start = parseInt(startStr, 10);
        end = endStr ? parseInt(endStr, 10) : fileSize - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
            return { invalid: true };
        }
        end = Math.min(end, fileSize - 1);
    }

    return { start, end };
}

function buildSafeDownloadFilename(targetUrl, requestedFilename, contentType) {
    let rawName = '';
    if (typeof requestedFilename === 'string' && requestedFilename.trim()) {
        rawName = requestedFilename.trim();
    } else {
        rawName = (targetUrl || '').split('/').pop().split('?')[0].split('#')[0] || 'media';
    }

    let cleanName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[._]+/, '');
    if (!cleanName) cleanName = 'media';

    const extMatch = cleanName.match(/\.(jpg|jpeg|png|gif|webp|mp4|webm|m4a)$/i);
    if (!extMatch) {
        const ct = (contentType || '').toLowerCase();
        let ext = '.jpg';
        if (ct.includes('video/webm')) ext = '.webm';
        else if (ct.includes('video/')) ext = '.mp4';
        else if (ct.includes('audio/')) ext = '.mp4';
        else if (ct.includes('image/png')) ext = '.png';
        else if (ct.includes('image/gif')) ext = '.gif';
        else if (ct.includes('image/webp')) ext = '.webp';
        cleanName += ext;
    }

    return cleanName.slice(0, 120);
}

// GET Local Cache Index Endpoint (paginated, filterable, sortable)
app.get('/api/cache', (req, res) => {
    try {
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const limit = req.query.limit === '0'
            ? 0
            : Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 60));
        const typeParam = typeof req.query.type === 'string' ? req.query.type.toLowerCase() : 'all';
        const filterType = (typeParam === 'image' || typeParam === 'video') ? typeParam : 'all';
        const sortParam = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'newest';
        const sortMode = ['newest', 'oldest', 'largest', 'random'].includes(sortParam) ? sortParam : 'newest';
        const seed = typeof req.query.seed === 'string' && req.query.seed ? req.query.seed : 'default';
        const forceRefresh = req.query.refresh === '1';
        const filterSubreddit = typeof req.query.subreddit === 'string' ? req.query.subreddit.trim().toLowerCase() : '';
        const filterAuthor = typeof req.query.author === 'string' ? req.query.author.trim().toLowerCase() : '';
        const searchQuery = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

        const allItems = getCacheIndex(forceRefresh);
        const counts = { image: 0, video: 0 };
        let totalBytes = 0;
        for (const item of allItems) {
            if (item.type === 'video') counts.video++;
            else counts.image++;
            totalBytes += item.size;
        }

        let filtered = filterType === 'all'
            ? allItems.slice()
            : allItems.filter(item => item.type === filterType);

        if (filterSubreddit) filtered = filtered.filter(item => (item.subreddit || '').toLowerCase() === filterSubreddit);
        if (filterAuthor) filtered = filtered.filter(item => (item.author || '').toLowerCase() === filterAuthor);
        if (searchQuery) filtered = filtered.filter(item =>
            (item.title || '').toLowerCase().includes(searchQuery) || (item.label || '').toLowerCase().includes(searchQuery)
        );

        if (sortMode === 'oldest') {
            filtered.sort((a, b) => a.savedAt - b.savedAt);
        } else if (sortMode === 'largest') {
            filtered.sort((a, b) => b.size - a.size);
        } else if (sortMode === 'random') {
            filtered.sort((a, b) => seededHash(seed, a.id) - seededHash(seed, b.id));
        } else {
            filtered.sort((a, b) => b.savedAt - a.savedAt);
        }

        const items = limit === 0 ? [] : filtered.slice(offset, offset + limit);
        res.json({
            total: filtered.length,
            totalAll: allItems.length,
            counts,
            totalBytes,
            facets: computeCacheFacets(allItems),
            offset,
            limit,
            hasMore: offset + items.length < filtered.length,
            items
        });
    } catch (err) {
        log.error('GET /api/cache failed:', err);
        res.status(500).json({ error: 'Failed to read local cache index' });
    }
});

// GET Cached Posts Index (groups cached media by post for offline feed reconstruction)
// Must be registered BEFORE /api/cache/:id so "posts" is not treated as a cache ID.
app.get('/api/cache/posts', (req, res) => {
    try {
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const limit = req.query.limit === '0'
            ? 0
            : Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 30));
        const typeParam = typeof req.query.type === 'string' ? req.query.type.toLowerCase() : 'all';
        const filterType = (typeParam === 'image' || typeParam === 'video') ? typeParam : 'all';
        const sortParam = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'newest';
        const sortMode = (sortParam === 'oldest') ? 'oldest' : 'newest';
        const filterSubreddit = typeof req.query.subreddit === 'string' ? req.query.subreddit.trim().toLowerCase() : '';
        const filterAuthor = typeof req.query.author === 'string' ? req.query.author.trim().toLowerCase() : '';
        const searchQuery = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
        const forceRefresh = req.query.refresh === '1';

        const allItems = getCacheIndex(forceRefresh);
        const facets = computeCacheFacets(allItems);
        let totalBytes = 0;
        for (const item of allItems) totalBytes += item.size;

        // Group cached files into posts: postId -> permalink -> author+title -> standalone file
        const postMap = new Map();
        for (const item of allItems) {
            const key = item.postId
                || item.permalink
                || ((item.author && item.title) ? `${item.author}::${item.title}` : null)
                || item.id;
            let post = postMap.get(key);
            if (!post) {
                post = {
                    postId: item.postId || '',
                    author: item.author || '',
                    subreddit: item.subreddit || '',
                    title: item.title || item.label || item.id,
                    permalink: item.permalink || '',
                    savedAt: item.savedAt,
                    items: []
                };
                postMap.set(key, post);
            }
            // Prefer richer context if a later file in the same post carries it
            if (!post.author && item.author) post.author = item.author;
            if (!post.subreddit && item.subreddit) post.subreddit = item.subreddit;
            if (!post.permalink && item.permalink) post.permalink = item.permalink;
            if (!post.postId && item.postId) post.postId = item.postId;
            if (!post.title && item.title) post.title = item.title;
            if (item.savedAt > post.savedAt) post.savedAt = item.savedAt;
            post.items.push({
                id: item.id,
                url: item.url,
                type: item.type,
                contentType: item.contentType,
                size: item.size,
                targetUrl: item.targetUrl
            });
        }

        let posts = Array.from(postMap.values());

        if (filterType !== 'all') {
            posts = posts
                .map(post => ({ ...post, items: post.items.filter(it => it.type === filterType) }))
                .filter(post => post.items.length > 0);
        }
        if (filterSubreddit) posts = posts.filter(p => (p.subreddit || '').toLowerCase() === filterSubreddit);
        if (filterAuthor) posts = posts.filter(p => (p.author || '').toLowerCase() === filterAuthor);
        if (searchQuery) posts = posts.filter(p => (p.title || '').toLowerCase().includes(searchQuery));

        posts.sort((a, b) => sortMode === 'oldest' ? a.savedAt - b.savedAt : b.savedAt - a.savedAt);

        const total = posts.length;
        const page = limit === 0 ? [] : posts.slice(offset, offset + limit).map(post => ({
            ...post,
            itemCount: post.items.length
        }));

        res.json({
            total,
            totalAll: postMap.size,
            totalBytes,
            facets,
            offset,
            limit,
            hasMore: offset + page.length < total,
            posts: page
        });
    } catch (err) {
        log.error('GET /api/cache/posts failed:', err);
        res.status(500).json({ error: 'Failed to read cached posts index' });
    }
});

// GET Local Cached Media File Endpoint (supports Range requests & direct downloads)
app.get('/api/cache/:id', (req, res) => {
    const id = req.params.id;
    if (!id || !CACHE_ID_REGEX.test(id)) {
        return res.status(400).json({ error: 'Invalid cache ID' });
    }

    const cacheRoot = path.resolve(CACHE_DIR);
    const cacheFilePath = path.resolve(CACHE_DIR, id);
    if (!cacheFilePath.startsWith(cacheRoot + path.sep)) {
        return res.status(403).json({ error: 'Forbidden cache path' });
    }

    let stats;
    try {
        if (!fs.existsSync(cacheFilePath)) {
            return res.status(404).json({ error: 'Cached media not found' });
        }
        stats = fs.statSync(cacheFilePath);
        if (!stats.isFile()) {
            return res.status(404).json({ error: 'Cached media not found' });
        }
    } catch (err) {
        return res.status(404).json({ error: 'Cached media not found' });
    }

    let metadata = {};
    const metadataPath = cacheFilePath + '.json';
    try {
        if (fs.existsSync(metadataPath)) {
            metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        }
    } catch (_) {}

    const contentType = metadata.contentType || 'application/octet-stream';
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const requestedFilename = typeof req.query.filename === 'string' ? req.query.filename : '';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (isDownload) {
        const safeName = buildSafeDownloadFilename(metadata.targetUrl || id, requestedFilename, contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }

    let readStream;
    if (req.headers.range) {
        const range = parseRangeHeader(req.headers.range, stats.size);
        if (range && range.invalid) {
            res.setHeader('Content-Range', `bytes */${stats.size}`);
            return res.status(416).end();
        }
        const chunkSize = range.end - range.start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stats.size}`);
        res.setHeader('Content-Length', chunkSize);
        readStream = fs.createReadStream(cacheFilePath, { start: range.start, end: range.end });
    } else {
        res.setHeader('Content-Length', stats.size);
        readStream = fs.createReadStream(cacheFilePath);
    }

    readStream.on('error', (cacheReadErr) => {
        log.warn('GET /api/cache/:id stream error:', cacheReadErr.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to stream cached file' });
        else try { res.end(); } catch (e) {}
    });
    res.on('close', () => {
        if (!res.writableEnded) {
            try { readStream.destroy(); } catch (e) {}
        }
    });
    readStream.pipe(res);
});

// GET Proxy Endpoint (fetches and streams media streams, caches files locally)
app.get('/api/proxy', proxyRateLimiter, async (req, res) => {
    const targetUrl = req.query.url;
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const requestedFilename = typeof req.query.filename === 'string' ? req.query.filename : '';
    const cacheContext = extractCacheContext(req.query);
    if (!targetUrl || typeof targetUrl !== 'string') {
        return res.status(400).json({ error: 'Missing or invalid url parameter' });
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(targetUrl);
    } catch (urlErr) {
        return res.status(400).json({ error: 'Malformed URL' });
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        log.warn(`GET /api/proxy: Non-HTTP protocol rejected: ${parsedUrl.protocol}`);
        return res.status(400).json({ error: 'Only http and https protocols are supported' });
    }

    try {
        if (!isHostAllowed(parsedUrl.hostname)) {
            log.warn(`GET /api/proxy: Forbidden target host requested: ${parsedUrl.hostname}`);
            return res.status(403).json({ error: 'Forbidden target host' });
        }

        // Intercept Reddit JSON API / Feed requests and route through oauth.reddit.com
        if (isRedditApiRequest(parsedUrl)) {
            const apiUrl = new URL(targetUrl);
            apiUrl.hostname = 'oauth.reddit.com';
            apiUrl.protocol = 'https:';
            if (!apiUrl.searchParams.has('raw_json')) apiUrl.searchParams.set('raw_json', '1');
            if (!apiUrl.searchParams.has('include_over_18')) apiUrl.searchParams.set('include_over_18', '1');

            // Reddit WAF / edge security blocks /r/{sub}/new.json and /r/{sub}/rising.json with HTTP 403 network security blocks.
            // Rewriting /r/{sub}/{sort}.json (or /r/{sub}/{sort}) to /r/{sub}.json?sort={sort} routes through the unblocked endpoint.
            const subSortMatch = apiUrl.pathname.match(/^\/r\/([^/]+)\/(new|rising|hot|top|controversial)(?:\.json)?$/i);
            if (subSortMatch) {
                const sub = subSortMatch[1];
                const sort = subSortMatch[2].toLowerCase();
                apiUrl.pathname = `/r/${sub}.json`;
                if (!apiUrl.searchParams.has('sort')) {
                    apiUrl.searchParams.set('sort', sort);
                }
            } else {
                const subOnlyMatch = apiUrl.pathname.match(/^\/r\/([^/]+)\/?$/i);
                if (subOnlyMatch && !subOnlyMatch[1].endsWith('.json')) {
                    apiUrl.pathname = `/r/${subOnlyMatch[1]}.json`;
                }
            }

            if (apiUrl.searchParams.get('after') === '') {
                apiUrl.searchParams.delete('after');
            }

            const apiRes = await paceRedditApiRequest(async () => {
                let auth = await getRedditAuth();
                let res = await fetch(apiUrl.toString(), {
                    headers: {
                        'Authorization': `Bearer ${auth.token}`,
                        'Accept': 'application/json',
                        ...auth.headers
                    },
                    signal: AbortSignal.timeout(8000)
                });

                // If token expired (401) or rejected (403), force refresh and retry once
                if (res.status === 401 || res.status === 403) {
                    log.warn(`Reddit API returned HTTP ${res.status}. Refreshing OAuth credentials and retrying...`);
                    auth = await getRedditAuth(true);
                    res = await fetch(apiUrl.toString(), {
                        headers: {
                            'Authorization': `Bearer ${auth.token}`,
                            'Accept': 'application/json',
                            ...auth.headers
                        },
                        signal: AbortSignal.timeout(8000)
                    });
                }
                return res;
            });

            if (!apiRes.ok) {
                const errText = await apiRes.text().catch(() => '');
                if (apiRes.status === 429) {
                    const retryAfter = apiRes.headers.get('retry-after') || apiRes.headers.get('x-ratelimit-reset') || '60';
                    log.warn(`GET /api/proxy (Reddit API): Remote rate limit (429) for ${apiUrl.pathname}. Reset in ${retryAfter}s`);
                    res.setHeader('Retry-After', retryAfter);
                    return res.status(429).json({ error: 'Reddit API rate limit exceeded', retryAfter: parseInt(retryAfter, 10) || 60 });
                }
                log.warn(`GET /api/proxy (Reddit API): Remote returned HTTP ${apiRes.status} for ${apiUrl.pathname}: ${errText.slice(0, 150)}`);
                return res.status(apiRes.status).json({ error: `Reddit API returned HTTP ${apiRes.status}` });
            }

            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            const nodeStream = Readable.fromWeb(apiRes.body);
            nodeStream.on('error', (streamErr) => {
                log.warn(`GET /api/proxy (Reddit API): Stream error: ${streamErr.message}`);
                if (!res.headersSent) res.status(502).json({ error: 'Remote stream error' });
            });
            res.on('close', () => {
                if (!res.writableEnded) {
                    try { nodeStream.destroy(); } catch (e) {}
                }
            });
            nodeStream.pipe(res);
            return;
        }

        const urlHash = crypto.createHash('md5').update(targetUrl).digest('hex');
        const cacheFilePath = path.join(CACHE_DIR, urlHash);
        const metadataPath = cacheFilePath + '.json';

        // Check if file is in cache
        if (fs.existsSync(cacheFilePath) && fs.existsSync(metadataPath)) {
            try {
                const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
                const stats = fs.statSync(cacheFilePath);
                const contentType = metadata.contentType || 'application/octet-stream';

                // Backfill missing post context when this request supplies it (first-context-wins)
                if (Object.keys(cacheContext).length > 0) {
                    let metaChanged = false;
                    for (const [key, value] of Object.entries(cacheContext)) {
                        if (!metadata[key]) { metadata[key] = value; metaChanged = true; }
                    }
                    if (metaChanged) {
                        try { fs.writeFileSync(metadataPath, JSON.stringify(metadata), 'utf8'); } catch (e) {}
                    }
                }

                res.setHeader('Content-Type', contentType);
                res.setHeader('Accept-Ranges', 'bytes');
                if (isDownload) {
                    const safeName = buildSafeDownloadFilename(targetUrl, requestedFilename, contentType);
                    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
                }

                // Update access times for LRU
                try {
                    const now = new Date();
                    fs.utimesSync(cacheFilePath, now, now);
                    fs.utimesSync(metadataPath, now, now);
                } catch (e) {}

                let readStream;
                if (req.headers.range) {
                    const range = parseRangeHeader(req.headers.range, stats.size);
                    if (range && range.invalid) {
                        res.setHeader('Content-Range', `bytes */${stats.size}`);
                        return res.status(416).end();
                    }
                    const chunkSize = range.end - range.start + 1;
                    res.status(206);
                    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stats.size}`);
                    res.setHeader('Content-Length', chunkSize);
                    readStream = fs.createReadStream(cacheFilePath, { start: range.start, end: range.end });
                } else {
                    res.setHeader('Content-Length', stats.size);
                    readStream = fs.createReadStream(cacheFilePath);
                }

                readStream.on('error', (cacheReadErr) => {
                    log.warn('Cache read stream error:', cacheReadErr.message);
                    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream cached file' });
                    else try { res.end(); } catch (e) {}
                });
                res.on('close', () => {
                    if (!res.writableEnded) {
                        try { readStream.destroy(); } catch (e) {}
                    }
                });
                readStream.pipe(res);
                return;
            } catch (cacheErr) {
                log.error('GET /api/proxy: Failed to read from cache, refetching...', cacheErr);
            }
        }

        const upstreamHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        };
        if (req.headers.range) {
            upstreamHeaders['Range'] = req.headers.range;
        }

        const response = await fetch(targetUrl, {
            headers: upstreamHeaders,
            signal: AbortSignal.timeout(15000)
        });

        if (!response.ok && response.status !== 206) {
            log.warn(`GET /api/proxy: Fetch failed for target (${response.status}): ${targetUrl}`);
            return res.status(response.status).json({ error: `Media provider returned HTTP ${response.status}` });
        }

        const contentType = response.headers.get('content-type') || '';
        const contentLength = response.headers.get('content-length');
        const contentRange = response.headers.get('content-range');
        const acceptRanges = response.headers.get('accept-ranges') || 'bytes';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', acceptRanges);
        if (contentLength) {
            res.setHeader('Content-Length', contentLength);
        }
        if (contentRange) {
            res.setHeader('Content-Range', contentRange);
        }
        if (isDownload) {
            const safeName = buildSafeDownloadFilename(targetUrl, requestedFilename, contentType);
            res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        }

        let isCompleteResponse = response.status === 200;
        if (!isCompleteResponse && response.status === 206 && contentRange) {
            const crMatch = contentRange.match(/^bytes\s+0-(\d+)\/(\d+)$/i);
            if (crMatch && Number(crMatch[1]) + 1 === Number(crMatch[2])) {
                isCompleteResponse = true;
            }
        }

        res.status(response.status);
        const nodeStream = Readable.fromWeb(response.body);

        if (!isCompleteResponse) {
            nodeStream.on('error', (streamErr) => {
                log.warn(`GET /api/proxy: Remote range stream aborted (${parsedUrl.hostname}):`, streamErr.message);
                try { nodeStream.destroy(); } catch (e) {}
                if (!res.headersSent) res.status(502).json({ error: 'Remote stream error' });
                else try { res.end(); } catch (e) {}
            });
            res.on('close', () => {
                if (!res.writableEnded) {
                    try { nodeStream.destroy(); } catch (e) {}
                }
            });
            nodeStream.pipe(res);
            return;
        }

        const tempFilePath = `${cacheFilePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
        const writeStream = fs.createWriteStream(tempFilePath);

        let isCleanedUp = false;
        const cleanupStreams = (unlinkTemp = true) => {
            if (isCleanedUp) return;
            isCleanedUp = true;
            try { nodeStream.destroy(); } catch (e) {}
            try { writeStream.destroy(); } catch (e) {}
            if (unlinkTemp) {
                try { fs.unlinkSync(tempFilePath); } catch (e) {}
            }
        };

        // Handle remote stream abort / disconnection without crashing the process
        nodeStream.on('error', (streamErr) => {
            log.warn(`GET /api/proxy: Remote stream aborted (${parsedUrl.hostname}):`, streamErr.message);
            cleanupStreams(true);
        });

        writeStream.on('error', (writeErr) => {
            log.warn(`GET /api/proxy: Cache write error for ${urlHash}:`, writeErr.message);
            cleanupStreams(true);
        });

        // Client aborted/navigated away before media finished streaming
        res.on('close', () => {
            if (!res.writableEnded) {
                cleanupStreams(true);
            }
        });

        writeStream.on('finish', () => {
            if (isCleanedUp) return;
            try {
                fs.renameSync(tempFilePath, cacheFilePath);
                fs.writeFileSync(metadataPath, JSON.stringify({ contentType, targetUrl, savedAt: Date.now(), ...cacheContext }), 'utf8');
                invalidateCacheIndex();
                setTimeout(pruneCache, 100);
            } catch (metaErr) {
                log.error('Failed to finalize cache file:', metaErr);
                try { fs.unlinkSync(tempFilePath); } catch (e) {}
            }
        });

        // Pipe to response immediately and save to temp cache file
        nodeStream.pipe(res);
        nodeStream.pipe(writeStream);

    } catch (err) {
        log.error('GET /api/proxy failed:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: err.message || 'Failed to fetch resource' });
        }
    }
});

// POST Streaming ZIP Download Endpoint
app.post('/api/download-zip', downloadRateLimiter, async (req, res) => {
    let items = [];
    if (req.body && req.body.payload) {
        try {
            const parsed = typeof req.body.payload === 'string' ? JSON.parse(req.body.payload) : req.body.payload;
            items = parsed.items || [];
        } catch (e) {
            log.error('Failed to parse download payload:', e);
        }
    } else if (req.body && req.body.items) {
        items = req.body.items;
    }

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).send('No items specified for download.');
    }

    if (items.length > 500) {
        log.warn(`POST /api/download-zip: Payload exceeds 500 item limit (${items.length} items requested)`);
        return res.status(400).send('Maximum download limit is 500 items per request.');
    }

    log.info(`Starting streaming ZIP generation for ${items.length} items...`);

    const zipFilename = `reddit_gallery_${Date.now()}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
    res.setHeader('Transfer-Encoding', 'chunked');

    function createZipArchive(options) {
        if (typeof archiver === 'function') {
            return archiver('zip', options);
        }
        if (archiver && archiver.ZipArchive) {
            return new archiver.ZipArchive(options);
        }
        if (archiver && archiver.default && typeof archiver.default === 'function') {
            return archiver.default('zip', options);
        }
        throw new Error('Unsupported archiver module structure');
    }

    const archive = createZipArchive({
        store: true, // No CPU-heavy compression for media files already compressed
        zlib: { level: 0 }
    });

    archive.on('error', (err) => {
        log.error('Archiver error:', err);
        if (!res.headersSent) {
            res.status(500).send('Failed to generate ZIP archive');
        }
    });

    let isAborted = false;
    res.on('close', () => {
        if (!res.writableEnded) {
            log.info('Client closed connection before ZIP completion.');
            isAborted = true;
            try { archive.abort(); } catch (e) {}
        }
    });

    archive.pipe(res);

    const usedFilenames = new Set();

    for (const item of items) {
        if (isAborted) break;
        const itemContext = extractCacheContext(item);
        const primaryUrl = item.url;
        const candidateUrls = [primaryUrl, ...(item.fallbackUrls || [])].filter(Boolean);
        if (candidateUrls.length === 0) continue;

        let rawName = (primaryUrl || '').split('/').pop().split('?')[0] || 'media';
        let cleanName = rawName.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '');
        let ext = '';
        const match = cleanName.match(/\.(jpg|jpeg|png|gif|webp|mp4|webm)$/i);
        if (match) {
            ext = match[0].toLowerCase();
            cleanName = cleanName.slice(0, -ext.length);
        } else {
            ext = (item.type === 'video') ? '.mp4' : '.jpg';
        }
        if (!cleanName) cleanName = 'media';

        let finalFilename = `${cleanName}${ext}`;
        let counter = 1;
        while (usedFilenames.has(finalFilename.toLowerCase())) {
            finalFilename = `${cleanName}_${counter}${ext}`;
            counter++;
        }
        usedFilenames.add(finalFilename.toLowerCase());

        let appended = false;

        for (const targetUrl of candidateUrls) {
            if (appended || isAborted) break;

            if (typeof targetUrl === 'string' && targetUrl.startsWith('/api/cache/')) {
                try {
                    const cacheId = targetUrl.slice('/api/cache/'.length).split('?')[0].split('#')[0];
                    if (CACHE_ID_REGEX.test(cacheId)) {
                        const cacheRoot = path.resolve(CACHE_DIR);
                        const localCachePath = path.resolve(CACHE_DIR, cacheId);
                        if (localCachePath.startsWith(cacheRoot + path.sep) && fs.existsSync(localCachePath)) {
                            let zipEntryName = finalFilename;
                            if (!match) {
                                try {
                                    const localMetaPath = localCachePath + '.json';
                                    if (fs.existsSync(localMetaPath)) {
                                        const localMeta = JSON.parse(fs.readFileSync(localMetaPath, 'utf8'));
                                        const ct = (localMeta.contentType || '').toLowerCase();
                                        let refinedExt = ext;
                                        if (ct.includes('image/png')) refinedExt = '.png';
                                        else if (ct.includes('image/gif')) refinedExt = '.gif';
                                        else if (ct.includes('image/webp')) refinedExt = '.webp';
                                        else if (ct.includes('video/webm')) refinedExt = '.webm';
                                        else if (ct.includes('video/mp4')) refinedExt = '.mp4';
                                        else if (ct.includes('image/jpeg')) refinedExt = '.jpg';
                                        if (refinedExt !== ext) {
                                            zipEntryName = finalFilename.slice(0, -ext.length) + refinedExt;
                                        }
                                    }
                                } catch (_) {}
                            }
                            if (!isAborted) {
                                archive.file(localCachePath, { name: zipEntryName });
                                appended = true;
                            }
                            break;
                        }
                    }
                } catch (_) {}
                continue;
            }

            try {
                const parsedUrl = new URL(targetUrl);
                if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') continue;
                if (!isHostAllowed(parsedUrl.hostname)) continue;

                const urlHash = crypto.createHash('md5').update(targetUrl).digest('hex');
                const cacheFilePath = path.join(CACHE_DIR, urlHash);
                const metadataPath = cacheFilePath + '.json';

                // Check local cache first
                if (fs.existsSync(cacheFilePath) && fs.existsSync(metadataPath)) {
                    if (!isAborted) {
                        archive.file(cacheFilePath, { name: finalFilename });
                        const now = new Date();
                        try {
                            fs.utimesSync(cacheFilePath, now, now);
                            fs.utimesSync(metadataPath, now, now);
                        } catch (e) {}
                        appended = true;
                    }
                    break;
                }

                // If not cached, fetch directly with timeout
                const response = await fetch(targetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                    },
                    signal: AbortSignal.timeout(20000)
                });

                if (response.ok && !isAborted) {
                    const contentType = response.headers.get('content-type') || '';
                    if (contentType.includes('text/html') || contentType.includes('application/json')) {
                        continue;
                    }

                    // Stream directly to file on disk via pipeline (no RAM buffering)
                    const writeStream = fs.createWriteStream(cacheFilePath);
                    const nodeStream = Readable.fromWeb(response.body);

                    await pipeline(nodeStream, writeStream);

                    const stats = fs.statSync(cacheFilePath);
                    if (stats.size > 1000 && !isAborted) {
                        try {
                            fs.writeFileSync(metadataPath, JSON.stringify({ contentType, targetUrl, savedAt: Date.now(), ...itemContext }), 'utf8');
                        } catch (metaErr) {
                            log.warn(`ZIP generation: Failed to save metadata for ${cacheFilePath}: ${metaErr.message}`);
                        }
                        archive.file(cacheFilePath, { name: finalFilename });
                        appended = true;
                        invalidateCacheIndex();
                        setTimeout(pruneCache, 100);
                        break;
                    } else {
                        try { fs.unlinkSync(cacheFilePath); } catch (unlinkErr) {
                            log.warn(`ZIP generation: Failed to clean incomplete file ${cacheFilePath}: ${unlinkErr.message}`);
                        }
                    }
                }
            } catch (fetchErr) {
                log.warn(`ZIP generation: Failed to fetch candidate URL ${targetUrl}: ${fetchErr.message}`);
            }
        }

        if (!appended && !isAborted) {
            log.warn(`ZIP generation: Could not download media for: ${primaryUrl}`);
        }
    }

    if (!isAborted) {
        try {
            await archive.finalize();
            log.info(`Completed ZIP archive stream: ${zipFilename}`);
        } catch (finalErr) {
            log.error('Failed to finalize archive:', finalErr);
        }
    }
});

// POST Client Log Ingestion Endpoint (captures frontend errors into server/Docker logs)
app.post('/api/client-log', (req, res) => {
    try {
        const { level, message, details, url } = req.body || {};
        const cleanMsg = typeof message === 'string' ? message.slice(0, 500) : 'Unknown client event';
        const logPrefix = `[CLIENT${url ? ' ' + url : ''}] ${cleanMsg}`;

        if (level === 'warn') {
            log.warn(logPrefix, details || '');
        } else if (level === 'info') {
            log.info(logPrefix, details || '');
        } else {
            log.error(logPrefix, details || '');
        }
        res.json({ success: true });
    } catch (e) {
        log.warn('Failed to process client log:', e.message);
        res.status(400).json({ error: 'Invalid client log payload' });
    }
});

// Global Express error handler (catches bad payloads, malformed JSON, etc.)
app.use((err, req, res, next) => {
    log.error('Express request error:', err);
    if (!res.headersSent) {
        res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
    }
});

const server = app.listen(PORT, () => {
    log.info(`Server running on port ${PORT}`);
    log.info(`Settings database: ${DB_FILE}`);
});

// Process signal and error guards
process.on('uncaughtException', (err) => {
    log.error('[CRITICAL] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    log.error('[CRITICAL] Unhandled Rejection at:', promise, 'reason:', reason);
});

function gracefulShutdown(signal) {
    log.info(`Received ${signal} signal. Shutting down gracefully...`);
    server.close(() => {
        log.info('HTTP server closed.');
        try {
            db.close();
            log.info('SQLite database closed successfully.');
        } catch (dbErr) {
            log.error('Error closing SQLite database:', dbErr);
        }
        process.exit(0);
    });

    // Fallback force exit after 10 seconds if connections hang
    setTimeout(() => {
        log.warn('Graceful shutdown timed out after 10s. Forcing exit.');
        process.exit(1);
    }, 10000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

