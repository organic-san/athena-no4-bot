const DB = require('./utility/database.js');
require('dotenv').config();

module.exports = () => {
    console.log('Creating database...');
    const db = DB.getConnection();

    db.prepare(`CREATE TABLE IF NOT EXISTS user (
        id TEXT PRIMARY KEY,
        name TEXT
    )`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS daily_usage (
        date TEXT,
        user_id TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost REAL DEFAULT 0,
        request_count INTEGER DEFAULT 0,
        PRIMARY KEY (date, user_id),
        FOREIGN KEY (user_id) REFERENCES user(id)
    );`).run();

    // 聊天觸發頻道（per-guild，可多個；與審核系統分離）
    db.prepare(`CREATE TABLE IF NOT EXISTS gpt_channel (
        guild_id TEXT,
        channel_id TEXT,
        PRIMARY KEY (guild_id, channel_id)
    )`).run();

    // 日程預告：已看過的官方公告（revision 用於偵測修改）與待審核草稿
    db.prepare(`CREATE TABLE IF NOT EXISTS schedule_seen (
        source TEXT,
        article_id TEXT,
        revision TEXT,
        PRIMARY KEY (source, article_id)
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS schedule_draft (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT,
        data TEXT,
        status TEXT,
        created_at TEXT,
        decided_by TEXT,
        review_channel_id TEXT,
        review_message_id TEXT
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS schedule_monthly_sent (
        month_key TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        message_id TEXT,
        sent_at TEXT
    )`).run();

    // 排程投票：持久化投票設定與發布狀態（支援離線重啟恢復與圖片清理）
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

    // 排程訊息（/timer-message）：持久化訊息與暫存圖片狀態（支援離線重啟恢復與圖片清理）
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

    // 伺服器規則頻道（per-guild 一個，供 AI 讀取規則）
    db.prepare(`CREATE TABLE IF NOT EXISTS gpt_rules_channel (
        guild_id TEXT PRIMARY KEY,
        channel_id TEXT
    )`).run();

    // ── 社群安全與審核系統 ──
    // 檢舉紀錄（長期保存，僅存 metadata 與 Discord 物件 ID，不存訊息原文）
    db.prepare(`CREATE TABLE IF NOT EXISTS report (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT,
        reporter_id TEXT,
        target_user_id TEXT,
        target_msg_id TEXT,
        channel_id TEXT,
        thread_id TEXT,
        thread_evidence_msg_id TEXT,
        status TEXT DEFAULT 'open',
        punishment_id INTEGER,
        created_at TEXT,
        closed_at TEXT
    );`).run();

    // 處分紀錄（含已撤銷，永久保存）
    db.prepare(`CREATE TABLE IF NOT EXISTS punishment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT,
        target_user_id TEXT,
        type TEXT,
        duration_min INTEGER,
        reason TEXT,
        evidence_msg_id TEXT,
        source TEXT,
        executor_id TEXT,
        revoked INTEGER DEFAULT 0,
        revoked_at TEXT,
        created_at TEXT
    );`).run();

    // per-guild 設定（單列多欄）
    db.prepare(`CREATE TABLE IF NOT EXISTS mod_config (
        guild_id TEXT PRIMARY KEY,
        admin_notify_channel_id TEXT,
        admin_role_id TEXT,
        punish_channel_id TEXT,
        report_thread_parent_id TEXT,
        detection_enabled INTEGER DEFAULT 0,
        detection_mute_min INTEGER DEFAULT 10,
        context_before INTEGER DEFAULT 20,
        context_after INTEGER DEFAULT 5,
        report_rate_limit TEXT DEFAULT '5/5'
    );`).run();

    // 違規過多自動處分規則（一伺服器多條）
    db.prepare(`CREATE TABLE IF NOT EXISTS mod_escalation_rule (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT,
        window_hours INTEGER,
        warn_threshold INTEGER,
        action TEXT,
        duration_min INTEGER
    );`).run();
}