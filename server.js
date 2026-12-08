const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');
const { google } = require('googleapis');

// ─── GOOGLE SHEETS BACKUP CONFIG ──────────────────────────────────────────
const GOOGLE_SERVICE_ACCOUNT_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const GOOGLE_PRIVATE_KEY = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;

let sheetsClient = null;
if (GOOGLE_SERVICE_ACCOUNT_EMAIL && GOOGLE_PRIVATE_KEY && GOOGLE_SHEET_ID) {
  const sheetsAuth = new google.auth.JWT(
    GOOGLE_SERVICE_ACCOUNT_EMAIL,
    null,
    GOOGLE_PRIVATE_KEY,
    ['https://www.googleapis.com/auth/spreadsheets']
  );
  sheetsClient = google.sheets({ version: 'v4', auth: sheetsAuth });
  console.log('✅ Google Sheets backup configured');
} else {
  console.warn('⚠️  Google Sheets backup not configured — set GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, GOOGLE_SHEET_ID to enable');
}

async function backupToGoogleSheets(ads) {
  if (!sheetsClient || !Array.isArray(ads) || ads.length === 0) return;

  const rows = ads.map(ad => [
    ad.id || '',
    ad.pageName || '',
    ad.title || ad.pageName || '',
    ad.landingUrl || '',
    ad.phase || '',
    ad.score || 0,
    ad.runningDays || 0,
    ad.countries || '',
    new Date().toISOString()
  ]);

  try {
    await sheetsClient.spreadsheets.values.append({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: 'Sheet1!A:I',
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: rows }
    });
    console.log(`📊 Backed up ${rows.length} ads to Google Sheets`);
  } catch (err) {
    console.error('Google Sheets backup failed:', err.message);
  }
}

// ─── SECRETS (loaded from environment variables) ──────
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASS_HASH = process.env.ADMIN_PASS_HASH;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL;
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY;

if (!JWT_SECRET || !RAPIDAPI_KEY) {
  console.warn('⚠️  Missing required environment variables (JWT_SECRET / RAPIDAPI_KEY).');
}

// ─── POSTGRES DATABASE CONNECTION (OPTIMIZED FOR RENDER COLD START) ────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // ✅ FIX: Optimize connection pooling for Render
  max: 20,                          // max pool size
  idleTimeoutMillis: 30000,         // close idle connections after 30s
  connectionTimeoutMillis: 10000,   // timeout for acquiring connection
});

pool.on('error', (err) => {
  console.error('❌ Unexpected Postgres pool error:', err.message);
});

// ─── RETRY WRAPPER FOR QUERIES (fixes cold start timeouts) ───────────────
async function queryWithRetry(sql, values = [], maxRetries = 3) {
  let lastErr;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`📡 Query attempt ${attempt}/${maxRetries}: ${sql.substring(0, 50)}...`);
      const result = await pool.query(sql, values);
      if (attempt > 1) console.log(`✅ Query succeeded on attempt ${attempt}`);
      return result;
    } catch (err) {
      lastErr = err;
      console.error(`❌ Attempt ${attempt} failed: ${err.message}`);
      
      // Only retry on connection/timeout errors, not validation errors
      if (!err.message.includes('ECONNREFUSED') && 
          !err.message.includes('timeout') && 
          !err.message.includes('ENOTFOUND') &&
          attempt === maxRetries) {
        throw err;
      }
      
      if (attempt < maxRetries) {
        const waitMs = 1000 * attempt; // exponential backoff: 1s, 2s, 3s
        console.log(`⏳ Retrying in ${waitMs}ms...`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr;
}

// ─── INITIAL CONNECTION TEST ───────────────────────────────────────────────
(async () => {
  try {
    const client = await pool.connect();
    console.log('✅ Connected to Postgres (adradar-db)');
    client.release();
  } catch (err) {
    console.error('⚠️  Postgres initial connection test failed:', err.message);
    console.error('   (This might resolve on the next request)');
  }
})();

// ─── DATABASE MIGRATION ───────────────────────────────────────────────────
const createAdsTableQuery = `
  CREATE TABLE IF NOT EXISTS ads (
    id              TEXT PRIMARY KEY,
    page_name       TEXT,
    page_id         TEXT,
    ad_text         TEXT,
    title           TEXT,
    landing_url     TEXT,
    advertiser_domain TEXT,
    thumbnail_url   TEXT,
    creative_type   TEXT,
    running_days    INTEGER,
    is_meta_active  BOOLEAN,
    phase           TEXT,
    score           INTEGER,
    confidence      INTEGER,
    phase_reason    TEXT,
    model           TEXT,
    countries       TEXT,
    country_count   INTEGER,
    platforms       TEXT,
    source          TEXT,
    status          TEXT DEFAULT 'active',
    first_seen_at   TIMESTAMP DEFAULT NOW(),
    last_seen_at    TIMESTAMP DEFAULT NOW(),
    archived_at     TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_status ON ads(status);
  CREATE INDEX IF NOT EXISTS idx_source ON ads(source);
  CREATE INDEX IF NOT EXISTS idx_phase ON ads(phase);
`;

const addTagsColumnQuery = `ALTER TABLE ads ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]'::jsonb;`;
const addDeletedColumnQuery = `ALTER TABLE ads ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;`;

// Permanent copy of every ad image (Facebook's own image links expire after a few days)
const createImagesTableQuery = `
  CREATE TABLE IF NOT EXISTS ad_images (
    id           TEXT PRIMARY KEY,
    content_type TEXT,
    data         BYTEA,
    created_at   TIMESTAMP DEFAULT NOW()
  );
`;

const addDownloadedColumnQuery = `ALTER TABLE ad_images ADD COLUMN IF NOT EXISTS downloaded_at TIMESTAMP;`;

(async () => {
  try {
    await queryWithRetry(createAdsTableQuery);
        await queryWithRetry(addDeletedColumnQuery);
    await queryWithRetry(addTagsColumnQuery);
    await queryWithRetry(createImagesTableQuery);
        await queryWithRetry(addDownloadedColumnQuery);
    console.log('✅ ads table is ready (tags column ensured, ad_images table ensured)');
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
  }
})();

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: GMAIL_USER,
    pass: GMAIL_APP_PASSWORD
  }
});

function sendAlert(ip) {
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) return;
  transporter.sendMail({
    from: GMAIL_USER,
    to: NOTIFY_EMAIL,
    subject: 'AdRadar - Unauthorized Access!',
    text: 'Unauthorized access attempt from IP: ' + ip
  }).catch(err => console.error('Email alert failed:', err.message));
}

