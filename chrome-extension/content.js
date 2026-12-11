// AdRadar v5.6.1 - FIX: Testing ads were thrown away when local storage was full of already-synced ads; phase changes are re-sent
// AdRadar v5.6.0 - Plabon's full product list (blanket, mug, tumbler, tote, pillow, ornament, wall art, poster, desk mat, mouse pad, candle, doormat, phone case, cap, baby bodysuit, apron, journal, sticker, puzzle)
// AdRadar v5.3.5 - Full toolbar redesign: Scan/Filter/Compete/Large/Export/Gallery/Live/Auto + category & model chips
// FIX v5.2.1: use FB "Library ID" for unique ad IDs (prevents different ads from colliding into the same synced row)
// UPDATE (Step 4): Content filtering — block 18+/adult ads, only show POD-relevant products
// v5.3.0: (1) strict product filter: keep only ads that mention T-shirt / hoodie / sweatshirt / mug / canvas etc. in ad text or landing URL
//         (2) page name parser no longer returns FB UI labels ("EU transparency", "Open Dropdown", "2 ads", ...)
//         (3) page id + advertiser domain are now sent with every ad
// v5.3.4: every phase EXCEPT 'Testing' is saved and sent to the dashboard (see SYNC_PHASES). Testing ads are not stored at all.
// v5.3.5: (1) novel / e-book / reading-app ads are blocked; (2) thumbnails: only real ad images (200px or bigger) are captured,
//         and a card is re-checked on the next scan if its image has not loaded yet (fixes blurry / tiny pictures on the dashboard)
//         The ORDER of SYNC_PHASES is the priority: strongest ads are synced first and are the last to be dropped when local storage is full.
//         (the phase is re-calculated on every scan, so an ad that grows stronger is picked up on a later scan).
//         This also stops weak ads from filling the 500-ad local storage and pushing out strong ads that were not synced yet.
var API_BASE = 'https://adspy-pro-vc7w.onrender.com';

// Only ads in these phases are saved and sent to the dashboard. 'Testing' ads are left out on purpose.
// Want to block a phase too (e.g. Validating)? Just delete it from this list.
// ORDER = PRIORITY: first in the list = synced first (strongest ads go to the dashboard first).
// v5.5: Testing ads are saved too (last = lowest priority). The website shows them ONLY on the Testing page.
var SYNC_PHASES = ['HOT','Legend','Cash Cow','Scaling','Winning','Validating','Testing'];

function phaseRank(phase) {
  var i = SYNC_PHASES.indexOf(phase);
  return i < 0 ? 99 : i;
}

var ADSPY = {
  total:0, hot:0, winning:0, pod:0,
  phaseCounts:{Testing:0,Validating:0,Winning:0,Scaling:0,'Cash Cow':0,HOT:0,Legend:0},
  modelCounts:{Dropship:0,POD:0,Jewelry:0,Digital:0,Amazon:0,'Sub Box':0},
  shopifyCount:0, multiCount:0
};
var ADSPY_UI = { scanning:true, filterOn:true, competeOn:false, largeOn:false, galleryOn:false, liveOn:true, autoScrollOn:false, category:'All', model:null };
var processed = [];
var scanIntervalRef=null, mutationObsRef=null, autoScrollIntervalRef=null, syncIntervalRef=null, scanTimeout=null;

// ═══════════════════════════════════
// CONTENT FILTER — Step 4: block 18+/adult ads, only show POD-relevant
// ═══════════════════════════════════
var ADULT_KEYWORDS = ['18+','adult only','xxx','nsfw','nude','lingerie','onlyfans','erotic','porn','sex toy'];

