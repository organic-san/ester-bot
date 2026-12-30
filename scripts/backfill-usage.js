/**
 * 一次性工具: 從 data/backups 的舊備份推算每日使用量，補進 usage_daily。
 *
 *   node scripts/backfill-usage.js           讀取備份並顯示結果，不寫入統計
 *   node scripts/backfill-usage.js --write   顯示結果並寫入，可重複執行
 *
 * 備份只讀取、不修改也不刪除。讀取結果暫存在 data/backfill-cache.db，中斷後會從未讀的備份繼續。
 * 備份保存的是累計值，因此以相鄰兩份的差距推算，並依時間比例分配到中間的每一天。
 */
const fs = require('fs');
const path = require('path');

process.chdir(path.join(__dirname, '..'));
require('dotenv').config();

const Database = require('better-sqlite3');
const DB = require('../class/database');
const Stats = require('../class/stats');
const { localISOTime, wait } = require('../class/textModule');

const BACKUP_DIR = 'data/backups';
const CACHE_FILE = 'data/backfill-cache.db';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const { MAINTABLE, USERTABLE, RECORDTABLE } = process.env;

const isWrite = process.argv.includes('--write');

// record 只保存指令名稱的第一段，還原成完整名稱
const commandNames = new Map(
    fs.readdirSync('commands')
        .filter(file => file.endsWith('.js'))
        .map(file => file.slice(0, -3))
        .map(name => [name.split('-')[0], name])
);

const COUNTER_METRICS = {
    autoReplyCount: ['trigger', 'auto-reply'],
    emojiTransCount: ['trigger', 'emoji-trans'],
    happyBeamCount: ['trigger', 'happy-beam'],
    user_join: ['activity', 'member-join'],
    user_leave: ['activity', 'member-leave'],
    bot_join: ['activity', 'guild-join'],
    bot_leave: ['activity', 'guild-leave'],
};

/**
 * @param {string} key record 表的 ConfigKey
 * @returns {[string, string] | undefined} kind 與 metric，不需要回補時為 undefined
 */
function getCounterMetric(key) {
    if (COUNTER_METRICS[key]) return COUNTER_METRICS[key];
    if (!key.startsWith('interaction_') || key.endsWith('.js')) return undefined;
    const shortName = key.slice('interaction_'.length);
    const name = commandNames.get(shortName) ?? shortName;
    return [Stats.commandKind(name), name];
}

/**
 * 以唯讀方式開啟備份並讀取，結束後移除 SQLite 在旁邊產生的 WAL 附屬檔
 * @template T
 * @param {string} filePath
 * @param {(backup: Database.Database) => T} read
 * @returns {T}
 */
function readBackup(filePath, read) {
    const createdFiles = [`${filePath}-shm`, `${filePath}-wal`].filter(file => !fs.existsSync(file));
    let backup;
    try {
        backup = new Database(filePath, { readonly: true });
        return read(backup);
    } finally {
        backup?.close();
        createdFiles.forEach(file => fs.rmSync(file, { force: true }));
    }
}

function openCache() {
    const cache = new Database(CACHE_FILE);
    cache.exec(`
        CREATE TABLE IF NOT EXISTS backup (takenAt INTEGER PRIMARY KEY, file TEXT);
        CREATE TABLE IF NOT EXISTS counter (takenAt INTEGER, key TEXT, value INTEGER, PRIMARY KEY (takenAt, key)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS guild (takenAt INTEGER, guildId TEXT, joinedAt TEXT, msgs INTEGER, PRIMARY KEY (takenAt, guildId)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS enabled (takenAt INTEGER, metric TEXT, count INTEGER, PRIMARY KEY (takenAt, metric)) WITHOUT ROWID;
    `);
    return cache;
}

/**
 * 讀取尚未處理的備份
 */
