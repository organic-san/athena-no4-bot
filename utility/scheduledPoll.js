const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Discord = require('discord.js');
const { PermissionFlagsBits } = require('discord.js');
const DB = require('./database.js');
const notify = require('./notify.js');
require('dotenv').config();

// 排程投票系統：
// - 以 SQLite 持久化排程資料，圖片經魔術位元組驗證後存於本地暫存目錄（避免 Discord CDN 連結 24h 過期）
// - 啟動時自動補發所有已過期的待發布投票、恢復中斷的發布任務並清理孤兒圖片
// - 發布成功、取消或永久失敗後立即刪除對應圖片目錄
// - 防注入：全參數化 SQL、嚴格檔名與路徑邊界檢查、Discord CDN 白名單防 SSRF、控制字元過濾

const IMAGE_ROOT = path.resolve(process.env.POLL_IMAGE_DIR || path.join('data', 'poll_images'));
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // UTC+8

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 10;
const MAX_TITLE_LEN = 300;        // Discord 原生投票題目上限
const MAX_LABEL_LEN = 55;         // Discord 原生投票選項上限
const MAX_DESC_LEN = 400;         // 單一選項說明上限
const MAX_MSG_LEN = 2000;         // Discord 單則純文字訊息上限
const MIN_DURATION_HOURS = 1;
const MAX_DURATION_HOURS = 768;   // Discord 原生投票時長上限（32 天）
const MIN_SCHEDULE_LEAD_MS = 10 * 1000;
const MAX_SCHEDULE_AHEAD_MS = 90 * 24 * 60 * 60 * 1000; // 最長提前 90 天排程

const MAX_PENDING_PER_GUILD = 20;
const MAX_PENDING_GLOBAL = 50;

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;       // 單張圖片上限 8 MB
const PAYLOAD_OVERHEAD_BYTES = 512 * 1024;     // 預留 multipart / JSON 空間
const DOWNLOAD_TIMEOUT_MS = 20 * 1000;

const TICK_INTERVAL_MS = 15 * 1000;            // 保底輪詢間隔（避免 32-bit setTimeout 溢位與漂移）
const MAX_TIMEOUT_MS = 60 * 60 * 1000;         // 單次精準 setTimeout 上限 1 小時
const STALE_CREATING_MS = 5 * 60 * 1000;
const MAX_TRANSIENT_RETRIES = 5;
const RETRY_BASE_MS = 30 * 1000;

const ALLOWED_IMAGE_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const SAFE_IMAGE_FILE_RE = /^opt_(?:[1-9]|10)_[0-9a-f]{16}\.(?:png|jpg|gif|webp)$/;
const SAFE_ATTACHMENT_NAME_RE = /^opt_(?:[1-9]|10)\.(?:png|jpg|gif|webp)$/;
const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

// 不可透過重試恢復的 Discord API 錯誤碼
const PERMANENT_DISCORD_CODES = new Set([
    10003, // Unknown Channel
    10004, // Unknown Guild
    40005, // Request entity too large
    50001, // Missing Access
    50013, // Missing Permissions
    50035, // Invalid Form Body
    50083, // Thread is archived
]);

let dbInstance = null;
function getDb() {
    if (!dbInstance) {
        dbInstance = DB.getConnection();
        ensureSchema(dbInstance);
    }
    return dbInstance;
}

/** 既有資料庫不會經過 createDB.js，故於此 idempotent 補建。 */
function ensureSchema(db) {
    db.prepare(`CREATE TABLE IF NOT EXISTS scheduled_poll (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        creator_id TEXT NOT NULL,
        title TEXT NOT NULL,
        options_json TEXT NOT NULL,
        duration_hours INTEGER NOT NULL,
        allow_multiselect INTEGER NOT NULL DEFAULT 0,
        scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        showcase_message_id TEXT,
        poll_message_id TEXT,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        published_at TEXT
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_scheduled_poll_status_time
        ON scheduled_poll (status, scheduled_at)`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_scheduled_poll_guild_status
        ON scheduled_poll (guild_id, status, scheduled_at)`).run();
}

let activeClient = null;
let intervalHandle = null;
let nextTimeoutHandle = null;
let sweeping = false;

// ─────────────────────────────────────────────────────────────
// 安全過濾、輸入解析與驗證（純函式，方便單元測試）
// ─────────────────────────────────────────────────────────────

/**
 * 過濾危險控制字元與 BiDi 欺騙字元（防文字方向偽造與 NUL 注入）。
 */
function sanitizeText(input, { allowNewlines = false } = {}) {
    let s = String(input ?? '');
    // 統一換行
    s = s.replace(/\r\n?/g, allowNewlines ? '\n' : ' ');
    // 移除 NUL、C0/C1 控制字元（allowNewlines 時保留 \n）、BiDi 覆寫／隔離字元
    s = allowNewlines
        ? s.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
        : s.replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
    return s.trim();
}

/** 用於清單摘要的單行淨化：避免標題中的換行或反引號破壞清單排版。 */
function sanitizeSummary(input, maxLen = 80) {
    const s = sanitizeText(input, { allowNewlines: false }).replace(/[`*_~|>]/g, ' ').replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/**
 * 解析單一選項字串：支援「選項名稱」或「選項名稱 | 選項說明」（同時支援全形「｜」）。
 */