function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) {
    sendAlert(req.ip);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    sendAlert(req.ip);
    res.status(401).json({ error: 'Invalid token' });
  }
}

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const axios = require('axios');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// v11: 18+ / sexual / romance-story / dating ads are not our business — never stored or shown
const BLOCKED_CONTENT_RE = /(?:^|[^a-z0-9])(?:18\+|adults? only|xxx(?!l)|nsfw|nudes|nude (?:photos?|pics|pictures|women|girls|models?)|naked|lingerie|onlyfans|only fans|erotic|erotica|porn\w*|sex ?toys?|sexy|sexual|sexting|kinky|fetish|bdsm|dildo|vibrator|stripper|strip club|milf|hook ?ups?|escort|horny|seduc\w*|one night stand|hot (?:singles|girls|wife)|naughty (?:pics|photos|videos|girls|chat)|romance (?:novels?|story|stories|books?|app)|love story app|dating (?:app|site)|singles near|find (?:love|a date) (?:near|tonight)|billionaire (?:romance|husband|ceo|'s)|werewolf|lycan|alpha king|mafia (?:boss|romance)|contract marriage|forced marriage|forbidden (?:love|lover|romance)|steamy|spicy (?:books?|romance|reads?|stories))(?![a-z])/i;
function isBlockedContent(ad) {
  const t = [ad && ad.adText, ad && ad.title, ad && ad.pageName, ad && ad.landingUrl].filter(Boolean).join(' ').replace(/[-_/]+/g, ' ');
  return BLOCKED_CONTENT_RE.test(t);
}

// ═══ v6 EXTRAS (middleware) — added Dec 2026, existing routes untouched ═══
// 1) Login protection: max 5 wrong tries per IP in 15 minutes
const loginFails = new Map();
app.use('/api/login', (req, res, next) => {
  if (req.method !== 'POST') return next();
  // Render sits behind a proxy: use the real visitor address, not the proxy's (else one wrong password locks everyone)
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'x';
  const now = Date.now();
  const rec = loginFails.get(ip) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  if (rec.n >= 5) return res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes.' });
  res.on('finish', () => {
    if (res.statusCode === 401) { rec.n++; loginFails.set(ip, rec); }
    else if (res.statusCode === 200) loginFails.delete(ip);
  });
  next();
});
// 2) Optional second user (Plabon): set ADMIN2_USER + ADMIN2_PASS_HASH on Render to enable
app.post('/api/login', async (req, res, next) => {
  const u2 = process.env.ADMIN2_USER, h2 = process.env.ADMIN2_PASS_HASH;
  const { username, password } = req.body || {};
  if (!u2 || !h2 || username !== u2 || !password) return next();
  try {
    if (await bcrypt.compare(password, h2)) {
      return res.json({ token: jwt.sign({ user: username }, JWT_SECRET, { expiresIn: '7d' }) });
    }
  } catch (e) {}
  return next();
});
// 3) Activity log: records delete / restore / delete-forever automatically
function v6User(req) {
  try { return jwt.verify(req.headers['authorization']?.split(' ')[1], JWT_SECRET).user || 'admin'; } catch { return null; }
}
async function v6Log(who, action, detail) {
  try { await pool.query('INSERT INTO activity_log (who, action, detail) VALUES ($1,$2,$3)', [who || 'admin', action, String(detail || '').slice(0, 500)]); } catch (e) {}
}
// 5) v11: the Favorite feature was removed — its old server links are closed (saved data stays in the database, nothing deleted)
app.use('/api/favorites', (req, res) => res.status(410).json({ error: 'Favorites feature was removed' }));
// 4) v8: after an extension sync, store start date, search keyword and clean ad text (new extension sends them)
app.use('/api/extension/sync', (req, res, next) => {
  if (req.method !== 'POST') return next();
  res.on('finish', async () => {
    if (res.statusCode >= 400) return;
    const list = Array.isArray(req.body?.ads) ? req.body.ads : [];
    for (const ad of list) {
      if (!ad || !ad.id) continue;
      const started = /^\d{4}-\d{2}-\d{2}$/.test(String(ad.startedAt || '')) ? ad.startedAt : null;
      const kw = ad.searchKeyword ? String(ad.searchKeyword).trim().toLowerCase().slice(0, 80) : null;
      const text = Number(ad.textVersion) >= 2 && ad.adText ? String(ad.adText).slice(0, 1000) : null;
      if (!started && !kw && !text) continue;
      try {
        await pool.query('UPDATE ads SET started_at = COALESCE($2::date, started_at), search_keyword = COALESCE($3, search_keyword), ad_text = COALESCE($4, ad_text) WHERE id = $1 AND deleted_at IS NULL', [ad.id, started, kw, text]);
      } catch (e) {}
    }
  });
  next();
});

app.use((req, res, next) => {
  const map = {
    'DELETE /api/ads/db': 'Deleted ads', 'POST /api/bin/restore': 'Restored ads',
    'DELETE /api/bin/forever': 'Deleted forever', 'DELETE /api/bin/all': 'Emptied recycle bin'
  };
  const key = req.method + ' ' + req.path;
  const single = req.method === 'DELETE' && /^\/api\/ads\/db\/[^/]+$/.test(req.path);
  if (!map[key] && !single) return next();
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : (single ? [decodeURIComponent(req.path.split('/').pop())] : []);
    v6Log(v6User(req), single ? 'Deleted ad' : map[key], ids.length ? ids.length + ' ad(s): ' + ids.slice(0, 5).join(', ') : '');
  });
  next();
});

// ─── META AD LIBRARY API PROXY ─────────────────────────────────────────────
app.get('/api/ads', authMiddleware, async (req, res) => {
  const {
    search_terms,
    ad_type = 'ALL',
    country = 'US',
    limit = 50,
    after
  } = req.query;

  if (!search_terms) return res.status(400).json({ error: 'search_terms is required' });

  const fields = [
    'id','ad_creation_time','ad_delivery_start_time','ad_delivery_stop_time',
    'ad_snapshot_url','page_name','page_id','creative_bodies','creative_link_titles',
    'creative_link_descriptions','creative_link_captions','publisher_platforms',
    'delivery_by_region','estimated_audience_size','impressions','spend','currency'
  ].join(',');

  const params = new URLSearchParams({
    search_type: 'KEYWORD_UNORDERED',
    ad_reached_countries: JSON.stringify([country]),
    search_terms,
    ad_type,
    fields,
    limit: String(Math.min(parseInt(limit), 100)),
  });
  if (after) params.append('after', after);

  const maxRetries = 2;
  let lastErr;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
     const response = await axios.get(
          'https://facebook-ads-library-scraper-api.p.rapidapi.com/search/ads',
          {
            params: {
              query: search_terms,
              search_type: 'keyword_unordered',
              ad_type: 'all',
              status: 'ACTIVE',
              country: country,
              media_type: 'ALL',
              sort_by: 'total_impressions',
              trim: false
            },
            headers: {
              'x-rapidapi-key': RAPIDAPI_KEY,
              'x-rapidapi-host': 'facebook-ads-library-scraper-api.p.rapidapi.com'
            },
            timeout: 15000
          }
        );
        const raw = response.data.searchResults || [];
        const paging = {};
      
      const ads = raw.map(ad => processAd(ad)).filter(Boolean);
      return res.json({ ads, total: ads.length, next_cursor: paging.cursors?.after || null, has_more: !!paging.next });
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;

      if (status === 429 && attempt < maxRetries) {
        const waitMs = 2000 * (attempt + 1);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      break;
    }
  }

  const status = lastErr.response?.status;
  if (status === 429) {
    return res.status(429).json({
      error: 'RapidAPI rate limit reached. Please wait a minute and try again, or upgrade your RapidAPI plan.',
      code: 'RATE_LIMITED'
    });
  }
  const fbError = lastErr.response?.data?.error;
  if (fbError) return res.status(400).json({ error: fbError.message || fbError, code: fbError.code });
  res.status(500).json({ error: 'Server error: ' + lastErr.message });
});