async function readBackups(cache) {
    const files = fs.readdirSync(BACKUP_DIR)
        .map(file => ({ file, takenAt: Number(file.match(/^backup-(\d+)\.db$/)?.[1]) }))
        .filter(({ takenAt }) => takenAt > 0)
        .sort((a, b) => a.takenAt - b.takenAt);
    const isRead = cache.prepare(`SELECT 1 FROM backup WHERE takenAt = ?`);
    const unread = files.filter(({ takenAt }) => !isRead.get(takenAt));
    console.log(`備份 ${files.length} 份，待讀取 ${unread.length} 份`);

    for (const [index, { file, takenAt }] of unread.entries()) {
        const startedAt = Date.now();
        try {
            const { counters, guilds, enabled } = readBackup(path.join(BACKUP_DIR, file), backup => ({
                counters: backup.prepare(`SELECT ConfigKey AS key, ConfigValue AS value FROM ${RECORDTABLE}`).all(),
                guilds: backup.prepare(`
                    SELECT m.id, m.joinedAt, COALESCE(u.msgs, 0) AS msgs
                    FROM ${MAINTABLE} m
                    LEFT JOIN (SELECT guildId, SUM(msgs) AS msgs FROM ${USERTABLE} GROUP BY guildId) u ON u.guildId = m.id
                `).all(),
                enabled: Stats.countEnabled(backup, takenAt),
            }));

            cache.transaction(() => {
                const addCounter = cache.prepare(`INSERT INTO counter VALUES (?, ?, ?)`);
                const addGuild = cache.prepare(`INSERT INTO guild VALUES (?, ?, ?, ?)`);
                const addEnabled = cache.prepare(`INSERT INTO enabled VALUES (?, ?, ?)`);
                counters.forEach(({ key, value }) => addCounter.run(takenAt, key, value));
                guilds.forEach(({ id, joinedAt, msgs }) => addGuild.run(takenAt, id, joinedAt, msgs));
                Object.entries(enabled).forEach(([metric, count]) => addEnabled.run(takenAt, metric, count));
                cache.prepare(`INSERT INTO backup VALUES (?, ?)`).run(takenAt, file);
            })();
            console.log(`[${index + 1}/${unread.length}] ${file} ${Stats.dayOf(takenAt)} 伺服器 ${guilds.length}`);
        } catch (err) {
            console.warn(`[${index + 1}/${unread.length}] ${file} 無法讀取，已略過: ${err.message}`);
        }
        // 讀多久就停多久，避免占滿磁碟而影響同一台主機上的機器人
        await wait(Date.now() - startedAt);
    }
}

/**
 * 依時間比例將總數分配到區間內的每一天，總和不變
 * @returns {Array<[string, number]>}
 */
function spreadByDay(from, to, total) {
    const result = [];
    let assigned = 0;
    let cursor = from;
    while (cursor < to) {
        const day = Stats.dayOf(cursor);
        const nextDay = Date.parse(`${day}T00:00:00+08:00`) + DAY;
        cursor = Math.min(nextDay, to);
        const target = Math.round(total * (cursor - from) / (to - from));
        if (target > assigned) result.push([day, target - assigned]);
        assigned = target;
    }
    return result;
}

/**
 * 逐一推算相鄰備份之間的使用量
 * @returns {Generator<{from: number, to: number, rows: Array<{guildId: string, kind: string, metric: string, total: number}>, warnings: string[]}>}
 */
function* compareBackups(cache, takenAts) {
    const readCounters = (takenAt) => new Map(
        cache.prepare(`SELECT key, value FROM counter WHERE takenAt = ?`).all(takenAt).map(row => [row.key, row.value])
    );
    const readGuilds = (takenAt) => new Map(
        cache.prepare(`SELECT guildId, joinedAt, msgs FROM guild WHERE takenAt = ?`).all(takenAt).map(row => [row.guildId, row])
    );

    let counters = readCounters(takenAts[0]);
    let guilds = readGuilds(takenAts[0]);

    for (let i = 1; i < takenAts.length; i++) {
        const [from, to] = [takenAts[i - 1], takenAts[i]];
        const nextCounters = readCounters(to);
        const nextGuilds = readGuilds(to);
        const rows = [];
        const warnings = [];

        for (const [key, value] of nextCounters) {
            const metric = getCounterMetric(key);
            if (!metric) continue;
            const total = value - (counters.get(key) ?? 0);
            if (total < 0) warnings.push(`${key} 減少 ${-total}`);
            if (total > 0) rows.push({ guildId: '', kind: metric[0], metric: metric[1], total });
        }

        let decreased = 0;
        for (const [guildId, { joinedAt, msgs }] of nextGuilds) {
            const previous = guilds.get(guildId);
            // 新加入，或離開後重新加入的伺服器從 0 開始計算
            const isNew = previous ? previous.joinedAt !== joinedAt : joinedAt >= localISOTime(from);
            const total = isNew ? msgs : msgs - (previous?.msgs ?? msgs);
            if (total < 0) decreased++;
            if (total > 0) rows.push({ guildId, kind: 'activity', metric: 'message', total });
        }
        if (decreased > 0) warnings.push(`${decreased} 個伺服器的累計訊息數減少`);

        yield { from, to, rows, warnings };
        counters = nextCounters;
        guilds = nextGuilds;
    }
}

function createSummary() {
    const months = new Map();
    const metrics = new Map();
    const guildMessages = new Map();
    return {
        months, metrics, guildMessages,
        add(day, { guildId, kind, metric }, count) {
            const month = day.slice(0, 7);
            if (!months.has(month)) months.set(month, { 訊息: 0, guilds: new Set(), 設定: 0, 使用: 0, 觸發: 0 });
            const row = months.get(month);
            if (metric === 'message') {
                row.訊息 += count;
                row.guilds.add(guildId);
                guildMessages.set(guildId, (guildMessages.get(guildId) ?? 0) + count);
            } else {
                const kindName = { config: '設定', use: '使用', trigger: '觸發' }[kind];
                if (kindName) row[kindName] += count;
                const key = `${kindName ?? '活動'} ${metric}`;
                metrics.set(key, (metrics.get(key) ?? 0) + count);
            }
        }
    };
}

