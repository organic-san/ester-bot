const DB = require('./database.js');
const Stats = require('./stats.js');
const { localISOTime } = require('./textModule.js');
require('dotenv').config();

const DAY = 24 * 60 * 60 * 1000;
const TOP_COUNT = 8;
const MESSAGE_LIMIT = 2000;

const KIND_NAMES = { config: '設定', use: '使用', trigger: '觸發' };
const RELATION_NAMES = { owner: '我擁有的', member: '我加入的', external: '外部' };

/**
 * 伺服器名稱由外部輸入，避免試算表把開頭的符號當成公式執行
 */
function toCsvCell(value) {
    const text = String(value ?? '');
    const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
}

function getGuildStatus(guild, activeSince) {
    if (guild.featureCount > 0) return '使用中';
    return guild.recordAt >= activeSince ? '只是掛著' : '沉睡';
}

/**
 * 產生使用統計
 * @param {{days: number, isExternalOnly: boolean}} options
 * @returns {{text: string, csv: string}}
 */
module.exports = function createUsageReport({ days, isExternalOnly }) {
    Stats.flush();
    const db = DB.getConnection();
    const now = Date.now();
    const since = Stats.dayOf(now - (days - 1) * DAY);
    const activeSince = localISOTime(now - days * DAY);

    // 等級系統預設開啟，升等通知不代表有主動使用，因此獨立計算、不影響狀態
    const guilds = db.prepare(`
        SELECT m.id, m.name, m.recordAt, r.relation,
            COALESCE(u.config, 0) AS config, COALESCE(u.use, 0) AS use, COALESCE(u.trigger, 0) AS trigger,
            COALESCE(u.levelUp, 0) AS levelUp, COALESCE(u.message, 0) AS message, COALESCE(u.speaker, 0) AS speaker
        FROM ${process.env.MAINTABLE} m
        LEFT JOIN guild_relation r ON r.guildId = m.id
        LEFT JOIN (
            SELECT guildId,
                SUM(CASE WHEN kind = 'config' THEN count END) AS config,
                SUM(CASE WHEN kind = 'use' THEN count END) AS use,
                SUM(CASE WHEN kind = 'trigger' AND metric <> 'level-up' THEN count END) AS trigger,
                SUM(CASE WHEN kind = 'trigger' AND metric = 'level-up' THEN count END) AS levelUp,
                SUM(CASE WHEN metric = 'message' THEN count END) AS message,
                MAX(CASE WHEN metric = 'speaker' THEN count END) AS speaker
            FROM usage_daily WHERE estimated IN (0, 1) AND day >= ? GROUP BY guildId
        ) u ON u.guildId = m.id
        ${isExternalOnly ? `WHERE r.relation = 'external'` : ''}
    `).all(since)
        .map(guild => ({ ...guild, featureCount: guild.config + guild.use + guild.trigger }))
        .map(guild => ({ ...guild, status: getGuildStatus(guild, activeSince) }))
        .sort((a, b) => b.featureCount - a.featureCount || b.message - a.message);

    // 只看外部時，沒有伺服器資訊的推算值無法歸類，因此不計入
    const metrics = db.prepare(`
        SELECT u.kind, u.metric, u.estimated,
            SUM(u.count) AS count,
            COUNT(DISTINCT NULLIF(u.guildId, '')) AS guilds,
            SUM(CASE WHEN r.relation = 'external' THEN u.count ELSE 0 END) AS external,
            SUM(CASE WHEN r.relation IS NOT NULL THEN u.count ELSE 0 END) AS known
        FROM usage_daily u LEFT JOIN guild_relation r ON r.guildId = u.guildId
        WHERE u.estimated IN (0, 1) AND u.day >= ? AND u.kind IN ('config', 'use', 'trigger', 'error')
        ${isExternalOnly ? `AND r.relation = 'external'` : ''}
        GROUP BY u.kind, u.metric, u.estimated
        ORDER BY count DESC
    `).all(since);

    const liveStart = db.prepare(`SELECT MIN(day) AS day FROM usage_daily WHERE estimated = 0`).get().day;
    const enabled = db.prepare(`
        SELECT metric, count FROM usage_daily
        WHERE estimated = 0 AND guildId = '' AND kind = 'enabled' AND day = (
            SELECT MAX(day) FROM usage_daily
            WHERE estimated = 0 AND day >= ? AND guildId = '' AND kind = 'enabled'
        )
    `).all(since);

    const setup = db.prepare(`
        SELECT
            COUNT(DISTINCT CASE WHEN metric = 'guild-join' THEN guildId END) AS joined,
            COUNT(DISTINCT CASE WHEN metric = 'setup-sent' THEN guildId END) AS sent,
            COUNT(DISTINCT CASE WHEN metric LIKE 'setup/%' THEN guildId END) AS used
        FROM usage_daily WHERE estimated = 0 AND day >= ?
    `).get(since);

    const countBy = (key, value) => guilds.filter(guild => guild[key] === value).length;
    const lines = [
        `**使用統計** 近 ${days} 天${isExternalOnly ? '（只看外部伺服器）' : ''}`,
        `-# 即時統計自 ${liveStart ?? '尚無資料'} 起；標 * 的是由備份推算，沒有伺服器與子指令資訊`,
        `伺服器 ${guilds.length}：使用中 ${countBy('status', '使用中')}｜只是掛著 ${countBy('status', '只是掛著')}｜沉睡 ${countBy('status', '沉睡')}`,
    ];
    if (!isExternalOnly) {
        lines.push(`我擁有的 ${countBy('relation', 'owner')}｜我加入的 ${countBy('relation', 'member')}` +
            `｜外部 ${countBy('relation', 'external')}｜尚未確認 ${countBy('relation', null)}`);
        lines.push(`新加入 ${setup.joined}｜收到初始通知 ${setup.sent}｜用按鈕設定過 ${setup.used}`);
    }

    for (const [kind, kindName] of Object.entries(KIND_NAMES)) {
        const rows = metrics.filter(row => row.kind === kind);
        lines.push(`\n**${kindName}** 共 ${rows.reduce((sum, row) => sum + row.count, 0)} 次`);
        for (const row of rows.slice(0, TOP_COUNT)) {
            const guildText = row.estimated ? '' : `｜${row.guilds} 個伺服器`;
            const externalText = isExternalOnly || row.known === 0 ? '' : `｜外部 ${Math.round(row.external / row.known * 100)}%`;
            lines.push(`\`${row.metric}\`${row.estimated ? '*' : ''} ${row.count} 次${guildText}${externalText}`);
        }
    }

    const errors = metrics.filter(row => row.kind === 'error');
    if (errors.length > 0) {
        lines.push(`\n**執行失敗** ${errors.slice(0, TOP_COUNT).map(row => `\`${row.metric}\` ${row.count}`).join('、')}`);
    }
    if (enabled.length > 0 && !isExternalOnly) {
        lines.push(`\n**開啟中的伺服器數**（近 ${Stats.ACTIVE_DAYS} 天有動靜）\n` +
            enabled.map(row => `\`${row.metric}\` ${row.count}`).join('、'));
    }

    const csvRows = [
        ['伺服器', 'ID', '關係', '狀態', '設定', '使用', '觸發', '升等通知', '訊息', '單日最多發言人數', '最後活動'],
        ...guilds.map(guild => [
            guild.name, `ID ${guild.id}`, RELATION_NAMES[guild.relation] ?? '尚未確認', guild.status,
            guild.config, guild.use, guild.trigger, guild.levelUp, guild.message, guild.speaker, guild.recordAt
        ])
    ];

    return {
        text: lines.join('\n').slice(0, MESSAGE_LIMIT),
        csv: '\uFEFF' + csvRows.map(row => row.map(toCsvCell).join(',')).join('\r\n'),
    };
};