function parseOptionText(raw, index) {
    const str = String(raw ?? '');
    const sepIdx = str.search(/[|｜]/);
    const rawLabel = sepIdx === -1 ? str : str.slice(0, sepIdx);
    const rawDesc = sepIdx === -1 ? '' : str.slice(sepIdx + 1);

    const label = sanitizeText(rawLabel, { allowNewlines: false });
    const description = sanitizeText(rawDesc, { allowNewlines: true });

    if (!label) {
        return { error: `選項 ${index} 名稱不能為空。` };
    }
    if (label.length > MAX_LABEL_LEN) {
        return {
            error: `選項 ${index} 名稱超過 Discord 投票上限（${label.length}/${MAX_LABEL_LEN} 字）。較長的介紹請用 \`|\` 分隔寫在後面，例如：\`選項名稱 | 詳細說明\`。`,
        };
    }
    if (description.length > MAX_DESC_LEN) {
        return { error: `選項 ${index} 說明過長（${description.length}/${MAX_DESC_LEN} 字）。` };
    }
    return { label, description };
}

/** 驗證嚴格公曆日期（拒絕 2026-02-30 這類會靜默進位的無效日期），回傳 UTC+8 對應的 epoch ms。 */
function buildUtc8Timestamp(year, month, day, hour, minute, second = 0) {
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const check = new Date(utcMs);
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
    ) {
        return null;
    }
    return utcMs - TZ_OFFSET_MS;
}

/**
 * 解析預計建立時間（預設以 UTC+8 解讀）。
 * 支援格式：
 *   - 相對時間：`+30m`、`+2h`、`+1d`、`+1h30m`、`+1d2h30m`
 *   - 完整日期：`YYYY-MM-DD HH:mm[:ss]` 或 `YYYY/MM/DD HH:mm[:ss]`
 *   - 月日時間：`MM-DD HH:mm[:ss]` 或 `MM/DD HH:mm[:ss]`（今年）
 *   - 當天時間：`HH:mm[:ss]`（若今日此時已過，自動順延至明日）
 *   - 含時區 ISO：`2026-12-06T20:00:00+08:00` 或 `...Z`
 */
function parseScheduleTime(raw, nowMs = Date.now()) {
    const text = sanitizeText(raw, { allowNewlines: false });
    if (!text) return { error: '請提供預計建立時間。' };

    let targetMs = null;

    // 1. 相對時間：+1d2h30m10s
    if (text.startsWith('+')) {
        const body = text.slice(1).trim().toLowerCase();
        const tokenRe = /(\d+)\s*([dhms])/g;
        let matchedLen = 0;
        let deltaMs = 0;
        const unitMs = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
        let m;
        while ((m = tokenRe.exec(body)) !== null) {
            if (m.index !== matchedLen && body.slice(matchedLen, m.index).trim() !== '') {
                return { error: '相對時間格式錯誤，範例：`+30m`、`+2h`、`+1d12h`。' };
            }
            matchedLen = tokenRe.lastIndex;
            deltaMs += Number(m[1]) * unitMs[m[2]];
        }
        if (matchedLen === 0 || body.slice(matchedLen).trim() !== '' || !Number.isFinite(deltaMs) || deltaMs <= 0) {
            return { error: '相對時間格式錯誤，範例：`+30m`、`+2h`、`+1d12h`。' };
        }
        targetMs = nowMs + deltaMs;
    }

    // 2. 帶明確時區的 ISO 8601（例如 2026-12-06T20:00+08:00 或 Z）
    if (targetMs === null && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
        const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})$/i);
        const y = Number(isoMatch[1]), mo = Number(isoMatch[2]), d = Number(isoMatch[3]);
        const h = Number(isoMatch[4]), mi = Number(isoMatch[5]), s = Number(isoMatch[6] || 0);
        // 先驗證日曆合法性
        if (buildUtc8Timestamp(y, mo, d, h, mi, s) === null) {
            return { error: '日期或時間不合法（請確認月份與日期）。' };
        }
        const parsed = Date.parse(text.replace(' ', 'T'));
        if (!Number.isFinite(parsed)) return { error: '無法解析此 ISO 時間格式。' };
        targetMs = parsed;
    }

    // 3. YYYY-MM-DD HH:mm[:ss] 或 YYYY/MM/DD HH:mm[:ss]（UTC+8）
    if (targetMs === null) {
        const full = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (full) {
            targetMs = buildUtc8Timestamp(
                Number(full[1]), Number(full[2]), Number(full[3]),
                Number(full[4]), Number(full[5]), Number(full[6] || 0),
            );
            if (targetMs === null) return { error: '日期或時間不合法（例如 2 月 30 日不存在）。' };
        }
    }

    // 4. MM-DD HH:mm[:ss] 或 MM/DD HH:mm[:ss]（今年 UTC+8）
    if (targetMs === null) {
        const md = text.match(/^(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (md) {
            const nowUtc8 = new Date(nowMs + TZ_OFFSET_MS);
            targetMs = buildUtc8Timestamp(
                nowUtc8.getUTCFullYear(), Number(md[1]), Number(md[2]),
                Number(md[3]), Number(md[4]), Number(md[5] || 0),
            );
            if (targetMs === null) return { error: '日期或時間不合法（請確認月份與日期）。' };
        }
    }

    // 5. HH:mm[:ss]（今日 UTC+8，若已過則順延至明日）
    if (targetMs === null) {
        const hm = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (hm) {
            const nowUtc8 = new Date(nowMs + TZ_OFFSET_MS);
            const y = nowUtc8.getUTCFullYear();
            const mo = nowUtc8.getUTCMonth() + 1;
            const d = nowUtc8.getUTCDate();
            let ts = buildUtc8Timestamp(y, mo, d, Number(hm[1]), Number(hm[2]), Number(hm[3] || 0));
            if (ts === null) return { error: '時間不合法（小時需為 0–23，分鐘為 0–59）。' };
            if (ts < nowMs + MIN_SCHEDULE_LEAD_MS) {
                ts += 24 * 60 * 60 * 1000;
            }
            targetMs = ts;
        }
    }

    if (targetMs === null) {
        return {
            error: '無法解析預計建立時間。支援格式（UTC+8）：`2026-12-06 20:00`、`12/06 20:00`、`20:00`，或相對時間 `+30m`、`+2h`、`+1d`。',
        };
    }

    if (targetMs < nowMs + MIN_SCHEDULE_LEAD_MS) {
        return { error: '預計建立時間必須晚於目前時間至少 10 秒。' };
    }
    if (targetMs > nowMs + MAX_SCHEDULE_AHEAD_MS) {
        return { error: '預計建立時間最長只能排程在 90 天內。' };
    }
    return { timestampMs: targetMs };
}

/** 透過檔案魔術位元組驗證真實圖片格式，防副檔名／MIME 偽造與非圖片檔案上傳。 */
function detectImageFormat(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47 &&
        buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A
    ) {
        return { ext: 'png', mime: 'image/png' };
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
        return { ext: 'jpg', mime: 'image/jpeg' };
    }
    // GIF: GIF87a / GIF89a
    const gifHeader = buffer.subarray(0, 6).toString('ascii');
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
        return { ext: 'gif', mime: 'image/gif' };
    }
    // WebP: RIFF....WEBP
    if (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return { ext: 'webp', mime: 'image/webp' };
    }
    return null;
}