function printSummary(db, summary, takenAts, warnings) {
    const gaps = takenAts.slice(1)
        .map((takenAt, i) => ({ from: takenAts[i], to: takenAt, days: (takenAt - takenAts[i]) / DAY }))
        .filter(gap => gap.days > 1.5);

    console.log(`\n期間: ${Stats.dayOf(takenAts[0])} ~ ${Stats.dayOf(takenAts.at(-1))}，備份 ${takenAts.length} 份`);
    console.log(`間隔超過 1.5 天的區段: ${gaps.length} 個（區段內的每日數值為平均分配）`);
    gaps.sort((a, b) => b.days - a.days).slice(0, 10)
        .forEach(gap => console.log(`  ${Stats.dayOf(gap.from)} ~ ${Stats.dayOf(gap.to)}: ${gap.days.toFixed(1)} 天`));

    console.log('\n每月推算');
    console.table(Object.fromEntries([...summary.months].map(([month, { guilds, ...row }]) =>
        [month, { 訊息: row.訊息, 有訊息的伺服器: guilds.size, 設定: row.設定, 使用: row.使用, 觸發: row.觸發 }]
    )));

    console.log('\n各功能推算總數');
    console.table(Object.fromEntries([...summary.metrics].sort((a, b) => b[1] - a[1]).map(([name, 次數]) => [name, { 次數 }])));

    console.log('\n訊息最多的伺服器');
    const getName = db.prepare(`SELECT name FROM ${MAINTABLE} WHERE id = ?`);
    console.table([...summary.guildMessages].sort((a, b) => b[1] - a[1]).slice(0, 15)
        .map(([guildId, 訊息]) => ({ 伺服器: getName.get(guildId)?.name ?? '(已離開)', 訊息 })));

    if (warnings.length > 0) {
        console.log(`\n累計值減少的區段 ${warnings.length} 個，減少的項目以 0 計算:`);
        warnings.slice(0, 10).forEach(warning => console.log(`  ${warning}`));
    }
}

async function main() {
    const cache = openCache();
    await readBackups(cache);

    const takenAts = cache.prepare(`SELECT takenAt FROM backup ORDER BY takenAt`).all().map(row => row.takenAt);
    if (takenAts.length < 2) {
        console.log('可用的備份不足兩份，無法推算。');
        return;
    }

    const db = DB.getConnection();
    Stats.createTables(db);
    // 只補即時統計開始之前的日期，避免重複計算
    const liveStart = db.prepare(`SELECT MIN(day) AS day FROM usage_daily WHERE estimated = 0`).get().day ?? '9999-12-31';

    const currentGuilds = new Set(db.prepare(`SELECT id FROM ${MAINTABLE}`).all().map(row => row.id));
    const anonymousIds = new Map();
    const toStoredId = (guildId) => {
        if (guildId === '' || currentGuilds.has(guildId)) return guildId;
        if (!anonymousIds.has(guildId)) anonymousIds.set(guildId, Stats.createAnonymousId());
        return anonymousIds.get(guildId);
    };

    const insert = db.prepare(`
        INSERT INTO usage_daily (guildId, day, kind, metric, estimated, count) VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT DO UPDATE SET count = count + excluded.count
    `);
    const setEnabled = db.prepare(`
        INSERT OR REPLACE INTO usage_daily (guildId, day, kind, metric, estimated, count) VALUES ('', ?, 'enabled', ?, 1, ?)
    `);
    if (isWrite) db.prepare(`DELETE FROM usage_daily WHERE estimated = 1`).run();

    const summary = createSummary();
    const warnings = [];
    for (const interval of compareBackups(cache, takenAts)) {
        // 每個區間各自成為一個交易，避免長時間鎖住機器人使用中的資料庫
        db.transaction(() => {
            for (const row of interval.rows) {
                for (const [day, count] of spreadByDay(interval.from, interval.to, row.total)) {
                    if (day >= liveStart) continue;
                    summary.add(day, row, count);
                    if (isWrite) insert.run(toStoredId(row.guildId), day, row.kind, row.metric, count);
                }
            }
        })();
        interval.warnings.forEach(warning => warnings.push(`${Stats.dayOf(interval.to)} ${warning}`));
    }
    if (isWrite) {
        db.transaction(() => {
            for (const { takenAt, metric, count } of cache.prepare(`SELECT * FROM enabled ORDER BY takenAt`).all()) {
                const day = Stats.dayOf(takenAt);
                if (day < liveStart) setEnabled.run(day, metric, count);
            }
        })();
    }

    printSummary(db, summary, takenAts, warnings);
    console.log(isWrite
        ? `\n已寫入 ${db.prepare(`SELECT COUNT(*) AS count FROM usage_daily WHERE estimated = 1`).get().count} 筆推算資料。`
        : '\n以上為預覽，尚未寫入。確認無誤後加上 --write 再執行一次。');
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