function calcAdvancedScore(ad) {
  let score = 0;
  const days = ad.runningDays || 0;
  const duplicates = ad.duplicateCount || 1;
  const countries = ad.countryCount || 1;
  const variations = ad.variationCount || 1;
  const pageAds = ad.pageAdCount || 0;

  if (days >= 181)      score += 30;
  else if (days >= 91)  score += 25;
  else if (days >= 31)  score += 20;
  else if (days >= 11)  score += 15;
  else if (days >= 4)   score += 10;
  else                  score += 5;

  if (duplicates >= 30)      score += 30;
  else if (duplicates >= 11) score += 20;
  else if (duplicates >= 4)  score += 10;
  else if (duplicates >= 2)  score += 5;

  if (countries >= 15)     score += 30;
  else if (countries >= 6) score += 20;
  else if (countries >= 2) score += 10;

  if (pageAds >= 200)      score += 25;
  else if (pageAds >= 51)  score += 15;
  else if (pageAds >= 11)  score += 5;

  if (variations >= 15)     score += 30;
  else if (variations >= 6) score += 20;
  else if (variations >= 2) score += 10;

  if (days >= 90)      score += 30;
  else if (days >= 60) score += 20;
  else if (days >= 30) score += 10;

  if (ad.isReupload) score += 15;

  if (ad.engagementLevel === 'high')   score += 20;
  else if (ad.engagementLevel === 'medium') score += 10;

  return score;
}

function detectPhase(ad) {
  const days = ad.runningDays || 0;
  const duplicates = ad.duplicateCount || 1;
  const countries = ad.countryCount || 1;
  const score = ad.rawScore || 0;

  if (days <= 14 && duplicates >= 10 && countries >= 3) return 'HOT';
  if (days > 180 && score > 150) return 'Legend';
  if (days > 90 && score > 110) return 'Cash Cow';
  if (score >= 70 && (countries > 3 || duplicates > 5)) return 'Scaling';
  if (score >= 40 && days >= 11) return 'Winning';
  if (score >= 20 && days <= 10) return 'Validating';
  return 'Testing';
}

function calcConfidence(score) {
  return Math.round(Math.min(score / 150, 1) * 100);
}

function getPhaseReason(ad) {
  const reasons = [];
  if (ad.duplicateCount > 1)  reasons.push(ad.duplicateCount + ' duplicates');
  if (ad.countryCount > 1)    reasons.push(ad.countryCount + ' countries');
  if (ad.runningDays > 0)     reasons.push(ad.runningDays + ' days active');
  if (ad.isShopify)           reasons.push('Shopify store');
  return reasons.slice(0, 3).join(', ') || 'New ad';
}

function makeFallbackId(pageName, title, adText, snapshotUrl) {
  const raw = [pageName, title, adText, snapshotUrl].filter(Boolean).join('|');
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return 'fid_' + Math.abs(hash) + '_' + raw.length;
}

function processAd(raw) {
  const snap = raw.snapshot || {};

  const startDateRaw = raw.start_date ? new Date(raw.start_date * 1000) : new Date();
  const endDateRaw = raw.end_date ? new Date(raw.end_date * 1000) : null;
  const today = new Date();

  let runningDays = 0;
  if (raw.total_active_time) {
    runningDays = Math.round(raw.total_active_time / 86400);
  } else if (raw.start_date) {
    const endPoint = (endDateRaw && raw.is_active === false) ? endDateRaw : today;
    runningDays = Math.max(0, Math.round((endPoint - startDateRaw) / 86400000));
  }

  const isActive = raw.is_active === true;
  const pageName = snap.page_name || snap.current_page_name || raw.page_name || 'Unknown Page';
  const adText = (snap.body?.text || '').toString();
  const title = snap.title || pageName;
  const landingUrl = snap.link_url || '';

  const firstImage = (snap.images && snap.images[0]) || {};
  const firstVideo = (snap.videos && snap.videos[0]) || {};
  const thumbnailUrl =
    firstImage.resized_image_url ||
    firstImage.original_image_url ||
    firstVideo.video_preview_image_url ||
    snap.page_profile_picture_url ||
    '';

  let creativeType = 'Image';
  if (snap.videos && snap.videos.length > 0) creativeType = 'Video';
  else if (snap.display_format) creativeType = snap.display_format;

  const countries = (raw.targeted_or_reached_countries && raw.targeted_or_reached_countries.join(', ')) || 'N/A';
  const countryCount = (raw.targeted_or_reached_countries && raw.targeted_or_reached_countries.length) || 1;
  const impressions = raw.impressions_with_index?.impressions_text || 'N/A';
  const engagementLevel = 'low';

  const ad = {
    id: raw.ad_archive_id || makeFallbackId(pageName, title, adText, landingUrl),
    pageName,
    pageId: raw.page_id || '',
    adText: adText.slice(0, 300),
    title: title.slice(0, 120),
    landingUrl,
    isShopify: isShopifyUrl(landingUrl),
    startDate: startDateRaw.toLocaleDateString('en-US'),
    runningDays,
    isActive,
    creativeType,
    countries,
    countryCount,
    impressions,
    engagementLevel,
    spend: raw.spend || 'N/A',
    snapshotUrl: landingUrl,
    thumbnailUrl,
    platforms: (raw.publisher_platform && raw.publisher_platform.join(', ')) || 'facebook',
    duplicateCount: 1,
    variationCount: 1,
    pageAdCount: 0,
    isReupload: false,
    collectedAt: new Date().toISOString()
  };

  const haramKeywords = [
    'adult','18+','xxx','porn','sex','nude','naked',
    'dating','hookup','escort','casino','gambling','bet',
    'alcohol','beer','wine','whiskey','lottery'
  ];
  const checkText = [adText, title, pageName].join(' ').toLowerCase();
  if (haramKeywords.some(k => checkText.includes(k))) return null;

  ad.rawScore = calcAdvancedScore(ad);
  ad.phase = detectPhase(ad);
  ad.confidence = calcConfidence(ad.rawScore);
  ad.phaseReason = getPhaseReason(ad);
  ad.model = detectModel(ad);
  ad.score = ad.rawScore;

  return ad;
}

function detectModel(ad) {
  const text = [ad.adText, ad.title, ad.pageName, ad.landingUrl].join(' ').toLowerCase();

  const scores = {
    POD: scoreKw(text, ['print','custom','personalized','islamic','muslim','motivational',
      'teacher','nurse','quote','tshirt','t-shirt','hoodie','mug','poster','shirt',
      'apparel','wear','gift','calligraphy','hijab','quran','faith','god']),
    Dropship: scoreKw(text, ['free shipping','order now','limited stock','aliexpress',
      'buy now','ships from','worldwide shipping','add to cart','% off today','flash sale']),
    Jewelry: scoreKw(text, ['necklace','ring','bracelet','jewelry','jewellery','pendant',
      'gold','silver','gemstone','diamond','earring','crystal','handcrafted','925']),
    Digital: scoreKw(text, ['download','ebook','course','digital','template','preset',
      'software','app','pdf','guide','masterclass','instant access','canva','notion']),
    Amazon: scoreKw(text, ['amazon','prime','asin','amazon.com','fulfilled by']),
    'Sub Box': scoreKw(text, ['subscribe','subscription','monthly box','box club',
      'members','unboxing','curated box','mystery box'])
  };

  const best = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  return best[0][1] > 0 ? best[0][0] : 'POD';
}

function scoreKw(text, keywords) {
  return keywords.reduce((acc, k) => acc + (text.includes(k) ? 1 : 0), 0);
}

function isShopifyUrl(url) {
  return url.includes('myshopify.com') || url.includes('.com/products') || url.includes('.com/collections');
}

