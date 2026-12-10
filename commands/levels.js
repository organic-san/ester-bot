const Discord = require('discord.js');
const textCommand = require('../class/textModule');
const GuildDataMap = require('../class/guildDataMap');

const SYNC_LIST_LIMIT = 1000;
const SYNC_ROLE_DELAY_MS = 350;
const activeSyncs = new Map();

/**
 * 將經過毫秒數格式化為可讀時間字串
 * @param {number} elapsedMs
 * @returns {string}
 */
function formatSyncElapsed(elapsedMs) {
    const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

/**
 * 背景執行等級身分組補發並在完成後發送統計訊息
 */
async function runBackgroundLevelRoleSync({ interaction, guildId, guildName, syncState, toUpdate, alreadySyncedCount, leftGuildCount, skippedRules }) {
    try {
        for (let i = 0; i < toUpdate.length; i++) {
            const { member, missingRoles } = toUpdate[i];
            try {
                await member.roles.add(missingRoles, '等級身分組同步');
                syncState.updatedMemberCount++;
                syncState.grantedRoleCount += missingRoles.length;
            } catch {
                let grantedForMember = 0;
                for (const role of missingRoles) {
                    try {
                        await member.roles.add(role, '等級身分組同步');
                        grantedForMember++;
                    } catch { }
                }
                if (grantedForMember > 0) {
                    syncState.updatedMemberCount++;
                    syncState.grantedRoleCount += grantedForMember;
                }
                if (grantedForMember < missingRoles.length) {
                    syncState.failedMemberCount++;
                }
            }

            syncState.processed++;
            if (i + 1 < toUpdate.length && SYNC_ROLE_DELAY_MS > 0) {
                await textCommand.wait(SYNC_ROLE_DELAY_MS);
            }
        }

        const doneEmbed = new Discord.EmbedBuilder()
            .setTitle(`${guildName} 的等級身分組同步完成`)
            .setColor(process.env.EMBEDCOLOR)
            .addFields(
                { name: "補發成功成員數", value: `${syncState.updatedMemberCount} 人（共賦予 ${syncState.grantedRoleCount} 個身分組）`, inline: true },
                { name: "已持有無須補發", value: `${alreadySyncedCount} 人`, inline: true },
                { name: "已離開伺服器", value: `${leftGuildCount} 人`, inline: true },
                { name: "失敗／部分失敗成員數", value: `${syncState.failedMemberCount} 人`, inline: true },
                { name: "總耗時", value: formatSyncElapsed(Date.now() - syncState.startedAt), inline: true }
            )
            .setTimestamp();

        if (skippedRules.length > 0) {
            doneEmbed.addFields({ name: "略過的規則", value: skippedRules.join('\n') });
        }

        const sent = await interaction.channel?.send({
            content: `<@${interaction.user.id}> 等級身分組同步已完成！`,
            embeds: [doneEmbed],
            allowedMentions: { users: [interaction.user.id], roles: [] }
        }).catch(() => null);

        if (!sent) {
            await interaction.editReply({ embeds: [doneEmbed] }).catch(() => { });
        }
    } finally {
        activeSyncs.delete(guildId);
    }
}

module.exports = {
    data: new Discord.SlashCommandBuilder()
        .setName('levels')
        .setDescription('與等級系統相關的指令')
        .addSubcommand(opt =>
            opt.setName('rank')
                .setDescription('查看等級')
                .addUserOption(opt =>
                    opt.setName('user')
                        .setDescription('要查看的對象')
                )
        )
        .addSubcommand(opt =>
            opt.setName('ranking')
                .setDescription('查看等級排行')
        ).addSubcommand(opt =>
            opt.setName('no-dm')
                .setDescription('停用/啟用機器人私訊升等訊息')
        ).addSubcommand(opt =>
            opt.setName('open')
                .setDescription('開啟等級系統，僅限具有管理伺服器權限人員操作')
        ).addSubcommand(opt =>
            opt.setName('close')
                .setDescription('關閉等級系統，僅限具有管理伺服器權限人員操作')
        ).addSubcommand(opt =>
            opt.setName('reset')
                .setDescription('重置等級系統，僅限具有管理伺服器權限人員操作')
        ).addSubcommand(opt =>
            opt.setName('level-up-react')
                .setDescription('選擇升級訊息的回應方式，僅限具有管理伺服器權限人員操作')
                .addStringOption(opt =>
                    opt.setName('mode')
                        .setDescription('升級訊息的回應方式')
                        .addChoices(
                            { name: "升級當下的頻道", value: "MessageChannel" },
                            { name: "指定的頻道", value: "SpecifyChannel" },
                            { name: "私訊用戶告知", value: "DMChannel" },
                            { name: "不做回應", value: "NoReact" }
                        )
                        .setRequired(true)
                )
        ).addSubcommand(opt =>
            opt.setName('show')
                .setDescription('顯示目前的設定檔，僅限具有管理伺服器權限人員操作')
        ).addSubcommandGroup(group =>
            group.setName('role')
                .setDescription('管理等級身分組獎勵設定')
                .addSubcommand(opt =>
                    opt.setName('add')
                        .setDescription('新增達到指定等級時自動賦予的身分組，僅限具有管理身分組權限人員操作')
                        .addIntegerOption(opt =>
                            opt.setName('level')
                                .setDescription('達到此等級（含以上）時賦予身分組（最小為 1）')
                                .setMinValue(1)
                                .setRequired(true)
                        )
                        .addRoleOption(opt =>
                            opt.setName('role')
                                .setDescription('要賦予的身分組')
                                .setRequired(true)
                        )
                )
                .addSubcommand(opt =>
                    opt.setName('remove')
                        .setDescription('移除等級身分組規則，僅限具有管理身分組權限人員操作')
                        .addIntegerOption(opt =>
                            opt.setName('id')
                                .setDescription('規則 ID（可用 /levels role list 查詢）')
                                .setMinValue(1)
                                .setRequired(true)
                        )
                )
                .addSubcommand(opt =>
                    opt.setName('list')
                        .setDescription('查看目前伺服器的等級身分組規則')
                )
                .addSubcommand(opt =>
                    opt.setName('sync')
                        .setDescription('同步補發等級身分組給目前已達標的成員。僅限具有管理身分組權限人員操作')
                )
        ),
    tag: "interaction",

    /**
     * 
     * @param {Discord.CommandInteraction} interaction 
     */
    async execute(interaction) {
        const guild = new GuildDataMap().get(interaction.guild.id);
        const subcommandGroup = interaction.options.getSubcommandGroup(false);
        const subcommand = interaction.options.getSubcommand(false);

        if (subcommandGroup === 'role') {
            if (subcommand === 'list') {
                const rules = guild.getLevelRoles();
                if (rules.length === 0) {
                    return interaction.reply(`這個伺服器目前沒有設定等級身分組規則。`);
                }

                const lines = rules.map(r => {
                    const role = interaction.guild.roles.cache.get(r.roleId);
                    return `ID: \`${r.id}\`｜**Lv.${r.level}+** → ${role ? `<@&${r.roleId}>` : `（已刪除的身分組 \`${r.roleId}\`）`}`;
                });

                const embed = new Discord.EmbedBuilder()
                    .setTitle(`${interaction.guild.name} 的等級身分組規則`)
                    .setColor(process.env.EMBEDCOLOR)
                    .setThumbnail(`https://cdn.discordapp.com/icons/${interaction.guild.id}/${interaction.guild.icon}.jpg`)
                    .setDescription(lines.join('\n'))
                    .setFooter({
                        text: `目前規則數：${rules.length} / ${guild.maxLevelRoles}`
                    })
                    .setTimestamp();

                return interaction.reply({ embeds: [embed] });
            }

            if (!interaction.member.permissions.has(Discord.PermissionsBitField.Flags.ManageRoles)) {
                return interaction.reply({ content: "僅限具有「管理身分組」權限的人員使用本指令。", ephemeral: true });
            }

            if (subcommand === 'add') {
                const level = interaction.options.getInteger('level');
                const role = interaction.options.getRole('role');

                if (guild.getLevelRoleCount() >= guild.maxLevelRoles) {
                    return interaction.reply({
                        content: `設定失敗：每個伺服器最多只能設定 **${guild.maxLevelRoles}** 組等級身分組規則。`,
                        ephemeral: true
                    });
                }

                if (role.id === interaction.guild.id) {
                    return interaction.reply({ content: "設定失敗：無法設定 `@everyone` 身分組。", ephemeral: true });
                }

                if (role.managed) {
                    return interaction.reply({ content: "設定失敗：此身分組由機器人或外部整合管理，無法手動賦予。", ephemeral: true });
                }

                const botMember = interaction.guild.members.me;
                if (!botMember || !botMember.permissions.has(Discord.PermissionsBitField.Flags.ManageRoles)) {
                    return interaction.reply({ content: "設定失敗：機器人缺少「管理身分組」權限。", ephemeral: true });
                }

                if (!role.editable) {
                    return interaction.reply({
                        content: "設定失敗：機器人的最高身分組順位必須高於目標身分組，才能賦予該身分組。",
                        ephemeral: true
                    });
                }

                if (interaction.user.id !== interaction.guild.ownerId && interaction.member.roles.highest.comparePositionTo(role) <= 0) {
                    return interaction.reply({
                        content: "設定失敗：你無法設定高於或等於自己最高身分的身分組。",
                        ephemeral: true
                    });
                }

                if (guild.isLevelRoleExist(level, role.id)) {
                    return interaction.reply({
                        content: "設定失敗：已經存在相同的等級與身分組規則。",
                        ephemeral: true
                    });
                }

                const ruleId = guild.addLevelRole(level, role.id);
                return interaction.reply({
                    content: `新增成功！規則 ID: \`${ruleId}\`（**Lv.${level}+** → ${role}）\n目前規則數：${guild.getLevelRoleCount()} / ${guild.maxLevelRoles}。\n可使用 \`/levels role sync\` 為目前已達標的成員補發身分組。`,
                    allowedMentions: { roles: [] }
                });

            } else if (subcommand === 'remove') {
                const id = interaction.options.getInteger('id');
                const rule = guild.getLevelRoleById(id);

                if (!rule) {
                    return interaction.reply({
                        content: `找不到規則 ID 為 \`${id}\` 的設定，請使用 \`/levels role list\` 確認。`,
                        ephemeral: true
                    });
                }

                guild.removeLevelRole(id);
                return interaction.reply({
                    content: `已移除規則 \`#${id}\`（**Lv.${rule.level}+** → <@&${rule.roleId}>）。`,
                    allowedMentions: { roles: [] }
                });

            } else if (subcommand === 'sync') {
                if (!guild.isLevelsOpen()) {
                    return interaction.reply({ content: "哎呀！這個伺服器並沒有開啟等級系統！" });
                }

                const botMember = interaction.guild.members.me;
                if (!botMember || !botMember.permissions.has(Discord.PermissionsBitField.Flags.ManageRoles)) {
                    return interaction.reply({ content: "同步失敗：機器人缺少「管理身分組」權限。", ephemeral: true });
                }

                const rules = guild.getLevelRoles();
                if (rules.length === 0) {
                    return interaction.reply({ content: "這個伺服器目前沒有設定任何等級身分組規則。", ephemeral: true });
                }

                const existingSync = activeSyncs.get(interaction.guild.id);
                if (existingSync) {
                    const statusText = existingSync.phase === 'scanning'
                        ? '正在掃描伺服器成員名單中'
                        : `背景補發進度：${existingSync.processed} / ${existingSync.totalToUpdate} 人（已補發 ${existingSync.updatedMemberCount} 人）`;
                    return interaction.reply({
                        content: `⏳ 此伺服器目前已有等級身分組同步任務正在執行（${statusText}），請稍候完成。`,
                        ephemeral: true
                    });
                }

                const syncState = {
                    phase: 'scanning',
                    startedAt: Date.now(),
                    totalToUpdate: 0,
                    processed: 0,
                    updatedMemberCount: 0,
                    grantedRoleCount: 0,
                    failedMemberCount: 0
                };
                activeSyncs.set(interaction.guild.id, syncState);
                let handedOffToBackground = false;

                try {
                    await interaction.deferReply();

                    const validRules = [];
                    const skippedRules = [];
                    for (const r of rules) {
                        const role = interaction.guild.roles.cache.get(r.roleId)
                            ?? await interaction.guild.roles.fetch(r.roleId).catch(() => null);
                        if (!role) {
                            skippedRules.push(`ID \`${r.id}\`（Lv.${r.level}+）：身分組 \`${r.roleId}\` 已被刪除`);
                            continue;
                        }
                        if (role.id === interaction.guild.id || role.managed || !role.editable) {
                            skippedRules.push(`ID \`${r.id}\`（Lv.${r.level}+）：無法賦予 <@&${role.id}>（權限或順位不足）`);
                            continue;
                        }
                        validRules.push({ rule: r, role });
                    }

                    if (validRules.length === 0) {
                        return interaction.editReply({
                            content: `同步中止：所有規則的身分組目前都無法賦予。\n${skippedRules.join('\n')}`
                        });
                    }

                    const minValidLevel = Math.min(...validRules.map(v => v.rule.level));
                    const eligibleUsers = guild.getLevelsUserList().filter(u => u.levels >= minValidLevel);
                    const eligibleMap = new Map(eligibleUsers.map(u => [u.id, u.levels]));

                    const foundEligibleIds = new Set();
                    const toUpdate = [];
                    let alreadySyncedCount = 0;
                    let after;

                    while (true) {
                        const batch = await interaction.guild.members.list({
                            limit: SYNC_LIST_LIMIT,
                            after,
                            cache: false
                        });
                        if (!batch || batch.size === 0) break;

                        let lastId;
                        for (const [memberId, member] of batch) {
                            lastId = memberId;
                            const userLevel = eligibleMap.get(memberId);
                            if (userLevel === undefined) continue;

                            foundEligibleIds.add(memberId);
                            const missingRoleMap = new Map();
                            for (const v of validRules) {
                                if (v.rule.level <= userLevel && !member.roles.cache.has(v.role.id)) {
                                    missingRoleMap.set(v.role.id, v.role);
                                }
                            }

                            const missingRoles = [...missingRoleMap.values()];
                            if (missingRoles.length === 0) {
                                alreadySyncedCount++;
                            } else {
                                toUpdate.push({ member, missingRoles });
                            }
                        }

                        if (batch.size < SYNC_LIST_LIMIT || !lastId) break;
                        after = lastId;
                    }

                    const leftGuildCount = eligibleMap.size - foundEligibleIds.size;

                    if (toUpdate.length === 0) {
                        const embed = new Discord.EmbedBuilder()
                            .setTitle(`${interaction.guild.name} 的等級身分組同步結果`)
                            .setColor(process.env.EMBEDCOLOR)
                            .addFields(
                                { name: "補發成功成員數", value: "0 人（所有達標成員皆已持有）", inline: true },
                                { name: "已持有無須補發", value: `${alreadySyncedCount} 人`, inline: true },
                                { name: "已離開伺服器", value: `${leftGuildCount} 人`, inline: true }
                            )
                            .setTimestamp();

                        if (skippedRules.length > 0) {
                            embed.addFields({ name: "略過的規則", value: skippedRules.join('\n') });
                        }

                        return interaction.editReply({ embeds: [embed] });
                    }

                    syncState.phase = 'updating';
                    syncState.totalToUpdate = toUpdate.length;

                    const estMinutes = Math.ceil((toUpdate.length * 1.1) / 60);
                    const estText = toUpdate.length <= 45 ? '約 1 分鐘內' : `約 ${estMinutes} 分鐘`;

                    const startEmbed = new Discord.EmbedBuilder()
                        .setTitle(`${interaction.guild.name} 的等級身分組同步已開始`)
                        .setColor(process.env.EMBEDCOLOR)
                        .addFields(
                            { name: "待補發成員數", value: `${toUpdate.length} 人`, inline: true },
                            { name: "已持有無須補發", value: `${alreadySyncedCount} 人`, inline: true },
                            { name: "已離開伺服器", value: `${leftGuildCount} 人`, inline: true },
                            { name: "預估耗時", value: `${estText}（已轉入背景執行，完成後將在本頻道通知結果）` }
                        )
                        .setTimestamp();

                    if (skippedRules.length > 0) {
                        startEmbed.addFields({ name: "略過的規則", value: skippedRules.join('\n') });
                    }

                    await interaction.editReply({ embeds: [startEmbed] });

                    handedOffToBackground = true;
                    runBackgroundLevelRoleSync({
                        interaction,
                        guildId: interaction.guild.id,
                        guildName: interaction.guild.name,
                        syncState,
                        toUpdate,
                        alreadySyncedCount,
                        leftGuildCount,
                        skippedRules
                    }).catch(() => { });
                } catch {
                    await interaction.editReply({
                        content: "掃描伺服器成員時發生錯誤，請確認機器人已開啟 Server Members Intent 後再試。"
                    }).catch(() => { });
                } finally {
                    if (!handedOffToBackground) {
                        activeSyncs.delete(interaction.guild.id);
                    }
                }
            }

            return;
        }

        if (subcommand === 'rank') {
            const targetId = (interaction.options.getUser('user') ?? interaction.user).id;
            if (!interaction.guild.members.cache.get(targetId)) {
                const fetched = await interaction.guild.members.fetch(targetId).catch(() => null);
                if (!fetched) return interaction.reply({ content: "我沒辦法在這個伺服器中找到他。", ephemeral: true });
            }

            if (!guild.isLevelsOpen()) return interaction.reply({ content: "哎呀！這個伺服器並沒有開啟等級系統！" });

            const user = interaction.options.getUser('user') ?? interaction.user;
            if (user.bot) return interaction.reply({ content: "哎呀！機器人並不適用等級系統！", ephemeral: true });

            const userData = await guild.getUser(user.id);
            if (!userData) return interaction.reply({ content: `看來 ${user} 還沒發送在這伺服器的第一則訊息。`, ephemeral: true });

            userData.syncLevelRoles().catch(() => { });

            const level = userData.getLevel();
            const exp = userData.getExp();
            const ranking = userData.getRanking();
            const msgs = userData.getMsgs();
            const nextLevel = Math.ceil((textCommand.levelUpCalc(level)) * textCommand.avgLevelPoint);
            const previousLevel = Math.min(Math.ceil((textCommand.levelUpCalc(level - 1)) * textCommand.avgLevelPoint), exp);

            const Barlength = 20;
            const percent = Math.ceil((exp - previousLevel) / (nextLevel - previousLevel) * Barlength - 0.5);
            const rankBar = "🟨".repeat(percent).padEnd(Barlength * 2, "🟪");

            const rankshow = `\n🔹 RANK: #${ranking} 🔹 LEVEL: ${level} 🔹`;
            const nickname = interaction.guild.members.cache.get(user.id).nickname;

            // TODO: 在未來有金錢系統後記得改掉這裡的顯示，讓chips顯示
            const embed = new Discord.EmbedBuilder().setColor(process.env.EMBEDCOLOR)
                .addFields(
                    { name: `${exp - previousLevel} / ${nextLevel - previousLevel} exp. to next level`, value: rankBar, inline: true },
                )
                .setFooter({ text: `total: ${exp} exp. ${msgs} message(s). `/*${item.chips} chip(s)*/ })
                .setAuthor({
                    name: `${nickname ? `${nickname} (${user.tag})` : user.tag} ${rankshow}`,
                    iconURL: user.displayAvatarURL({ extension: "png" })
                });

            interaction.reply({ embeds: [embed] });

        } else if (interaction.options.getSubcommand() === 'ranking') {

            if (!guild.isLevelsOpen()) return interaction.reply({ content: "哎呀！這個伺服器並沒有開啟等級系統！" });

            const pageShowHax = 15;
            let page = 0;
            const userList = guild.getLevelsUserList();

            /**
             * 顯示整個伺服器的經驗值排名
             * @param {number} page 頁數
             * @returns {Discord.Embed} 包含排名的embed資料
             */
            function levelsEmbed(page) {
                let levelembed = new Discord.EmbedBuilder()
                    .setTitle(`${interaction.guild.name} 的等級排行`)
                    .setColor(process.env.EMBEDCOLOR)
                    .setThumbnail(`https://cdn.discordapp.com/icons/${guild.id}/${interaction.guild.icon}.jpg`);

                const from = page * pageShowHax;
                const to = Math.min(page * pageShowHax + pageShowHax, userList.length);
                for (let i = from; i < to; i++) {
                    const rank = userList[i].rank;
                    const levels = userList[i].levels;
                    levelembed.addFields({
                        name: `#${rank} - ${userList[i].exp} exp. (lv.${userList[i].levels})`,
                        value: `${rank === 1 ? "🥇" :
                                rank === 2 ? "🥈" :
                                    rank === 3 ? "🥉" :
                                        levels < 1 ? "🔰" :
                                            rank <= 30 ? "📒" :
                                                rank <= 100 ? "📘" :
                                                    rank <= 500 ? "📜" :
                                                        "📃"
                            } <@${userList[i].id}>`
                    });
                }
                levelembed.setDescription(`#${from + 1} ~ #${to} / #${userList.length}`);
                return levelembed;
            }

            let levels = levelsEmbed(page);
            const row = new Discord.ActionRowBuilder()
                .addComponents([
                    new Discord.ButtonBuilder().setCustomId('first').setLabel('⏮️ 第一頁').setStyle(Discord.ButtonStyle.Secondary),
                    new Discord.ButtonBuilder().setCustomId('previous').setLabel('◀️ 上一頁').setStyle(Discord.ButtonStyle.Secondary),
                    new Discord.ButtonBuilder().setCustomId('next').setLabel('下一頁 ▶️').setStyle(Discord.ButtonStyle.Secondary),
                    new Discord.ButtonBuilder().setCustomId('last').setLabel('最後一頁 ⏭️').setStyle(Discord.ButtonStyle.Secondary),
                ]);
            const msg = await interaction.reply({ embeds: [levels], components: [row], fetchReply: true });

            const filter = i => ['first', 'previous', 'next', 'last'].includes(i.customId) && !i.user.bot;
            const collector = msg.createMessageComponentCollector({ filter, time: 60 * 1000 });

            collector.on('collect', async i => {
                if (i.customId === 'first') page = 0;
                if (i.customId === 'last') page = Math.floor(userList.length / pageShowHax);
                if (i.customId === 'previous') page = Math.max(page - 1, 0);
                if (i.customId === 'next') page = Math.min(page + 1, Math.floor(userList.length / pageShowHax));

                levels = levelsEmbed(page);
                i.update({ embeds: [levels], components: [row] }).catch(() => { });
                collector.resetTimer({ time: 60 * 1000 });
            });

            collector.on('end', (c, r) => {
                if (r !== "messageDelete") {
                    interaction.editReply({ embeds: [levels], components: [] })
                }
            });

        } else if (interaction.options.getSubcommand() === 'no-dm') {

            const userData = await guild.getUser(interaction.user.id);
            const isDMOpen = userData.getDM();
            userData.changeDM();

            interaction.reply({ content: `已${isDMOpen ? "關閉" : "開啟"}你在 **${interaction.guild.name}** 的私訊升等通知。`, ephemeral: true });

        } else {
            //權限
            if (!interaction.member.permissions.has(Discord.PermissionsBitField.Flags.ManageMessages)) {
                return interaction.reply({ content: "僅限管理員使用本指令。", ephemeral: true });
            }
        }

        //以下需要管理權限

        //開關
        if (interaction.options.getSubcommand() === 'open' || interaction.options.getSubcommand() === 'close') {
            guild.setLevelsOpen(interaction.options.getSubcommand() === 'open' ? true : false);
            interaction.reply(`已${interaction.options.getSubcommand() === 'open' ? "開啟" : "關閉"}等級系統。`);

            //歸零
        } else if (interaction.options.getSubcommand() === 'reset') {
            const row = new Discord.ActionRowBuilder()
                .addComponents([
                    new Discord.ButtonBuilder().setCustomId('c').setLabel('確定').setStyle(Discord.ButtonStyle.Danger),
                ]);
            const msg = await interaction.reply({
                content: "確定要清除所有人的經驗值嗎？此動作無法復原。\n點擊下方按鈕以清除所有資料。",
                fetchReply: true,
                components: [row]
            });

            const filter = (i) => i.user.id === interaction.user.id;
            const reaction = await msg.awaitMessageComponent({ filter, componentType: Discord.ComponentType.Button, time: 5 * 60 * 1000 })
                .catch(() => { });
            if (!reaction) {
                return msg.edit({ content: "由於逾時而取消設定。", components: [] }).catch(() => { });
            } else {
                guild.resetLevels();
                msg.edit({
                    content: "已重置所有人的經驗值。",
                    components: []
                }).catch(() => { });
            }

            //更改模式
        } else if (interaction.options.getSubcommand() === 'level-up-react') {

            const mode = interaction.options.getString('mode');

            if (['MessageChannel', 'DMChannel', 'NoReact'].includes(mode)) {
                guild.setLevelsMode(mode);
                return interaction.reply(`設定完成！已將升等訊息發送模式改為 ${mode === 'MessageChannel' ? "升級當下的頻道" :
                        mode === 'DMChannel' ? "私訊用戶告知" :
                            "不做回應"
                    }。`);

            } else {
                const row = new Discord.ActionRowBuilder().addComponents(
                    new Discord.TextInputBuilder()
                        .setCustomId('chidInput')
                        .setLabel('頻道ID')
                        .setStyle(Discord.TextInputStyle.Short)
                )

                const modal = new Discord.ModalBuilder()
                    .setCustomId('chid')
                    .setTitle('請輸入要發送升等訊息的頻道。')
                    .addComponents(row)

                await interaction.showModal(modal);

                const filter = (i) => i.customId === 'chid' && i.user.id === interaction.user.id;
                interaction.awaitModalSubmit({ filter, time: 100 * 1000 }).then(async (modalInteraction) => {

                    const chid = modalInteraction.fields.getTextInputValue('chidInput');
                    const channel = interaction.guild.channels.cache.get(chid);
                    if (!channel) return modalInteraction.reply({ content: `⚠️找不到這個頻道。`, ephemeral: true })
                    if (channel.type !== Discord.ChannelType.GuildText) return modalInteraction.reply({ content: '⚠️所選擇頻道似乎不是文字頻道。', ephemeral: true });
                    if (channel.isThread()) return modalInteraction.reply({ content: '⚠️請不要將頻道設立在討論串。', ephemeral: true });
                    guild.setLevelsMode(mode);
                    guild.setLevelsChannel(channel.id);
                    modalInteraction.reply(`設定完成！已將升等訊息發送模式改為 ${channel}。`);

                }).catch(() => { });
            }

            //顯示設定
        } else if (interaction.options.getSubcommand() === 'show') {
            const levelsisworking = guild.isLevelsOpen() ? "\`🟢開啟\`" : "\`🔴關閉\`";
            const levelsReact = guild.getLevelsMode();
            const levelsReactType = levelsReact === "MessageChannel" ? "升級當下的頻道" :
                levelsReact === "SpecifyChannel" ? "指定的頻道" :
                    levelsReact === "DMChannel" ? "私訊用戶告知" :
                        "不做回應";


            const levelRoles = guild.getLevelRoles();
            const levelRoleText = levelRoles.length > 0
                ? levelRoles.map(r => `Lv.${r.level}+ → <@&${r.roleId}>`).join('\n')
                : '無';

            const embed = new Discord.EmbedBuilder()
                .setTitle(`${interaction.guild.name} 的等級排行設定`)
                .setColor(process.env.EMBEDCOLOR)
                .setThumbnail(`https://cdn.discordapp.com/icons/${interaction.guild.id}/${interaction.guild.icon}.jpg`)
                .addFields(
                    { name: "等級排行系統", value: levelsisworking, inline: true },
                    { name: "升級訊息發送模式", value: levelsReactType, inline: true },
                    { name: `等級身分組規則 (${levelRoles.length} / ${guild.maxLevelRoles})`, value: levelRoleText }
                )
                .setFooter({
                    text: `${interaction.client.user.tag} • 相關說明請查看/help`,
                    iconURL: `${interaction.client.user.displayAvatarURL({ dynamic: true })}`
                })
                .setTimestamp();

            if (levelsReact === "SpecifyChannel") {
                const channel = interaction.client.channels.cache.get(guild.getLevelsChannel());
                let lcm = `${channel ?? "undefined"}`;
                embed.addFields({ name: "升級訊息發送頻道", value: lcm, inline: true });
            }
            interaction.reply({ embeds: [embed] });
        }
    },
};

