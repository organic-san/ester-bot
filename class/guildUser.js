const Discord = require('discord.js');
const DCAccess = require('./discordAccess.js');

const DB = require('./database.js');
const Stats = require('./stats.js');
const { levelUpCalc, avgLevelPoint, messageCooldown } = require('./textModule.js');
require('dotenv').config();

const db = DB.getConnection();

module.exports = class User {
    static #levelRoleVersions = new Map();

    /**
     * @type GuildData
     */
    #guildId;
    #userId;
    #userTag;
    #lastMessageTime = 0;
    #lastTagChangeTime = 0;
    #checkedLevelRoleVersion = -1;

    static getLevelRoleVersion(guildId) {
        return User.#levelRoleVersions.get(guildId) ?? 0;
    }

    static bumpLevelRoleVersion(guildId) {
        User.#levelRoleVersions.set(guildId, User.getLevelRoleVersion(guildId) + 1);
    }

    static clearLevelRoleVersion(guildId) {
        User.#levelRoleVersions.delete(guildId);
    }

    /**
     * 
     * @param {string} userId 
     * @param {GuildData} guildId 
     * @param {string} userTag
     */
    constructor(userId, guildId, userTag) {
        if (!userId || !guildId) throw new Error("User Constructor Error: id and guildId must be provided.");
        // 檢查該伺服器是否存在
        const { count: guildCount } = db.prepare(`SELECT COUNT(*) as count FROM ${process.env.MAINTABLE} WHERE id = ?`).get(guildId);
        if (guildCount === 0) throw new Error("User Constructor Error: guild not found.");

        this.#userId = userId;
        this.#guildId = guildId;

        const { count: userCount } = db.prepare(`SELECT COUNT(*) as count FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId);
        if (userCount != 0) return;

        db.prepare(`
            INSERT INTO ${this.#DBName} VALUES (
                @id, 
                @userId,
                @guildId,
                @tag, 
                @dm, 
                @exp, 
                @chips, 
                @msgs, 
                @levels
            )
        `).run({
            id: this.#databaseId,
            userId: userId,
            guildId: guildId,
            tag: userTag,
            dm: 1,
            exp: 0,
            chips: 200,
            msgs: 0,
            levels: 0
        });
        const guild = DCAccess.getGuild(this.#guildId);
        DCAccess.log(`資料庫新增: 新用戶: **${userTag}** (${userId}) 在伺服器 **${guild?.name ?? this.#guildId}** (${this.#guildId})`);
    }

    get id() {
        return this.#userId;
    }

    get tag() {
        return this.#userTag ? this.#userTag : db.prepare(`SELECT tag FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId).tag;
    }

    get #databaseId() {
        return `${this.#guildId}_${this.#userId}`;
    }

    get #DBName() {
        return process.env.USERTABLE;
    }

    async update() {
        if (Date.now() - this.#lastTagChangeTime < 24 * 60 * 60 * 1000) return;
        const user = await DCAccess.getUser(this.#userId);
        db.prepare(`UPDATE ${this.#DBName} SET tag = ? WHERE userId = ?`).run(user.tag, this.#userId);
        this.#userTag = user.tag;
        this.#lastTagChangeTime = Date.now();
    }

    async avatarUrl(size) {
        return (await DCAccess.getUser(this.#userId)).displayAvatarURL({ extension: "png", size: size });
    }

    increaseMsg() {
        db.prepare(`UPDATE ${this.#DBName} SET msgs = msgs + 1 WHERE id = ?`).run(this.#databaseId);
    }

    getExp() {
        return db.prepare(`SELECT exp FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId).exp;
    }

    getLevel() {
        return db.prepare(`SELECT levels FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId).levels;
    }

    getRanking() {
        return db.prepare(`SELECT COUNT(*) as count FROM ${this.#DBName} WHERE exp > ? AND guildId = ?`).get(this.getExp(), this.#guildId).count + 1;
    }

    getMsgs() {
        return db.prepare(`SELECT msgs FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId).msgs;
    }

    getDM() {
        return db.prepare(`SELECT DM FROM ${this.#DBName} WHERE id = ?`).get(this.#databaseId).DM;
    }

    changeDM() {
        db.prepare(`UPDATE ${this.#DBName} SET DM = NOT DM WHERE id = ?`).run(this.#databaseId);
    }

    /**
     * 根據目前等級賦予符合條件的身分組（累加模式）
     * @param {number} currentLevel
     * @returns {Promise<Discord.Role[]>}
     */
    async #grantLevelRoles(currentLevel) {
        try {
            const rows = db.prepare(
                `SELECT roleId FROM ${process.env.LEVELROLETABLE} WHERE guildId = ? AND level <= ? ORDER BY level ASC, id ASC`
            ).all(this.#guildId, currentLevel);
            if (!rows || rows.length === 0) return [];

            const guild = DCAccess.getGuild(this.#guildId);
            if (!guild) return [];

            const botMember = guild.members.me;
            if (!botMember || !botMember.permissions.has(Discord.PermissionsBitField.Flags.ManageRoles)) return [];

            const member = guild.members.cache.get(this.#userId)
                ?? await guild.members.fetch(this.#userId).catch(() => null);
            if (!member) return [];

            const uniqueRoleIds = [...new Set(rows.map(r => r.roleId))];
            const rolesToAdd = [];
            for (const roleId of uniqueRoleIds) {
                const role = guild.roles.cache.get(roleId)
                    ?? await guild.roles.fetch(roleId).catch(() => null);
                if (!role || role.id === guild.id || role.managed || !role.editable) continue;
                if (member.roles.cache.has(role.id)) continue;
                rolesToAdd.push(role);
            }

            if (rolesToAdd.length === 0) return [];

            try {
                await member.roles.add(rolesToAdd, `達到等級 ${currentLevel}`);
                return rolesToAdd;
            } catch {
                const granted = [];
                for (const role of rolesToAdd) {
                    try {
                        await member.roles.add(role, `達到等級 ${currentLevel}`);
                        granted.push(role);
                    } catch { }
                }
                return granted;
            }
        } catch {
            return [];
        }
    }

    /**
     * 依目前等級補發尚未持有的等級身分組（供主動同步或被動補發使用）
     * @returns {Promise<Discord.Role[]>}
     */
    async syncLevelRoles() {
        const { "levels": isLevelsOpen } = db.prepare(`
            SELECT levels
            FROM ${process.env.MAINTABLE}
            WHERE id = ?
        `).get(this.#guildId);
        if (!isLevelsOpen) return [];

        const currentLevel = this.getLevel();
        if (currentLevel <= 0) return [];

        this.#checkedLevelRoleVersion = User.getLevelRoleVersion(this.#guildId);
        return await this.#grantLevelRoles(currentLevel);
    }

    /**
     * 記錄升等通知是否送達，發送失敗不影響後續流程
     * @param {Promise<any>} sending
     */
    #trackLevelUpNotice(sending) {
        sending.then(
            () => Stats.track(this.#guildId, 'trigger', 'level-up'),
            () => Stats.track(this.#guildId, 'error', 'level-up')
        );
    }

    /**
     * 增加經驗值
     * @param {number} expIncrease - 增加的經驗值
     * @param {Discord.Channel} channel - 訊息所在的頻道
     * @param {boolean} isNewMessage - 是否為新訊息
     * @param {boolean} isSkipTimeCheck - 是否跳過冷卻檢查
     * @param {boolean} shouldIncreaseMsg - 是否一併累計訊息數
     * @returns {Promise<void>}
     */
    async addexp(expIncrease, channel, isNewMessage, isSkipTimeCheck, shouldIncreaseMsg) {
        isSkipTimeCheck ??= false;
        isNewMessage ??= true;
        shouldIncreaseMsg ??= false;
        const { levelsReact, levelsReactChannel, "levels": isLevelsOpen } = db.prepare(`
            SELECT levelsReact, levelsReactChannel, levels
            FROM ${process.env.MAINTABLE} 
            WHERE id = ?
        `).get(this.#guildId);

        // 沒有開啟等級系統的情況
        if (!isLevelsOpen) {
            if (shouldIncreaseMsg) this.increaseMsg();
            return;
        }

        let { "DM": dm, exp, levels } = db.prepare(`
            SELECT DM, exp, levels
            FROM ${this.#DBName}
            WHERE id = ?
        `).get(this.#databaseId);

        // 超過冷卻的情況
        const canGainExp = Date.now() - this.#lastMessageTime > messageCooldown * 1000 || isSkipTimeCheck;
        if (canGainExp) exp += expIncrease;

        if (isNewMessage) {
            this.#lastMessageTime = Date.now();
        }
        const oldLevels = levels;
        while (exp >= (levelUpCalc(levels)) * avgLevelPoint) {
            levels++;
        }
        const isLevelUp = levels > oldLevels;
        const expChanged = (canGainExp && expIncrease !== 0) || isLevelUp;

        if (expChanged && shouldIncreaseMsg) {
            db.prepare(`UPDATE ${this.#DBName} SET exp = ?, levels = ?, msgs = msgs + 1 WHERE id = ?`)
                .run(exp, levels, this.#databaseId);
        } else if (expChanged) {
            db.prepare(`UPDATE ${this.#DBName} SET exp = ?, levels = ? WHERE id = ?`)
                .run(exp, levels, this.#databaseId);
        } else if (shouldIncreaseMsg) {
            this.increaseMsg();
        }

        const ruleVersion = User.getLevelRoleVersion(this.#guildId);

        // 沒有升等的情況：若等級身分組規則有變動或尚未檢查過，執行一次被動補發
        if (!isLevelUp) {
            if (levels > 0 && this.#checkedLevelRoleVersion !== ruleVersion) {
                this.#checkedLevelRoleVersion = ruleVersion;
                await this.#grantLevelRoles(levels);
            }
            return;
        }

        this.#checkedLevelRoleVersion = ruleVersion;
        const grantedRoles = await this.#grantLevelRoles(levels);
        const roleMentionText = grantedRoles.length > 0
            ? `\n🎉 獲得身分組：${grantedRoles.map(r => `<@&${r.id}>`).join('、')}`
            : '';
        const roleNameText = grantedRoles.length > 0
            ? `\n🎉 獲得身分組：${grantedRoles.map(r => `**${r.name}**`).join('、')}`
            : '';

        //發送升等訊息
        switch (levelsReact) {
            case "MessageChannel":
                this.#trackLevelUpNotice(channel.send({
                    content: `<@${this.#userId}> 升級到 **${levels}** 等了！${roleMentionText}`,
                    allowedMentions: { users: [this.#userId], roles: [] }
                }));
                break;

            case "SpecifyChannel":
                if (levelsReactChannel) {
                    const ch = DCAccess.getChannel(levelsReactChannel);
                    this.#trackLevelUpNotice(ch ? ch.send({
                        content: `<@${this.#userId}> 升級到 **${levels}** 等了！${roleMentionText}`,
                        allowedMentions: { users: [this.#userId], roles: [] }
                    }) : Promise.reject(new Error('頻道不存在')));
                }
                break;

            case 'DMChannel':
                if (dm) {
                    this.#trackLevelUpNotice((async () => {
                        const user = await DCAccess.getUser(this.#userId);
                        await user.send(`您在 **${channel.guild.name}** 的等級提升到 **${levels}** 等了！${roleNameText}`);
                        if (levels === 1) {
                            user.send(`在 **${channel.guild.name}** 輸入 \`/levels no-dm\` 可以關閉該伺服器的私訊升等訊息。`).catch(() => { })
                        }
                    })());
                }
                break;

            case 'NoReact':
                break;
        }
    }
}