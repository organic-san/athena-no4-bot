const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Discord = require('discord.js');
const DB = require('./database.js');
const notify = require('./notify.js');
const sp = require('./scheduledPoll.js');
require('dotenv').config();

// 排程訊息系統（/timer-message）：
// 共用 scheduledPoll 的時間解析、權限檢查、圖片安全下載驗證（SSRF 白名單＋魔術位元組）、
// 單則訊息附件打包傳送（無 Embed）、離線重啟自動補發與發送後自動清理圖片機制。

const IMAGE_ROOT = path.resolve(
    process.env.TIMER_MESSAGE_IMAGE_DIR || path.join(path.dirname(sp.IMAGE_ROOT), 'timer_message_images'),
);
const MAX_IMAGES = 10; // Discord 單則訊息附件上限
const SAFE_IMAGE_FILE_RE = /^img_(?:[1-9]|10)_[0-9a-f]{16}\.(?:png|jpg|gif|webp)$/;
const SAFE_ATTACHMENT_NAME_RE = /^img_(?:[1-9]|10)\.(?:png|jpg|gif|webp)$/;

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
    db.prepare(`CREATE TABLE IF NOT EXISTS scheduled_message (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        creator_id TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        images_json TEXT NOT NULL DEFAULT '[]',
        scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        message_id TEXT,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        published_at TEXT
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_scheduled_message_status_time
        ON scheduled_message (status, scheduled_at)`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_scheduled_message_guild_status
        ON scheduled_message (guild_id, status, scheduled_at)`).run();
}

let activeClient = null;
let intervalHandle = null;
let nextTimeoutHandle = null;
let sweeping = false;

// ─────────────────────────────────────────────────────────────
// 本地圖片暫存管理（與 scheduledPoll 相同的路徑邊界防護與清理機制）
// ─────────────────────────────────────────────────────────────

function assertSafeMsgDir(msgId) {
    if (!Number.isInteger(msgId) || msgId <= 0) {
        throw new Error('無效的排程訊息編號。');
    }
    const dir = path.resolve(IMAGE_ROOT, String(msgId));
    if (!dir.startsWith(IMAGE_ROOT + path.sep)) {
        throw new Error('圖片目錄路徑超出安全邊界。');
    }
    return dir;
}

function resolveSafeImagePath(msgId, fileName) {
    if (typeof fileName !== 'string' || !SAFE_IMAGE_FILE_RE.test(fileName)) {
        throw new Error('無效的圖片檔名。');
    }
    const dir = assertSafeMsgDir(msgId);
    const full = path.resolve(dir, fileName);
    if (!full.startsWith(dir + path.sep)) {
        throw new Error('圖片檔案路徑超出安全邊界。');
    }
    return full;
}

function cleanupMessageImages(msgId) {
    try {
        const dir = assertSafeMsgDir(msgId);
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    } catch (err) {
        console.warn(`[scheduledMessage] 清理排程訊息 #${msgId} 圖片目錄失敗：`, err.message);
    }
}

