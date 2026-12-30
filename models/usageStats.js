const DB = require('../class/database');
const DCAccess = require('../class/discordAccess');
const Stats = require('../class/stats');
require('dotenv').config();

const MINUTE = 60 * 1000;
const RELATION_TTL = 7 * 24 * 60 * MINUTE;
const RELATION_BATCH = 100; // 每分鐘最多確認的伺服器數
const UNKNOWN_MEMBER = 10007;

const db = DB.getConnection();
Stats.createTables(db);

/**
 * 確認擁有者與伺服器的關係
 * @param {import('discord.js').Guild} guild
 * @returns {Promise<'owner' | 'member' | 'external'>}
 */
async function getRelation(guild) {
    if (guild.ownerId === process.env.OWNER1ID) return 'owner';
    try {
        await guild.members.fetch(process.env.OWNER1ID);
        return 'member';
    } catch (err) {
        if (err.code === UNKNOWN_MEMBER) return 'external';
        throw err;
    }
}

let isChecking = false;

/**
 * 分批更新過期的伺服器關係
 */
async function updateRelations() {
    if (isChecking || !DCAccess.isReady()) return;
    isChecking = true;
    try {
        const guilds = db.prepare(`
            SELECT m.id FROM ${process.env.MAINTABLE} m
            LEFT JOIN guild_relation r ON r.guildId = m.id
            WHERE r.checkedAt IS NULL OR r.checkedAt < ?
        `).all(Date.now() - RELATION_TTL)
            .map(row => DCAccess.getGuild(row.id))
            .filter(guild => guild?.available)
            .slice(0, RELATION_BATCH);

        const failures = [];
        for (const guild of guilds) {
            let relation;
            try {
                relation = await getRelation(guild);
            } catch (err) {
                failures.push(err);
                continue;
            }
            // 查詢期間機器人可能已離開該伺服器
            if (!DCAccess.getGuild(guild.id)) continue;
            db.prepare(`INSERT OR REPLACE INTO guild_relation (guildId, relation, checkedAt) VALUES (?, ?, ?)`)
                .run(guild.id, relation, Date.now());
        }
        if (failures.length > 0) console.error(`${failures.length} 個伺服器的關係確認失敗，稍後重試:`, failures[0]);
    } catch (err) {
        console.error('伺服器關係確認失敗:', err);
    } finally {
        isChecking = false;
    }
}

const intervals = [
    setInterval(() => {
        Stats.flush();
        try {
            Stats.recordEnabled();
        } catch (err) {
            console.error('功能開啟數記錄失敗:', err);
        }
    }, MINUTE),
    setInterval(updateRelations, MINUTE),
];

module.exports = { intervals };
