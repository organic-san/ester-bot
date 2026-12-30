const crypto = require('crypto');
const DB = require('./database.js');
const { localISOTime } = require('./textModule.js');
require('dotenv').config();

/**
 * 按日使用統計。
 *
 * kind 的意義:
 *   config   設定: 調整機器人在伺服器內的行為，例如 earthquake、levels/open
 *   use      使用: 成員主動使用功能，例如 timer/set、levels/rank
 *   trigger  觸發: 設定完成後由機器人自動執行，例如歡迎訊息、關鍵字回覆、計時器到期
 *   error    執行失敗的指令，或開啟後送不出去的訊息
 *   activity 伺服器本身的活動，例如訊息數、發言人數
 *   enabled  當天各功能開啟中的伺服器數
 *
 * guildId 為空字串代表全域數值；estimated = 1 代表由舊備份推算。
 */

const DAY = 24 * 60 * 60 * 1000;
const TIMEZONE_OFFSET = 8 * 60 * 60 * 1000; // 以台灣時間換日
const ACTIVE_DAYS = 30;

const CONFIG_COMMANDS = ['welcome-message', 'auto-reply', 'earthquake', 'level-roles'];
const CONFIG_SUBCOMMANDS = [
    'levels/open', 'levels/close', 'levels/reset', 'levels/level-up-react', 'levels/show', 'levels/no-dm'
];

const KEY_SEPARATOR = '\n';

/**
 * 尚未寫入資料庫的次數 (key: 日期、伺服器、kind、metric)
 * @type {Map<string, number>}
 */
const pendingCounts = new Map();

/**
 * 當日各伺服器的發言者，只存在記憶體，資料庫僅保存人數
 * @type {Map<string, Set<string>>}
 */
const speakers = new Map();
const changedSpeakers = new Set();

function dayOf(timestamp) {
    return new Date(timestamp + TIMEZONE_OFFSET).toISOString().slice(0, 10);
}

function increaseBy(guildId, kind, metric, count) {
    const key = [dayOf(Date.now()), guildId, kind, metric].join(KEY_SEPARATOR);
    pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + count);
}

function deleteKeysOfGuild(collection, guildId) {
    for (const key of collection.keys()) {
        if (key.split(KEY_SEPARATOR)[1] === guildId) collection.delete(key);
    }
}