function cleanupOrphanImages() {
    if (!fs.existsSync(IMAGE_ROOT)) return;
    const db = getDb();
    const activeIds = new Set(
        db.prepare(`SELECT id FROM scheduled_message WHERE status IN ('pending', 'publishing')`)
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
            cleanupMessageImages(Number(entry.name));
            console.log(`[scheduledMessage] 已清理孤兒圖片目錄 #${entry.name}`);
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 建立、查詢與取消排程訊息
// ─────────────────────────────────────────────────────────────

async function createScheduledMessage({
    guild,
    channel,
    creatorId,
    content,
    attachments, // [{ attachment, index }]
    scheduledAtMs,
}) {
    const db = getDb();

    const cleanContent = sp.sanitizeText(content ?? '', { allowNewlines: true });
    if (cleanContent.length > sp.MAX_MSG_LEN) {
        throw new Error(`訊息內容超過上限（${cleanContent.length}/${sp.MAX_MSG_LEN} 字）。`);
    }

    const list = Array.isArray(attachments) ? attachments.filter(x => x && x.attachment) : [];
    if (!cleanContent && list.length === 0) {
        throw new Error('請至少提供訊息內容或一張圖片。');
    }
    if (list.length > MAX_IMAGES) {
        throw new Error(`最多只能附帶 ${MAX_IMAGES} 張圖片。`);
    }

    // 配額檢查（防磁碟／排程濫用）
    const guildPending = db.prepare(`SELECT COUNT(*) AS cnt FROM scheduled_message WHERE guild_id = ? AND status IN ('pending', 'publishing')`)
        .get(guild.id).cnt;
    if (guildPending >= sp.MAX_PENDING_PER_GUILD) {
        throw new Error(`此伺服器待執行的排程訊息已達上限（${sp.MAX_PENDING_PER_GUILD} 筆），請先取消不需要的排程。`);
    }
    const globalPending = db.prepare(`SELECT COUNT(*) AS cnt FROM scheduled_message WHERE status IN ('pending', 'publishing')`)
        .get().cnt;
    if (globalPending >= sp.MAX_PENDING_GLOBAL) {
        throw new Error('系統待執行的排程訊息已達上限，請稍後再試。');
    }

    // 共用 scheduledPoll 的圖片下載、白名單防 SSRF 與魔術位元組驗證
    const guildMaxPayload = Math.max(1024 * 1024, sp.uploadLimit(guild) - sp.PAYLOAD_OVERHEAD_BYTES);
    const perImageLimit = Math.min(sp.MAX_IMAGE_BYTES, guildMaxPayload);
    const downloaded = [];
    let totalImageBytes = 0;

    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const img = await sp.downloadAndValidateAttachment(item.attachment, `圖片 ${item.index ?? (i + 1)}`, perImageLimit);
        totalImageBytes += img.size;
        if (totalImageBytes > guildMaxPayload) {
            const limitMb = (guildMaxPayload / (1024 * 1024)).toFixed(1);
            throw new Error(`所有圖片總大小超過此伺服器的單則訊息上傳上限（約 ${limitMb} MB），請壓縮圖片後重試。`);
        }
        downloaded.push(img);
    }

    const nowIso = new Date().toISOString();
    const imageMeta = downloaded.map((img, i) => {
        const rand = crypto.randomBytes(8).toString('hex');
        return {
            imageFile: `img_${i + 1}_${rand}.${img.ext}`,
            attachmentName: `img_${i + 1}.${img.ext}`,
        };
    });

    const insertInfo = db.prepare(`
        INSERT INTO scheduled_message (
            guild_id, channel_id, creator_id, content, images_json,
            scheduled_at, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'creating', ?)
    `).run(
        guild.id,
        channel.id,
        creatorId,
        cleanContent,
        JSON.stringify(imageMeta),
        scheduledAtMs,
        nowIso,
    );

    const msgId = Number(insertInfo.lastInsertRowid);
    try {
        if (downloaded.length > 0) {
            const dir = assertSafeMsgDir(msgId);
            fs.mkdirSync(dir, { recursive: true });
            for (let i = 0; i < downloaded.length; i++) {
                const targetPath = resolveSafeImagePath(msgId, imageMeta[i].imageFile);
                fs.writeFileSync(targetPath, downloaded[i].buffer);
            }
        }
        db.prepare(`UPDATE scheduled_message SET status = 'pending' WHERE id = ? AND status = 'creating'`).run(msgId);
    } catch (err) {
        cleanupMessageImages(msgId);
        db.prepare(`DELETE FROM scheduled_message WHERE id = ? AND status = 'creating'`).run(msgId);
        throw err;
    }

    if (activeClient) armNextTimer(activeClient);

    return {
        id: msgId,
        channelId: channel.id,
        content: cleanContent,
        scheduledAtMs,
        imageCount: downloaded.length,
    };
}

function listPendingMessages(guildId) {
    const db = getDb();
    return db.prepare(`
        SELECT id, channel_id, creator_id, content, images_json, scheduled_at, status, created_at
        FROM scheduled_message
        WHERE guild_id = ? AND status IN ('pending', 'publishing')
        ORDER BY scheduled_at ASC, id ASC
        LIMIT 25
    `).all(guildId);
}

function cancelMessage(guildId, msgId) {
    if (!Number.isInteger(msgId) || msgId <= 0) return { ok: false, reason: 'invalid' };
    const db = getDb();
    const row = db.prepare(`SELECT id, status, message_id FROM scheduled_message WHERE id = ? AND guild_id = ?`)
        .get(msgId, guildId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.status !== 'pending' || row.message_id) {
        return { ok: false, reason: 'not_pending', status: row.status };
    }
    const res = db.prepare(`
        UPDATE scheduled_message
        SET status = 'cancelled'
        WHERE id = ? AND guild_id = ? AND status = 'pending' AND message_id IS NULL
    `).run(msgId, guildId);
    if (res.changes === 0) return { ok: false, reason: 'not_pending' };

    cleanupMessageImages(msgId);
    if (activeClient) armNextTimer(activeClient);
    return { ok: true };
}

// ─────────────────────────────────────────────────────────────
// 訊息組裝、排程執行與崩潰恢復
// ─────────────────────────────────────────────────────────────

function buildMessagePayloads(row, images, maxPayloadBytes) {
    const loadedFiles = [];
    for (let idx = 0; idx < images.length; idx++) {
        const img = images[idx];
        if (!img?.imageFile || !img?.attachmentName || !SAFE_ATTACHMENT_NAME_RE.test(img.attachmentName)) {
            continue;
        }
        try {
            const fullPath = resolveSafeImagePath(row.id, img.imageFile);
            if (!fs.existsSync(fullPath)) {
                console.warn(`[scheduledMessage] 排程訊息 #${row.id} 圖片 ${idx + 1} 不存在：${img.imageFile}`);
                continue;
            }
            const buf = fs.readFileSync(fullPath);
            loadedFiles.push({
                attachment: new Discord.AttachmentBuilder(buf, { name: img.attachmentName }),
                size: buf.length,
            });
        } catch (err) {
            console.warn(`[scheduledMessage] 排程訊息 #${row.id} 讀取圖片失敗：`, err.message);
        }
    }
    return sp.buildAttachmentMessagePayloads(row.content, loadedFiles, maxPayloadBytes);
}

async function notifyFailure(client, row, reason) {
    const cleanReason = sp.sanitizeText(reason, { allowNewlines: false }).slice(0, 300);
    console.error(`[scheduledMessage] 排程訊息 #${row.id} 發布失敗：${cleanReason}`);
    try {
        notify.log(`⚠️ 排程訊息 #${row.id}（頻道 <#${row.channel_id}>）發布失敗：${cleanReason}`);
    } catch { /* ignore */ }
    try {
        const creator = await client.users.fetch(row.creator_id);
        const preview = row.content ? `（${sp.sanitizeSummary(row.content, 40)}）` : '（純圖片訊息）';
        await creator.send({
            content: `⚠️ 你排程的訊息 **#${row.id}**${preview}在 <#${row.channel_id}> 發布失敗：\n${cleanReason}`,
            allowedMentions: { parse: [] },
        });
    } catch { /* 關閉私訊時忽略 */ }
}

async function executeMessage(client, row, { alreadyClaimed = false } = {}) {
    const db = getDb();
    if (!alreadyClaimed) {
        const claim = db.prepare(`UPDATE scheduled_message SET status = 'publishing' WHERE id = ? AND status = 'pending'`)
            .run(row.id);
        if (claim.changes === 0) return;
    }

    const fresh = db.prepare(`SELECT * FROM scheduled_message WHERE id = ?`).get(row.id);
    if (!fresh) return;
    if (fresh.message_id) {
        db.prepare(`UPDATE scheduled_message SET status = 'published', published_at = COALESCE(published_at, ?) WHERE id = ?`)
            .run(new Date().toISOString(), fresh.id);
        cleanupMessageImages(fresh.id);
        return;
    }

    let images;
    try {
        images = JSON.parse(fresh.images_json || '[]');
    } catch {
        const err = new Error('排程圖片資料損毀。');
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
            const err = new Error('找不到目標頻道或頻道類型不支援發送訊息。');
            err.permanent = true;
            throw err;
        }

        const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
        const permErr = sp.checkChannelPermissions(channel, null, me, { requirePolls: false });
        if (permErr) {
            const err = new Error(permErr);
            err.permanent = true;
            throw err;
        }

        if (channel.isThread?.() && channel.archived) {
            await channel.setArchived(false).catch(() => {});
        }

        const maxBytes = Math.max(1024 * 1024, sp.uploadLimit(guild) - sp.PAYLOAD_OVERHEAD_BYTES);
        const payloads = buildMessagePayloads(fresh, images, maxBytes);
        if (payloads.length === 0) {
            const err = new Error('沒有可發送的文字或圖片內容（暫存圖片可能已遺失）。');
            err.permanent = true;
            throw err;
        }

        let firstMsgId = null;
        for (const payload of payloads) {
            const sent = await channel.send(payload);
            firstMsgId ??= sent.id;
        }

        db.prepare(`
            UPDATE scheduled_message
            SET status = 'published', message_id = ?, published_at = ?, error_message = NULL
            WHERE id = ?
        `).run(firstMsgId, new Date().toISOString(), fresh.id);

        cleanupMessageImages(fresh.id);
        console.log(`[scheduledMessage] 排程訊息 #${fresh.id} 已發布至頻道 ${fresh.channel_id}`);
    } catch (err) {
        await handleExecuteError(client, fresh, err);
    }
}