app.get('/api/verify-token', async (req, res) => {
  const { access_token } = req.query;
  if (!access_token) return res.status(400).json({ valid: false, error: 'No token' });
  try {
    const r = await axios.get('https://graph.facebook.com/v21.0/me', {
      params: { access_token, fields: 'id,name' }, timeout: 8000
    });
    res.json({ valid: true, user: r.data });
  } catch (e) {
    res.json({ valid: false, error: e.response?.data?.error?.message || 'Invalid token' });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }
  if (!ADMIN_USER || !ADMIN_PASS_HASH) {
    return res.status(500).json({ error: 'Login not configured on server yet' });
  }
  if (username !== ADMIN_USER) {
    sendAlert(req.ip);
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const match = await bcrypt.compare(password, ADMIN_PASS_HASH);
  if (!match) {
    sendAlert(req.ip);
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const token = jwt.sign({ user: username }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token });
});

function extractDomain(url) {
  if (!url) return null;
  try {
    // The extension sends landing links without "https://" (e.g. "shop.com/products/x"),
    // so add it before parsing. Without this the domain always came out NULL.
    const withScheme = /^https?:\/\//i.test(url) ? url : 'https://' + url;
    const u = new URL(withScheme);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

// ─── SAVE AD IMAGE PERMANENTLY ────────────────────────────────────────────
const MAX_IMAGE_BYTES = 1500000; // skip anything bigger than ~1.5 MB

async function saveAdImage(adId, url) {
  if (!adId || !url || !/^https?:\/\//i.test(url)) return false;
  try {
    const exists = await pool.query('SELECT 1 FROM ad_images WHERE id = $1', [adId]);
    if (exists.rowCount > 0) return true; // already saved

    const resp = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 10000,
      maxContentLength: MAX_IMAGE_BYTES,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' }
    });
    const type = String(resp.headers['content-type'] || '').split(';')[0].trim();
    if (!type.startsWith('image/')) return false;
    const buf = Buffer.from(resp.data);
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return false;

    await pool.query(
      'INSERT INTO ad_images (id, content_type, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
      [adId, type, buf]
    );
    return true;
  } catch (err) {
    console.error('🖼️ Image save failed for', adId, ':', err.message);
    return false;
  }
}

// Serves the saved image. Public on purpose: <img> tags cannot send a login token.
app.get('/api/img/:id', async (req, res) => {
  try {
    const r = await pool.query('SELECT content_type, data FROM ad_images WHERE id = $1', [req.params.id]);
    if (!r.rowCount) return res.status(404).end();
    res.set('Content-Type', r.rows[0].content_type || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(r.rows[0].data);
  } catch (err) {
    console.error('🖼️ Image serve error:', err.message);
    res.status(500).end();
  }
});

// ─── EXTENSION SYNC ENDPOINT ──────────────────────────────────────────────
app.post('/api/extension/sync', authMiddleware, async (req, res) => {
  const { ads } = req.body;

  console.log(`📥 Extension sync request received: ${Array.isArray(ads) ? ads.length : 0} ads`);

  if (!Array.isArray(ads) || ads.length === 0) {
    console.log('⚠️ Sync rejected: empty or invalid ads array');
    return res.status(400).json({ error: 'ads array is required and must not be empty' });
  }

  const upsertQuery = `
    INSERT INTO ads (
      id, page_name, page_id, ad_text, title, landing_url, advertiser_domain,
      thumbnail_url, creative_type, running_days, is_meta_active, phase, score,
      confidence, phase_reason, model, countries, country_count, platforms,
      source, status, first_seen_at, last_seen_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, $12, $13,
      $14, $15, $16, $17, $18, $19,
      $20, $21, NOW(), NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      page_name         = COALESCE(EXCLUDED.page_name, ads.page_name),
      page_id           = COALESCE(EXCLUDED.page_id, ads.page_id),
      title             = COALESCE(EXCLUDED.title, ads.title),
      landing_url       = COALESCE(EXCLUDED.landing_url, ads.landing_url),
      advertiser_domain = COALESCE(EXCLUDED.advertiser_domain, ads.advertiser_domain),
      thumbnail_url     = COALESCE(EXCLUDED.thumbnail_url, ads.thumbnail_url),
      running_days   = EXCLUDED.running_days,
      is_meta_active = EXCLUDED.is_meta_active,
      phase          = EXCLUDED.phase,
      score          = EXCLUDED.score,
      confidence     = EXCLUDED.confidence,
      phase_reason   = EXCLUDED.phase_reason,
      last_seen_at   = NOW(),
      status         = 'active',
      archived_at    = NULL
  WHERE ads.deleted_at IS NULL AND (ads.status = 'archived' OR ads.id = EXCLUDED.id);
  `;

  let synced = 0;
  let failed = 0;
  let skipped = 0;

  // Safety net: 'Testing' ads are never stored, even if an old extension version
  // sends them. Every other phase is accepted.
  // v10: Testing ads are now accepted — the website keeps them on their own Testing page only
  const BLOCKED_SYNC_PHASES = [];

  for (const ad of ads) {
    if (BLOCKED_SYNC_PHASES.includes(ad.phase)) { skipped++; continue; }
    if (isBlockedContent(ad)) { skipped++; continue; } // v11: 18+ / romance-story ads are never stored
    try {
      const advertiserDomain = extractDomain(ad.landingUrl);
      const titleValue = ad.title || ad.pageName || null;
      
      // ✅ FIX: Use queryWithRetry for sync operations
      await queryWithRetry(upsertQuery, [
        ad.id,
        ad.pageName || null,
        ad.pageId || null,
        ad.adText || null,
        titleValue,
        ad.landingUrl || null,
        advertiserDomain,
        ad.thumbnailUrl || null,
        ad.creativeType || null,
        ad.runningDays || 0,
        ad.isActive ?? true,
        ad.phase || null,
        ad.score || 0,
        ad.confidence || 0,
        ad.phaseReason || null,
        ad.model || null,
        ad.countries || null,
        ad.countryCount || 1,
        ad.platforms || null,
        'extension',
        'active'
      ]);
      synced++;
    } catch (err) {
      console.error('Sync error for ad', ad.id, ':', err.message);
      failed++;
    }
  }

  backupToGoogleSheets(ads.map(a => ({ ...a, title: a.title || a.pageName }))).catch(() => {});

  console.log(`✅ Sync complete: ${synced} synced, ${failed} failed, ${skipped} skipped (Testing phase). Sample ids: ${ads.slice(0,3).map(a=>a.id).join(', ')}`);
  res.json({ synced, failed, skipped, total: ads.length });

  // Save the images AFTER replying, one at a time, so the extension never waits for downloads
  (async () => {
    let saved = 0;
    for (const ad of ads) {
      if (await saveAdImage(ad.id, ad.thumbnailUrl)) saved++;
    }
    console.log(`🖼️ Images saved permanently: ${saved}/${ads.length}`);
  })();
});

// ─── AUTO-ARCHIVE ─────────────────────────────────────────────────────────
async function autoArchiveStaleAds() {
  try {
    const result = await queryWithRetry(`
      UPDATE ads
      SET status = 'archived', archived_at = NOW()
      WHERE status = 'active'
        AND source = 'extension'
        AND last_seen_at < NOW() - INTERVAL '30 days'
    `);
    if (result.rowCount > 0) {
      console.log(`📦 Auto-archived ${result.rowCount} stale extension ads`);
    }
  } catch (err) {
    console.error('Auto-archive error:', err.message);
  }
}

autoArchiveStaleAds();
setInterval(autoArchiveStaleAds, 24 * 60 * 60 * 1000);

// ─── DASHBOARD: GET ADS FROM DATABASE ──────────────────────────────────────
// ✅ FIX: Remove restrictive thumbnail filter that causes 0 results
// Also add retry logic for cold start issues
app.get('/api/ads/db', authMiddleware, async (req, res) => {
  try {
    const statusFilter = req.query.status || 'active';

  let whereClauses = ['a.deleted_at IS NULL']; 
    const params = [];
    if (statusFilter !== 'all') {
      params.push(statusFilter);
      whereClauses.push(`a.status = $${params.length}`);
    }
    // ✅ FIX: Removed the strict thumbnail filter that was causing 0 results
    // Now accepts ads even without thumbnail (shows default placeholder)
    const whereClause = whereClauses.length ? 'WHERE ' + whereClauses.join(' AND ') : '';

    const query = `
      SELECT a.*, (i.id IS NOT NULL) AS has_img
      FROM ads a
      LEFT JOIN ad_images i ON i.id = a.id
      ${whereClause}
      ORDER BY a.last_seen_at DESC
      LIMIT 10000
    `;

    // ✅ FIX: Use queryWithRetry to handle Render cold start
    const result = await queryWithRetry(query, params);

    const ads = result.rows.map(r => ({
      id: r.id,
      pageName: r.page_name,
      adText: r.ad_text,
      title: r.title,
      landingUrl: r.landing_url,
      advertiserDomain: r.advertiser_domain,
      thumbnailUrl: r.has_img
        ? '/api/img/' + encodeURIComponent(r.id)
        : (r.thumbnail_url || 'https://via.placeholder.com/300x300?text=No+Image'),
      creativeType: r.creative_type,
      runningDays: r.running_days,
      isActive: r.is_meta_active,
      phase: r.phase,
      score: r.score,
      confidence: r.confidence,
      model: r.model,
      countries: r.countries,
      countryCount: r.country_count,
      isShopify: (r.landing_url || '').includes('myshopify.com'),
      startDate: r.first_seen_at ? new Date(r.first_seen_at).toLocaleDateString('en-US') : '—',
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      status: r.status,
      tags: r.tags || []
    }));

    console.log(`✅ Dashboard fetch: returned ${ads.length} ads (status: ${statusFilter})`);
    res.json({ ads, total: ads.length });
  } catch (err) {
    console.error('❌ DB fetch error:', err.message);
    res.status(500).json({ error: 'Failed to fetch ads from database: ' + err.message });
  }
});

// ─── TAGS ─────────────────────────────────────────────────────────────────
app.put('/api/ads/:id/tags', authMiddleware, async (req, res) => {
  try {
    const { tags } = req.body;
    if (!Array.isArray(tags)) {
      return res.status(400).json({ error: 'tags must be an array of strings' });
    }
    const cleanTags = tags
      .filter(t => typeof t === 'string')
      .map(t => t.trim())
      .filter(Boolean)
      .slice(0, 30);

    // ✅ FIX: Use queryWithRetry for tag updates
    const result = await queryWithRetry(
      'UPDATE ads SET tags = $1 WHERE id = $2 RETURNING id, tags',
      [JSON.stringify(cleanTags), req.params.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Ad not found' });
    }

    res.json({ id: result.rows[0].id, tags: result.rows[0].tags });
  } catch (err) {
    console.error('Tag update error:', err.message);
    res.status(500).json({ error: 'Failed to update tags' });
  }
});

app.delete('/api/ads/db', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: 'No ids provided' });

    // ✅ FIX: Use queryWithRetry for deletes
   const result = await queryWithRetry('UPDATE ads SET deleted_at = NOW() WHERE id = ANY($1::text[]) AND deleted_at IS NULL', [ids]);
    res.json({ deleted: result.rowCount, ids });
  } catch (err) {
    console.error('DB delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete ads' });
  }
});

