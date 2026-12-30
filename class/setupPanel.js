const Discord = require('discord.js');
const DCAccess = require('./discordAccess.js');
const Stats = require('./stats.js');

const { ManageMessages, ManageChannels, ViewChannel, SendMessages, AddReactions } = Discord.PermissionFlagsBits;
const HELP_URL = 'https://organic-san.gitbook.io/esterbot.help/';
const SIGNIFICANT_EARTHQUAKE = 2;

/**
 * 可從面板直接開關的功能，權限與對應的指令相同
 */
const FEATURES = {
    'welcome-message': {
        label: '歡迎訊息',
        description: '有新成員加入時，送出歡迎圖片和訊息',
        command: '/welcome-message',
        permission: ManageMessages,
        isOn: (guildData) => Boolean(guildData.getWelcomeMessageSetting().joinMessage),
        turnOn(guildData, channelId) {
            guildData.setJoinMessageChannel(channelId);
            guildData.changeWelcomeMessageState('joinMessage', true);
        },
        turnOff: (guildData) => guildData.changeWelcomeMessageState('joinMessage', false),
    },
    'earthquake': {
        label: '地震通知',
        description: '台灣發生顯著有感地震時，自動發布地震報告',
        command: '/earthquake',
        permission: ManageChannels,
        isOn: (guildData) => guildData.getEarthquakeAnnounceLevel() > 0,
        turnOn(guildData, channelId) {
            guildData.setEarthquakeAnnounceChannel(channelId);
            guildData.setEarthquakeAnnounceLevel(SIGNIFICANT_EARTHQUAKE);
        },
        turnOff(guildData) {
            guildData.setEarthquakeAnnounceChannel('');
            guildData.setEarthquakeAnnounceLevel(0);
        },
    },
    'level-up': {
        label: '集中升等通知',
        description: '把升等訊息統一發在同一個頻道，沒開的話會發在原本聊天的頻道',
        command: '/levels level-up-react',
        permission: ManageMessages,
        isOn: (guildData) => guildData.getLevelsMode() === 'SpecifyChannel',
        turnOn(guildData, channelId) {
            guildData.setLevelsChannel(channelId);
            guildData.setLevelsMode('SpecifyChannel');
        },
        turnOff: (guildData) => guildData.setLevelsMode('MessageChannel'),
    },
};

/**
 * @param {import('./guildData.js')} guildData
 * @returns {Discord.BaseMessageOptions}
 */
function createPanel(guildData) {
    const features = Object.entries(FEATURES).map(([name, feature]) => ({ name, ...feature, isEnabled: feature.isOn(guildData) }));

    const featureList = features.map(({ label, description, command, isEnabled }) =>
        `${isEnabled ? '🟢' : '⚪'} **${label}**：${description}（\`${command}\`）`
    );
    // 按鈕帶有目標狀態而非單純切換，避免設定已被指令更改時按出相反的結果
    const buttons = features.map(({ name, label, isEnabled }) =>
        new Discord.ButtonBuilder()
            .setCustomId(`setup,${name},${isEnabled ? 'off' : 'on'}`)
            .setLabel(`${isEnabled ? '關閉' : '開啟'}${label}`)
            .setStyle(isEnabled ? Discord.ButtonStyle.Secondary : Discord.ButtonStyle.Primary)
    );
    const helpButton = new Discord.ButtonBuilder()
        .setLabel('功能說明')
        .setStyle(Discord.ButtonStyle.Link)
        .setURL(HELP_URL);

    return {
        content: [
            '**嗨，謝謝邀請我加入！**',
            '等級系統正在運作中，可以用 `/levels rank` 看看自己的等級。',
            '',
            '下面這幾個功能，按按鈕可以在**這個頻道**開關，之後也可以用指令調整：',
            ...featureList,
            '',
            '-# 按鈕只有管理員能按。另外還有小遊戲、計時器等其他功能，歡迎用 `/help` 看看。',
        ].join('\n'),
        components: [
            new Discord.ActionRowBuilder().addComponents(buttons),
            new Discord.ActionRowBuilder().addComponents(helpButton),
        ],
        allowedMentions: { parse: [] },
    };
}

/**
 * 優先使用系統訊息頻道，無法發言時改用排序最前面的可發言文字頻道
 * @param {Discord.Guild} guild
 * @returns {Discord.TextChannel | undefined}
 */
function findChannel(guild) {
    const textChannels = [...guild.channels.cache.values()]
        .filter(channel => channel.type === Discord.ChannelType.GuildText)
        .sort((a, b) => a.rawPosition - b.rawPosition);
    return [guild.systemChannel, ...textChannels]
        .find(channel => channel && DCAccess.permissionsCheck(channel, ViewChannel | SendMessages | AddReactions));
}

module.exports = {
    /**
     * 機器人加入伺服器時發送初始通知
     * @param {Discord.Guild} guild
     * @param {import('./guildData.js')} guildData
     */
    async sendSetupPanel(guild, guildData) {
        try {
            const channel = findChannel(guild);
            if (!channel) throw new Error('沒有可以發言的頻道');
            await channel.send(createPanel(guildData));
            Stats.track(guild.id, 'activity', 'setup-sent');
        } catch (err) {
            Stats.track(guild.id, 'error', 'setup');
            DCAccess.log(`初始通知發送失敗: ${guild.name} (${guild.id}): ${err.message}`);
        }
    },

    /**
     * @param {Discord.ButtonInteraction} interaction
     * @param {import('./guildData.js')} guildData
     * @param {string} name 功能名稱
     * @param {string} action on 或 off
     */
    async handleSetupButton(interaction, guildData, name, action) {
        const feature = FEATURES[name];
        if (!feature) return;
        if (!interaction.member.permissions.has(feature.permission)) {
            return interaction.reply({ content: '僅限管理員使用這個按鈕。', ephemeral: true });
        }

        if (action === 'on') feature.turnOn(guildData, interaction.channel.id);
        else feature.turnOff(guildData);
        Stats.track(interaction.guild.id, 'config', `setup/${name}/${action}`);

        await interaction.update(createPanel(guildData));
    },
};
