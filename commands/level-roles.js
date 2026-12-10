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
        .setName('level-roles')
        .setDescription('管理等級身分組獎勵設定')
        .setDefaultMemberPermissions(Discord.PermissionFlagsBits.ManageRoles)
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
                        .setDescription('規則 ID（可用 /level-roles list 查詢）')
                        .setMinValue(1)
                        .setRequired(true)
                )
        )
        .addSubcommand(opt =>
            opt.setName('list')
                .setDescription('查看目前伺服器的等級身分組規則，僅限具有管理身分組權限人員操作')
        )
        .addSubcommand(opt =>
            opt.setName('sync')
                .setDescription('同步補發等級身分組給目前已達標的成員，僅限具有管理身分組權限人員操作')
        ),
    tag: "interaction",

    /**
     * 
     * @param {Discord.CommandInteraction} interaction 
     */
    async execute(interaction) {
        if (!interaction.member.permissions.has(Discord.PermissionsBitField.Flags.ManageRoles)) {
            return interaction.reply({ content: "僅限具有「管理身分組」權限的人員使用本指令。", ephemeral: true });
        }

        const guild = new GuildDataMap().get(interaction.guild.id);
        const subcommand = interaction.options.getSubcommand(false);

        if (subcommand === 'list') {
            const rules = guild.getLevelRoles();
            if (rules.length === 0) {
                return interaction.reply(`這個伺服器目前沒有設定等級身分組規則（上限 ${guild.maxLevelRoles} 組）。`);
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
                    text: `目前規則數：${rules.length} / ${guild.maxLevelRoles} • 身分組採累加制`
                })
                .setTimestamp();

            return interaction.reply({ embeds: [embed] });

        } else if (subcommand === 'add') {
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
                content: `新增成功！規則 ID: \`${ruleId}\`（**Lv.${level}+** → ${role}）\n目前規則數：${guild.getLevelRoleCount()} / ${guild.maxLevelRoles}。\n可使用 \`/level-roles sync\` 為目前已達標的成員補發身分組。`,
                allowedMentions: { roles: [] }
            });

        } else if (subcommand === 'remove') {
            const id = interaction.options.getInteger('id');
            const rule = guild.getLevelRoleById(id);

            if (!rule) {
                return interaction.reply({
                    content: `找不到規則 ID 為 \`${id}\` 的設定，請使用 \`/level-roles list\` 確認。`,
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
    },
};