app.delete('/api/ads/db/:id', authMiddleware, async (req, res) => {
  try {
    // ✅ FIX: Use queryWithRetry for single ad delete
   const result = await queryWithRetry('UPDATE ads SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    res.json({ deleted: result.rowCount, id: req.params.id });
  } catch (err) {
    console.error('DB delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete ad' });
  }
});

// ── RECYCLE BIN ──────────────────────────────────────────
app.get('/api/bin', authMiddleware, async (req, res) => {
  try {
    const result = await queryWithRetry(`
      SELECT a.*, (i.id IS NOT NULL) AS has_img
      FROM ads a
      LEFT JOIN ad_images i ON i.id = a.id
      WHERE a.deleted_at IS NOT NULL
      ORDER BY a.deleted_at DESC
      LIMIT 10000
    `);
    res.json({ ads: result.rows, count: result.rowCount });
  } catch (err) {
    console.error('Bin list error:', err.message);
    res.status(500).json({ error: 'Failed to load recycle bin' });
  }
});

app.post('/api/bin/restore', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: 'No ids provided' });
    const result = await queryWithRetry('UPDATE ads SET deleted_at = NULL WHERE id = ANY($1::text[]) AND deleted_at IS NOT NULL', [ids]);
    res.json({ restored: result.rowCount });
  } catch (err) {
    console.error('Bin restore error:', err.message);
    res.status(500).json({ error: 'Failed to restore ads' });
  }
});

app.delete('/api/bin/forever', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: 'No ids provided' });
    await queryWithRetry('DELETE FROM ad_images WHERE id = ANY($1::text[]) AND id IN (SELECT id FROM ads WHERE deleted_at IS NOT NULL)', [ids]);
    const result = await queryWithRetry('DELETE FROM ads WHERE id = ANY($1::text[]) AND deleted_at IS NOT NULL', [ids]);
    res.json({ deleted: result.rowCount });
  } catch (err) {
    console.error('Bin delete forever error:', err.message);
    res.status(500).json({ error: 'Failed to delete ads forever' });
  }
});

app.delete('/api/bin/all', authMiddleware, async (req, res) => {
  try {
    await queryWithRetry('DELETE FROM ad_images WHERE id IN (SELECT id FROM ads WHERE deleted_at IS NOT NULL)');
    const result = await queryWithRetry('DELETE FROM ads WHERE deleted_at IS NOT NULL');
    res.json({ deleted: result.rowCount });
  } catch (err) {
    console.error('Empty bin error:', err.message);
    res.status(500).json({ error: 'Failed to empty recycle bin' });
  }
});

async function purgeOldBin() {
  try {
    await queryWithRetry("DELETE FROM ad_images WHERE id IN (SELECT id FROM ads WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '30 days')");
    const result = await queryWithRetry("DELETE FROM ads WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '30 days'");
    if (result.rowCount > 0) console.log('Bin auto purge removed', result.rowCount, 'ads');
  } catch (err) {
    console.error('Bin auto purge error:', err.message);
  }
}
setTimeout(purgeOldBin, 60 * 1000);
setInterval(purgeOldBin, 24 * 60 * 60 * 1000);

// ─── FAVORITES ────────────────────────────────────────────────────────────
app.get('/api/favorites', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) {
      return res.json({ favorites: [], count: 0 });
    }

    // ✅ FIX: Use queryWithRetry for favorites fetch
    const result = await queryWithRetry(
      'SELECT ad_id FROM user_favorites WHERE user_id = $1 ORDER BY created_at DESC',
      [sessionId]
    );
    
    const favoriteIds = result.rows.map(row => row.ad_id);
    res.json({ favorites: favoriteIds, count: favoriteIds.length });
  } catch (err) {
    console.error('Get favorites error:', err.message);
    res.json({ favorites: [], count: 0 });
  }
});

app.post('/api/favorites/toggle/:adId', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) {
      return res.status(400).json({ error: 'No session ID' });
    }

    const adId = req.params.adId;

    // ✅ FIX: Use queryWithRetry for favorites toggle
    const check = await queryWithRetry(
      'SELECT id FROM user_favorites WHERE user_id = $1 AND ad_id = $2',
      [sessionId, adId]
    );

    if (check.rows.length > 0) {
      await queryWithRetry(
        'DELETE FROM user_favorites WHERE user_id = $1 AND ad_id = $2',
        [sessionId, adId]
      );
      res.json({ action: 'removed', adId, message: 'Removed from favorites' });
    } else {
      await queryWithRetry(
        'INSERT INTO user_favorites (user_id, ad_id) VALUES ($1, $2)',
        [sessionId, adId]
      );
      res.json({ action: 'added', adId, message: 'Added to favorites' });
    }
  } catch (err) {
    console.error('Toggle favorite error:', err.message);
    res.status(500).json({ error: 'Failed to toggle favorite' });
  }
});

