const Discord = require('discord.js');
const DB = require('./database.js');
const GuildData = require('./guildData.js');
const DCAccess = require('./discordAccess.js');
const Stats = require('./stats.js');
const fs = require('fs');
require('dotenv').config();

const GUILD_CACHE_TTL = 24 * 60 * 60 * 1000; // 24hr
const GUILD_CACHE_CLEANUP_INTERVAL = 60 * 60 * 1000; // 1hr

module.exports = class GuildDataMap {
    /**
     * @type Map<string, { guild: GuildData, lastAccess: number }>
     * @private
     */
    static #GuildList = new Map();
    static #cleanupTimer = null;

    constructor() {
        if (!GuildDataMap.#cleanupTimer) {
            GuildDataMap.#cleanupTimer = setInterval(() => GuildDataMap.#cleanupGuildCache(), GUILD_CACHE_CLEANUP_INTERVAL);
        }
    }

    /**
     * 
     * @param {string} guildId 
     * @returns {GuildData | undefined}
     */
    get(guildId) {
        const cached = GuildDataMap.#GuildList.get(guildId);
        if (cached) {
            cached.lastAccess = Date.now();
            return cached.guild;
        }

        // 確認伺服器存在
        const guild = DCAccess.getGuild(guildId);
        if (!guild) return undefined;

        const guildData = new GuildData(guildId);
        GuildDataMap.#GuildList.set(guildId, { guild: guildData, lastAccess: Date.now() });
        return guildData;
    }

    /**
     * 清理過期的 guild cache
     */
    static #cleanupGuildCache() {
        const now = Date.now();
        for (const [guildId, entry] of GuildDataMap.#GuildList) {
            if (now - entry.lastAccess > GUILD_CACHE_TTL) {
                entry.guild.dispose();
                GuildDataMap.#GuildList.delete(guildId);
            }
        }
    }

    /**
     * 
     * @param {number} level 
     * @param {Discord.Embed} infoEmbed 
     */
    announceEarthquake(level, infoEmbed) {
        const db = DB.getConnection();
        db.prepare(`
            SELECT earthquakeAnnounceChannel, earthquakeAnnounceLevel 
            FROM ${process.env.MAINTABLE} 
            WHERE earthquakeAnnounceLevel <> 0
        `).all().forEach(data => {
            if (level >= data.earthquakeAnnounceLevel) {
                const channel = DCAccess.getChannel(data.earthquakeAnnounceChannel);
                if (!channel) return;
                if (!DCAccess.permissionsCheck(channel, Discord.PermissionsBitField.Flags.SendMessages)) return;
                channel.send({ embeds: [infoEmbed] }).catch(err => console.log(err));
                Stats.track(channel.guildId, 'trigger', 'earthquake');
            }
        });
    }

    /**
     * @returns {Promise<void>}
     */
    backup() {
        const db = DB.getConnection();
        let paused = false;
        DCAccess.log('資料庫備份: 處理開始');
        const filename = `data/backups/backup-${Date.now()}.db`;
        return db.backup(filename, {
            progress({ totalPages: t, remainingPages: r }) {
                console.log(`progress: ${((t - r) / t * 100).toFixed(1)}%`);
                return paused ? 0 : 200;
            }
        }).then(() => {
            DCAccess.log('資料庫備份: 處理結束');
        });
    }

    clearBackup() {
        const files = fs.readdirSync('data/backups');
        files.forEach(file => {
            if (file.startsWith('backup-') && file.endsWith('.db')) {
                const filePath = `data/backups/${file}`;
                const stats = fs.statSync(filePath);
                const now = new Date();
                const diff = now - stats.mtime;
                if (diff > 7 * 24 * 60 * 60 * 1000) { // 超過7天
                    fs.unlinkSync(filePath);
                    DCAccess.log(`刪除備份檔案: ${file}`);
                }
            }
        });
        DCAccess.log('資料庫備份: 清除完成');
    }

    /**
     * 移除伺服器的快取與資料庫資料
     * @param {string} guildId
     */
    remove(guildId) {
        const name = GuildDataMap.#purge(guildId);
        if (name === undefined) return;
        DCAccess.log(`資料庫移除: 刪除伺服器: **${name}** (${guildId})`);
    }

    static #purge(guildId) {
        GuildDataMap.#GuildList.get(guildId)?.guild.dispose();
        GuildDataMap.#GuildList.delete(guildId);
        return GuildData.purge(guildId);
    }

    /**
     * 找出資料庫仍有資料、但機器人已不在其中的伺服器
     * @returns {Array<{id: string, name: string, recordAt: string}> | undefined} 連線未就緒、無法判斷時為 undefined
     */
    findLeftGuilds() {
        if (!DCAccess.isReady()) return undefined;
        return DB.getConnection()
            .prepare(`SELECT id, name, recordAt FROM ${process.env.MAINTABLE} ORDER BY recordAt DESC`)
            .all()
            .filter(guild => !DCAccess.getGuild(guild.id));
    }

    /**
     * 刪除 findLeftGuilds 找到的所有伺服器資料
     * @returns {number} 刪除的伺服器數量
     */
    clearLeftGuilds() {
        const leftGuilds = this.findLeftGuilds() ?? [];
        leftGuilds.forEach(guild => GuildDataMap.#purge(guild.id));
        DCAccess.log(`資料庫移除: 清除已離開的伺服器: ${leftGuilds.length} 個`);
        return leftGuilds.length;
    }

    /**
     * 清理所有快取並停止清理計時器（用於關機）
     */
    cleanup() {
        if (GuildDataMap.#cleanupTimer) {
            clearInterval(GuildDataMap.#cleanupTimer);
            GuildDataMap.#cleanupTimer = null;
        }
        GuildDataMap.#GuildList.clear();
    }
}