async function handleExecuteError(client, row, err) {
    const db = getDb();
    const message = String(err?.message || err);
    const permanent = sp.isPermanentError(err);
    const nextRetry = (row.retry_count || 0) + 1;

    if (permanent || nextRetry > sp.MAX_TRANSIENT_RETRIES) {
        db.prepare(`
            UPDATE scheduled_message
            SET status = 'failed', error_message = ?, retry_count = ?
            WHERE id = ?
        `).run(message.slice(0, 500), nextRetry, row.id);
        cleanupMessageImages(row.id);
        await notifyFailure(client, row, message);
        return;
    }

    const backoffMs = sp.RETRY_BASE_MS * (2 ** (nextRetry - 1));
    db.prepare(`
        UPDATE scheduled_message
        SET status = 'pending', scheduled_at = ?, retry_count = ?, error_message = ?
        WHERE id = ?
    `).run(Date.now() + backoffMs, nextRetry, message.slice(0, 500), row.id);
    console.warn(`[scheduledMessage] 排程訊息 #${row.id} 暫時失敗（第 ${nextRetry} 次），${Math.round(backoffMs / 1000)} 秒後重試：${message}`);
}

async function processDueMessages(client) {
    if (sweeping) return;
    sweeping = true;
    try {
        const db = getDb();
        while (true) {
            const due = db.prepare(`
                SELECT * FROM scheduled_message
                WHERE status = 'pending' AND scheduled_at <= ?
                ORDER BY scheduled_at ASC, id ASC
                LIMIT 10
            `).all(Date.now());
            if (due.length === 0) break;
            for (const row of due) {
                await executeMessage(client, row);
            }
        }
    } catch (err) {
        console.error('[scheduledMessage] 排程掃描發生錯誤：', err);
        try { notify.error('排程訊息掃描發生錯誤', err); } catch { /* ignore */ }
    } finally {
        sweeping = false;
        armNextTimer(client);
    }
}