app.delete('/api/favorites/:adId', async (req, res) => {
  try {
    const sessionId = req.headers['x-session-id'];
    if (!sessionId) {
      return res.status(400).json({ error: 'No session ID' });
    }

    const adId = req.params.adId;

    // ✅ FIX: Use queryWithRetry for favorite delete
    const result = await queryWithRetry(
      'DELETE FROM user_favorites WHERE user_id = $1 AND ad_id = $2',
      [sessionId, adId]
    );

    res.json({ deleted: result.rowCount > 0, adId });
  } catch (err) {
    console.error('Delete favorite error:', err.message);
    res.status(500).json({ error: 'Failed to delete favorite' });
  }
});
// ─── DOWNLOAD ALL SAVED IMAGES AS ONE ZIP (folder per niche + CSV) ────────
const archiver = require('archiver');

function csvCell(v) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ');
  return '"' + s.replace(/"/g, '""') + '"';
}

function nicheFolder(tags) {
  const first = Array.isArray(tags) && tags.length ? String(tags[0]) : 'Untagged';
  return first.trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 50) || 'Untagged';
}

app.get('/api/images/download-all', async (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  try {
          const idsParam = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean);
      const onlyNew = req.query.onlyNew === '1';
      const filters = ['a.deleted_at IS NULL'];
      const qParams = [];
      if (idsParam.length) { qParams.push(idsParam); filters.push('i.id = ANY($' + qParams.length + '::text[])'); }
      if (onlyNew) filters.push('i.downloaded_at IS NULL');
      if (!idsParam.length) filters.push("COALESCE(a.phase, '') <> 'Testing'"); // Testing ads are not part of All / New downloads

      const list = await queryWithRetry(`
        SELECT i.id, i.content_type,
               a.page_name, a.title, a.landing_url, a.phase, a.running_days, a.tags
        FROM ad_images i
        INNER JOIN ads a ON a.id = i.id
        WHERE ${filters.join(' AND ')}
        ORDER BY i.created_at DESC
      `, qParams); 
          if (req.query.count === '1') return res.json({ count: list.rowCount });
    if (!list.rowCount) return res.status(404).json({ error: 'No saved images found' });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="adradar-images.zip"');

    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      console.error('ZIP error:', err.message);
      res.end();
    });
    archive.pipe(res);

    const header = ['file_name', 'niche', 'all_tags', 'ad_id', 'page_name', 'title', 'landing_url', 'phase', 'running_days'];
    const folderCsv = {};
    const allCsv = [header.map(csvCell).join(',')];

    let added = 0;
    for (const row of list.rows) {
      const r = await pool.query('SELECT data FROM ad_images WHERE id = $1', [row.id]);
      if (!r.rowCount || !r.rows[0].data) continue;

      const type = row.content_type || 'image/jpeg';
      const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg';
      const nameBase = [row.page_name, row.title].filter(Boolean).join('_').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 80);
      const safeName = (nameBase ? nameBase + '_' : '') + String(row.id).replace(/[^a-zA-Z0-9_-]/g, '_');
      const fileName = safeName + '.' + ext;
      const folder = nicheFolder(row.tags);

      archive.append(r.rows[0].data, { name: folder + '/' + fileName });

      const line = [
        fileName, folder,
        Array.isArray(row.tags) ? row.tags.join(' | ') : '',
        row.id, row.page_name, row.title,
        row.landing_url, row.phase, row.running_days
      ].map(csvCell).join(',');

      if (!folderCsv[folder]) folderCsv[folder] = [header.map(csvCell).join(',')];
      folderCsv[folder].push(line);
      allCsv.push(line);
      added++;
    }

    for (const [folder, lines] of Object.entries(folderCsv)) {
      archive.append('\uFEFF' + lines.join('\r\n'), { name: folder + '/details.csv' });
    }
    archive.append('\uFEFF' + allCsv.join('\r\n'), { name: 'all-details.csv' });

    await archive.finalize();
          try {
        await pool.query('UPDATE ad_images SET downloaded_at = NOW() WHERE id = ANY($1::text[])', [list.rows.map(r => r.id)]);
      } catch (e) { console.error('downloaded_at update error:', e.message); }
    console.log('📦 ZIP download finished: ' + added + ' images in ' + Object.keys(folderCsv).length + ' niche folders');
  } catch (err) {
    console.error('ZIP download error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to build ZIP' });
    else res.end();
  }
});

// ═══ v6 EXTRAS (routes) — notes, work status, mood board, comments, activity, saved searches, blacklist, backup ═══
(async () => {
  try {
    await queryWithRetry(`
      CREATE TABLE IF NOT EXISTS ad_meta (
        ad_id TEXT PRIMARY KEY, note TEXT, work_status TEXT, board TEXT,
        updated_by TEXT, updated_at TIMESTAMP DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS ad_comments (
        id SERIAL PRIMARY KEY, ad_id TEXT, author TEXT, body TEXT, created_at TIMESTAMP DEFAULT NOW());
      CREATE INDEX IF NOT EXISTS idx_comments_ad ON ad_comments(ad_id);
      CREATE TABLE IF NOT EXISTS activity_log (
        id SERIAL PRIMARY KEY, who TEXT, action TEXT, detail TEXT, at TIMESTAMP DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS saved_searches (
        id SERIAL PRIMARY KEY, name TEXT, query TEXT, country TEXT, created_by TEXT, created_at TIMESTAMP DEFAULT NOW());
      CREATE TABLE IF NOT EXISTS blacklist (
        id SERIAL PRIMARY KEY, kind TEXT, value TEXT, created_at TIMESTAMP DEFAULT NOW());
    `);
    console.log('✅ v6 tables ready (ad_meta, ad_comments, activity_log, saved_searches, blacklist)');
  } catch (err) { console.error('❌ v6 migration failed:', err.message); }
})();

const V6_STATUSES = ['', 'idea', 'designing', 'live', 'skip'];

// notes / work status / mood board for every ad
app.get('/api/admeta', authMiddleware, async (req, res) => {
  try {
    const r = await queryWithRetry('SELECT ad_id, note, work_status, board, updated_by, updated_at FROM ad_meta');
    res.json({ meta: r.rows });
  } catch (err) { res.status(500).json({ error: 'Failed to load notes' }); }
});
app.put('/api/admeta/:id', authMiddleware, async (req, res) => {
  try {
    const who = v6User(req);
    const cur = await pool.query('SELECT note, work_status, board FROM ad_meta WHERE ad_id=$1', [req.params.id]);
    const old = cur.rows[0] || {};
    const b = req.body || {};
    const note = b.note !== undefined ? String(b.note).slice(0, 5000) : (old.note || null);
    const ws = b.work_status !== undefined ? String(b.work_status) : (old.work_status || '');
    if (!V6_STATUSES.includes(ws)) return res.status(400).json({ error: 'Bad status' });
    const board = b.board !== undefined ? String(b.board).trim().slice(0, 60) : (old.board || '');
    const r = await queryWithRetry(`
      INSERT INTO ad_meta (ad_id, note, work_status, board, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
      ON CONFLICT (ad_id) DO UPDATE SET note=$2, work_status=$3, board=$4, updated_by=$5, updated_at=NOW()
      RETURNING ad_id, note, work_status, board, updated_by, updated_at`, [req.params.id, note, ws, board, who]);
    if (b.work_status !== undefined && b.work_status !== (old.work_status || '')) v6Log(who, 'Work status → ' + (ws || 'none'), req.params.id);
    if (b.board !== undefined && board !== (old.board || '')) v6Log(who, board ? 'Added to board "' + board + '"' : 'Removed from board', req.params.id);
    if (b.note !== undefined && note !== (old.note || null)) v6Log(who, 'Edited note', req.params.id);
    res.json(r.rows[0]);
  } catch (err) { console.error('admeta error:', err.message); res.status(500).json({ error: 'Failed to save' }); }
});

