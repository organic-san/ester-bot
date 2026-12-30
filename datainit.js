const fs = require('fs');
const path = require('path');
require('dotenv').config();
const Database = require('better-sqlite3');
const Stats = require('./class/stats');

const requiredEnvVars = [
    'DATABASE_URL',
    'MAINTABLE',
    'USERTABLE',
    'REACTIONTABLE',
    'TIMERTABLE',
    'LEVELROLETABLE',
    'RECORDTABLE'
];
const missingEnvVars = requiredEnvVars.filter(key => !process.env[key] || !process.env[key].trim());
if (missingEnvVars.length > 0) {
    console.error(`初始化中止：.env 缺少必要環境變數：${missingEnvVars.join(', ')}`);
    process.exit(1);
}

const dbDir = path.dirname(process.env.DATABASE_URL);
if (dbDir && dbDir !== '.') {
    fs.mkdirSync(dbDir, { recursive: true });
}

const isReset = process.argv.includes('--reset');
if (isReset && fs.existsSync(process.env.DATABASE_URL)) {
    fs.unlinkSync(process.env.DATABASE_URL);
    console.log('已清除舊資料庫，重新初始化...');
}

const db = new Database(process.env.DATABASE_URL);
db.pragma('journal_mode = WAL');

/**
 * 確保指定資料表包含特定欄位（供舊資料庫升級使用）
 * @param {Database.Database} database
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} columnDef
 */
function ensureColumn(database, tableName, columnName, columnDef) {
    const columns = database.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!columns.some(col => col.name === columnName)) {
        database.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`).run();
        console.log(`已新增欄位 ${tableName}.${columnName}`);
    }
}

// ====================================================================================================
// table creation


db.prepare(`
CREATE TABLE IF NOT EXISTS ${process.env.MAINTABLE} (
    id TEXT PRIMARY KEY,
    joinedAt TEXT,
    recordAt TEXT,
    name TEXT,
    joinMessage INTEGER NOT NULL CHECK (joinMessage IN (0, 1)),
    leaveMessage INTEGER NOT NULL CHECK (leaveMessage IN (0, 1)),
    joinMessageContent TEXT,
    leaveMessageContent TEXT,
    joinChannel TEXT,
    leaveChannel TEXT,
    levels INTEGER NOT NULL CHECK (levels IN (0, 1)),
    levelsReact TEXT,
    levelsReactChannel TEXT,
    emojiTrans INTEGER NOT NULL CHECK (emojiTrans IN (0, 1)),
    earthquakeAnnounceChannel TEXT,
    earthquakeAnnounceLevel INTEGER NOT NULL CHECK (earthquakeAnnounceLevel BETWEEN 0 AND 2)
)
`).run();

db.prepare(`
    CREATE TABLE IF NOT EXISTS ${process.env.USERTABLE} (
    id TEXT PRIMARY KEY,
    userId TEXT,
    guildId TEXT,
    tag TEXT,
    DM INTEGER NOT NULL CHECK (DM IN (0, 1)),
    exp INTEGER,
    chips INTEGER,
    msgs INTEGER,
    levels INTEGER,
    FOREIGN KEY (guildId) REFERENCES ${process.env.MAINTABLE}(id)
    )
`).run();

db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_user_guild_exp
    ON ${process.env.USERTABLE} (guildId, exp DESC)
`).run();

db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_user_userid
    ON ${process.env.USERTABLE} (userId)
`).run();

db.prepare(`
    CREATE TABLE IF NOT EXISTS ${process.env.REACTIONTABLE} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guildId TEXT,
    react TEXT NOT NULL,
    reply TEXT NOT NULL,
    FOREIGN KEY (guildId) REFERENCES ${process.env.MAINTABLE}(id)
    )
`).run();

db.prepare(`
    CREATE TABLE IF NOT EXISTS ${process.env.TIMERTABLE} (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        message TEXT,
        display_time TEXT NOT NULL,
        end_timestamp INTEGER NOT NULL
    )
`).run();

db.prepare(`
    CREATE TABLE IF NOT EXISTS ${process.env.LEVELROLETABLE} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guildId TEXT NOT NULL,
        level INTEGER NOT NULL CHECK (level >= 1),
        roleId TEXT NOT NULL,
        UNIQUE(guildId, level, roleId),
        FOREIGN KEY (guildId) REFERENCES ${process.env.MAINTABLE}(id)
    )
`).run();

db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_level_role_guild_level
    ON ${process.env.LEVELROLETABLE} (guildId, level)
`).run();

Stats.createTables(db);

// ====================================================================================================
// Record table


db.prepare(`
    CREATE TABLE IF NOT EXISTS ${process.env.RECORDTABLE} (
    ConfigKey VARCHAR(255) PRIMARY KEY,
    ConfigValue INT
    )
`).run();

const recordInsert = db.prepare(
    `INSERT OR IGNORE INTO ${process.env.RECORDTABLE} (ConfigKey, ConfigValue) VALUES (?, ?)`
);

recordInsert.run('messageCount', 0);
recordInsert.run('interactionCount', 0);
recordInsert.run('autoReplyCount', 0);

const commandFiles = fs.readdirSync('./commands')?.filter(file => file.endsWith('.js'));
if (commandFiles) {
    for (const key of commandFiles) {
        recordInsert.run(`interaction_${key}`, 0);
    }
}


recordInsert.run('user_join', 0);
recordInsert.run('user_leave', 0);

recordInsert.run('bot_join', 0);
recordInsert.run('bot_leave', 0);

recordInsert.run('maxiumYachtScore', 0);
recordInsert.run('weeklyYachtScore', 0);
recordInsert.run('weeklyYachtScoreWeek', 0);

recordInsert.run('happyBeamCount', 0);
recordInsert.run('emojiTransCount', 0);

recordInsert.run('lastSmallEarthquakeTime', Date.now());
recordInsert.run('lastHugeEarthquakeTime', Date.now());

// Wordle 遊戲相關統計
recordInsert.run('interaction_wordle', 0);           // 總遊戲次數
recordInsert.run('wordle_game_end', 0);             // 結束次數
recordInsert.run('wordle_game_win', 0);            // 勝利次數
recordInsert.run('wordle_game_lose', 0);            // 失敗次數

// 按猜測次數分類的勝利統計
recordInsert.run('wordle_win_1try', 0);              // 1次猜中
recordInsert.run('wordle_win_2try', 0);              // 2次猜中
recordInsert.run('wordle_win_3try', 0);              // 3次猜中
recordInsert.run('wordle_win_4try', 0);              // 4次猜中
recordInsert.run('wordle_win_5try', 0);              // 5次猜中
recordInsert.run('wordle_win_6try', 0);              // 6次猜中

console.log('資料庫初始化 / 更新完成');
db.close();