function armNextTimer(client) {
    if (nextTimeoutHandle) {
        clearTimeout(nextTimeoutHandle);
        nextTimeoutHandle = null;
    }
    const db = getDb();
    const next = db.prepare(`
        SELECT scheduled_at FROM scheduled_message
        WHERE status = 'pending'
        ORDER BY scheduled_at ASC
        LIMIT 1
    `).get();
    if (!next) return;

    const delay = Math.max(0, next.scheduled_at - Date.now());
    if (delay > sp.MAX_TIMEOUT_MS) return;
    nextTimeoutHandle = setTimeout(() => {
        nextTimeoutHandle = null;
        processDueMessages(client);
    }, delay);
    nextTimeoutHandle.unref?.();
}

async function start(client) {
    activeClient = client;
    const db = getDb();

    // 1. 清除未完成建立的殘留紀錄
    const staleCutoff = new Date(Date.now() - sp.STALE_CREATING_MS).toISOString();
    const staleRows = db.prepare(`SELECT id FROM scheduled_message WHERE status = 'creating' AND created_at < ?`).all(staleCutoff);
    for (const r of staleRows) {
        cleanupMessageImages(r.id);
        db.prepare(`DELETE FROM scheduled_message WHERE id = ?`).run(r.id);
    }

    // 2. 恢復發布途中因機器人意外下線而中斷的任務
    const stuck = db.prepare(`SELECT * FROM scheduled_message WHERE status = 'publishing' ORDER BY scheduled_at ASC, id ASC`).all();
    for (const row of stuck) {
        console.log(`[scheduledMessage] 恢復中斷的排程訊息 #${row.id}`);
        await executeMessage(client, row, { alreadyClaimed: true });
    }

    // 3. 清理孤兒圖片目錄
    cleanupOrphanImages();

    // 4. 立即補發所有已過期的待發布訊息
    await processDueMessages(client);

    // 5. 保底輪詢
    if (!intervalHandle) {
        intervalHandle = setInterval(() => processDueMessages(client), sp.TICK_INTERVAL_MS);
        intervalHandle.unref?.();
    }
    console.log('[scheduledMessage] 排程訊息引擎已啟動。');
}

function stop() {
    if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
    if (nextTimeoutHandle) { clearTimeout(nextTimeoutHandle); nextTimeoutHandle = null; }
    activeClient = null;
}

module.exports = {
    start,
    stop,
    processDueMessages,
    createScheduledMessage,
    listPendingMessages,
    cancelMessage,
    cleanupMessageImages,
    cleanupOrphanImages,
    resolveSafeImagePath,
    buildMessagePayloads,
    ensureSchema,
    IMAGE_ROOT,
    MAX_IMAGES,
};