// v5.5.1: word-based check (old version wrongly blocked shirts with size "XXXL"), plus sexual, dating and romance-story ads
var BLOCKED_CONTENT_RE = /(?:^|[^a-z0-9])(?:18\+|adults? only|xxx(?!l)|nsfw|nudes|nude (?:photos?|pics|pictures|women|girls|models?)|naked|lingerie|onlyfans|only fans|erotic|erotica|porn\w*|sex ?toys?|sexy|sexual|sexting|kinky|fetish|bdsm|dildo|vibrator|stripper|strip club|milf|hook ?ups?|escort|horny|seduc\w*|one night stand|hot (?:singles|girls|wife)|naughty (?:pics|photos|videos|girls|chat)|romance (?:novels?|story|stories|books?|app)|love story app|dating (?:app|site)|singles near|find (?:love|a date) (?:near|tonight)|billionaire (?:romance|husband|ceo|'s)|werewolf|lycan|alpha king|mafia (?:boss|romance)|contract marriage|forced marriage|forbidden (?:love|lover|romance)|steamy|spicy (?:books?|romance|reads?|stories))(?![a-z])/i;
function isAdultContent(text) {
  return BLOCKED_CONTENT_RE.test(String(text || '').replace(/[-_/]+/g, ' '));
}

// ═══════════════════════════════════
// PRODUCT FILTER (v5.6.0) — keep ads for every product on Plabon's list
// (T-shirt, hoodie, sweatshirt, blanket, mug, tumbler, tote bag, pillow, ornament, wall art, poster,
//  desk mat, mouse pad, candle, doormat, phone case, cap, baby bodysuit, apron, journal, sticker, puzzle).
// 18+ / romance ads are still blocked BEFORE this (isAdultContent).
// ═══════════════════════════════════
// Plabon's product list (Dec 2026). Order = priority when two products start at the same place.
// To add a product: copy one line, change the name, the emoji and the words.
var PRODUCT_LIST = [
  ['T-Shirt','👕',['t-shirt','t-shirts','t shirt','t shirts','tshirt','tshirts','tee','tees','graphic tee','oversized tee','oversized t-shirt','comfort colors','shirt','shirts','long sleeve','tank top']],
  ['Hoodie','🧥',['hoodie','hoodies','pullover hoodie','hooded sweatshirt']],
  ['Sweatshirt','🧶',['sweatshirt','sweatshirts','crewneck','crew neck','embroidered sweatshirt']],
  ['Baby Bodysuit','👶',['baby bodysuit','infant bodysuit','onesie','onesies','baby onesie','baby romper']],
  ['Cap','🧢',['cap','caps','baseball cap','embroidered cap','trucker hat','dad hat','snapback','hat','hats']],
  ['Blanket','🛏️',['blanket','blankets','photo blanket','fleece blanket','sherpa blanket','couple blanket','throw blanket']],
  ['Mug','☕',['mug','mugs','coffee mug','custom mug']],
  ['Tumbler','🥤',['tumbler','tumblers']],
  ['Tote Bag','👜',['tote','totes','tote bag','tote bags','canvas tote','canvas tote bag']],
  ['Pillow','🛋️',['pillow','pillows','throw pillow','pillowcase','cushion','cushions']],
  ['Ornament','🎄',['ornament','ornaments']],
  ['Wall Art','🖼️',['wall art','canvas','canvas print','canvas prints','canvas wall art','art print','art prints','framed print','wall decor','wall print']],
  ['Poster','📜',['poster','posters','custom poster']],
  ['Desk Mat','⌨️',['desk mat','desk mats','deskmat','desk pad']],
  ['Mouse Pad','🖱️',['mouse pad','mouse pads','mousepad','mousepads','mouse mat']],
  ['Candle','🕯️',['candle','candles']],
  ['Doormat','🚪',['doormat','doormats','door mat','door mats','welcome mat']],
  ['Phone Case','📱',['phone case','phone cases','iphone case','iphone cases','samsung case','phone cover','magsafe case']],
  ['Apron','🍳',['apron','aprons']],
  ['Journal','📓',['journal','journals','notebook','notebooks']],
  ['Sticker','🏷️',['sticker','stickers','decal','decals']],
  ['Puzzle','🧩',['puzzle','puzzles','jigsaw']]
];
// Apparel wins over the block list below (a real T-shirt ad is never dropped)
var APPAREL_PRODUCTS = { 'T-Shirt':1, 'Hoodie':1, 'Sweatshirt':1, 'Baby Bodysuit':1, 'Cap':1 };
// Which product does this ad sell? The product named FIRST in the ad text wins
// ("Custom photo blanket … also on mugs" → Blanket). Returns '' if none.
function findProduct(text) {
  var t = String(text || '').toLowerCase().replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ');
  var best = '', bestAt = 1e9, bestLen = 0;
  for (var i = 0; i < PRODUCT_LIST.length; i++) {
    var words = PRODUCT_LIST[i][2];
    for (var j = 0; j < words.length; j++) {
      var kw = words[j].replace(/-/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var m = new RegExp('(?:^|[^a-z0-9])(' + kw + ')(?![a-z0-9])').exec(t);
      if (!m) continue;
      var at = m.index + m[0].length - m[1].length;
      if (at < bestAt || (at === bestAt && kw.length > bestLen)) { best = PRODUCT_LIST[i][0]; bestAt = at; bestLen = kw.length; }
    }
  }
  return best;
}

// Novel / e-book / reading-app / mobile-game ads — not our products. (Apparel always wins over this list.)
var BLOCK_KEYWORDS = ['novel','novels','webnovel','goodnovel','noveltime','dreame','ebook','e-book','audiobook','kindle','chapter','read now',
  'mobile game','puzzle game','puzzle games','play now','play free','free to play','install now','install free','app store','google play','download the app'];

// Looks in the ad text AND the landing-page link (e.g. shop.com/products/custom-photo-blanket)
function getProductType(text, landingUrl) {
  var p = findProduct((text || '') + ' ' + (landingUrl || ''));
  if (!p) return '';
  if (!APPAREL_PRODUCTS[p] && keywordHits(text + ' ' + (landingUrl || ''), BLOCK_KEYWORDS) > 0) return '';
  return p;
}

// ═══════════════════════════════════
// SCORING & CLASSIFICATION — Step 3 (100% real, page-parsed signals only)
// ═══════════════════════════════════
var POD_NICHE_KEYWORDS = ['print','custom','islamic','muslim','motivational','teacher','nurse','tshirt','hoodie','mug','poster','shirt','blanket','tumbler','pillow','ornament','canvas','tote','sticker','candle','puzzle','apron','journal','doormat','phone case','desk mat','mouse pad','onesie','wall art','cap','hijab','quran','mom','dad','dog','cat','faith','personalized','quote','gift','birthday','christmas','family','pet','sport','veteran','firefighter','police','military'];

function calcNicheQuality(text) {
  return Math.min(keywordHits(text, POD_NICHE_KEYWORDS), 6) >= 6 ? 20
    : keywordHits(text, POD_NICHE_KEYWORDS) >= 4 ? 15
    : keywordHits(text, POD_NICHE_KEYWORDS) >= 2 ? 10
    : keywordHits(text, POD_NICHE_KEYWORDS) >= 1 ? 5
    : 0;
}

function calcScore(days, dups, countries, nicheScore) {
  var s = 0;
  // Ad Age — 35 pts (real: "Started running on" date)
  if(days>=181)s+=35; else if(days>=91)s+=30; else if(days>=61)s+=25; else if(days>=31)s+=18; else if(days>=15)s+=12; else if(days>=8)s+=6; else s+=2;
  // Creative Variations — 25 pts (real: "X ads use this creative and text")
  if(dups>=30)s+=25; else if(dups>=15)s+=20; else if(dups>=8)s+=15; else if(dups>=4)s+=10; else if(dups>=2)s+=5;
  // Countries Reach — 20 pts (real: "X countries")
  if(countries>=15)s+=20; else if(countries>=6)s+=15; else if(countries>=3)s+=10; else if(countries>=2)s+=5;
  // POD Niche Quality — 20 pts (real: keyword match strength in actual ad text)
  s += (nicheScore||0);
  return s; // max 100
}

function getPhase(score, days, dups, countries) {
  if(days<=14 && dups>=8 && countries>=3) return 'HOT';
  if(score>=86) return 'Legend';
  if(score>=71) return 'Cash Cow';
  if(score>=56) return 'Scaling';
  if(score>=41) return 'Winning';
  if(score>=26) return 'Validating';
  return 'Testing';
}

function keywordHits(text, keywords) {
  var t = (text||'').toLowerCase();
  var count = 0;
  for (var i = 0; i < keywords.length; i++) {
    var kw = keywords[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re = new RegExp('\\b' + kw + '\\b', 'i');
    if (re.test(t)) count++;
  }
  return count;
}

function getModel(text) {
  var t = (text||'').toLowerCase();
  var podStrongHits = keywordHits(t, ['tshirt','t-shirt','hoodie','mug','poster','shirt','pillow','hat','tumbler','sweatshirt','tank top','apparel','canvas','ornament','blanket']);
  var podWeakHits = keywordHits(t, ['print','custom','islamic','muslim','motivational','teacher','nurse','hijab','quran','mom','dad','dog','cat','faith','personalized','quote']);
  var scores = {
    // POD only counts if there's at least one real product-noun hit — generic
    // context words (mom/dad/faith/quote) alone can't qualify unrelated products.
    POD: podStrongHits > 0 ? (podStrongHits * 3 + podWeakHits) : 0,
    Dropship: keywordHits(t, ['free shipping','order now','buy now','ships from','limited stock']) * 2,
    Jewelry: keywordHits(t, ['necklace','ring','bracelet','jewelry','pendant','gold','silver','diamond']) * 2,
    Digital: keywordHits(t, ['download','ebook','course','digital','template','canva','preset']) * 2,
    Amazon: keywordHits(t, ['amazon','prime','asin']) * 5,
    'Sub Box': keywordHits(t, ['subscribe','subscription','monthly box','box club']) * 3
  };
  var best = 'Unknown'; var bestScore = 0;
  for(var m in scores) { if(scores[m] > bestScore) { bestScore = scores[m]; best = m; } }
  return best; // 'Unknown' means no strong product-category signal
}

function getColor(phase) {
  var c = {All:'#e2e8f0',HOT:'#ef4444',Legend:'#fbbf24','Cash Cow':'#f59e0b',Scaling:'#3b82f6',Winning:'#22c55e',Validating:'#8b5cf6',Testing:'#64748b',Shopify:'#95bf47',Multi:'#06b6d4'};
  return c[phase] || '#64748b';
}

function getEmoji(phase) {
  var e = {HOT:'🔥',Legend:'👑','Cash Cow':'💰',Scaling:'🚀',Winning:'✅',Validating:'🔬',Testing:'🧪'};
  return e[phase] || '📊';
}

function getModelIcon(model) {
  var m = {Dropship:'📦',POD:'🎁',Jewelry:'💎',Digital:'⚡',Amazon:'🛒','Sub Box':'📬'};
  return m[model] || '📦';
}

function isShopifyUrl(url) {
  if(!url) return false;
  var u = url.toLowerCase();
  return u.indexOf('myshopify.com')>=0 || u.indexOf('.com/products')>=0 || u.indexOf('.com/collections')>=0;
}

function isMultiVersion(text) {
  return /multiple versions/i.test(text||'');
}

function parseDays(text) {
  var m = text.match(/Started running on ([A-Za-z]+ \d{1,2},?\s*\d{4})/);
  if(m) {
    try {
      var d = new Date(m[1]);
      if(!isNaN(d.getTime())) {
        var days = Math.floor((Date.now() - d.getTime()) / 86400000);
        if(days >= 0 && days < 3650) return days;
      }
    } catch(e) {}
  }
  return -1;
}

// v5.4: real start date (YYYY-MM-DD) from "Started running on …"
function parseStartDate(text) {
  var m = (text||'').match(/Started running on ([A-Za-z]+ \d{1,2},?\s*\d{4}|\d{1,2} [A-Za-z]+,? \d{4})/);
  if (!m) return '';
  var d = new Date(m[1].replace(',', ''));
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// v5.4: the keyword you searched on Facebook Ad Library (the "q" in the address bar)
function getSearchKeyword() {
  try {
    var q = new URLSearchParams(window.location.search).get('q') || '';
    return q.replace(/["']/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
  } catch(e) { return ''; }
}

// v5.4: keep only the real ad copy — drop Facebook's page words (Library ID, Started running, Platforms, buttons…)
var META_LINE_RES = [
  /^(Active|Inactive)$/i, /^Library ID/i, /^Started running/i, /^Platforms?$/i, /^Open Drop-?down$/i, /multiple versions/i,
  /^See (ad|summary) details$/i, /ads? uses? this creative/i, /^Sponsored$/i, /^Total active time/i, /^\d+ ads?$/i,
  /^(Shop now|Learn more|Order now|Buy now|Sign up|Get offer|Send message|Download|Book now|Contact us|Subscribe|Watch more|Apply now|See menu|Get quote|Install now|Play game|Donate now|Listen now|Use app|Call now|Get directions|See more|See less)$/i,
  /^[A-Z0-9.-]+\.[A-Z]{2,}$/, /^~?[\d,.]+\s*results?/i, /These results include/i, /^(Filters?|Sort|Sort by)$/i, /^EU transparency/i,
  /^Save search$/i, /^Active status/i, /^Remove\s*(Alerts?)?$/i, /^Alerts?$/i, /^A restriction period/i, /^Clear all$/i, /^(Ad category|All ads|Media type|Impressions by date|Advertisers?|Country)\b/i
];
function extractAdBody(card, pageName) {
  try {
    var lines = (card.innerText || '').split(/\n+/).map(function(l) { return l.trim(); }).filter(Boolean);
    var pn = (pageName || '').trim().toLowerCase();
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (pn && l.toLowerCase() === pn) continue;
      var junk = false;
      for (var k = 0; k < META_LINE_RES.length; k++) { if (META_LINE_RES[k].test(l)) { junk = true; break; } }
      if (junk || l.length < 2) continue;
      if (out.indexOf(l) < 0) out.push(l);
    }
    return out.join(' ').replace(/\s{2,}/g, ' ').trim().slice(0, 600);
  } catch(e) { return ''; }
}

function parseLandingUrl(card) {
  try {
    var links = card.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || '';
      if (href.indexOf('l.facebook.com') >= 0) {
        var m = href.match(/u=([^&]+)/);
        if (m) {
          var decoded = decodeURIComponent(m[1]);
          return decoded.replace(/^https?:\/\//, '').split('?')[0];
        }
      } else if (href && href.indexOf('facebook.com') < 0 && href.indexOf('fbcdn') < 0) {
        return href.replace(/^https?:\/\//, '').split('?')[0];
      }
    }
  } catch(e) {}
  return '';
}

// ── pull the unique Facebook "Library ID" shown on every Ad Library card ──
function parseLibraryId(card) {
  try {
    var text = card.innerText || '';
    var m = text.match(/Library ID:\s*(\d+)/i);
    if (m) return m[1];
  } catch(e) {}
  return '';
}

function parseThumbnail(card) {
  try {
    var imgs = card.querySelectorAll('img');
    var best = null, bestArea = 0;
    for (var i = 0; i < imgs.length; i++) {
      var im = imgs[i];
      var src = im.currentSrc || im.src || '';
      if (!src || src.indexOf('data:image') === 0) continue;

      // v5.3.5: skip images that have not loaded yet and small ones
      // (profile pictures, icons, blurry previews) — only the real ad creative is wanted.
      var w = im.naturalWidth || 0;
      var h = im.naturalHeight || 0;
      if (w < 200 || h < 200) continue;

      // If a srcset is present, use the highest-resolution URL listed
      var srcset = im.getAttribute('srcset');
      if (srcset) {
        var candidates = srcset.split(',').map(function(s){ return s.trim(); });
        var bestCandidate = null, bestW = 0;
        for (var c = 0; c < candidates.length; c++) {
          var parts = candidates[c].split(/\s+/);
          var url = parts[0];
          var cw = parseInt((parts[1]||'').replace('w',''), 10) || 0;
          if (cw > bestW) { bestW = cw; bestCandidate = url; }
        }
        if (bestCandidate) src = bestCandidate;
      }

      var area = w * h;
      if (area > bestArea) { bestArea = area; best = src; }
    }
    if (best) return best;
    var video = card.querySelector('video');
    if (video && video.poster && video.poster.indexOf('data:image') !== 0) return video.poster;
  } catch(e) {}
  return '';
}

// ═══════════════════════════════════
// PAGE NAME / PAGE ID PARSER (v5.3.0)
// Facebook's own UI labels must never be saved as an advertiser name.
// ═══════════════════════════════════
var SKIP_NAME_WORDS = [
  'active','inactive','sponsored','see ad details','see summary details','shop now','learn more','sign up','order now','see more','platforms',
  'open dropdown','eu transparency','this ad has multiple versions','multiple versions','close','library id','started running',
  'ad details','summary details','see all','about this ad','report ad','download now','get offer','book now','contact us'
];

function isSkippableNameText(t) {
  var tLower = (t||'').toLowerCase().replace(/^[^a-z0-9~]+/, '').trim();
  if (!tLower) return true;
  if (SKIP_NAME_WORDS.indexOf(tLower) >= 0) return true;
  if (/^\d+\s+ads?$/.test(tLower)) return true;            // "2 ads"
  if (/^~?[\d,.]+\s+results?/.test(tLower)) return true;    // "~950 results"
  if (tLower.indexOf('this ad ') === 0) return true;        // "This ad has multiple versions", "This ad is not active..."
  if (tLower.indexOf('ads use this') >= 0) return true;
  if (tLower.indexOf('library id') >= 0) return true;
  if (tLower.indexOf('started running') >= 0) return true;
  return false;
}

// Facebook paths that are NOT an advertiser's page
var FB_NON_PAGE_PATHS = ['ads','help','policies','privacy','business','legal','about','login','l.php','settings','watch','groups','marketplace','pages','reg','recover','ad_library','login.php'];

// Returns { name, id }. Tries the advertiser's page link first, then falls back to text scanning.
function parsePageInfo(card, fallbackText) {
  var name = '', id = '';
  try {
    var links = card.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].href || '';
      var txt = (links[i].innerText || '').split('\n')[0].trim();
      var vm = href.match(/view_all_page_id=(\d+)/);
      var pm = href.match(/^https?:\/\/(?:www\.|web\.|m\.)?facebook\.com\/(?:profile\.php\?id=)?([A-Za-z0-9._\-]+)\/?(?:[?#].*)?$/);
      var isPageLink = false;
      if (vm) {
        isPageLink = true;
        if (!id) id = vm[1];
      } else if (pm && FB_NON_PAGE_PATHS.indexOf(pm[1].toLowerCase()) < 0) {
        isPageLink = true;
        if (!id && /^\d{6,}$/.test(pm[1])) id = pm[1];
      }
      if (isPageLink && !name && txt.length >= 2 && txt.length <= 60 && !isSkippableNameText(txt)) name = txt;
      if (name && id) break;
    }
  } catch(e) {}

  if (!name) name = parsePageNameFromText(card, fallbackText);
  return { name: name, id: id };
}

function parsePageNameFromText(card, fallbackText) {
  try {
    var candidates = card.querySelectorAll('span, strong, a, div');
    for (var i = 0; i < candidates.length; i++) {
      // Skip container elements that themselves have element children —
      // we only want "leaf" text nodes, not big wrapper divs.
      if (candidates[i].children && candidates[i].children.length > 0) continue;
      var t = (candidates[i].innerText || '').trim();
      if (t.length >= 2 && t.length <= 60 &&
          t.indexOf('Started running') < 0 &&
          t.indexOf('Library ID') < 0 &&
          !/^\d+$/.test(t) &&
          !isSkippableNameText(t)) {
        return t;
      }
    }
  } catch(e) {}
  return getFallbackPageName(fallbackText) || 'Unknown Page';
}

function getFallbackPageName(text) {
  try {
    var lines = (text||'').split('\n').map(function(l){ return l.trim(); }).filter(Boolean);
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (l.length >= 2 && l.length <= 60 &&
          l.indexOf('Started running') < 0 &&
          l.indexOf('Library ID') < 0 &&
          !/^\d+$/.test(l) &&
          !isSkippableNameText(l)) {
        return l;
      }
    }
  } catch(e) {}
  return '';
}

function makeBadge(phase, model, conf, days) {
  var color = getColor(phase);
  var emoji = getEmoji(phase);
  var daysText = days >= 0 ? ' · ' + days + 'd' : '';
  return '<div class="adspy-badge-v2" style="position:absolute;top:6px;left:6px;z-index:9999;background:rgba(8,10,18,0.95);border:1px solid ' + color + '55;border-radius:8px;padding:6px 9px;min-width:120px;font-family:Arial,sans-serif;pointer-events:none;box-shadow:0 4px 16px rgba(0,0,0,0.6);transform-origin:top left;">' +
    '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">' +
    '<span style="background:' + color + '22;color:' + color + ';border:1px solid ' + color + '44;padding:2px 7px;border-radius:4px;font-size:10px;font-weight:800;text-transform:uppercase;">' + emoji + ' ' + phase + '</span>' +
    '<span style="font-size:9px;color:#64748b;margin-left:6px;">' + conf + '%</span>' +
    '</div>' +
    '<div style="font-size:9px;background:rgba(255,255,255,0.07);color:#94a3b8;padding:1px 6px;border-radius:3px;display:inline-block;">' + model + daysText + '</div>' +
    '</div>';
}

// ═══════════════════════════════════
// TOAST (top status popup)
// ═══════════════════════════════════
function showToast(title, subtitle, duration) {
  var existing = document.getElementById('adspy-toast');
  if(existing) existing.remove();
  if(!document.getElementById('adspy-spin-style')) {
    var st=document.createElement('style'); st.id='adspy-spin-style';
    st.textContent='@keyframes adspy-spin{to{transform:rotate(360deg)}} .adspy-large-mode .adspy-badge-v2{transform:scale(1.35)}';
    document.head.appendChild(st);
  }
  var t = document.createElement('div');
  t.id='adspy-toast';
  t.style.cssText='position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(10,12,20,0.97);border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:20px 30px;min-width:220px;text-align:center;font-family:Arial,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,0.7);';
  t.innerHTML = '<div style="font-size:15px;font-weight:800;color:#fbbf24;margin-bottom:12px;">🔍 Ad<span style="color:#3b82f6">Radar</span></div>' +
    '<div style="width:22px;height:22px;border:3px solid rgba(251,191,36,0.25);border-top-color:#fbbf24;border-radius:50%;margin:0 auto 12px;animation:adspy-spin 0.8s linear infinite;"></div>' +
    '<div style="font-size:13px;font-weight:700;color:#fff;margin-bottom:3px;">'+title+'</div>' +
    (subtitle?('<div style="font-size:11px;color:#94a3b8;">'+subtitle+'</div>'):'');
  document.body.appendChild(t);
  setTimeout(function(){ if(t.parentNode) t.remove(); }, duration||1400);
}

// ═══════════════════════════════════
// TOOLBAR (persistent bottom bar)
// ═══════════════════════════════════
var CAT_CHIPS = ['All','Testing','Validating','Winning','Scaling','Cash Cow','Shopify','Multi','HOT'];
var MODEL_CHIPS = ['Dropship','POD','Jewelry','Digital','Amazon','Sub Box'];
var btnRefs = {};
var chipRefs = {};
var modelChipRefs = {};

function styleBtn(el, active, accent) {
  accent = accent || '#3b82f6';
  var isLight = (accent === '#ffffff');
  el.style.cssText = 'display:flex;align-items:center;gap:5px;padding:6px 12px;border-radius:20px;font-size:11px;font-weight:700;cursor:pointer;user-select:none;border:1px solid ' + (active?accent+'aa':'rgba(255,255,255,0.1)') + ';background:' + (active?(isLight?'#fff':accent+'22'):'rgba(255,255,255,0.05)') + ';color:' + (active?(isLight?'#111':accent):'#cbd5e1') + ';white-space:nowrap;transition:all .15s;';
}

function styleChip(el, active, color) {
  var isLight = (color === '#e2e8f0' || color === '#ffffff');
  el.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border-radius:14px;font-size:10px;font-weight:700;cursor:pointer;user-select:none;white-space:nowrap;border:1px solid ' + (active?color+'88':'rgba(255,255,255,0.08)') + ';background:' + (active?(isLight?'#e2e8f0':color+'22'):'rgba(255,255,255,0.04)') + ';color:' + (active?(isLight?'#111':color):'#94a3b8') + ';';
}

// ═══════════════════════════════════
// DRAGGABLE TOOLBAR — Step 2
// ═══════════════════════════════════
function clampPanelPosition(x, y, w, h) {
  var maxX = window.innerWidth - w - 8;
  var maxY = window.innerHeight - h - 8;
  return { x: Math.min(Math.max(x, 8), Math.max(maxX, 8)), y: Math.min(Math.max(y, 8), Math.max(maxY, 8)) };
}

function makeDraggable(wrap, handle, onDragEnd) {
  var dragging = false, startX = 0, startY = 0, origX = 0, origY = 0, moved = false;

  function onDown(e) {
    dragging = true;
    moved = false;
    var point = e.touches ? e.touches[0] : e;
    startX = point.clientX;
    startY = point.clientY;
    var rect = wrap.getBoundingClientRect();
    origX = rect.left;
    origY = rect.top;
    wrap.style.transform = 'none';
    handle.style.cursor = 'grabbing';
    e.preventDefault();
  }

  function onMove(e) {
    if(!dragging) return;
    var point = e.touches ? e.touches[0] : e;
    var dx = point.clientX - startX;
    var dy = point.clientY - startY;
    if(Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
    var rect = wrap.getBoundingClientRect();
    var pos = clampPanelPosition(origX + dx, origY + dy, rect.width, rect.height);
    wrap.style.left = pos.x + 'px';
    wrap.style.top = pos.y + 'px';
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
  }

  function onUp() {
    if(!dragging) return;
    dragging = false;
    handle.style.cursor = 'grab';
    if(moved) {
      var rect = wrap.getBoundingClientRect();
      try { chrome.storage.local.set({ adspyPanelPos: { x: rect.left, y: rect.top } }); } catch(e) {}
      if(onDragEnd) onDragEnd(true);
    } else {
      if(onDragEnd) onDragEnd(false);
    }
  }

  handle.addEventListener('mousedown', onDown);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  handle.addEventListener('touchstart', onDown, {passive:false});
  document.addEventListener('touchmove', onMove, {passive:false});
  document.addEventListener('touchend', onUp);

  window.addEventListener('resize', function(){
    var rect = wrap.getBoundingClientRect();
    var pos = clampPanelPosition(rect.left, rect.top, rect.width, rect.height);
    wrap.style.left = pos.x + 'px';
    wrap.style.top = pos.y + 'px';
  });

  handle.style.cursor = 'grab';
}

function makePanel() {
  if(document.getElementById('adspy-panel-v2')) return;

  var wrap = document.createElement('div');
  wrap.id = 'adspy-panel-v2';
  wrap.style.cssText = 'position:fixed;z-index:2147483647;background:rgba(10,10,10,0.96);border:1px solid rgba(255,255,255,0.08);border-radius:18px;padding:12px 16px;font-family:Arial,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,0.7);max-width:1100px;width:calc(100% - 24px);';

  // Row 1: toolbar
  var row1 = document.createElement('div');
  row1.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';

  var brand = document.createElement('div');
  brand.style.cssText = 'font-size:13px;font-weight:800;color:#fff;margin-right:4px;white-space:nowrap;cursor:grab;padding:2px 4px;';
  brand.innerHTML = '⠿ 🔍 Ad<span style="color:#3b82f6">Radar</span> <span style="font-size:9px;color:#475569;font-weight:400;">v5.3.5</span>';
  brand.title = 'Drag to move · Click to open Dashboard';
  row1.appendChild(brand);

  var btnAccents = { scan:'#fbbf24', filter:'#22c55e', compete:'#ec4899', large:'#ffffff', gallery:'#fbbf24', live:'#06b6d4', auto:'#3b82f6' };

  function addBtn(key, label, onClick) {
    var b = document.createElement('div');
    b.textContent = label;
    styleBtn(b, false, btnAccents[key]);
    b.addEventListener('click', onClick);
    row1.appendChild(b);
    btnRefs[key] = b;
  }

  addBtn('scan', '🔄 Scan', function(){ setScanning(!ADSPY_UI.scanning); });
  addBtn('dashboard', '📊 Dashboard', function(){ window.open(API_BASE, '_blank'); });
  addBtn('filter', '⚡ Filter', function(){ toggleFilterPanel(); });
  addBtn('compete', '🎗 Compete', function(){ toggleCompete(); });
  styleBtn(btnRefs.dashboard, true, '#3b82f6');

  var starBox = document.createElement('div');
  starBox.style.cssText = 'display:flex;align-items:center;gap:4px;padding:6px 10px;border-radius:7px;background:rgba(255,255,255,0.04);font-size:11px;font-weight:700;color:#fbbf24;white-space:nowrap;';
  starBox.innerHTML = '⭐ <span id="ap2-total">0</span>';
  row1.appendChild(starBox);

  addBtn('help', '❓', function(){ showToast('Quick guide','Scan=on/off · Filter=chips · Compete=dupes · Auto=scroll', 2600); });
  addBtn('large', '▦ Large', function(){ toggleLarge(); });
  addBtn('export', '⬇ Export', function(){ exportCSVFromExtension(); });
  addBtn('gallery', '🖼 Gallery', function(){ toggleGallery(); });
  addBtn('live', '📡 Live', function(){ toggleLive(); });
  addBtn('auto', '⚡ Auto', function(){ toggleAutoScroll(); });
  addBtn('clear', '🗑', function(){ clearData(); });

  wrap.appendChild(row1);

  // Row 2: category chips
  var filterRows = document.createElement('div');
  filterRows.id = 'adspy-filter-rows';
  filterRows.style.cssText = 'display:' + (ADSPY_UI.filterOn?'flex':'none') + ';flex-direction:column;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06);';

  var catRow = document.createElement('div');
  catRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;';
  CAT_CHIPS.forEach(function(cat){
    var chip = document.createElement('div');
    var color = getColor(cat);
    chip.innerHTML = (cat==='HOT'?'🔥 ':'') + cat + ' <span style="opacity:.7" id="ap2-cat-' + cat.replace(/\s/g,'') + '">0</span>';
    styleChip(chip, ADSPY_UI.category===cat, color);
    chip.addEventListener('click', function(c){ return function(){ selectCategory(c); }; }(cat));
    catRow.appendChild(chip);
    chipRefs[cat] = chip;
  });
  filterRows.appendChild(catRow);

  var modelRow = document.createElement('div');
  modelRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;';
  var modelLbl = document.createElement('span');
  modelLbl.textContent = 'MODEL:';
  modelLbl.style.cssText = 'font-size:9px;color:#475569;font-weight:700;letter-spacing:.05em;margin-right:2px;';
  modelRow.appendChild(modelLbl);
  MODEL_CHIPS.forEach(function(m){
    var chip = document.createElement('div');
    chip.innerHTML = getModelIcon(m) + ' ' + m + ' <span style="opacity:.7" id="ap2-model-' + m.replace(/\s/g,'') + '">0</span>';
    styleChip(chip, ADSPY_UI.model===m, '#3b82f6');
    chip.addEventListener('click', function(mm){ return function(){ selectModel(mm); }; }(m));
    modelRow.appendChild(chip);
    modelChipRefs[m] = chip;
  });
  filterRows.appendChild(modelRow);

  wrap.appendChild(filterRows);

  // Default start position: bottom-center (same look as before dragging existed)
  wrap.style.left = '50%';
  wrap.style.bottom = '12px';
  wrap.style.transform = 'translateX(-50%)';

  document.body.appendChild(wrap);
  updateToolbarActiveStates();

  makeDraggable(wrap, brand, function(wasDrag){
    if(!wasDrag) window.open(API_BASE, '_blank');
  });

  // Restore last dragged position, if any
  try {
    chrome.storage.local.get('adspyPanelPos', function(r) {
      var p = r.adspyPanelPos;
      if(p && typeof p.x === 'number' && typeof p.y === 'number') {
        var rect = wrap.getBoundingClientRect();
        var pos = clampPanelPosition(p.x, p.y, rect.width, rect.height);
        wrap.style.transform = 'none';
        wrap.style.left = pos.x + 'px';
        wrap.style.top = pos.y + 'px';
        wrap.style.right = 'auto';
        wrap.style.bottom = 'auto';
      }
    });
  } catch(e) {}
}

function updateToolbarActiveStates() {
  if(btnRefs.scan) { btnRefs.scan.textContent = ADSPY_UI.scanning ? '⏸ Scan' : '▶ Scan'; styleBtn(btnRefs.scan, ADSPY_UI.scanning, '#fbbf24'); }
  if(btnRefs.filter) { btnRefs.filter.textContent = ADSPY_UI.filterOn ? '⚡ Filter ✓' : '⚡ Filter'; styleBtn(btnRefs.filter, ADSPY_UI.filterOn, '#22c55e'); }
  if(btnRefs.compete) styleBtn(btnRefs.compete, ADSPY_UI.competeOn, '#ec4899');
  if(btnRefs.large) styleBtn(btnRefs.large, ADSPY_UI.largeOn, '#ffffff');
  if(btnRefs.gallery) styleBtn(btnRefs.gallery, ADSPY_UI.galleryOn, '#fbbf24');
  if(btnRefs.live) styleBtn(btnRefs.live, ADSPY_UI.liveOn, '#06b6d4');
  if(btnRefs.auto) styleBtn(btnRefs.auto, ADSPY_UI.autoScrollOn, '#3b82f6');
  var rows = document.getElementById('adspy-filter-rows');
  if(rows) rows.style.display = ADSPY_UI.filterOn ? 'flex' : 'none';
}

function renderChipStates() {
  CAT_CHIPS.forEach(function(cat){
    var chip = chipRefs[cat];
    if(chip) styleChip(chip, ADSPY_UI.category===cat, getColor(cat));
    var countEl = document.getElementById('ap2-cat-' + cat.replace(/\s/g,''));
    if(countEl) {
      if(cat==='All') countEl.textContent = ADSPY.total;
      else if(cat==='Shopify') countEl.textContent = ADSPY.shopifyCount;
      else if(cat==='Multi') countEl.textContent = ADSPY.multiCount;
      else countEl.textContent = ADSPY.phaseCounts[cat] || 0;
    }
  });
  MODEL_CHIPS.forEach(function(m){
    var chip = modelChipRefs[m];
    if(chip) styleChip(chip, ADSPY_UI.model===m, '#3b82f6');
    var countEl = document.getElementById('ap2-model-' + m.replace(/\s/g,''));
    if(countEl) countEl.textContent = ADSPY.modelCounts[m] || 0;
  });
}

function updatePanel() {
  var t = document.getElementById('ap2-total');
  if(t) t.textContent = ADSPY.total;
  renderChipStates();
}

// ═══════════════════════════════════
// TOOLBAR ACTIONS
// ═══════════════════════════════════
function setScanning(on) {
  ADSPY_UI.scanning = on;
  if(on) {
    if(!scanIntervalRef) scanIntervalRef = setInterval(scan, 4000);
    if(!mutationObsRef) {
      mutationObsRef = new MutationObserver(function(){ clearTimeout(scanTimeout); scanTimeout = setTimeout(scan, 800); });
      mutationObsRef.observe(document.body, {childList:true, subtree:true});
    }
    showToast('Scanning resumed','Watching for new ads');
  } else {
    if(scanIntervalRef){ clearInterval(scanIntervalRef); scanIntervalRef=null; }
    if(mutationObsRef){ mutationObsRef.disconnect(); mutationObsRef=null; }
    showToast('Scan paused','Click Scan to resume');
  }
  updateToolbarActiveStates();
}

function toggleFilterPanel() {
  ADSPY_UI.filterOn = !ADSPY_UI.filterOn;
  if(!ADSPY_UI.filterOn) { ADSPY_UI.category='All'; ADSPY_UI.model=null; }
  applyFilters();
  updateToolbarActiveStates();
  renderChipStates();
}

function toggleCompete() {
  ADSPY_UI.competeOn = !ADSPY_UI.competeOn;
  applyFilters();
  updateToolbarActiveStates();
  showToast(ADSPY_UI.competeOn?'Compete mode on':'Compete mode off', ADSPY_UI.competeOn?'Showing ads with duplicate versions':'');
}

function selectCategory(cat) {
  ADSPY_UI.category = (ADSPY_UI.category===cat && cat!=='All') ? 'All' : cat;
  ADSPY_UI.filterOn = true;
  applyFilters();
  updateToolbarActiveStates();
  renderChipStates();
}

function selectModel(m) {
  ADSPY_UI.model = (ADSPY_UI.model===m) ? null : m;
  ADSPY_UI.filterOn = true;
  applyFilters();
  updateToolbarActiveStates();
  renderChipStates();
}

function applyFilters() {
  for(var i=0;i<processed.length;i++) {
    var card = processed[i];
    // Cards rejected by the content/product filter have no phase — keep them hidden
    if (!card.dataset.phase) continue;
    var show = true;
    if(ADSPY_UI.filterOn && ADSPY_UI.category && ADSPY_UI.category !== 'All') {
      if(ADSPY_UI.category === 'Shopify') show = card.dataset.shopify === '1';
      else if(ADSPY_UI.category === 'Multi') show = card.dataset.multi === '1';
      else show = card.dataset.phase === ADSPY_UI.category;
    }
    if(show && ADSPY_UI.filterOn && ADSPY_UI.model) show = card.dataset.model === ADSPY_UI.model;
    if(show && ADSPY_UI.competeOn) show = card.dataset.multi === '1' || parseInt(card.dataset.dups||'1',10) >= 2;
    card.style.display = show ? '' : 'none';
  }
}

function toggleLarge() {
  ADSPY_UI.largeOn = !ADSPY_UI.largeOn;
  document.body.classList.toggle('adspy-large-mode', ADSPY_UI.largeOn);
  updateToolbarActiveStates();
  showToast(ADSPY_UI.largeOn ? 'Applying large creative...' : 'Reverting to normal size', ADSPY_UI.largeOn ? 'Laying out ad cards' : '', 1600);
}

function toggleGallery() {
  ADSPY_UI.galleryOn = !ADSPY_UI.galleryOn;
  for(var i=0;i<processed.length;i++) {
    var card = processed[i];
    if (!card.dataset.phase) continue;
    if(ADSPY_UI.galleryOn) {
      card.style.outline = '2px solid ' + getColor(card.dataset.phase);
      card.style.outlineOffset = '2px';
    } else {
      card.style.outline = '';
      card.style.outlineOffset = '';
    }
  }
  updateToolbarActiveStates();
  showToast(ADSPY_UI.galleryOn ? 'Gallery mode on' : 'Gallery mode off', ADSPY_UI.galleryOn ? 'Highlighting ads by phase color' : '', 1600);
}

function toggleLive() {
  ADSPY_UI.liveOn = !ADSPY_UI.liveOn;
  if(ADSPY_UI.liveOn) {
    if(!syncIntervalRef) syncIntervalRef = setInterval(function(){ syncToServer(); }, 30000);
    showToast('Live sync on','Auto-syncing to AdRadar every 30s');
  } else {
    if(syncIntervalRef){ clearInterval(syncIntervalRef); syncIntervalRef=null; }
    showToast('Live sync off','Use Sync Now in the popup to sync manually');
  }
  updateToolbarActiveStates();
}

function toggleAutoScroll() {
  ADSPY_UI.autoScrollOn = !ADSPY_UI.autoScrollOn;
  if(ADSPY_UI.autoScrollOn) {
    autoScrollIntervalRef = setInterval(function(){ window.scrollBy(0, 600); }, 1200);
    showToast('Auto-scroll on','Loading more ads automatically');
  } else {
    if(autoScrollIntervalRef){ clearInterval(autoScrollIntervalRef); autoScrollIntervalRef=null; }
    showToast('Auto-scroll off','');
  }
  updateToolbarActiveStates();
}

function clearData() {
  chrome.storage.local.set({adsData:[], syncedIds:[]});
  ADSPY = {
    total:0, hot:0, winning:0, pod:0,
    phaseCounts:{Testing:0,Validating:0,Winning:0,Scaling:0,'Cash Cow':0,HOT:0,Legend:0},
    modelCounts:{Dropship:0,POD:0,Jewelry:0,Digital:0,Amazon:0,'Sub Box':0},
    shopifyCount:0, multiCount:0
  };
  for(var i=0;i<processed.length;i++) {
    var b = processed[i].querySelector('.adspy-badge-v2');
    if(b) b.remove();
    processed[i].style.display = '';
    processed[i].style.outline = '';
  }
  processed = [];
  ADSPY_UI.category = 'All'; ADSPY_UI.model = null; ADSPY_UI.competeOn = false;
  updatePanel();
  showToast('Data cleared','Scanned ads reset to zero');
}

function exportCSVFromExtension() {
  chrome.storage.local.get('adsData', function(r) {
    var data = r.adsData || [];
    if(!data.length) { showToast('Nothing to export','Scan some ads first'); return; }
    var header = ['Page','Phase','Model','Days','Score','Confidence','Shopify','Multi','Duplicates','Countries','LandingURL','AdText'];
    var rows = data.map(function(a) {
      return [
        a.pageName||'', a.phase||'', a.model||'', a.days||0, a.score||0, a.confidence||0,
        a.isShopify?'Yes':'No', a.isMulti?'Yes':'No', a.duplicates||1, a.countryCount||1,
        a.landingUrl||'', '"' + (a.adText||'').replace(/"/g,'""') + '"'
      ].join(',');
    });
    var csv = [header.join(','), ...rows].join('\n');
    var blob = new Blob([csv], {type:'text/csv'});
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'adradar_extension_export.csv';
    link.click();
    URL.revokeObjectURL(url);
    showToast('Export ready','CSV downloading now');
  });
}

// ═══════════════════════════════════
// CARD PROCESSING
// ═══════════════════════════════════
// FIX v5.2.1: prefer the unique Facebook "Library ID" when available so different
// ads with similar opening text / missing landing URL don't collide into one ID.
function makeAdId(pageName, text, landingUrl, libraryId) {
  if (libraryId) return 'ext_lib_' + libraryId;
  var raw = (pageName||'') + '|' + (text||'') + '|' + (landingUrl||'');
  var hash = 0;
  for (var i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return 'ext_' + Math.abs(hash) + '_' + raw.length;
}

function processCard(card) {
  if(processed.indexOf(card) >= 0) return;
  processed.push(card);

  var cs = window.getComputedStyle(card);
  if(cs.position === 'static') card.style.position = 'relative';

  var text = card.innerText || '';

  // Step 4: block adult / 18+ content — never save, never count, never show
  if (isAdultContent(text)) {
    card.style.display = 'none';
    return;
  }

  var landingUrl = parseLandingUrl(card);

  // v5.6.0: keep only ads for products on Plabon's list (see PRODUCT_LIST).
  // Checks the ad text AND the landing-page link.
  var productType = getProductType(text, landingUrl);
  if (!productType) {
    card.style.display = 'none';
    return;
  }
  var model = 'POD';

  var days = parseDays(text);
  var actualDays = days >= 0 ? days : 0;

  var dupMatch = text.match(/(\d+)\s+ads?\s+use\s+this/i);
  var dups = dupMatch ? parseInt(dupMatch[1]) : 1;

  var ctrMatch = text.match(/(\d+)\s+countr/i);
  var countries = ctrMatch ? parseInt(ctrMatch[1]) : 1;

  var nicheScore = calcNicheQuality(text);
  var score = calcScore(actualDays, dups, countries, nicheScore);
  var phase = getPhase(score, actualDays, dups, countries);

  var conf = Math.round(Math.min(score/100, 1)*100);

  var thumbnailUrl = parseThumbnail(card);
  if (!thumbnailUrl) {
    // The real ad image has not finished loading yet — look at this card again on the next scan (up to 6 tries)
    var imgTries = parseInt(card.dataset.imgTries || '0', 10) + 1;
    card.dataset.imgTries = String(imgTries);
    if (imgTries < 6) {
      var pi = processed.indexOf(card);
      if (pi >= 0) processed.splice(pi, 1);
      return;
    }
  }
  var pageInfo = parsePageInfo(card, text);
  var pageName = pageInfo.name;
  var pageId = pageInfo.id;
  var advertiserDomain = landingUrl ? landingUrl.split('/')[0] : '';
  var shopify = isShopifyUrl(landingUrl);
  var multi = isMultiVersion(text) || dups >= 2;

  card.dataset.phase = phase;
  card.dataset.model = model;
  card.dataset.shopify = shopify ? '1' : '0';
  card.dataset.multi = multi ? '1' : '0';
  card.dataset.dups = dups;

  try {
    card.insertAdjacentHTML('afterbegin', makeBadge(phase, model, conf, days));
  } catch(e) {}

  if(ADSPY_UI.galleryOn) { card.style.outline = '2px solid ' + getColor(phase); card.style.outlineOffset = '2px'; }

  ADSPY.total++;
  if(phase === 'HOT') ADSPY.hot++;
  if(['HOT','Legend','Cash Cow','Scaling','Winning'].indexOf(phase) >= 0) ADSPY.winning++;
  if(model === 'POD') ADSPY.pod++;
  ADSPY.phaseCounts[phase] = (ADSPY.phaseCounts[phase]||0) + 1;
  ADSPY.modelCounts[model] = (ADSPY.modelCounts[model]||0) + 1;
  if(shopify) ADSPY.shopifyCount++;
  if(multi) ADSPY.multiCount++;
  updatePanel();

  var libraryId = parseLibraryId(card);
  var adId = makeAdId(pageName, text, landingUrl, libraryId);

  // only phases in SYNC_PHASES are saved (Testing included since v5.5)
  if (SYNC_PHASES.indexOf(phase) < 0) { applyFilters(); return; }

  try {
    chrome.storage.local.get(['adsData','syncedIds'], function(r) {
      var saved = r.adsData || [];
      var syncedIds = r.syncedIds || [], resync = false;
      var record = {
        id: adId,
        phase: phase,
        model: model,
        score: score,
        confidence: conf,
        days: actualDays,
        runningDays: actualDays,
        pageName: pageName,
        pageId: pageId,
        title: pageName,
        landingUrl: landingUrl,
        advertiserDomain: advertiserDomain,
        productType: productType,
        text: text.slice(0,150),
        adText: extractAdBody(card, pageName) || text.slice(0,300),
        textVersion: 2,
        startedAt: parseStartDate(text),
        searchKeyword: getSearchKeyword(),
        pageUrl: window.location.href,
        isActive: true,
        thumbnailUrl: thumbnailUrl,
        creativeType: 'Image',
        countries: countries,
        countryCount: countries,
        isShopify: shopify,
        isMulti: multi,
        duplicates: dups,
        platforms: 'facebook',
        collectedAt: new Date().toISOString()
      };
      // Step 9: don't store the same ad twice — update in place if it already exists
      var existingIndex = -1;
      for (var i = 0; i < saved.length; i++) {
        if (saved[i].id === adId) { existingIndex = i; break; }
      }
      if (existingIndex >= 0) {
        var oldPhase = saved[existingIndex].phase;
        saved[existingIndex] = record;
        // v5.6.1: phase changed (e.g. Testing → Validating) → send it again, so the website moves it to the right page
        if (oldPhase !== phase) { var k = syncedIds.indexOf(adId); if (k >= 0) { syncedIds.splice(k, 1); resync = true; } }
      } else {
        saved.push(record);
      }
      // Local storage holds 500 ads. When full:
      // v5.6.1 FIX: ads that are ALREADY on the server (synced) are dropped first — they are safe there.
      // Before this fix the box filled up with synced ads and every new Testing ad was thrown away at once,
      // so no Testing ads ever reached the website. Then the WEAKEST unsynced ads go (oldest first).
      if (saved.length > 500) {
        var done = {}; for (var s = 0; s < syncedIds.length; s++) done[syncedIds[s]] = 1;
        saved = saved
          .map(function(a, idx) { return { a: a, idx: idx }; })
          .sort(function(x, y) {
            var u = (done[x.a.id] ? 1 : 0) - (done[y.a.id] ? 1 : 0);
            if (u !== 0) return u;
            var d = phaseRank(x.a.phase) - phaseRank(y.a.phase);
            return d !== 0 ? d : (y.idx - x.idx);
          })
          .slice(0, 500)
          .sort(function(x, y) { return x.idx - y.idx; })
          .map(function(o) { return o.a; });
      }
      chrome.storage.local.set(resync ? {adsData: saved, syncedIds: syncedIds} : {adsData: saved});
    });
  } catch(e) {}

  applyFilters();
}

// ═══════════════════════════════════
// SYNC TO SERVER
// ═══════════════════════════════════
function syncToServer(callback) {
  chrome.storage.local.get(['adradar_token', 'adsData', 'syncedIds'], function(r) {
    var token = r.adradar_token;
    if (!token) { if (callback) callback(false); return; }

    var allAds = r.adsData || [];
    var syncedIds = r.syncedIds || [];
    var syncedSet = {};
    for (var i = 0; i < syncedIds.length; i++) syncedSet[syncedIds[i]] = true;

    var pending = allAds.filter(function(a) { return a.id && !syncedSet[a.id] && SYNC_PHASES.indexOf(a.phase) >= 0; });
    if (!pending.length) {
      console.log('[AdRadar] Nothing to sync — none of the', allAds.length, 'stored ads are in a sync phase (' + SYNC_PHASES.join(', ') + ') or not already synced.');
      if (callback) callback(true);
      return;
    }

    // Strongest ads first (Scaling goes before Validating), so they reach the dashboard first
    pending.sort(function(a, b) { return phaseRank(a.phase) - phaseRank(b.phase); });
    var batch = pending.slice(0, 50);
    console.log('[AdRadar] Syncing', batch.length, 'ads to server...');

    fetch(API_BASE + '/api/extension/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token
      },
      body: JSON.stringify({ ads: batch })
    })
    .then(function(res) { return res.json().then(function(data){ return {ok: res.ok, data: data}; }); })
    .then(function(result) {
      var data = result.data;
      var newSyncedIds = syncedIds.concat(batch.map(function(a){ return a.id; }));
      if (newSyncedIds.length > 2000) newSyncedIds = newSyncedIds.slice(-2000);
      chrome.storage.local.set({
        syncedIds: newSyncedIds,
        lastSyncStatus: result.ok ? 'ok' : 'err',
        lastSyncTime: new Date().toISOString()
      }, function() {
        if (result.ok) {
          console.log('[AdRadar] Sync ok:', data.synced, 'synced,', data.failed, 'failed');
          showToast('Synced ' + data.synced + ' ads', data.failed ? (data.failed + ' failed') : '', 1600);
        } else {
          console.error('[AdRadar] Sync failed:', data);
          showToast('Sync failed', (data.error||'Server error').slice(0,60), 2200);
        }
        if (callback) callback(result.ok);
      });
    })
    .catch(function(err) {
      console.error('[AdRadar] Sync network error:', err);
      chrome.storage.local.set({ lastSyncStatus: 'err' }, function() {
        showToast('Sync failed', 'Network error — check connection', 2200);
        if (callback) callback(false);
      });
    });
  });
}

try {
  chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
    if (msg && msg.type === 'ADRADAR_MANUAL_SYNC') {
      syncToServer(function(ok) { sendResponse({ ok: ok }); });
      return true;
    }
  });
} catch(e) {}

// ── SMART FINDER v5.1.8 - walks UP from the small date-div to find the real card ──
function findCards() {
  var allDivs = document.getElementsByTagName('div');
  for(var i = 0; i < allDivs.length; i++) {
    var el = allDivs[i];

    var text = el.innerText || '';
    if(text.indexOf('Started running on') < 0) continue;

    var childDivs = el.getElementsByTagName('div');
    var childHasDate = false;
    for(var j = 0; j < childDivs.length; j++) {
      if((childDivs[j].innerText||'').indexOf('Started running on') >= 0) {
        childHasDate = true;
        break;
      }
    }
    if(childHasDate) continue;

    var card = el;
    var hops = 0;
    while(card && hops < 10) {
      if(card.offsetWidth >= 200 && card.offsetWidth <= 800 &&
         card.offsetHeight >= 250 && card.offsetHeight <= 1400) {
        break;
      }
      card = card.parentElement;
      hops++;
    }

    if(!card) continue;
    if(processed.indexOf(card) >= 0) continue;

    processCard(card);
  }
}

function checkLoginStatus() {
  try {
    chrome.storage.local.get('adradar_token', function(r) {
      var loggedIn = !!r.adradar_token;
      var badge = document.getElementById('ap2-login-warn');
      if (!loggedIn) {
        if (!badge) {
          var wrap = document.getElementById('adspy-panel-v2');
          if (wrap) {
            var w = document.createElement('div');
            w.id = 'ap2-login-warn';
            w.style.cssText = 'background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:#fca5a5;font-size:10px;font-weight:700;padding:6px 10px;border-radius:8px;margin-bottom:8px;cursor:pointer;';
            w.textContent = '🔒 Not logged in — data will NOT sync to your dashboard. Click here for instructions.';
            w.addEventListener('click', function(){
              showToast('Login required', 'Click the puzzle icon (🧩) in Chrome, open AdRadar, and log in', 3000);
            });
            wrap.insertBefore(w, wrap.firstChild);
          }
        }
      } else if (badge) {
        badge.remove();
      }
    });
  } catch(e) {}
}

function scan() {
  makePanel();
  findCards();
  checkLoginStatus();
}

setTimeout(scan, 1500);
setTimeout(scan, 3000);
setTimeout(scan, 5000);
setTimeout(scan, 8000);
setTimeout(function(){ setScanning(true); }, 1600);
setTimeout(function(){ syncToServer(); }, 10000);
syncIntervalRef = setInterval(function(){ syncToServer(); }, 30000);