/** 嚴格白名單檢查附件下載網址，防 SSRF（僅允許 HTTPS 且為 Discord 官方 CDN）。 */
function validateDiscordAttachmentUrl(urlStr) {
    let parsed;
    try {
        parsed = new URL(String(urlStr ?? ''));
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    return true;
}

/** 依伺服器加成等級計算單則訊息附件上限。 */
function uploadLimit(guild) {
    const mb = { 2: 50, 3: 100 }[guild?.premiumTier] || 10;
    return mb * 1024 * 1024;
}

/**
 * 安全下載並驗證 Discord 附件圖片：
 * - 白名單 CDN 檢查、禁止跳轉（防 SSRF）
 * - 串流累積位元組上限（不信任 Content-Length，防記憶體耗盡）
 * - 魔術位元組驗證（只允許 PNG / JPEG / GIF / WebP，拒絕 SVG / HTML / 執行檔）
 */
async function downloadAndValidateAttachment(attachment, labelOrIndex, maxBytes = MAX_IMAGE_BYTES) {
    const itemLabel = typeof labelOrIndex === 'number' ? `選項 ${labelOrIndex} 的圖片` : String(labelOrIndex);
    if (!attachment || !validateDiscordAttachmentUrl(attachment.url)) {
        throw new Error(`${itemLabel}網址來源無效。`);
    }
    if (typeof attachment.size === 'number' && attachment.size > maxBytes) {
        const mb = (maxBytes / (1024 * 1024)).toFixed(1);
        throw new Error(`${itemLabel}超過單張大小上限（${mb} MB）。`);
    }

    const res = await fetch(attachment.url, {
        redirect: 'error',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(`${itemLabel}下載失敗（HTTP ${res.status}）。`);
    }

    const chunks = [];
    let total = 0;
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                const mb = (maxBytes / (1024 * 1024)).toFixed(1);
                throw new Error(`${itemLabel}超過單張大小上限（${mb} MB）。`);
            }
            chunks.push(Buffer.from(value));
        }
    } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) {
            const mb = (maxBytes / (1024 * 1024)).toFixed(1);
            throw new Error(`${itemLabel}超過單張大小上限（${mb} MB）。`);
        }
        chunks.push(buf);
        total = buf.length;
    }

    const buffer = Buffer.concat(chunks, total);
    const fmt = detectImageFormat(buffer);
    if (!fmt) {
        throw new Error(`${itemLabel}不是合法圖片（僅支援 PNG、JPG、GIF、WebP）。`);
    }
    return { buffer, ext: fmt.ext, size: buffer.length };
}

// ─────────────────────────────────────────────────────────────
// 本地圖片暫存管理（路徑穿越防護 + 發布／取消／啟動清理）
// ─────────────────────────────────────────────────────────────

function assertSafePollDir(pollId) {
    if (!Number.isInteger(pollId) || pollId <= 0) {
        throw new Error('無效的排程投票編號。');
    }
    const dir = path.resolve(IMAGE_ROOT, String(pollId));
    if (!dir.startsWith(IMAGE_ROOT + path.sep)) {
        throw new Error('圖片目錄路徑超出安全邊界。');
    }
    return dir;
}

function resolveSafeImagePath(pollId, fileName) {
    if (typeof fileName !== 'string' || !SAFE_IMAGE_FILE_RE.test(fileName)) {
        throw new Error('無效的圖片檔名。');
    }
    const dir = assertSafePollDir(pollId);
    const full = path.resolve(dir, fileName);
    if (!full.startsWith(dir + path.sep)) {
        throw new Error('圖片檔案路徑超出安全邊界。');
    }
    return full;
}