module.exports = {
    ACTIVE_DAYS,
    dayOf,

    /**
     * @param {import('better-sqlite3').Database} db
     */
    createTables(db) {
        // 主鍵以日期排序: 報表只需讀取指定期間，不必掃描全表
        db.exec(`
            CREATE TABLE IF NOT EXISTS usage_daily (
                day TEXT NOT NULL,
                guildId TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('config', 'use', 'trigger', 'error', 'activity', 'enabled')),
                metric TEXT NOT NULL,
                estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0, 1)),
                count INTEGER NOT NULL,
                PRIMARY KEY (estimated, day, guildId, kind, metric)
            ) WITHOUT ROWID;

            CREATE TABLE IF NOT EXISTS guild_relation (
                guildId TEXT PRIMARY KEY,
                relation TEXT NOT NULL CHECK (relation IN ('owner', 'member', 'external')),
                checkedAt INTEGER NOT NULL
            ) WITHOUT ROWID;
        `);
    },

    /**
     * @param {string} commandPath 指令路徑，例如 levels/rank
     * @returns {'config' | 'use'}
     */
    commandKind(commandPath) {
        const isConfig = CONFIG_COMMANDS.includes(commandPath.split('/')[0]) || CONFIG_SUBCOMMANDS.includes(commandPath);
        return isConfig ? 'config' : 'use';
    },

    /**
     * @param {string} guildId
     * @param {'config' | 'use' | 'trigger' | 'error' | 'activity'} kind
     * @param {string} metric
     */
    track(guildId, kind, metric) {
        increaseBy(guildId, kind, metric, 1);
    },

    /**
     * 記錄一則成員訊息
     * @param {string} guildId
     * @param {string} userId
     */
    trackMessage(guildId, userId) {
        increaseBy(guildId, 'activity', 'message', 1);

        const key = [dayOf(Date.now()), guildId].join(KEY_SEPARATOR);
        if (!speakers.has(key)) speakers.set(key, new Set());
        const guildSpeakers = speakers.get(key);
        if (guildSpeakers.has(userId)) return;
        guildSpeakers.add(userId);
        changedSpeakers.add(key);
    },

    /**
     * 將累積的次數寫入資料庫；失敗時保留在記憶體，下次再寫
     */
    flush() {
        if (pendingCounts.size === 0 && changedSpeakers.size === 0) return;
        try {
            const db = DB.getConnection();
            const addCount = db.prepare(`
                INSERT INTO usage_daily (day, guildId, kind, metric, count) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT DO UPDATE SET count = count + excluded.count
            `);
            // 重啟後發言者名單會重新累積，取較大值避免把已記錄的人數蓋掉
            const setSpeakers = db.prepare(`
                INSERT INTO usage_daily (day, guildId, kind, metric, count) VALUES (?, ?, 'activity', 'speaker', ?)
                ON CONFLICT DO UPDATE SET count = MAX(count, excluded.count)
            `);
            db.transaction(() => {
                for (const [key, count] of pendingCounts) addCount.run(...key.split(KEY_SEPARATOR), count);
                for (const key of changedSpeakers) setSpeakers.run(...key.split(KEY_SEPARATOR), speakers.get(key).size);
            })();
        } catch (err) {
            console.error('統計寫入失敗:', err);
            return;
        }

        pendingCounts.clear();
        changedSpeakers.clear();
        const today = dayOf(Date.now());
        for (const key of speakers.keys()) {
            if (!key.startsWith(today)) speakers.delete(key);
        }
    },

    /**
     * 伺服器離開後，將統計中的 ID 換成不留對照的隨機碼
     * @param {string} guildId
     */
    anonymizeGuild(guildId) {
        this.flush();
        for (const collection of [pendingCounts, speakers, changedSpeakers]) deleteKeysOfGuild(collection, guildId);

        const db = DB.getConnection();
        // 逐日指定日期才能使用主鍵，避免掃描全表
        db.prepare(`
            WITH RECURSIVE days(day) AS (
                SELECT MIN(day) FROM (
                    SELECT MIN(day) AS day FROM usage_daily WHERE estimated = 0
                    UNION ALL
                    SELECT MIN(day) FROM usage_daily WHERE estimated = 1
                )
                UNION ALL
                SELECT date(day, '+1 day') FROM days WHERE day < ?
            )
            UPDATE usage_daily SET guildId = ?
            WHERE estimated IN (0, 1) AND day IN (SELECT day FROM days) AND guildId = ?
        `).run(dayOf(Date.now()), this.createAnonymousId(), guildId);
        db.prepare(`DELETE FROM guild_relation WHERE guildId = ?`).run(guildId);
    },

    createAnonymousId() {
        return `left-${crypto.randomBytes(8).toString('hex')}`;
    },

    /**
     * 統計某個時間點開啟各功能的伺服器數，只計入近期有動靜的伺服器
     * @param {import('better-sqlite3').Database} db 現行資料庫或備份
     * @param {number} timestamp
     * @returns {Record<string, number>}
     */
    countEnabled(db, timestamp) {
        const { MAINTABLE, REACTIONTABLE, LEVELROLETABLE } = process.env;
        const since = localISOTime(timestamp - ACTIVE_DAYS * DAY);
        const countGuildsIn = (table) => {
            const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
            if (!exists) return 0;
            return db.prepare(`
                SELECT COUNT(DISTINCT t.guildId) AS count
                FROM ${table} t JOIN ${MAINTABLE} m ON m.id = t.guildId
                WHERE m.recordAt >= ?
            `).get(since).count;
        };

        return {
            ...db.prepare(`
                SELECT
                    COUNT(*) AS "guild-active",
                    COALESCE(SUM(joinMessage), 0) AS "welcome-message",
                    COALESCE(SUM(leaveMessage), 0) AS "leave-message",
                    COALESCE(SUM(earthquakeAnnounceLevel > 0), 0) AS "earthquake",
                    COALESCE(SUM(levels), 0) AS "levels",
                    COALESCE(SUM(emojiTrans), 0) AS "emoji-trans"
                FROM ${MAINTABLE}
                WHERE recordAt >= ?
            `).get(since),
            "auto-reply": countGuildsIn(REACTIONTABLE),
            "level-roles": countGuildsIn(LEVELROLETABLE),
            "guild-total": db.prepare(`SELECT COUNT(*) AS count FROM ${MAINTABLE}`).get().count,
        };
    },

    /**
     * 每天記錄一次各功能的開啟數
     */
    recordEnabled() {
        const db = DB.getConnection();
        const now = Date.now();
        const day = dayOf(now);
        const isRecorded = db.prepare(`
            SELECT 1 FROM usage_daily WHERE estimated = 0 AND day = ? AND guildId = '' AND kind = 'enabled' LIMIT 1
        `).get(day);
        if (isRecorded) return;

        const insert = db.prepare(`INSERT INTO usage_daily (guildId, day, kind, metric, count) VALUES ('', ?, 'enabled', ?, ?)`);
        db.transaction(() => {
            for (const [metric, count] of Object.entries(this.countEnabled(db, now))) insert.run(day, metric, count);
        })();
    },
};
