'use strict';

const fs = require('fs');
const { statePath } = require('./storage');

const EVENTS_URL = 'https://forum.partyinmydorm.com/forums/events.18/';
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const REMINDER_CHANNEL_IDS = [
    '1362660256987086929', // Admin Channels
    '1413891617957482538', // Members and guests
];
const EASTERN_TZ = 'America/New_York';
const SINGAPORE_TZ = 'Asia/Singapore';
const PACIFIC_TZ = 'America/Los_Angeles';
const STATE_FILE = statePath('hunt_state.json');
const DAILY_TARGET = 1500;
const PRO_DROP_LIMIT = 3;

let clientRef = null;
let intervalHandle = null;
let checkInProgress = false;
let lastForumScanAt = 0;

function defaultState() {
    return {
        activeHunt: null,
        upcomingHunts: [],
        seenHuntIds: [],
        incompleteNotifiedIds: [],
        unrecognisedNotifiedIds: [],
        lastReminderKey: null,
        lastEndAnnouncementKey: null,
    };
}

function loadState() {
    try {
        if (!fs.existsSync(STATE_FILE)) return defaultState();
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        // Clean-up: earlier versions could activate non-hunt posts (battle passes, sales).
        // Forum-detected hunts without the proDrop mark are discarded and re-detected properly.
        const unverified = (h) => h && h.source === 'forum' && h.proDrop !== true;
        if (unverified(parsed.activeHunt)) {
            console.warn(`Hunt tracker: discarding unverified active hunt "${parsed.activeHunt.name}".`);
            parsed.activeHunt = null;
            parsed.lastReminderKey = null;
        }
        if (Array.isArray(parsed.upcomingHunts)) parsed.upcomingHunts = parsed.upcomingHunts.filter(h => !unverified(h));
        return {
            ...defaultState(),
            ...parsed,
            seenHuntIds: Array.isArray(parsed.seenHuntIds) ? parsed.seenHuntIds.map(String) : [],
            incompleteNotifiedIds: Array.isArray(parsed.incompleteNotifiedIds) ? parsed.incompleteNotifiedIds.map(String) : [],
            unrecognisedNotifiedIds: Array.isArray(parsed.unrecognisedNotifiedIds) ? parsed.unrecognisedNotifiedIds.map(String) : [],
        };
    } catch (error) {
        console.error('Hunt tracker state load failed:', error);
        return defaultState();
    }
}

function saveState(state) {
    try {
        const tempFile = `${STATE_FILE}.tmp`;
        fs.writeFileSync(tempFile, JSON.stringify(state, null, 2));
        fs.renameSync(tempFile, STATE_FILE);
    } catch (error) {
        console.error('Hunt tracker state save failed:', error);
    }
}

function decodeHtml(value) {
    return String(value || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;|&#x0*27;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function htmlToText(html) {
    return decodeHtml(String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|h[1-6])\s*>/gi, '\n')
        .replace(/<[^>]+>/g, ' '))
        .replace(/\r/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
}