// comments
app.get('/api/comments/:adId', authMiddleware, async (req, res) => {
  try {
    const r = await queryWithRetry('SELECT id, author, body, created_at FROM ad_comments WHERE ad_id=$1 ORDER BY created_at ASC', [req.params.adId]);
    res.json({ comments: r.rows });
  } catch (err) { res.status(500).json({ error: 'Failed to load comments' }); }
});
app.post('/api/comments/:adId', authMiddleware, async (req, res) => {
  try {
    const body = String(req.body?.body || '').trim().slice(0, 2000);
    if (!body) return res.status(400).json({ error: 'Empty comment' });
    const author = String(req.body?.author || '').trim().slice(0, 40) || v6User(req);
    const r = await queryWithRetry('INSERT INTO ad_comments (ad_id, author, body) VALUES ($1,$2,$3) RETURNING id, author, body, created_at', [req.params.adId, author, body]);
    v6Log(author, 'Commented', req.params.adId);
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Failed to save comment' }); }
});
app.delete('/api/comments/:cid', authMiddleware, async (req, res) => {
  try {
    const r = await queryWithRetry('DELETE FROM ad_comments WHERE id=$1', [parseInt(req.params.cid, 10) || 0]);
    res.json({ deleted: r.rowCount });
  } catch (err) { res.status(500).json({ error: 'Failed to delete comment' }); }
});

// activity log
app.get('/api/activity', authMiddleware, async (req, res) => {
  try {
    const r = await queryWithRetry('SELECT who, action, detail, at FROM activity_log ORDER BY at DESC LIMIT 300');
    res.json({ items: r.rows });
  } catch (err) { res.status(500).json({ error: 'Failed to load activity' }); }
});
setInterval(() => { pool.query("DELETE FROM activity_log WHERE at < NOW() - INTERVAL '90 days'").catch(() => {}); }, 24 * 60 * 60 * 1000);

// saved searches
app.get('/api/saved-searches', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('SELECT * FROM saved_searches ORDER BY created_at DESC'); res.json({ items: r.rows }); }
  catch (err) { res.status(500).json({ error: 'Failed to load saved searches' }); }
});
app.post('/api/saved-searches', authMiddleware, async (req, res) => {
  try {
    const query = String(req.body?.query || '').trim().slice(0, 200);
    if (!query) return res.status(400).json({ error: 'Query required' });
    const name = String(req.body?.name || query).trim().slice(0, 80);
    const country = String(req.body?.country || '').slice(0, 10);
    const r = await queryWithRetry('INSERT INTO saved_searches (name, query, country, created_by) VALUES ($1,$2,$3,$4) RETURNING *', [name, query, country, v6User(req)]);
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Failed to save search' }); }
});
app.delete('/api/saved-searches/:id', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('DELETE FROM saved_searches WHERE id=$1', [parseInt(req.params.id, 10) || 0]); res.json({ deleted: r.rowCount }); }
  catch (err) { res.status(500).json({ error: 'Failed to delete' }); }
});

// blacklist (pages or keywords to hide)
app.get('/api/blacklist', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('SELECT * FROM blacklist ORDER BY created_at DESC'); res.json({ items: r.rows }); }
  catch (err) { res.status(500).json({ error: 'Failed to load blacklist' }); }
});
app.post('/api/blacklist', authMiddleware, async (req, res) => {
  try {
    const kind = ['page', 'ad'].includes(req.body?.kind) ? req.body.kind : 'keyword';
    const value = String(req.body?.value || '').trim().slice(0, 120);
    if (!value) return res.status(400).json({ error: 'Value required' });
    const r = await queryWithRetry('INSERT INTO blacklist (kind, value) VALUES ($1,$2) RETURNING *', [kind, value]);
    v6Log(v6User(req), 'Blacklisted ' + kind, value);
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Failed to save' }); }
});
app.delete('/api/blacklist/:id', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('DELETE FROM blacklist WHERE id=$1', [parseInt(req.params.id, 10) || 0]); res.json({ deleted: r.rowCount }); }
  catch (err) { res.status(500).json({ error: 'Failed to delete' }); }
});

// full backup (all ads incl. bin + notes + comments + searches + blacklist; images stay on server)
app.get('/api/backup/export', authMiddleware, async (req, res) => {
  try {
    const [a, m, c, s, b] = await Promise.all([
      queryWithRetry('SELECT * FROM ads ORDER BY first_seen_at'),
      queryWithRetry('SELECT * FROM ad_meta'),
      queryWithRetry('SELECT ad_id, author, body, created_at FROM ad_comments'),
      queryWithRetry('SELECT name, query, country, created_by, created_at FROM saved_searches'),
      queryWithRetry('SELECT kind, value, created_at FROM blacklist')
    ]);
    v6Log(v6User(req), 'Downloaded full backup', a.rowCount + ' ads');
    res.set('Content-Disposition', 'attachment; filename="adradar-backup-' + new Date().toISOString().slice(0, 10) + '.json"');
    res.json({ app: 'AdRadar', version: 6, exportedAt: new Date().toISOString(), ads: a.rows, meta: m.rows, comments: c.rows, savedSearches: s.rows, blacklist: b.rows });
  } catch (err) { console.error('backup export error:', err.message); res.status(500).json({ error: 'Backup failed' }); }
});
// restore: the page sends the backup in small parts; existing ads are never overwritten
app.post('/api/backup/restore', authMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    let added = 0;
    const cols = ['id','page_name','page_id','ad_text','title','landing_url','advertiser_domain','thumbnail_url','creative_type','running_days','is_meta_active','phase','score','confidence','phase_reason','model','countries','country_count','platforms','source','status','first_seen_at','last_seen_at','archived_at','tags','deleted_at'];
    for (const ad of (Array.isArray(b.ads) ? b.ads.slice(0, 500) : [])) {
      if (!ad || !ad.id) continue;
      const vals = cols.map(k => k === 'tags' ? JSON.stringify(ad.tags || []) : (ad[k] === undefined ? null : ad[k]));
      const r = await pool.query(`INSERT INTO ads (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (id) DO NOTHING`, vals);
      added += r.rowCount;
    }
    for (const m of (Array.isArray(b.meta) ? b.meta.slice(0, 2000) : [])) {
      if (!m || !m.ad_id) continue;
      await pool.query('INSERT INTO ad_meta (ad_id, note, work_status, board, updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ad_id) DO NOTHING', [m.ad_id, m.note, m.work_status || '', m.board || '', m.updated_by]);
    }
    for (const c of (Array.isArray(b.comments) ? b.comments.slice(0, 2000) : [])) {
      if (!c || !c.ad_id || !c.body) continue;
      await pool.query('INSERT INTO ad_comments (ad_id, author, body, created_at) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM ad_comments WHERE ad_id=$1 AND body=$3 AND created_at=$4)', [c.ad_id, c.author, c.body, c.created_at || new Date()]);
    }
    for (const s of (Array.isArray(b.savedSearches) ? b.savedSearches : [])) {
      if (s && s.query) await pool.query('INSERT INTO saved_searches (name, query, country, created_by) SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM saved_searches WHERE query=$2)', [s.name, s.query, s.country, s.created_by]);
    }
    for (const x of (Array.isArray(b.blacklist) ? b.blacklist : [])) {
      if (x && x.value) await pool.query('INSERT INTO blacklist (kind, value) SELECT $1,$2 WHERE NOT EXISTS (SELECT 1 FROM blacklist WHERE kind=$1 AND value=$2)', [x.kind, x.value]);
    }
    if (b.last) v6Log(v6User(req), 'Restored backup', '');
    res.json({ added });
  } catch (err) { console.error('restore error:', err.message); res.status(500).json({ error: 'Restore failed: ' + err.message }); }
});

