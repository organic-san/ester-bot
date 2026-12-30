const Discord = require('discord.js');
const DCAccess = require('./discordAccess.js');
const { createCanvas, loadImage } = require('canvas')
const axios = require('axios');

const DB = require('./database.js');
const User = require('./guildUser.js');
const Stats = require('./stats.js');
const { localISOTimeNow } = require('./textModule.js');
require('dotenv').config();

const db = DB.getConnection();

const USER_CACHE_TTL = 60 * 60 * 1000; // 1hr
const USER_CACHE_CLEANUP_INTERVAL = 10 * 60 * 1000; // 10min
const UPDATE_THROTTLE = 5 * 60 * 1000; // update() 節流: 每 5 分鐘最多寫入一次
const MAX_LEVEL_ROLES = 3; // 每個伺服器等級身分組規則上限

module.exports = class GuildData {
    static MAX_LEVEL_ROLES = MAX_LEVEL_ROLES;

    #guildId;
    /**
     * @type Map<string, { user: User, lastAccess: number }>
     */
    #userList = new Map();
    #userCleanupTimer = null;
    #lastUpdateTime = 0;

    /**
     * 
     * @param {string} id 
     */
    constructor(id) {
        if (!id) throw new Error("GuildData Constructor Error: id must be provided.");
        this.#guildId = id;
        const { count } = db.prepare(`SELECT COUNT(*) as count FROM ${process.env.MAINTABLE} WHERE id = ?`).get(id);

        // 啟動定期清理 user cache
        this.#userCleanupTimer = setInterval(() => this.#cleanupUserCache(), USER_CACHE_CLEANUP_INTERVAL);

        if (count != 0) return;

        // 當伺服器不存在時，建立資料
        const guild = DCAccess.getGuild(id);
        db.prepare(`
            INSERT INTO ${process.env.MAINTABLE} 
            VALUES (
                @id, 
                @joinedAt, 
                @recordAt, 
                @name, 
                @joinMsg, 
                @leaveMsg, 
                @joinMsgContent, 
                @leaveMsgContent, 
                @joinCh, 
                @leaveCh, 
                @levels, 
                @levelsReact, 
                @levelsReactCh, 
                @emojiTrans, 
                @eqCh, 
                @eqAnnsLv
            )
        `).run({
            id: id,
            joinedAt: localISOTimeNow(),
            recordAt: localISOTimeNow(),
            name: guild?.name ?? "",
            joinMsg: 0,
            leaveMsg: 0,
            joinMsgContent: "",
            leaveMsgContent: "",
            joinCh: "",
            leaveCh: "",
            levels: 1,
            levelsReact: "MessageChannel",
            levelsReactCh: "",
            emojiTrans: 1,
            eqCh: "",
            eqAnnsLv: 0
        });

        DCAccess.log(`資料庫新增: 新伺服器: **${guild?.name ?? ""}** (${id})`);
    }

    // 固有資訊

    get #DBName() {
        return process.env.USERTABLE;
    }

    get id() {
        return this.#guildId;
    }

    get maxLevelRoles() {
        return MAX_LEVEL_ROLES;
    }

    // 表情符號相關

    getEmojiTrans() {
        return db.prepare(`SELECT emojiTrans FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).emojiTrans;
    }

    setEmojiTrans(value) {
        value = value ? 1 : 0;
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET emojiTrans = ? WHERE id = ?`).run(value, this.#guildId);
    }

    // 地震資訊相關

    getEarthquakeAnnounceLevel() {
        return db.prepare(`SELECT earthquakeAnnounceLevel FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).earthquakeAnnounceLevel;
    }

    setEarthquakeAnnounceLevel(level) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET earthquakeAnnounceLevel = ? WHERE id = ?`).run(level, this.#guildId);
    }

    setEarthquakeAnnounceChannel(channelId) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET earthquakeAnnounceChannel = ? WHERE id = ?`).run(channelId, this.#guildId);
    }

    // 等級相關

    isLevelsOpen() {
        return db.prepare(`SELECT levels FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).levels;
    }

    getLevelsMode() {
        return db.prepare(`SELECT levelsReact FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).levelsReact;
    }

    getLevelsChannel() {
        return db.prepare(`SELECT levelsReactChannel FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).levelsReactChannel;
    }

    setLevelsOpen(state) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET levels = ? WHERE id = ?`).run(state ? 1 : 0, this.#guildId);
    }

    setLevelsMode(mode) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET levelsReact = ? WHERE id = ?`).run(mode, this.#guildId);
    }

    setLevelsChannel(channelId) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET levelsReactChannel = ? WHERE id = ?`).run(channelId, this.#guildId);
    }

    resetLevels() {
        db.prepare(`UPDATE ${this.#DBName} SET exp = 100, levels = 0 WHERE guildId = ?`).run(this.#guildId);
    }

    /**
     * 
     * @returns {Array<{id: string, exp:number, rank: number, levels: number}>}
     */
    getLevelsUserList() {
        return db.prepare(`SELECT userId as id, exp, levels, RANK() OVER (ORDER BY exp DESC) AS rank FROM ${this.#DBName} WHERE guildId = ?`).all(this.#guildId);
    }

    // 等級身分組相關

    /**
     * 取得伺服器所有等級身分組規則
     * @returns {Array<{id: number, level: number, roleId: string}>}
     */
    getLevelRoles() {
        return db.prepare(`SELECT id, level, roleId FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? ORDER BY level ASC, id ASC`).all(this.#guildId);
    }

    /**
     * 取得達到指定等級（含以下）可獲得的身分組規則
     * @param {number} level
     * @returns {Array<{id: number, level: number, roleId: string}>}
     */
    getLevelRolesUpTo(level) {
        return db.prepare(`SELECT id, level, roleId FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? AND level <= ? ORDER BY level ASC, id ASC`).all(this.#guildId, level);
    }

    /**
     * 依規則 ID 取得單筆等級身分組規則
     * @param {number} id
     * @returns {{id: number, level: number, roleId: string} | undefined}
     */
    getLevelRoleById(id) {
        return db.prepare(`SELECT id, level, roleId FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? AND id = ?`).get(this.#guildId, id);
    }

    /**
     * 取得伺服器目前的等級身分組規則數量
     * @returns {number}
     */
    getLevelRoleCount() {
        return db.prepare(`SELECT COUNT(*) as count FROM ${process.env.LEVELROLETABLE} WHERE guildId = ?`).get(this.#guildId).count;
    }

    /**
     * 檢查指定的等級與身分組規則是否已存在
     * @param {number} level
     * @param {string} roleId
     * @returns {boolean}
     */
    isLevelRoleExist(level, roleId) {
        return db.prepare(`SELECT COUNT(*) as count FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? AND level = ? AND roleId = ?`).get(this.#guildId, level, roleId).count > 0;
    }

    /**
     * 新增等級身分組規則
     * @param {number} level
     * @param {string} roleId
     * @returns {number | bigint}
     */
    addLevelRole(level, roleId) {
        const result = db.prepare(`INSERT INTO ${process.env.LEVELROLETABLE} (guildId, level, roleId) VALUES (?, ?, ?)`).run(this.#guildId, level, roleId);
        User.bumpLevelRoleVersion(this.#guildId);
        return result.lastInsertRowid;
    }

    /**
     * 移除指定 ID 的等級身分組規則
     * @param {number} id
     * @returns {boolean}
     */
    removeLevelRole(id) {
        const result = db.prepare(`DELETE FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? AND id = ?`).run(this.#guildId, id);
        if (result.changes > 0) {
            User.bumpLevelRoleVersion(this.#guildId);
        }
        return result.changes > 0;
    }

    /**
     * 清除伺服器所有等級身分組規則
     */
    clearLevelRoles() {
        db.prepare(`DELETE FROM ${process.env.LEVELROLETABLE} WHERE guildId = ?`).run(this.#guildId);
        User.bumpLevelRoleVersion(this.#guildId);
    }

    // 歡迎/送別訊息相關

    /**
     * 
     * @param {"joinMessage" | "leaveMessage"} opt 
     * @param {boolean} state
     */
    changeWelcomeMessageState(opt, state) {
        const optwork = opt === "joinMessage" ? "joinMessage" : opt === "leaveMessage" ? "leaveMessage" : undefined;
        if (!optwork) return;
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET ${optwork} = ? WHERE id = ?`).run(state ? 1 : 0, this.#guildId);
    }

    isJoinMessageOpen() {
        return db.prepare(`SELECT joinMessage FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).joinMessage;
    }

    isLeaveMessageOpen() {
        return db.prepare(`SELECT leaveMessage FROM ${process.env.MAINTABLE} WHERE id = ?`).get(this.#guildId).leaveMessage;
    }

    setJoinMessageContent(content) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET joinMessageContent = ? WHERE id = ?`).run(content, this.#guildId);
    }

    setLeaveMessageContent(content) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET leaveMessageContent = ? WHERE id = ?`).run(content, this.#guildId);
    }

    setJoinMessageChannel(channelId) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET joinChannel = ? WHERE id = ?`).run(channelId, this.#guildId);
    }

    setLeaveMessageChannel(channelId) {
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET leaveChannel = ? WHERE id = ?`).run(channelId, this.#guildId);
    }

    /**
     * 
     * @returns {{joinMessage: boolean, joinMessageContent: string, joinChannel: string, leaveMessage: boolean, leaveMessageContent: string, leaveChannel: string}}
     */
    getWelcomeMessageSetting() {
        const {
            joinMessage,
            joinMessageContent,
            joinChannel,
            leaveMessage,
            leaveMessageContent,
            leaveChannel
        } = db.prepare(`
            SELECT joinMessage, joinMessageContent, joinChannel, leaveMessage, leaveMessageContent, leaveChannel
            FROM ${process.env.MAINTABLE} 
            WHERE id = ?
        `).get(this.#guildId);
        return { joinMessage, joinMessageContent, joinChannel, leaveMessage, leaveMessageContent, leaveChannel };
    }

    /**
     * 
     * @param {User} user 
     * @returns {Promise<void>}
     */
    async sendWelcomeMessage(user) {
        const { joinMessage, joinMessageContent, joinChannel } = db.prepare(`
            SELECT joinMessage, joinMessageContent, joinChannel 
            FROM ${process.env.MAINTABLE}
            WHERE id = ?
        `).get(this.#guildId);
        if (!joinMessage) return;

        let channel = DCAccess.getChannel(joinChannel);
        if (!channel) {
            channel = DCAccess.getGuild(this.#guildId).systemChannel;
            if (!channel) return;
        }
        
        if (!DCAccess.permissionsCheck(channel, Discord.PermissionsBitField.Flags.SendMessages) ||
            !DCAccess.permissionsCheck(channel, Discord.PermissionsBitField.Flags.ViewChannel)) return;

        if(!channel.isTextBased()) return;

        const guild = DCAccess.getGuild(this.#guildId);
        let msg = "";
        if (!joinMessageContent) msg = `<@${user.id}> ，歡迎來到 **${guild.name}** !`;
        else msg = joinMessageContent
            .replace(/<user>/g, `<@${user.id}>`)
            .replace(/<server>/g, `**${guild.name}**`)
            .replace(/<member_count>/g, `**${guild.memberCount}**`)
            .replace(/\\n/g, `\n`);

        const canvas = createCanvas(640, 320);
        const ctx = canvas.getContext('2d');

        const img = await loadImage(`./pic/BG0${Math.floor(Math.random() * 8) + 1}.png`);
        ctx.drawImage(img, 0, 0, 640, 320);

        const circleRadius = 87;
        const circleX = canvas.width / 2;
        const circleY = canvas.height / 3 + 20;

        ctx.beginPath(); // 開始新的路徑
        ctx.arc(circleX, circleY, circleRadius, 0, Math.PI * 2, false);
        ctx.fillStyle = 'rgba(255, 255, 255, 1)';
        ctx.fill(); 
        ctx.closePath(); 

        const avatarUrl = await user.avatarUrl(256);

        const avatarBuffer = (await axios.get(avatarUrl, { responseType: 'arraybuffer' })).data;
        const avatarImg = await loadImage(avatarBuffer);
        const avatarCircleRadius = 80;

        ctx.save(); // 儲存當前畫布狀態
        ctx.beginPath();
        ctx.arc(circleX, circleY, avatarCircleRadius, 0, Math.PI * 2, false);
        ctx.clip(); // 剪裁畫布為圓形區域
        ctx.closePath();

        const imageSize = circleRadius * 2
        const imageX = circleX - circleRadius;
        const imageY = circleY - circleRadius;

        ctx.drawImage(avatarImg, imageX, imageY, imageSize, imageSize); // 繪製圖像

        ctx.restore(); // 還原畫布狀態

        const borderWidth = 30;
        ctx.strokeStyle = '#C2C4F2';
        ctx.lineWidth = borderWidth;
        ctx.strokeRect(0, 0, canvas.width, canvas.height);

        ctx.textAlign = 'center';

        // 添加文字背景
        ctx.font = 'bold 24px "Noto Sans CJK"'; 
        const textX = canvas.width / 2;
        const textY = (canvas.height / 3) * 2 + 40; 
        const textPadding = 10;
        const textWidth = ctx.measureText(`${user.tag} 加入了這個伺服器`).width;
        const backgroundHeight = 40;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.5)'; // 半透明黑色背景
        ctx.fillRect(textX - textWidth / 2 - textPadding, textY - backgroundHeight / 2 - 7, textWidth + textPadding * 2, backgroundHeight);

        // 添加白色文字
        ctx.fillStyle = '#ffffff';
        ctx.fillText(`${user.tag} 加入了這個伺服器`, textX, textY);

        // 添加文字背景
        ctx.font = '20px "Noto Sans CJK"';
        const subTextY = textY + 30;
        const subTextWidth = ctx.measureText(`伺服器成員 #${guild.memberCount}`).width;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.5)'; // 半透明黑色背景
        const backgroundHeightSub = 28;
        ctx.fillRect(textX - subTextWidth / 2 - textPadding, subTextY - backgroundHeightSub / 2 - 3, subTextWidth + textPadding * 2, backgroundHeightSub);

        // 添加灰色文字
        ctx.fillStyle = '#B4B4B4';
        ctx.fillText(`伺服器成員 #${guild.memberCount}`, textX, subTextY);

        const attachment = new Discord.AttachmentBuilder(canvas.toBuffer(), 'image.png');
        
        channel.send({
            content: msg,
            files: [attachment]
        });
        Stats.track(this.#guildId, 'trigger', 'welcome-message');

        DCAccess.log(`歡迎訊息: ${guild.name} (${guild.id}) - ${user.tag} (${user.id})`);
    }

    /**
     * 送別訊息開啟時，發送一則訊息並記錄結果
     * @param {Discord.User} user
     * @returns {Promise<void>}
     */
    async sendLeaveMessage(user) {
        const { leaveMessage, leaveMessageContent, leaveChannel } = db.prepare(`
            SELECT leaveMessage, leaveMessageContent, leaveChannel 
            FROM ${process.env.MAINTABLE} 
            WHERE id = ?
        `).get(this.#guildId);
        if (!leaveMessage) return;

        const guild = DCAccess.getGuild(this.#guildId);
        const channel = DCAccess.getChannel(leaveChannel) ?? guild.systemChannel;
        const isSendable = channel?.isTextBased() &&
            DCAccess.permissionsCheck(channel, Discord.PermissionsBitField.Flags.SendMessages) &&
            DCAccess.permissionsCheck(channel, Discord.PermissionsBitField.Flags.ViewChannel);
        if (!isSendable) {
            Stats.track(this.#guildId, 'error', 'leave-message');
            return;
        }

        const msg = (leaveMessageContent || '<user> 已遠離我們而去。')
            .replace(/<user>/g, `**${user.tag}**`)
            .replace(/<server>/g, `**${guild.name}**`)
            .replace(/<member_count>/g, `**${guild.memberCount}**`);
        const target = `${guild.name} (${guild.id}) - ${user.tag} (${user.id})`;
        try {
            await channel.send(msg);
        } catch (err) {
            Stats.track(this.#guildId, 'error', 'leave-message');
            DCAccess.log(`送別訊息發送失敗: ${target}: ${err.message}`);
            return;
        }
        Stats.track(this.#guildId, 'trigger', 'leave-message');
        DCAccess.log(`送別訊息: ${target}`);
    }

    // 自動回覆相關

    getReactionData() {
        return db.prepare(`SELECT id, react, reply FROM ${process.env.REACTIONTABLE} WHERE guildId = ?`).all(this.#guildId);
    }

    isReactionExist(react) {
        return db.prepare(`SELECT Count(*) as count FROM ${process.env.REACTIONTABLE} WHERE guildId = ? AND react = ?`).get(this.#guildId, react).count;
    }

    getReaction(id) {
        return db.prepare(`SELECT react, reply FROM ${process.env.REACTIONTABLE} WHERE guildId = ? AND id = ?`).get(this.#guildId, id);
    }

    getReactionSize() {
        return db.prepare(`SELECT COUNT(*) as count FROM ${process.env.REACTIONTABLE} WHERE guildId = ?`).get(this.#guildId).count;
    }

    addReaction(react, reply) {
        const result = db.prepare(`INSERT INTO ${process.env.REACTIONTABLE} VALUES (?, ?, ?, ?)`).run(null, this.#guildId, react, reply);
        return result.lastInsertRowid;
    }

    deleteReaction(id) {
        db.prepare(`DELETE FROM ${process.env.REACTIONTABLE} WHERE guildId = ? AND id = ?`).run(this.#guildId, id);
    }

    clearReaction() {
        db.prepare(`DELETE FROM ${process.env.REACTIONTABLE} WHERE guildId = ?`).run(this.#guildId);
    }

    findReaction(content) {
        return db.prepare(`SELECT reply FROM ${process.env.REACTIONTABLE} WHERE ? LIKE '%' || react || '%' AND guildId = ?`).get(content, this.#guildId)?.reply;
    }

    // 資料控制相關

    /**
     * 
     * @param {string} userId 
     * @returns {Promise<User>}
     */
    async getUser(userId) {
        const cached = this.#userList.get(userId);
        if (cached) {
            cached.lastAccess = Date.now();
            return cached.user;
        }

        const user = await DCAccess.getUser(userId);
        if (!user) return undefined;

        const userObj = new User(userId, this.#guildId, user.tag);
        this.#userList.set(userId, { user: userObj, lastAccess: Date.now() });
        return userObj;
    }

    /**
     * 清理過期的 user cache
     */
    #cleanupUserCache() {
        const now = Date.now();
        for (const [userId, entry] of this.#userList) {
            if (now - entry.lastAccess > USER_CACHE_TTL) {
                this.#userList.delete(userId);
            }
        }
    }

    /**
     * 更新伺服器資訊（節流: 每 5 分鐘最多寫入一次）
     */
    update() {
        const now = Date.now();
        if (now - this.#lastUpdateTime < UPDATE_THROTTLE) return;
        this.#lastUpdateTime = now;

        const guild = DCAccess.getGuild(this.#guildId);
        if (!guild) return;
        db.prepare(`UPDATE ${process.env.MAINTABLE} SET name = ?, recordAt = ? WHERE id = ?`)
            .run(guild.name, localISOTimeNow(), this.#guildId);
    }

    /**
     * 釋放快取物件持有的計時器與成員快取，不影響資料庫
     */
    dispose() {
        if (this.#userCleanupTimer) {
            clearInterval(this.#userCleanupTimer);
            this.#userCleanupTimer = null;
        }
        this.#userList.clear();
    }

    /**
     * 從資料庫刪除伺服器的所有資料，伺服器不需要在快取中
     * @param {string} guildId
     * @returns {string | undefined} 被刪除的伺服器名稱，沒有資料時為 undefined
     */
    static purge(guildId) {
        User.clearLevelRoleVersion(guildId);
        Stats.anonymizeGuild(guildId);

        const row = db.prepare(`SELECT name FROM ${process.env.MAINTABLE} WHERE id = ?`).get(guildId);
        if (!row) return undefined;

        db.transaction(() => {
            for (const table of [process.env.USERTABLE, process.env.REACTIONTABLE, process.env.LEVELROLETABLE]) {
                db.prepare(`DELETE FROM ${table} WHERE guildId = ?`).run(guildId);
            }
            db.prepare(`DELETE FROM ${process.env.MAINTABLE} WHERE id = ?`).run(guildId);
        })();
        return row.name ?? "";
    }
}