function cleanupPollImages(pollId) {
    try {
        const dir = assertSafePollDir(pollId);
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    } catch (err) {
        console.warn(`[scheduledPoll] 清理投票 #${pollId} 圖片目錄失敗：`, err.message);
    }
}

/** 啟動時清理不再需要的殘留圖片目錄（例如刪除途中崩潰留下的孤兒檔）。 */
function cleanupOrphanImages() {
    if (!fs.existsSync(IMAGE_ROOT)) return;
    const db = getDb();
    const activeIds = new Set(
        db.prepare(`SELECT id FROM scheduled_poll WHERE status IN ('pending', 'publishing')`)
            .all()
            .map(r => String(r.id)),
    );
    let entries;
    try {
        entries = fs.readdirSync(IMAGE_ROOT, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        if (!activeIds.has(entry.name)) {
            cleanupPollImages(Number(entry.name));
            console.log(`[scheduledPoll] 已清理孤兒圖片目錄 #${entry.name}`);
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 權限檢查（執行者與機器人目標頻道權限）
// ─────────────────────────────────────────────────────────────

/** 執行者是否具備建立／管理排程投票的權限（管理訊息 或 禁言成員）。 */
function canManagePolls(interaction) {
    const perms = interaction.memberPermissions;
    if (!perms) return false;
    return perms.has(PermissionFlagsBits.ManageMessages) || perms.has(PermissionFlagsBits.ModerateMembers);
}

/**
 * 檢查目標頻道權限（同時檢查執行者與機器人，防越權將投票發到自己看不到的私人頻道）。
 * @returns {string|null} 不符權限時回傳錯誤訊息，通過回傳 null。
 */
function checkChannelPermissions(channel, member, me, { requirePolls = true } = {}) {
    if (!channel || !channel.isTextBased?.()) {
        return '目標頻道不是可發送訊息的文字頻道。';
    }
    const sendPerm = channel.isThread?.()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;

    if (member) {
        const userPerms = channel.permissionsFor(member);
        if (!userPerms?.has(PermissionFlagsBits.ViewChannel) || !userPerms?.has(sendPerm)) {
            return `你在 <#${channel.id}> 沒有檢視或發送訊息的權限，無法排程發送至該頻道。`;
        }
    }

    if (me) {
        const botPerms = channel.permissionsFor(me);
        const missing = [];
        if (!botPerms?.has(PermissionFlagsBits.ViewChannel)) missing.push('檢視頻道');
        if (!botPerms?.has(sendPerm)) missing.push(channel.isThread?.() ? '在討論串中傳送訊息' : '傳送訊息');
        if (!botPerms?.has(PermissionFlagsBits.AttachFiles)) missing.push('附加檔案');
        if (requirePolls && !botPerms?.has(PermissionFlagsBits.SendPolls)) missing.push('建立投票');
        if (missing.length) {
            return `機器人在 <#${channel.id}> 缺少以下權限：${missing.join('、')}。`;
        }
    }
    return null;
}

// ─────────────────────────────────────────────────────────────
// 建立、查詢與取消排程
// ─────────────────────────────────────────────────────────────

/**
 * 驗證並建立一筆排程投票（先下載驗證所有圖片，再寫入資料庫與本地目錄）。
 */
async function createScheduledPoll({
    guild,
    channel,
    creatorId,
    title,
    rawOptions, // [{ rawText, attachment, index }]
    durationHours,
    allowMultiselect,
    scheduledAtMs,
}) {
    const db = getDb();

    // 1. 基本欄位驗證
    const cleanTitle = sanitizeText(title, { allowNewlines: false });
    if (!cleanTitle) throw new Error('投票標題不能為空。');
    if (cleanTitle.length > MAX_TITLE_LEN) {
        throw new Error(`投票標題超過上限（${cleanTitle.length}/${MAX_TITLE_LEN} 字）。`);
    }

    if (!Number.isInteger(durationHours) || durationHours < MIN_DURATION_HOURS || durationHours > MAX_DURATION_HOURS) {
        throw new Error(`投票持續時間必須為 ${MIN_DURATION_HOURS} 至 ${MAX_DURATION_HOURS} 小時的整數。`);
    }

    if (!Array.isArray(rawOptions) || rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) {
        throw new Error(`投票選項數量必須介於 ${MIN_OPTIONS} 至 ${MAX_OPTIONS} 個之間。`);
    }

    // 2. 配額檢查（防磁碟／排程濫用）
    const guildPending = db.prepare(`SELECT COUNT(*) AS cnt FROM scheduled_poll WHERE guild_id = ? AND status IN ('pending', 'publishing')`)
        .get(guild.id).cnt;
    if (guildPending >= MAX_PENDING_PER_GUILD) {
        throw new Error(`此伺服器待執行的排程投票已達上限（${MAX_PENDING_PER_GUILD} 筆），請先取消不需要的排程。`);
    }
    const globalPending = db.prepare(`SELECT COUNT(*) AS cnt FROM scheduled_poll WHERE status IN ('pending', 'publishing')`)
        .get().cnt;
    if (globalPending >= MAX_PENDING_GLOBAL) {
        throw new Error('系統待執行的排程投票已達上限，請稍後再試。');
    }

    // 3. 解析選項與檢查重複名稱、單則訊息總字數上限
    const parsedOptions = [];
    const seenLabels = new Set();
    for (let i = 0; i < rawOptions.length; i++) {
        const item = rawOptions[i];
        const parsed = parseOptionText(item.rawText, item.index ?? (i + 1));
        if (parsed.error) throw new Error(parsed.error);
        const normKey = parsed.label.toLowerCase();
        if (seenLabels.has(normKey)) {
            throw new Error(`選項「${parsed.label}」重複，請確認各選項名稱不同。`);
        }
        seenLabels.add(normKey);
        parsedOptions.push({
            label: parsed.label,
            description: parsed.description,
            attachment: item.attachment || null,
            index: i + 1,
        });
    }
    const hasAnyDescription = parsedOptions.some(opt => Boolean(opt.description));
    if (hasAnyDescription) {
        const previewContent = formatShowcaseContent(parsedOptions);
        if (previewContent.length > MAX_MSG_LEN) {
            throw new Error(`所有選項與說明的總字數超過單則訊息上限（${previewContent.length}/${MAX_MSG_LEN} 字），請精簡部分選項說明後再試。`);
        }
    }

    // 4. 先於記憶體下載並以魔術位元組驗證所有圖片（任何一張失敗都不寫 DB／磁碟）
    const guildMaxPayload = Math.max(1024 * 1024, uploadLimit(guild) - PAYLOAD_OVERHEAD_BYTES);
    const perImageLimit = Math.min(MAX_IMAGE_BYTES, guildMaxPayload);
    const downloaded = [];
    let totalImageBytes = 0;

    for (const opt of parsedOptions) {
        if (!opt.attachment) {
            downloaded.push(null);
            continue;
        }
        const img = await downloadAndValidateAttachment(opt.attachment, opt.index, perImageLimit);
        totalImageBytes += img.size;
        if (totalImageBytes > guildMaxPayload) {
            const limitMb = (guildMaxPayload / (1024 * 1024)).toFixed(1);
            throw new Error(`所有選項圖片總大小超過此伺服器的單則訊息上傳上限（約 ${limitMb} MB），請壓縮圖片後重試。`);
        }
        downloaded.push(img);
    }

    // 5. 先寫入 'creating' 取得自增 ID，落盤圖片後再原子切為 'pending'（防寫檔中途崩潰留下不完整排程）
    const nowIso = new Date().toISOString();
    const initialOptions = parsedOptions.map((opt, i) => {
        const img = downloaded[i];
        if (!img) return { label: opt.label, description: opt.description, imageFile: null, attachmentName: null };
        const rand = crypto.randomBytes(8).toString('hex');
        return {
            label: opt.label,
            description: opt.description,
            imageFile: `opt_${i + 1}_${rand}.${img.ext}`,
            attachmentName: `opt_${i + 1}.${img.ext}`,
        };
    });

    const insertInfo = db.prepare(`
        INSERT INTO scheduled_poll (
            guild_id, channel_id, creator_id, title, options_json,
            duration_hours, allow_multiselect, scheduled_at, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'creating', ?)
    `).run(
        guild.id,
        channel.id,
        creatorId,
        cleanTitle,
        JSON.stringify(initialOptions),
        durationHours,
        allowMultiselect ? 1 : 0,
        scheduledAtMs,
        nowIso,
    );

    const pollId = Number(insertInfo.lastInsertRowid);
    try {
        const hasAnyImage = downloaded.some(Boolean);
        if (hasAnyImage) {
            const dir = assertSafePollDir(pollId);
            fs.mkdirSync(dir, { recursive: true });
            for (let i = 0; i < downloaded.length; i++) {
                if (!downloaded[i]) continue;
                const targetPath = resolveSafeImagePath(pollId, initialOptions[i].imageFile);
                fs.writeFileSync(targetPath, downloaded[i].buffer);
            }
        }
        db.prepare(`UPDATE scheduled_poll SET status = 'pending' WHERE id = ? AND status = 'creating'`).run(pollId);
    } catch (err) {
        cleanupPollImages(pollId);
        db.prepare(`DELETE FROM scheduled_poll WHERE id = ? AND status = 'creating'`).run(pollId);
        throw err;
    }

    // 立即更新排程計時器
    if (activeClient) armNextTimer(activeClient);

    return {
        id: pollId,
        title: cleanTitle,
        channelId: channel.id,
        scheduledAtMs,
        durationHours,
        allowMultiselect: Boolean(allowMultiselect),
        optionCount: initialOptions.length,
        imageCount: downloaded.filter(Boolean).length,
    };
}

/** 列出指定伺服器待執行的排程投票（僅限該伺服器，防跨伺服器查詢）。 */
function listPendingPolls(guildId) {
    const db = getDb();
    return db.prepare(`
        SELECT id, channel_id, creator_id, title, options_json, duration_hours, allow_multiselect, scheduled_at, status, created_at
        FROM scheduled_poll
        WHERE guild_id = ? AND status IN ('pending', 'publishing')
        ORDER BY scheduled_at ASC, id ASC
        LIMIT 25
    `).all(guildId);
}

/** 取消指定編號的待執行排程投票（限同伺服器且尚未開始發布），並立即清理圖片。 */
function cancelPoll(guildId, pollId) {
    if (!Number.isInteger(pollId) || pollId <= 0) return { ok: false, reason: 'invalid' };
    const db = getDb();
    const row = db.prepare(`SELECT id, status, poll_message_id, showcase_message_id FROM scheduled_poll WHERE id = ? AND guild_id = ?`)
        .get(pollId, guildId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.status !== 'pending' || row.poll_message_id || row.showcase_message_id) {
        return { ok: false, reason: 'not_pending', status: row.status };
    }
    const res = db.prepare(`
        UPDATE scheduled_poll
        SET status = 'cancelled'
        WHERE id = ? AND guild_id = ? AND status = 'pending' AND poll_message_id IS NULL AND showcase_message_id IS NULL
    `).run(pollId, guildId);
    if (res.changes === 0) return { ok: false, reason: 'not_pending' };

    cleanupPollImages(pollId);
    if (activeClient) armNextTimer(activeClient);
    return { ok: true };
}

// ─────────────────────────────────────────────────────────────
// 訊息與原生投票組裝
// ─────────────────────────────────────────────────────────────

/** 將各選項名稱與說明組合成純文字內容（不包 Embed）。 */
function formatShowcaseContent(options) {
    return options.map((opt, i) => {
        const prefix = `${NUMBER_EMOJIS[i] || `${i + 1}.`} **${opt.label}**`;
        return opt.description ? `${prefix}\n${opt.description}` : prefix;
    }).join('\n\n');
}

/**
 * 將已讀取的圖片附件陣列依單則訊息上限組裝成發送 payload 陣列（不使用 Embed）。
 * - 若同時有文字與圖片，正常情況下會合併於同一則訊息送出；若伺服器加成降等導致總檔過大才分批。
 * - 若無文字且無圖片，回傳空陣列。
 */
function buildAttachmentMessagePayloads(content, loadedFiles, maxPayloadBytes) {
    const text = content ? String(content).slice(0, MAX_MSG_LEN) : '';

    if (!loadedFiles || loadedFiles.length === 0) {
        if (!text) return [];
        return [{
            content: text,
        }];
    }

    const limit = Math.max(1024 * 1024, maxPayloadBytes || (10 * 1024 * 1024 - PAYLOAD_OVERHEAD_BYTES));
    const fileBatches = [];
    let curFiles = [];
    let curBytes = 0;

    for (const file of loadedFiles) {
        const wouldExceed = curFiles.length > 0 && (curFiles.length >= 10 || curBytes + file.size > limit);
        if (wouldExceed) {
            fileBatches.push(curFiles);
            curFiles = [];
            curBytes = 0;
        }
        curFiles.push(file.attachment);
        curBytes += file.size;
    }
    if (curFiles.length) fileBatches.push(curFiles);

    return fileBatches.map((files, idx) => ({
        content: idx === 0 && text ? text : undefined,
        files,
    }));
}

/**
 * 組裝「選項說明與直接附件圖片」訊息 payload（不使用 Embed）。
 * - 若所有選項都沒有填寫說明：不附加選項文字，只直接上傳圖片附件（若連圖片也沒有則不發第二則訊息）。
 * - 若任一選項有說明：列出所有選項與說明文字，並於同則訊息附上圖片。
 */
function buildShowcasePayloads(poll, options, maxPayloadBytes) {
    const loadedFiles = [];
    for (let idx = 0; idx < options.length; idx++) {
        const opt = options[idx];
        if (!opt.imageFile || !opt.attachmentName || !SAFE_ATTACHMENT_NAME_RE.test(opt.attachmentName)) {
            continue;
        }
        try {
            const fullPath = resolveSafeImagePath(poll.id, opt.imageFile);
            if (!fs.existsSync(fullPath)) {
                console.warn(`[scheduledPoll] 投票 #${poll.id} 選項 ${idx + 1} 圖片不存在：${opt.imageFile}`);
                continue;
            }
            const buf = fs.readFileSync(fullPath);
            loadedFiles.push({
                attachment: new Discord.AttachmentBuilder(buf, { name: opt.attachmentName }),
                size: buf.length,
            });
        } catch (err) {
            console.warn(`[scheduledPoll] 投票 #${poll.id} 讀取圖片失敗：`, err.message);
        }
    }

    const hasAnyDescription = options.some(opt => Boolean(opt.description));
    const content = hasAnyDescription ? formatShowcaseContent(options) : '';
    return buildAttachmentMessagePayloads(content, loadedFiles, maxPayloadBytes);
}

/** 組裝 Discord 原生投票 payload（持續 h 小時）。 */
function buildPollPayload(poll, options) {
    return {
        poll: {
            question: { text: poll.title },
            answers: options.map((opt, idx) => ({
                text: opt.label,
                emoji: NUMBER_EMOJIS[idx],
            })),
            duration: poll.duration_hours,
            allowMultiselect: Boolean(poll.allow_multiselect),
            layoutType: Discord.PollLayoutType.Default,
        },
    };
}

// ─────────────────────────────────────────────────────────────
// 排程執行、崩潰恢復與重試
// ─────────────────────────────────────────────────────────────

function isPermanentError(err) {
    if (!err) return false;
    if (PERMANENT_DISCORD_CODES.has(err.code)) return true;
    if (err.permanent) return true;
    return false;
}

async function notifyFailure(client, row, reason) {
    const cleanReason = sanitizeText(reason, { allowNewlines: false }).slice(0, 300);
    console.error(`[scheduledPoll] 排程投票 #${row.id} 發布失敗：${cleanReason}`);
    try {
        notify.log(`⚠️ 排程投票 #${row.id}（頻道 <#${row.channel_id}>）發布失敗：${cleanReason}`);
    } catch { /* ignore */ }
    try {
        const creator = await client.users.fetch(row.creator_id);
        await creator.send({
            content: `⚠️ 你排程的投票 **#${row.id}**（${sanitizeSummary(row.title, 60)}）在 <#${row.channel_id}> 發布失敗：\n${cleanReason}`,
            allowedMentions: { parse: [] },
        });
    } catch { /* 關閉私訊時忽略 */ }
}

/**
 * 執行單筆排程投票（先發原生投票，再發選項說明與圖片附件；具備崩潰冪等保護，避免重複洗版）。
 */
async function executePoll(client, row, { alreadyClaimed = false } = {}) {
    const db = getDb();
    if (!alreadyClaimed) {
        const claim = db.prepare(`UPDATE scheduled_poll SET status = 'publishing' WHERE id = ? AND status = 'pending'`)
            .run(row.id);
        if (claim.changes === 0) return;
    }

    // 重讀最新狀態（確認 poll_message_id / showcase_message_id）
    const fresh = db.prepare(`SELECT * FROM scheduled_poll WHERE id = ?`).get(row.id);
    if (!fresh) return;
    if (fresh.poll_message_id && fresh.showcase_message_id) {
        db.prepare(`UPDATE scheduled_poll SET status = 'published', published_at = COALESCE(published_at, ?) WHERE id = ?`)
            .run(new Date().toISOString(), fresh.id);
        cleanupPollImages(fresh.id);
        return;
    }

    let options;
    try {
        options = JSON.parse(fresh.options_json);
    } catch {
        const err = new Error('投票選項資料損毀。');
        err.permanent = true;
        return handleExecuteError(client, fresh, err);
    }

    try {
        const guild = await client.guilds.fetch(fresh.guild_id).catch(() => null);
        if (!guild) {
            const err = new Error('找不到目標伺服器（機器人可能已離開該伺服器）。');
            err.permanent = true;
            throw err;
        }
        const channel = await guild.channels.fetch(fresh.channel_id).catch(() => null);
        if (!channel || channel.guildId !== fresh.guild_id || !channel.isTextBased?.()) {
            const err = new Error('找不到目標頻道或頻道類型不支援發送投票。');
            err.permanent = true;
            throw err;
        }

        const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
        const permErr = checkChannelPermissions(channel, null, me);
        if (permErr) {
            const err = new Error(permErr);
            err.permanent = true;
            throw err;
        }

        // 若討論串已封存，嘗試解除封存再送
        if (channel.isThread?.() && channel.archived) {
            await channel.setArchived(false).catch(() => {});
        }

        // Step 1：先發送持續 h 小時的原生投票（若崩潰前已發過則略過）
        if (!fresh.poll_message_id) {
            const pollMsg = await channel.send(buildPollPayload(fresh, options));
            db.prepare(`UPDATE scheduled_poll SET poll_message_id = ? WHERE id = ?`)
                .run(pollMsg.id, fresh.id);
            fresh.poll_message_id = pollMsg.id;
        }

        // Step 2：再發送「選項說明與直接附件圖片」訊息（不使用 Embed；若崩潰前已發過則略過）
        if (!fresh.showcase_message_id) {
            const maxBytes = Math.max(1024 * 1024, uploadLimit(guild) - PAYLOAD_OVERHEAD_BYTES);
            const payloads = buildShowcasePayloads(fresh, options, maxBytes);
            let firstShowcaseId = null;
            for (const payload of payloads) {
                const sent = await channel.send(payload);
                firstShowcaseId ??= sent.id;
            }
            if (firstShowcaseId) {
                db.prepare(`UPDATE scheduled_poll SET showcase_message_id = ? WHERE id = ?`)
                    .run(firstShowcaseId, fresh.id);
                fresh.showcase_message_id = firstShowcaseId;
            }
        }

        // Step 3：兩則皆完成後標記已發布並立即刪除本地暫存圖片
        db.prepare(`
            UPDATE scheduled_poll
            SET status = 'published', published_at = ?, error_message = NULL
            WHERE id = ?
        `).run(new Date().toISOString(), fresh.id);

        cleanupPollImages(fresh.id);
        console.log(`[scheduledPoll] 排程投票 #${fresh.id} 已發布至頻道 ${fresh.channel_id}（時長 ${fresh.duration_hours}h）`);
    } catch (err) {
        await handleExecuteError(client, fresh, err);
    }
}

async function handleExecuteError(client, row, err) {
    const db = getDb();
    const message = String(err?.message || err);
    const permanent = isPermanentError(err);
    const nextRetry = (row.retry_count || 0) + 1;

    if (permanent || nextRetry > MAX_TRANSIENT_RETRIES) {
        db.prepare(`
            UPDATE scheduled_poll
            SET status = 'failed', error_message = ?, retry_count = ?
            WHERE id = ?
        `).run(message.slice(0, 500), nextRetry, row.id);
        cleanupPollImages(row.id);
        await notifyFailure(client, row, message);
        return;
    }

    // 暫時性錯誤（網路中斷／5xx）：指數退避重試，保留圖片
    const backoffMs = RETRY_BASE_MS * (2 ** (nextRetry - 1));
    db.prepare(`
        UPDATE scheduled_poll
        SET status = 'pending', scheduled_at = ?, retry_count = ?, error_message = ?
        WHERE id = ?
    `).run(Date.now() + backoffMs, nextRetry, message.slice(0, 500), row.id);
    console.warn(`[scheduledPoll] 排程投票 #${row.id} 暫時失敗（第 ${nextRetry} 次），${Math.round(backoffMs / 1000)} 秒後重試：${message}`);
}

/** 掃描所有已到期的待發布排程（無論離線多久，上線後一律立即補發）。 */
async function processDuePolls(client) {
    if (sweeping) return;
    sweeping = true;
    try {
        const db = getDb();
        while (true) {
            const due = db.prepare(`
                SELECT * FROM scheduled_poll
                WHERE status = 'pending' AND scheduled_at <= ?
                ORDER BY scheduled_at ASC, id ASC
                LIMIT 10
            `).all(Date.now());
            if (due.length === 0) break;
            for (const row of due) {
                await executePoll(client, row);
            }
        }
    } catch (err) {
        console.error('[scheduledPoll] 排程掃描發生錯誤：', err);
        try { notify.error('排程投票掃描發生錯誤', err); } catch { /* ignore */ }
    } finally {
        sweeping = false;
        armNextTimer(client);
    }
}

/** 為下一筆最近到期（1 小時內）的排程安排精準 setTimeout，避免 32-bit 溢位。 */
function armNextTimer(client) {
    if (nextTimeoutHandle) {
        clearTimeout(nextTimeoutHandle);
        nextTimeoutHandle = null;
    }
    const db = getDb();
    const next = db.prepare(`
        SELECT scheduled_at FROM scheduled_poll
        WHERE status = 'pending'
        ORDER BY scheduled_at ASC
        LIMIT 1
    `).get();
    if (!next) return;

    const delay = Math.max(0, next.scheduled_at - Date.now());
    if (delay > MAX_TIMEOUT_MS) return; // 由保底 interval 接手
    nextTimeoutHandle = setTimeout(() => {
        nextTimeoutHandle = null;
        processDuePolls(client);
    }, delay);
    nextTimeoutHandle.unref?.();
}

/**
 * 啟動排程投票引擎（clientReady 後呼叫）：
 * 1. 清除異常中斷的 creating 殘留紀錄
 * 2. 恢復上次重啟時停在 publishing 的任務
 * 3. 清理孤兒圖片目錄
 * 4. 立即補發所有已過期的 pending 排程
 * 5. 啟動保底輪詢與精準計時器
 */
async function start(client) {
    activeClient = client;
    const db = getDb();

    // 1. 清除未完成建立的殘留紀錄
    const staleCutoff = new Date(Date.now() - STALE_CREATING_MS).toISOString();
    const staleRows = db.prepare(`SELECT id FROM scheduled_poll WHERE status = 'creating' AND created_at < ?`).all(staleCutoff);
    for (const r of staleRows) {
        cleanupPollImages(r.id);
        db.prepare(`DELETE FROM scheduled_poll WHERE id = ?`).run(r.id);
    }

    // 2. 恢復發布途中因機器人意外下線而中斷的任務
    const stuck = db.prepare(`SELECT * FROM scheduled_poll WHERE status = 'publishing' ORDER BY scheduled_at ASC, id ASC`).all();
    for (const row of stuck) {
        console.log(`[scheduledPoll] 恢復中斷的排程投票 #${row.id}（poll=${row.poll_message_id ? '已送' : '未送'}，showcase=${row.showcase_message_id ? '已送' : '未送'}）`);
        await executePoll(client, row, { alreadyClaimed: true });
    }

    // 3. 清理不再需要的殘留圖片目錄
    cleanupOrphanImages();

    // 4. 立即補發所有已過期的待發布投票
    await processDuePolls(client);

    // 5. 保底輪詢
    if (!intervalHandle) {
        intervalHandle = setInterval(() => processDuePolls(client), TICK_INTERVAL_MS);
        intervalHandle.unref?.();
    }
    console.log('[scheduledPoll] 排程投票引擎已啟動。');
}

function stop() {
    if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
    if (nextTimeoutHandle) { clearTimeout(nextTimeoutHandle); nextTimeoutHandle = null; }
    activeClient = null;
}

module.exports = {
    // 生命週期
    start,
    stop,
    processDuePolls,
    // 業務操作
    createScheduledPoll,
    listPendingPolls,
    cancelPoll,
    canManagePolls,
    checkChannelPermissions,
    cleanupPollImages,
    cleanupOrphanImages,
    // 純函式與常數（供指令、排程訊息模組與測試共用）
    sanitizeText,
    sanitizeSummary,
    parseOptionText,
    parseScheduleTime,
    detectImageFormat,
    validateDiscordAttachmentUrl,
    uploadLimit,
    downloadAndValidateAttachment,
    isPermanentError,
    resolveSafeImagePath,
    buildAttachmentMessagePayloads,
    buildShowcasePayloads,
    buildPollPayload,
    ensureSchema,
    IMAGE_ROOT,
    MIN_OPTIONS,
    MAX_OPTIONS,
    MAX_TITLE_LEN,
    MAX_LABEL_LEN,
    MAX_DESC_LEN,
    MAX_MSG_LEN,
    MIN_DURATION_HOURS,
    MAX_DURATION_HOURS,
    MAX_PENDING_PER_GUILD,
    MAX_PENDING_GLOBAL,
    MAX_IMAGE_BYTES,
    PAYLOAD_OVERHEAD_BYTES,
    TICK_INTERVAL_MS,
    MAX_TIMEOUT_MS,
    STALE_CREATING_MS,
    MAX_TRANSIENT_RETRIES,
    RETRY_BASE_MS,
    NUMBER_EMOJIS,
};