// image fingerprints (for "same design on many pages")
(async () => {
  try { await queryWithRetry('CREATE TABLE IF NOT EXISTS img_hash (ad_id TEXT PRIMARY KEY, hash TEXT, created_at TIMESTAMP DEFAULT NOW())'); }
  catch (err) { console.error('❌ img_hash table failed:', err.message); }
})();
app.get('/api/imghash', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('SELECT ad_id, hash FROM img_hash'); res.json({ items: r.rows }); }
  catch (err) { res.status(500).json({ error: 'Failed to load fingerprints' }); }
});
app.post('/api/imghash', authMiddleware, async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
    let saved = 0;
    for (const it of items) {
      if (!it || !it.ad_id || !/^[0-9a-f]{22}$/.test(String(it.hash || ''))) continue;
      await pool.query('INSERT INTO img_hash (ad_id, hash) VALUES ($1,$2) ON CONFLICT (ad_id) DO UPDATE SET hash=$2', [String(it.ad_id), it.hash]);
      saved++;
    }
    res.json({ saved });
  } catch (err) { res.status(500).json({ error: 'Failed to save fingerprints' }); }
});

// v8: start date + search keyword columns, extra data endpoint, bulk work status / mood board
(async () => {
  try {
    await queryWithRetry('ALTER TABLE ads ADD COLUMN IF NOT EXISTS started_at DATE');
    await queryWithRetry('ALTER TABLE ads ADD COLUMN IF NOT EXISTS search_keyword TEXT');
    // 1st: read the real date from the saved text ("Started running on Jan 25, 2023")
    try {
      await queryWithRetry("UPDATE ads SET started_at = to_date(substring(ad_text from 'Started running on ([A-Za-z]{3} [0-9]{1,2}, [0-9]{4})'), 'Mon DD, YYYY') WHERE started_at IS NULL AND ad_text ~ 'Started running on [A-Za-z]{3} [0-9]{1,2}, [0-9]{4}'");
    } catch (e) { console.error('start date from text skipped:', e.message); }
    // 2nd: for the rest, last seen date minus running days
    const r = await queryWithRetry("UPDATE ads SET started_at = (COALESCE(last_seen_at, first_seen_at, NOW())::date - COALESCE(running_days, 0)) WHERE started_at IS NULL AND running_days > 0");
    console.log('✅ v8 columns ready (started_at, search_keyword); start dates filled for', r.rowCount, 'ads');
  } catch (err) { console.error('❌ v8 migration failed:', err.message); }
})();
app.get('/api/adextra', authMiddleware, async (req, res) => {
  try {
    const r = await queryWithRetry("SELECT id, to_char(started_at, 'YYYY-MM-DD') AS started_at, search_keyword FROM ads WHERE deleted_at IS NULL");
    res.json({ items: r.rows });
  } catch (err) { res.status(500).json({ error: 'Failed to load extra data' }); }
});
app.put('/api/admeta-bulk', authMiddleware, async (req, res) => {
  try {
    const who = v6User(req);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 2000).map(String) : [];
    const p = req.body?.patch || {};
    const ws = p.work_status !== undefined ? String(p.work_status) : null;
    if (ws !== null && !V6_STATUSES.includes(ws)) return res.status(400).json({ error: 'Bad status' });
    const board = p.board !== undefined ? String(p.board).trim().slice(0, 60) : null;
    if (!ids.length || (ws === null && board === null)) return res.status(400).json({ error: 'Nothing to change' });
    let n = 0;
    for (const id of ids) {
      await pool.query(`INSERT INTO ad_meta (ad_id, work_status, board, updated_by, updated_at) VALUES ($1, COALESCE($2,''), COALESCE($3,''), $4, NOW())
        ON CONFLICT (ad_id) DO UPDATE SET work_status = COALESCE($2, ad_meta.work_status), board = COALESCE($3, ad_meta.board), updated_by = $4, updated_at = NOW()`, [id, ws, board, who]);
      n++;
    }
    v6Log(who, ws !== null ? 'Bulk status → ' + (ws || 'none') : 'Bulk mood board → ' + (board || 'none'), n + ' ads');
    const r = await queryWithRetry('SELECT ad_id, note, work_status, board, updated_by, updated_at FROM ad_meta WHERE ad_id = ANY($1::text[])', [ids]);
    res.json({ updated: n, meta: r.rows });
  } catch (err) { console.error('bulk meta error:', err.message); res.status(500).json({ error: 'Bulk update failed' }); }
});

// v9: our own store sales (imported from a CSV export) — real sales, kept apart from ad data
(async () => {
  try { await queryWithRetry('CREATE TABLE IF NOT EXISTS store_sales (id SERIAL PRIMARY KEY, sold_at DATE, title TEXT, qty INTEGER DEFAULT 1, revenue NUMERIC, created_by TEXT, created_at TIMESTAMP DEFAULT NOW())'); }
  catch (err) { console.error('❌ store_sales table failed:', err.message); }
})();
app.get('/api/store-sales', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry("SELECT to_char(sold_at,'YYYY-MM-DD') AS d, title, qty, revenue FROM store_sales ORDER BY sold_at DESC NULLS LAST LIMIT 50000"); res.json({ items: r.rows }); }
  catch (err) { res.status(500).json({ error: 'Failed to load sales' }); }
});
app.post('/api/store-sales', authMiddleware, async (req, res) => {
  try {
    const who = v6User(req);
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 500) : [];
    if (req.body?.replace) await pool.query('DELETE FROM store_sales');
    let n = 0;
    for (const r of rows) {
      const title = String(r?.title || '').trim().slice(0, 300); if (!title) continue;
      const d = /^\d{4}-\d{2}-\d{2}$/.test(String(r.d || '')) ? r.d : null;
      const qty = Math.max(1, Math.min(10000, parseInt(r.qty, 10) || 1));
      const rev = isFinite(parseFloat(r.revenue)) ? parseFloat(r.revenue) : null;
      await pool.query('INSERT INTO store_sales (sold_at, title, qty, revenue, created_by) VALUES ($1,$2,$3,$4,$5)', [d, title, qty, rev, who]);
      n++;
    }
    if (req.body?.last) v6Log(who, 'Imported store sales CSV', '');
    res.json({ saved: n });
  } catch (err) { console.error('store sales error:', err.message); res.status(500).json({ error: 'Import failed' }); }
});
app.delete('/api/store-sales', authMiddleware, async (req, res) => {
  try { const r = await queryWithRetry('DELETE FROM store_sales'); v6Log(v6User(req), 'Cleared store sales', r.rowCount + ' rows'); res.json({ deleted: r.rowCount }); }
  catch (err) { res.status(500).json({ error: 'Failed to clear' }); }
});
// ═══ end v6 EXTRAS ═══

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: '5.1.8-FIXED', engine: 'Advanced AI v2', time: new Date().toISOString() });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log('AdRadar v5.1.8-FIXED running on port ' + PORT);
});