async function fetchHtml(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Cache-Control': 'no-cache',
            },
            redirect: 'follow',
            signal: controller.signal,
        });
        if (!response.ok) throw new Error(`PIMD forum returned HTTP ${response.status}`);
        return await response.text();
    } catch (error) {
        if (error.name === 'AbortError') throw new Error('PIMD forum request timed out after 20s');
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function parseThreads(html) {
    const results = [];
    const seen = new Set();
    const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']*threads\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;

    while ((match = re.exec(html)) && results.length < 60) {
        const href = decodeHtml(match[1]);
        const title = htmlToText(match[2]);
        const idMatch = href.match(/\.([0-9]+)\/?(?:[?#].*)?$/);
        if (!idMatch || !title) continue;
        const id = idMatch[1];
        if (seen.has(id)) continue;
        seen.add(id);
        let url;
        try {
            url = new URL(href, 'https://forum.partyinmydorm.com/').toString();
        } catch {
            continue;
        }
        if (!url.includes('/threads/')) continue;
        results.push({ id, title, url });
    }
    return results;
}

function extractFirstPost(html) {
    const source = String(html || '');
    const open = /<div\b[^>]*class=["'][^"']*\bbbWrapper\b[^"']*["'][^>]*>/i.exec(source);
    if (open) {
        // XenForo post bodies can contain nested divs. Match the corresponding
        // closing div instead of stopping at the first nested closing tag.
        const start = open.index + open[0].length;
        const divToken = /<\/?div\b[^>]*>/gi;
        divToken.lastIndex = start;
        let depth = 1;
        let token;
        while ((token = divToken.exec(source))) {
            if (/^<\s*div\b/i.test(token[0])) depth++;
            else depth--;
            if (depth === 0) return htmlToText(source.slice(start, token.index));
        }
    }
    const article = source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    if (article?.[1]) return htmlToText(article[1]);
    return htmlToText(source).slice(0, 16000);
}

// The forum puts the start of the first post in its og:description meta tag
// ("EVENT AVAILABILITY December 17th, 2026 - ... 12 PM Pacific Time ..."). If the
// post body cannot be extracted (markup change), that meta text is a safe fallback.
function extractMetaDescription(html) {
    const source = String(html || '');
    const a = source.match(/<meta\b[^>]*?(?:property|name)=["'](?:og:)?description["'][^>]*?content=(?:"([^"]*)"|'([^']*)')/i);
    const b = source.match(/<meta\b[^>]*?content=(?:"([^"]*)"|'([^']*)')[^>]*?(?:property|name)=["'](?:og:)?description["']/i);
    const m = a || b;
    return m ? htmlToText(m[1] ?? m[2] ?? '') : '';
}

function extractPostText(html) {
    const post = extractFirstPost(html);
    if (/EVENT\s+AVAILABILITY/i.test(post)) return post;
    const meta = extractMetaDescription(html);
    if (/EVENT\s+AVAILABILITY/i.test(meta)) return meta;
    return post;
}

function parseRssThreads(xml) {
    const results = [];
    const seen = new Set();
    const clean = (v) => decodeHtml(String(v || '').replace(/<!\[CDATA\[|\]\]>/g, '')).trim();
    for (const item of String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || []) {
        const title = clean((item.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]);
        const link = clean((item.match(/<link>([\s\S]*?)<\/link>/i) || [])[1]);
        const idMatch = link.match(/\.([0-9]+)\/?(?:[?#].*)?$/);
        if (!title || !idMatch || !link.includes('/threads/') || seen.has(idMatch[1])) continue;
        seen.add(idMatch[1]);
        results.push({ id: idMatch[1], title, url: link });
    }
    return results;
}

// Reads the events list from the normal page; if that fails or yields nothing,
// falls back to the forum's RSS feed so one broken source does not blind the bot.
async function fetchThreadList() {
    let htmlError;
    try {
        const threads = parseThreads(await fetchHtml(EVENTS_URL));
        if (threads.length) return { threads, source: 'html' };
        htmlError = 'events page returned no parseable thread links';
    } catch (error) {
        htmlError = error.message;
    }
    try {
        const threads = parseRssThreads(await fetchHtml(`${EVENTS_URL}index.rss`));
        if (threads.length) return { threads, source: 'rss', htmlError };
        return { threads: [], source: 'none', error: `${htmlError}; RSS feed returned no items` };
    } catch (error) {
        return { threads: [], source: 'none', error: `${htmlError}; RSS: ${error.message}` };
    }
}

function parseDateParts(text) {
    const months = {
        january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2,
        april: 3, apr: 3, may: 4, june: 5, jun: 5, july: 6, jul: 6,
        august: 7, aug: 7, september: 8, sep: 8, sept: 8, october: 9, oct: 9,
        november: 10, nov: 10, december: 11, dec: 11,
    };
    const match = String(text).match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(\d{4})\b/i);
    if (!match) return null;
    const month = months[match[1].toLowerCase()];
    const day = Number(match[2]);
    const year = Number(match[3]);
    const date = new Date(Date.UTC(year, month, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
    return { year, month, day };
}

function zonedParts(date, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

// Converts a wall-clock time in an IANA time zone to an absolute Date.
// Iteration handles the Pacific standard/daylight offset change.
function zonedDateTimeToUtc(parts, timeZone) {
    const desiredUtc = Date.UTC(parts.year, parts.month, parts.day, parts.hour || 0, parts.minute || 0, parts.second || 0);
    let guess = desiredUtc;
    for (let i = 0; i < 4; i++) {
        const actual = zonedParts(new Date(guess), timeZone);
        const representedUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
        const delta = desiredUtc - representedUtc;
        if (delta === 0) break;
        guess += delta;
    }
    return new Date(guess);
}

const MONTH_PATTERN = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
const MONTH_INDEX = {
    january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2,
    april: 3, apr: 3, may: 4, june: 5, jun: 5, july: 6, jul: 6,
    august: 7, aug: 7, september: 8, sep: 8, sept: 8, october: 9, oct: 9,
    november: 10, nov: 10, december: 11, dec: 11,
};
const ZONE_PATTERN = 'Pacific(?:\\s+(?:Standard|Daylight))?(?:\\s+Time)?|PST|PDT|PT|Eastern(?:\\s+(?:Standard|Daylight))?(?:\\s+Time)?|EST|EDT|ET|UTC|GMT';
// PIMD announces hunts in Pacific time. Used when the post gives no time/zone.
const DEFAULT_HUNT_HOUR = 12;
const PRO_DROP_RE = /\bPro(?:fessional)?\s+Part(?:y|ies)\s+of\s+the\s+Day(?:\s+Drops?)?\b|\bPPOTD\b/i;

function zoneToIana(label) {
    const z = String(label || '').toLowerCase();
    if (!z) return PACIFIC_TZ;
    if (z.startsWith('pacific') || z === 'pt' || z === 'pst' || z === 'pdt') return PACIFIC_TZ;
    if (z.startsWith('eastern') || z === 'et' || z === 'est' || z === 'edt') return EASTERN_TZ;
    if (z === 'utc' || z === 'gmt') return 'UTC';
    return PACIFIC_TZ;
}

// Finds every "Month D, YYYY" or "D Month YYYY" date in the text, in order.
function findDates(text) {
    const re = new RegExp(
        `\\b(?:(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_PATTERN})\\.?,?\\s+(\\d{4}))\\b`,
        'gi'
    );
    const found = [];
    let m;
    while ((m = re.exec(text))) {
        const monthName = (m[1] || m[5]).toLowerCase();
        const day = Number(m[2] || m[4]);
        const year = Number(m[3] || m[6]);
        const month = MONTH_INDEX[monthName];
        const check = new Date(Date.UTC(year, month, day));
        if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) continue;
        found.push({ index: m.index, end: m.index + m[0].length, year, month, day });
    }
    return found;
}

// Finds a clock time such as "12 PM PST", "12:00 p.m. (Pacific Time)", "noon".
function findTime(text) {
    const re = new RegExp(
        `\\b(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?m\\.?(?![a-z])(?:\\s*[(\\[]?\\s*(${ZONE_PATTERN})\\b[)\\]]?)?` +
        `|\\b(noon|midnight)\\b(?:\\s*[(\\[]?\\s*(${ZONE_PATTERN})\\b[)\\]]?)?`,
        'i'
    );
    const m = re.exec(text);
    if (!m) return null;
    if (m[5]) {
        return { hour: m[5].toLowerCase() === 'noon' ? 12 : 0, minute: 0, zoneLabel: m[6] || '', label: m[0].trim() };
    }
    let hour = Number(m[1]);
    const minute = Number(m[2] || 0);
    if (hour < 1 || hour > 12 || minute > 59) return null;
    hour = hour % 12;
    if (m[3].toLowerCase() === 'p') hour += 12;
    return { hour, minute, zoneLabel: m[4] || '', label: m[0].trim() };
}

function parseAvailability(text) {
    const source = String(text || '');

    // Prefer the "EVENT AVAILABILITY" section. If the post uses different
    // wording, fall back to scanning the whole post for a date range.
    let block = source;
    const heading = /EVENT\s+AVAILABILITY\s*:?/i.exec(source);
    if (heading) {
        const after = source.slice(heading.index + heading[0].length);
        const stop = /\b(?:INVITE\s+)?PARTY\s+AVAILABILITY\b/i.exec(after);
        block = after.slice(0, stop ? Math.min(stop.index, 1200) : 1200);
    }

    const dates = findDates(block);
    if (dates.length < 2) return null;

    // Use the first pair of dates joined by a range word ("-", "to", "until"...).
    let pair = null;
    for (let i = 0; i < dates.length - 1; i++) {
        const between = block.slice(dates[i].end, dates[i + 1].index);
        if (between.length <= 80 && /[-–—]|\bto\b|\bthrough\b|\buntil\b|\btill\b/i.test(between)) {
            pair = [dates[i], dates[i + 1]];
            break;
        }
    }
    if (!pair) return null;
    const [startDate, endDate] = pair;

    // Look for a time right after each date; otherwise use the first time in
    // the block; otherwise default to 12:00 PM Pacific.
    const nearStart = findTime(block.slice(startDate.end, startDate.end + 45));
    const nearEnd = findTime(block.slice(endDate.end, endDate.end + 45));
    const anyTime = findTime(block);
    const startTime = nearStart || anyTime || { hour: DEFAULT_HUNT_HOUR, minute: 0, zoneLabel: '', label: 'default 12:00 PM Pacific' };
    const endTime = nearEnd || (nearStart ? nearStart : anyTime) || startTime;

    const startZone = zoneToIana(startTime.zoneLabel || endTime.zoneLabel);
    const endZone = zoneToIana(endTime.zoneLabel || startTime.zoneLabel);

    const startAt = zonedDateTimeToUtc({ year: startDate.year, month: startDate.month, day: startDate.day, hour: startTime.hour, minute: startTime.minute, second: 0 }, startZone);
    const endAt = zonedDateTimeToUtc({ year: endDate.year, month: endDate.month, day: endDate.day, hour: endTime.hour, minute: endTime.minute, second: 0 }, endZone);
    if (endAt <= startAt) return null;
    return {
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        sourceTimeZone: endZone,
        sourceTimeLabel: endTime.label,
    };
}

// Explains why a forum post is (not) treated as a hunt. Used by extractHuntDetails
// and by the diagnose tools so a rejection is never a mystery.
function checkHuntPost(thread, text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    const hasEventAvailability = /\bEVENT\s+AVAILABILITY\b/i.test(normalized);
    const hasProDrop = PRO_DROP_RE.test(normalized);
    const availability = parseAvailability(normalized);

    const reasons = [];
    if (!availability) reasons.push('no readable date range (e.g. "December 18, 2026 - January 1, 2027")');
    // Hunts always have a "Pro Party of the Day Drop" section. Battle passes, sales and
    // other LIMITED-TIME CONTENT posts also have EVENT AVAILABILITY dates but no PPOTD drop.
    if (!hasProDrop) {
        reasons.push('no Pro Party of the Day Drop section (not a hunt: e.g. battle pass, sale or other limited-time content)');
    }
    return { normalized, hasEventAvailability, hasProDrop, availability, reasons, isHunt: reasons.length === 0 };
}

function extractHuntDetails(thread, text) {
    const check = checkHuntPost(thread, text);
    if (!check.isHunt) return null;
    const { normalized, availability } = check;

    // Hunt names are usually included in the thread title. Remove XenForo's
    // CURRENT/NEW/UPCOMING EVENT prefix without hardcoding any hunt name.
    let name = String(thread.title || '')
        .replace(/^\s*(?:CURRENT|NEW|UPCOMING|NEXT)?\s*EVENT\s*[-:|–—]?\s*/i, '')
        .trim();
    if (!name || /^(?:current\s+)?event$/i.test(name)) {
        const beforeAvailability = normalized.split(/EVENT\s+AVAILABILITY/i)[0].trim();
        name = beforeAvailability.split(/\s+/).slice(-8).join(' ').trim();
    }

    // The actual hunt box is commonly the standalone box name nearest the
    // PPOTD section. This handles new box names without maintaining a list.
    const beforeProDrop = normalized.split(PRO_DROP_RE)[0];
    const boxMatches = [...beforeProDrop.matchAll(/\b([A-Z][A-Za-z0-9'’& -]{1,55}\bBox)\b/g)];
    let box = boxMatches.length ? boxMatches[boxMatches.length - 1][1].trim() : null;
    // Drop leading words that belong to the neighbouring sentence, e.g. "PM Pacific Time".
    if (box) box = box.replace(/^(?:(?:AM|PM|Pacific|Eastern|Time|PST|PDT|PT|ET|UTC|Avatars|Furniture|Available|Offers)\s+)+/, '').trim() || null;
    if (box && /Furniture Box$/i.test(box)) {
        const standalone = [...beforeProDrop.matchAll(/(?:^|\s)([A-Z][A-Za-z0-9'’& -]{1,45}\bBox)\s*(?=$|[.!])/g)];
        if (standalone.length) box = standalone[standalone.length - 1][1].trim();
    }

    let reward = null;
    const rewardMatch = normalized.match(/Pro Party of the Day Drop[\s\S]{0,180}?collect your\s+(.{2,100}?)(?:[!.]|\s+(?:PIMD Web Store|Only available)|$)/i);
    if (rewardMatch) reward = rewardMatch[1].trim().replace(/\s+/g, ' ');

    return {
        id: String(thread.id),
        name,
        forumUrl: thread.url,
        startAt: availability.startAt,
        endAt: availability.endAt,
        sourceTimeZone: availability.sourceTimeZone,
        sourceTimeLabel: availability.sourceTimeLabel,
        box,
        reward,
        proDropLimit: PRO_DROP_LIMIT,
        source: 'forum',
        proDrop: true,
        manualOverride: false,
        detectedAt: new Date().toISOString(),
        completeness: { name: Boolean(name), dates: true, box: Boolean(box), reward: Boolean(reward) },
    };
}

function singaporeDateKey(date = new Date()) {
    const p = zonedParts(date, SINGAPORE_TZ);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function singaporeDateParts(date = new Date()) {
    return zonedParts(date, SINGAPORE_TZ);
}

function daysBetweenDateKeys(startKey, endKey) {
    const [sy, sm, sd] = startKey.split('-').map(Number);
    const [ey, em, ed] = endKey.split('-').map(Number);
    return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000);
}

function formatEastern(date) {
    const formatted = new Intl.DateTimeFormat('en-US', {
        timeZone: EASTERN_TZ,
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(date);

    const zone = new Intl.DateTimeFormat('en-US', {
        timeZone: EASTERN_TZ,
        timeZoneName: 'short',
    }).formatToParts(date).find(p => p.type === 'timeZoneName')?.value;

    return `${formatted} (${zone})`;
}

function formatSingapore(date) {
    return new Intl.DateTimeFormat('en-SG', {
        timeZone: SINGAPORE_TZ,
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(date);
}

function formatLosAngeles(date) {
    const formatted = new Intl.DateTimeFormat('en-US', {
        timeZone: PACIFIC_TZ,
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(date);

    const zone = new Intl.DateTimeFormat('en-US', {
        timeZone: PACIFIC_TZ,
        timeZoneName: 'short',
    }).formatToParts(date).find(p => p.type === 'timeZoneName')?.value;

    return `${formatted} (${zone})`;
}
function getHuntDay(hunt, now = new Date()) {
    const start = new Date(hunt.startAt);
    const startKey = singaporeDateKey(start);
    const todayKey = singaporeDateKey(now);
    return daysBetweenDateKeys(startKey, todayKey) + 1;
}

function buildReminder(hunt, day, now) {
    const totalDays = Math.max(1, daysBetweenDateKeys(singaporeDateKey(new Date(hunt.startAt)), singaporeDateKey(new Date(hunt.endAt))) + 1);
    const cumulative = day * DAILY_TARGET;
    const remaining = Math.max(0, totalDays - day);
    const lines = [
        `📅 **Hunt Day:** ${day}/${totalDays}`,
        `🎯 **Daily target per member:** ${DAILY_TARGET.toLocaleString('en-US')} drops`,
        `📊 **Cumulative target per member:** ${cumulative.toLocaleString('en-US')} drops`,
        `⏳ **Days remaining after today:** ${remaining}`,
        `🇸🇬 **Starts (Singapore):** ${formatSingapore(new Date(hunt.startAt))}`,
        `🇺🇸 **Starts (Los Angeles):** ${formatLosAngeles(new Date(hunt.startAt))}`,
        `🇸🇬 **Ends (Singapore):** ${formatSingapore(new Date(hunt.endAt))}`,
        `🇺🇸 **Ends (Los Angeles):** ${formatLosAngeles(new Date(hunt.endAt))}`,

    ];
    if (hunt.box) lines.push(`📦 **Hunt box:** ${hunt.box}`);
    if (hunt.reward) lines.push(`💎 **PPOTD Pro-drop reward:** ${hunt.reward}`);
    lines.push(`🔗 [Official forum announcement](${hunt.forumUrl})`);
    return {
        content: `🎯 **TUFC HUNT TRACKER — ${hunt.name}**\n${lines.join('\n')}\n\n*In Chaos, We Resonate.*`,
        allowedMentions: { parse: [] },
    };
}

async function sendToBothChannels(payload) {
    if (!clientRef) throw new Error('Hunt tracker Discord client is not ready.');
    const errors = [];
    for (const id of REMINDER_CHANNEL_IDS) {
        try {
            const channel = await clientRef.channels.fetch(id);
            if (!channel?.isTextBased?.() || typeof channel.send !== 'function') {
                throw new Error('Channel is not text-based or cannot send messages.');
            }
            await channel.send(payload);
        } catch (error) {
            errors.push(`${id}: ${error.message}`);
            console.error(`Hunt tracker could not post to channel ${id}:`, error.message);
        }
    }
    if (errors.length === REMINDER_CHANNEL_IDS.length) {
        throw new Error(`Could not send hunt notification to either channel: ${errors.join('; ')}`);
    }
}

const monitorStatus = {
    lastScanAt: null,
    lastOk: null,
    lastError: null,
    source: null,
    threadsFound: 0,
    inspected: 0,
    candidates: 0,
    consecutiveFailures: 0,
    rejected: [],
};
let failureAlerted = false;

function getMonitorStatus() {
    return JSON.parse(JSON.stringify(monitorStatus));
}

async function sendAdminAlert(content) {
    if (!clientRef) return false;
    try {
        const channel = await clientRef.channels.fetch(REMINDER_CHANNEL_IDS[0]);
        if (!channel?.isTextBased?.() || typeof channel.send !== 'function') return false;
        await channel.send({ content, allowedMentions: { parse: [] } });
        return true;
    } catch (error) {
        console.warn(`Hunt tracker admin alert failed: ${error.message}`);
        return false;
    }
}

// Called on every failed scan. Three failures in a row (about 15 minutes) means
// the bot is blind, so tell the admins once instead of failing silently in logs.
async function recordScanFailure(message) {
    monitorStatus.lastOk = false;
    monitorStatus.lastError = message;
    monitorStatus.consecutiveFailures += 1;
    if (monitorStatus.consecutiveFailures >= 3 && !failureAlerted) {
        const sent = await sendAdminAlert(
            `⚠️ **Hunt monitor cannot read the PIMD forum** (${monitorStatus.consecutiveFailures} scans in a row failed).\n` +
            `Last error: ${message}\n` +
            `New hunts will not be detected until this is fixed. You can still use the manual hunt command.`
        );
        if (sent) failureAlerted = true;
    }
}

function recordScanSuccess() {
    monitorStatus.lastOk = true;
    monitorStatus.lastError = null;
    monitorStatus.consecutiveFailures = 0;
    failureAlerted = false;
}

// If nothing is being tracked and the forum has an event-looking thread the
// parser rejected, tell the admins why (once per thread) instead of staying silent.
async function alertUnrecognisedThreads(rejected, state) {
    const notified = Array.isArray(state.unrecognisedNotifiedIds) ? state.unrecognisedNotifiedIds : [];
    const fresh = rejected.filter(item => !notified.includes(item.id));
    if (!fresh.length) return;

    // The events forum only holds event posts, so alert on the newest few unrecognised
    // threads (event-looking ones first), once each, rather than staying silent.
    const alertable = [...fresh].sort((a, b) => Number(b.looksLikeEvent) - Number(a.looksLikeEvent)).slice(0, 3);
    for (const item of alertable) {
        await sendAdminAlert(
            `⚠️ **Event post not recognised as a hunt:** ${item.title}\n` +
            `Reason: ${item.reasons.join('; ')}\n` +
            `🔗 ${item.url}\n` +
            `If this is the new hunt, set it manually and send the post text to the developer so the parser can be updated.`
        );
    }
    state.unrecognisedNotifiedIds = [...notified, ...fresh.map(item => item.id)].slice(-200);
}

async function notifyAdminIncompleteHunt(hunt) {
    const missing = [];
    if (!hunt.box) missing.push('Hunt box');
    if (!hunt.reward) missing.push('PPOTD reward');
    if (!missing.length || !clientRef) return;

    const state = loadState();
    const notified = Array.isArray(state.incompleteNotifiedIds) ? state.incompleteNotifiedIds : [];
    if (notified.includes(String(hunt.id))) return;

    try {
        const channel = await clientRef.channels.fetch(REMINDER_CHANNEL_IDS[0]);
        if (!channel?.isTextBased?.() || typeof channel.send !== 'function') return;
        await channel.send({
            content: `⚠️ **Hunt detected with incomplete details: ${hunt.name}**\n` +
                `Missing: **${missing.join(', ')}**\n` +
                `The hunt dates and start time were recognised. Please check the forum post if these details are needed.\n` +
                `🔗 ${hunt.forumUrl}`, 
            allowedMentions: { parse: [] },
        });
        state.incompleteNotifiedIds = [...notified, String(hunt.id)].slice(-200);
        saveState(state);
    } catch (error) {
        console.warn(`Could not send incomplete hunt alert for ${hunt.name}: ${error.message}`);
    }
}

async function announceHuntStart(hunt) {
    // One message serves as both the new-hunt announcement and Day 1 tracker.
    // The caller records today's reminder key so processSchedule does not send
    // a second copy moments later.
    const now = new Date();
    const day = Math.max(1, getHuntDay(hunt, now));
    await sendToBothChannels(buildReminder(hunt, day, now));
}

async function scanForum({ force = false } = {}) {
    if (checkInProgress) return { ok: false, busy: true, message: 'A hunt scan is already running.' };
    checkInProgress = true;

    try {
        monitorStatus.lastScanAt = new Date().toISOString();
        const listing = await fetchThreadList();
        const threads = listing.threads;
        monitorStatus.source = listing.source;
        monitorStatus.threadsFound = threads.length;

        if (!threads.length) {
            console.warn(`Hunt tracker: could not read event threads (${listing.error}).`);
            await recordScanFailure(listing.error || 'No parseable event threads were returned.');
            return { ok: false, found: 0, message: listing.error || 'No parseable event threads were returned.' };
        }
        if (listing.source === 'rss') console.warn(`Hunt tracker: events page failed (${listing.htmlError}); using RSS fallback.`);

        const state = loadState();
        state.seenHuntIds = Array.isArray(state.seenHuntIds)
            ? state.seenHuntIds
            : [];
        state.upcomingHunts = Array.isArray(state.upcomingHunts)
            ? state.upcomingHunts
            : [];

        const candidates = [];
        const rejected = [];
        let inspected = 0;
        const now = new Date();

        for (const thread of threads.slice(0, 30)) {
            if (!force && state.seenHuntIds.includes(thread.id)) continue;
            if (state.upcomingHunts.some(item => item.id === thread.id)) continue;
            if (force && state.activeHunt?.id === thread.id) continue;

            try {
                const threadHtml = await fetchHtml(thread.url);
                const text = extractPostText(threadHtml);
                const check = checkHuntPost(thread, text);
                const hunt = check.isHunt ? extractHuntDetails(thread, text) : null;
                inspected++;

                if (hunt) {
                    candidates.push(hunt);
                } else {
                    rejected.push({
                        id: thread.id,
                        title: thread.title,
                        url: thread.url,
                        reasons: check.reasons,
                        looksLikeEvent: /\bevent\b|\bhunt\b/i.test(thread.title) || check.hasEventAvailability,
                    });
                }
            } catch (error) {
                console.warn(
                    `Hunt tracker could not inspect thread ${thread.id}: ${error.message}`
                );
            }
        }

        monitorStatus.inspected = inspected;
        monitorStatus.candidates = candidates.length;
        monitorStatus.rejected = rejected.slice(0, 10).map(({ id, title, reasons }) => ({ id, title, reasons }));
        recordScanSuccess();
        console.log(`Hunt scan: ${threads.length} threads via ${listing.source}, ${inspected} inspected, ${candidates.length} hunts found, ${rejected.length} not hunts.`);

        candidates.sort((a, b) => new Date(a.startAt) - new Date(b.startAt));
        for (const hunt of candidates) await notifyAdminIncompleteHunt(hunt);
        let activated = null;
        let queued = 0;

        for (const hunt of candidates) {
            // Ignore and record expired historical hunts.
            if (new Date(hunt.endAt) < now) {
                state.seenHuntIds = Array.from(
                    new Set([...state.seenHuntIds, hunt.id])
                ).slice(-200);
                continue;
            }

            const current = state.activeHunt;
            const currentStillActive = current && new Date(current.endAt) >= now;

            // Preserve a manual schedule while it is still active.
            if (current?.manualOverride && currentStillActive) {
                if (!state.upcomingHunts.some(item => item.id === hunt.id)) {
                    state.upcomingHunts.push(hunt);
                    queued++;
                }
                continue;
            }

            // Never replace an active hunt with an upcoming hunt.
            if (currentStillActive) {
                if (current.id !== hunt.id &&
                    !state.upcomingHunts.some(item => item.id === hunt.id)) {
                    state.upcomingHunts.push(hunt);
                    queued++;
                }
                continue;
            }

            // Activate only hunts whose start time has arrived.
            if (now < new Date(hunt.startAt)) {
                if (!state.upcomingHunts.some(item => item.id === hunt.id)) {
                    state.upcomingHunts.push(hunt);
                    queued++;
                }
                continue;
            }

            // Announce before marking the hunt as seen, so failures can retry.
            await announceHuntStart(hunt);

            state.activeHunt = hunt;
            activated = hunt;
            state.lastReminderKey = singaporeDateKey(new Date());
            state.lastEndAnnouncementKey = null;
            state.seenHuntIds = Array.from(
                new Set([...state.seenHuntIds, hunt.id])
            ).slice(-200);

            state.upcomingHunts = state.upcomingHunts.filter(
                item => item.id !== hunt.id
            );

            saveState(state);
            console.log(`🎯 Hunt activated and announced: ${hunt.name}.`);
            break;
        }

        const trackingSomething =
            (state.activeHunt && new Date(state.activeHunt.endAt) >= now) || state.upcomingHunts.length > 0;
        if (!trackingSomething && !candidates.length && rejected.length) {
            await alertUnrecognisedThreads(rejected, state);
        }

        saveState(state);
        return { ok: true, source: listing.source, threads: threads.length, inspected, detected: candidates.length, rejected: rejected.length, queued, activated, candidates };
    } catch (error) {
        console.error('Hunt forum scan failed (will retry):', error.message);
        await recordScanFailure(error.message);
        return { ok: false, error: error.message };
    } finally {
        checkInProgress = false;
    }
}

async function refreshHuntMonitor(options = {}) {
    lastForumScanAt = Date.now();
    return scanForum(options);
}

// Admin debugging: shows what the bot sees on the events page and why each
// thread is or is not treated as a hunt. Does not change any state.
async function diagnoseForum(limit = 8) {
    const listing = await fetchThreadList();
    const threads = listing.threads;
    const state = loadState();
    const report = [];
    for (const thread of threads.slice(0, limit)) {
        const entry = { id: thread.id, title: thread.title, url: thread.url, seen: state.seenHuntIds.includes(thread.id) };
        try {
            const text = extractPostText(await fetchHtml(thread.url));
            const check = checkHuntPost(thread, text);
            entry.isHunt = check.isHunt;
            entry.reasons = check.reasons;
            entry.postLength = text.length;
            entry.hasEventAvailability = check.hasEventAvailability;
            entry.hasProDrop = check.hasProDrop;
            entry.startAt = check.availability?.startAt || null;
            entry.endAt = check.availability?.endAt || null;
            const idx = text.search(/AVAILABILITY/i);
            entry.availabilitySnippet = idx >= 0 ? text.slice(idx, idx + 300) : text.slice(0, 300);
        } catch (error) {
            entry.error = error.message;
        }
        report.push(entry);
    }
    return { source: listing.source, listError: listing.error || null, threadsFound: threads.length, activeHunt: state.activeHunt?.name || null, upcoming: state.upcomingHunts.map(h => h.name), monitor: getMonitorStatus(), report };
}

async function processSchedule() {
    const state = loadState();
    const now = new Date();

    state.upcomingHunts = Array.isArray(state.upcomingHunts)
        ? state.upcomingHunts
        : [];

    const hunt = state.activeHunt;

    // Process the current hunt if one exists.
    if (hunt) {
        const startAt = new Date(hunt.startAt);
        const endAt = new Date(hunt.endAt);

        if (now < startAt) return;

        const todayKey = singaporeDateKey(now);
        const p = singaporeDateParts(now);

        // Send one reminder per Singapore calendar day, from 3 AM onward.
        if (now <= endAt && state.lastReminderKey !== todayKey) {
            const day = getHuntDay(hunt, now);

            if (day >= 1 && p.hour >= 3) {
                await sendToBothChannels(buildReminder(hunt, day, now));

                state.lastReminderKey = todayKey;
                saveState(state);
                console.log(`🎯 Hunt reminder sent: ${hunt.name}, Day ${day}.`);
            }
        }

        
        // Keep the current hunt active until its official end time.
        if (now <= endAt) return;

        // Retry the end announcement if sending fails.
        if (state.lastEndAnnouncementKey !== String(hunt.id)) {
            await sendToBothChannels({
                content:
                    `🏁 **HUNT ENDED: ${hunt.name}**\n` +
                    `The official hunt ended on **${formatSingapore(endAt)} Singapore time**.\n` +
                    `🇺🇸 **Los Angeles time:** ${formatLosAngeles(endAt)}\n` +
                    `🔗 [Official forum announcement](${hunt.forumUrl})`,
                allowedMentions: { parse: [] },
            });

            state.lastEndAnnouncementKey = String(hunt.id);
            saveState(state);
            console.log(`🏁 Hunt end announcement sent: ${hunt.name}.`);
        }

        // Clear the expired hunt after its end announcement is recorded.
        state.activeHunt = null;
        saveState(state);
    }

    // Promote the earliest eligible queued hunt.
    const nextHunt = state.upcomingHunts
        .filter(item => new Date(item.endAt) >= now)
        .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0];

    if (!nextHunt) {
        saveState(state);
        return;
    }

    // Wait until the queued hunt's official start time.
    if (now < new Date(nextHunt.startAt)) {
        saveState(state);
        return;
    }

    // Announce before changing state, so a failed announcement can be retried.
    await announceHuntStart(nextHunt);

    state.activeHunt = nextHunt;
    state.upcomingHunts = state.upcomingHunts.filter(
        item => item.id !== nextHunt.id
    );
    state.lastReminderKey = singaporeDateKey(new Date());
    state.lastEndAnnouncementKey = null;
    state.seenHuntIds = Array.from(
        new Set([...state.seenHuntIds, nextHunt.id])
    ).slice(-200);

    saveState(state);
    console.log(`🎯 Upcoming hunt activated: ${nextHunt.name}.`);
}

async function tick() {
    // Check the forum every five minutes, but evaluate the reminder schedule
    // more frequently so a 3:00 AM reminder isn't missed due to timer drift.
    if (Date.now() - lastForumScanAt >= CHECK_INTERVAL_MS) {
        lastForumScanAt = Date.now();
        await scanForum();
    }
    await processSchedule();
}

function startHuntMonitor(client) {
    clientRef = client;
    if (intervalHandle) clearInterval(intervalHandle);
    // Initial scan shortly after ready. Schedule checks every 30 seconds;
    // forum requests remain limited to one scan per five minutes.
    setTimeout(() => tick().catch(error => console.error('Hunt tracker initial tick failed:', error)), 8000);
    intervalHandle = setInterval(() => {
        tick().catch(error => console.error('Hunt tracker tick failed:', error));
    }, 30 * 1000);
    console.log(`🎯 PIMD Hunt Tracker started; checking ${EVENTS_URL} every 5 minutes; daily reminders at 3:00 AM ${SINGAPORE_TZ}.`);
}

function setManualHunt({ name, startDate, endDate, box = null, reward = null, forumUrl = null }) {
    const parseManualDate = (value) => {
        const match = String(value || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (!match) return null;
        const day = Number(match[1]);
        const month = Number(match[2]);
        const year = Number(match[3]);
        const check = new Date(Date.UTC(year, month - 1, day));
        if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
        return { year, month: month - 1, day };
    };

    const startParts = parseManualDate(startDate);
    const endParts = parseManualDate(endDate);
    if (!name?.trim()) return { error: 'Hunt name is required.' };
    if (!startParts || !endParts) return { error: 'Use DD/MM/YYYY for both dates.' };

const startAt = zonedDateTimeToUtc({
    ...startParts,
    hour: 12,
    minute: 0,
    second: 0,
}, PACIFIC_TZ);

const endAt = zonedDateTimeToUtc({
    ...endParts,
    hour: 12,
    minute: 0,
    second: 0,
}, PACIFIC_TZ);

    const state = loadState();
    const current = state.activeHunt;
    const idMatch = forumUrl?.match(/\.([0-9]+)\/?(?:[?#].*)?$/);
    const id = idMatch?.[1] || current?.id || `manual-${Date.now()}`;
    const hunt = {
        id: String(id),
        name: name.trim(),
        forumUrl: forumUrl || current?.forumUrl || 'https://forum.partyinmydorm.com/forums/events.18/',
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        box: box?.trim() || current?.box || null,
        reward: reward?.trim() || current?.reward || null,
        proDropLimit: PRO_DROP_LIMIT,
        source: 'manual',
        manualOverride: true,
        detectedAt: current?.detectedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    state.activeHunt = hunt;
    state.lastReminderKey = null;
    state.lastEndAnnouncementKey = null;
    state.seenHuntIds = Array.from(new Set([...state.seenHuntIds, String(id)])).slice(-200);
    saveState(state);
    return { hunt, state };
}


function getActiveHunt() {
    return loadState().activeHunt;
}

function getHuntProgress(hunt = getActiveHunt(), now = new Date()) {
    if (!hunt?.startAt || !hunt?.endAt) return null;

    const start = new Date(hunt.startAt);
    const end = new Date(hunt.endAt);

    if (
        Number.isNaN(start.getTime()) ||
        Number.isNaN(end.getTime()) ||
        Number.isNaN(now.getTime()) ||
        end <= start
    ) {
        return null;
    }

    const easternParts = (date) => {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: EASTERN_TZ,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(date);

        return Object.fromEntries(
            parts
                .filter(part => part.type !== 'literal')
                .map(part => [part.type, part.value])
        );
    };

    // Get the Eastern calendar date as a UTC day number.
    // UTC is used here only for date arithmetic, not as the hunt timezone.
    const easternDayNumber = (date) => {
        const parts = easternParts(date);

        return Date.UTC(
            Number(parts.year),
            Number(parts.month) - 1,
            Number(parts.day)
        ) / 86400000;
    };

    const totalDays =
        easternDayNumber(end) - easternDayNumber(start) + 1;

    if (totalDays < 1) return null;

    if (now < start) {
        return {
            currentDay: 0,
            totalDays,
            daysRemaining: totalDays,
        };
    }

    if (now >= end) {
        return {
            currentDay: totalDays,
            totalDays,
            daysRemaining: 0,
        };
    }

    // Each hunt day begins at its actual scheduled timestamp.
    // This handles EST/EDT transitions without assuming every day
    // is exactly 24 hours long.
    const elapsedDays = easternDayNumber(now) - easternDayNumber(start);
    const startParts = easternParts(start);
    const nowParts = easternParts(now);

    const startHour = Number(startParts.hour);
    const startMinute = Number(startParts.minute);
    const nowHour = Number(nowParts.hour);
    const nowMinute = Number(nowParts.minute);

    const nowHasReachedStartTime =
        nowHour > startHour ||
        (nowHour === startHour && nowMinute >= startMinute);

    const currentDay = Math.min(
        totalDays,
        Math.max(
            1,
            elapsedDays + (nowHasReachedStartTime ? 1 : 0)
        )
    );

    return {
        currentDay,
        totalDays,
        daysRemaining: totalDays - currentDay,
    };
}

module.exports = {
    startHuntMonitor,
    setManualHunt,
    getActiveHunt,
    getHuntProgress,
    scanForum,
    refreshHuntMonitor,
    diagnoseForum,
    getMonitorStatus,
    checkHuntPost,
    parseAvailability,
    extractHuntDetails,
    extractFirstPost,
    processSchedule,
    formatEastern,
    formatSingapore,
    formatLosAngeles,
    EVENTS_URL,
};
