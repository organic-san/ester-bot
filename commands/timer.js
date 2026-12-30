const Discord = require('discord.js');
const TimerDB = require('../class/timer');
const Stats = require('../class/stats');

// 儲存記憶體中運行中的 setTimeout handle (key: timerId, value: timeoutHandle)
const activeTimeouts = new Map();

module.exports = {
    data: new Discord.SlashCommandBuilder()
        .setName('timer')
        .setDescription('計時器功能')
        .addSubcommand(sub =>
            sub.setName('set')
                .setDescription('設定一個計時器')
                .addIntegerOption(opt =>
                    opt.setName('day')
                        .setDescription('幾天')
                ).addIntegerOption(opt =>
                    opt.setName('hour')
                        .setDescription('幾小時')
                ).addIntegerOption(opt =>
                    opt.setName('min')
                        .setDescription('幾分')
                ).addIntegerOption(opt =>
                    opt.setName('sec')
                        .setDescription('幾秒')
                ).addStringOption(opt =>
                    opt.setName('message')
                        .setDescription('要附加在計時器上的訊息')
                )
        ).addSubcommand(sub =>
            sub.setName('delete')
                .setDescription('刪除一個計時器')
                .addStringOption(opt =>
                    opt.setName('id')
                        .setDescription('要刪除的計時器ID')
                        .setRequired(true)
                )
        ).addSubcommand(sub =>
            sub.setName('list')
                .setDescription('查看正在倒數的計時器')
                .addStringOption(opt =>
                    opt.setName('scope')
                        .setDescription('查看範圍')
                        .addChoices(
                            { name: '頻道', value: 'channel' },
                            { name: '自己', value: 'user' }
                        )
                )
        ),
    tag: "interaction",
    restoreTimers,

    /**
     * 
     * @param {Discord.CommandInteraction} interaction 
     */
    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'set') {
            return handleSet(interaction);
        } else if (subcommand === 'delete') {
            return handleDelete(interaction);
        } else if (subcommand === 'list') {
            return handleList(interaction);
        }
    },
};

/**
 * 設定計時器
 * @param {Discord.CommandInteraction} interaction
 */
async function handleSet(interaction) {
    const maxTime = 60 * 60 * 24 * 90;

    const day = interaction.options.getInteger('day') ?? 0;
    const hour = interaction.options.getInteger('hour') ?? 0;
    const min = interaction.options.getInteger('min') ?? 0;
    const sec = interaction.options.getInteger('sec') ?? 0;
    const message = interaction.options.getString('message');
    let setTime = day * 86400 + hour * 3600 + min * 60 + sec;

    if (setTime > maxTime) return interaction.reply({ content: `時間過大！請不要大於 ${Math.floor(maxTime / 3600 / 24)} 天。`, ephemeral: true });
    if (setTime <= 0) return interaction.reply({ content: `時間太小！請不要小於0秒。`, ephemeral: true });

    const days = Math.floor(setTime / 86400);
    const hours = Math.floor((setTime % 86400) / 3600);
    let mins = Math.floor((setTime % 3600) / 60);
    let secs = setTime % 60;
    if (mins < 10) { mins = "0" + mins }
    if (secs < 10) { secs = "0" + secs }
    const displayTime = `${days} 天 ${hours}:${mins}:${secs}`;

    const endTimestamp = Date.now() + setTime * 1000;
    const timerId = generateId();

    const timerData = {
        id: timerId,
        channelId: interaction.channel.id,
        userId: interaction.user.id,
        message: message || null,
        displayTime: displayTime,
        endTimestamp: endTimestamp,
    };

    // 持久化並排程
    TimerDB.add(timerData);
    scheduleTimer(interaction.client, timerData);

    interaction.reply(`已設定一個 ${displayTime} 的計時器，` +
        `將在 <t:${Math.floor(endTimestamp / 1000)}:f> 時通知\n` +
        `-# 計時器 ID: ${timerId}`);
}

/**
 * 刪除計時器（僅限本人）
 * @param {Discord.CommandInteraction} interaction
 */
async function handleDelete(interaction) {
    const id = interaction.options.getString('id');
    const timerData = TimerDB.getById(id);

    if (!timerData) {
        return interaction.reply({ content: '找不到該計時器，請確認 ID 是否正確。', ephemeral: true });
    }

    if (timerData.userId !== interaction.user.id) {
        return interaction.reply({ content: '只能刪除自己設定的計時器。', ephemeral: true });
    }

    // 清理記憶體中的計時器，防止已刪除的計時器繼續觸發
    const timeout = activeTimeouts.get(id);
    if (timeout) {
        clearTimeout(timeout);
        activeTimeouts.delete(id);
    }

    TimerDB.remove(id);
    interaction.reply(`已刪除計時器 \`${id}\`（原設定時間: <t:${Math.floor(timerData.endTimestamp / 1000)}:R>）`);
}


/**
 * 查看正在倒數的計時器
 * @param {Discord.CommandInteraction} interaction
 */
async function handleList(interaction) {
    const scope = interaction.options.getString('scope') ?? 'user';
    const timers = scope === 'channel'
        ? TimerDB.getByChannelId(interaction.channel.id)
        : TimerDB.getByUserId(interaction.user.id);
    const now = Date.now();
    const activeTimers = timers.filter(t => t.endTimestamp > now);

    if (activeTimers.length === 0) {
        return interaction.reply({
            content: scope === 'channel' ? '此頻道目前沒有正在倒數的計時器。' : '你目前沒有正在倒數的計時器。',
            ephemeral: true,
        });
    }

    const embed = new Discord.EmbedBuilder()
        .setColor(process.env.EMBEDCOLOR || '#00AE86')
        .setTitle('⏱️ 正在倒數的計時器')
        .setDescription(
            scope === 'channel'
                ? `這個頻道目前有 **${activeTimers.length}** 個計時器正在倒數中：`
                : `你目前有 **${activeTimers.length}** 個計時器正在倒數中：`
        )
        .setTimestamp();

    // Discord Embed 限制最多 25 個 fields
    const displayList = activeTimers.slice(0, 25);

    for (const timer of displayList) {
        const endSec = Math.floor(timer.endTimestamp / 1000);
        const msg = timer.message ? `\n> 備註: ${timer.message}` : '';
        const userOrChannel = scope === 'channel'
            ? `- 設定者: <@${timer.userId}>`
            : `- 提醒頻道: <#${timer.channelId}>`;
        embed.addFields({
            name: `ID: \`${timer.id}\``,
            value: `- 剩餘時間: <t:${endSec}:R>\n- 預計結束: <t:${endSec}:f>\n${userOrChannel}${msg}`,
            inline: false,
        });
    }

    if (activeTimers.length > 25) {
        embed.setFooter({
            text: `${interaction.user.tag} · 僅顯示前 25 個計時器（尚有 ${activeTimers.length - 25} 個未顯示）`,
            iconURL: interaction.user.displayAvatarURL({ extension: 'png' }),
        });
    }

    return interaction.reply({ embeds: [embed], ephemeral: true });
}


/**
 * 產生 6 位 base36 唯一ID，碰撞時自動重新產生
 */
function generateId() {
    let id;
    do {
        id = Math.random().toString(36).slice(2, 8);
    } while (TimerDB.getById(id));
    return id;
}

const MAX_TIMEOUT = 2147483647; // 2^31 - 1

/**
 * 排程一個計時器，到時間時發送提醒並從資料庫中移除
 * setTimeout 上限為 2^31-1 ms (~24.8天)，超過時自動分段排程
 * @param {Discord.Client} client
 * @param {object} timerData
 */
function scheduleTimer(client, timerData) {
    const now = Date.now();
    const delay = timerData.endTimestamp - now;

    const fire = () => {
        activeTimeouts.delete(timerData.id);

        // 二次確認：若該計時器已被刪除，則不再發送提醒
        if (!TimerDB.getById(timerData.id)) return;

        client.channels.fetch(timerData.channelId).then(channel => {
            if (!channel) return;
            Stats.track(channel.guildId, 'trigger', 'timer');
            const userMention = `<@${timerData.userId}>`;
            if (!timerData.message) {
                channel.send(`叮叮叮！${userMention}，倒數 ${timerData.displayTime} 結束！`);
            } else {
                channel.send(`叮叮叮！${userMention}，${timerData.message}`);
            }
        }).catch(err => {
            console.error('計時器發送提醒失敗:', err);
        }).finally(() => {
            TimerDB.remove(timerData.id);
            activeTimeouts.delete(timerData.id);
        });
    };

    if (delay <= 0) {
        fire();
    } else if (delay > MAX_TIMEOUT) {
        const timeout = setTimeout(() => scheduleTimer(client, timerData), MAX_TIMEOUT);
        activeTimeouts.set(timerData.id, timeout);
    } else {
        const timeout = setTimeout(fire, delay);
        activeTimeouts.set(timerData.id, timeout);
    }
}


/**
 * 機器人啟動時從資料庫恢復所有計時器
 * @param {Discord.Client} client
 */
function restoreTimers(client) {
    const timers = TimerDB.getAll();
    if (timers.length === 0) return;
    console.log(`正在恢復 ${timers.length} 個計時器...`);
    for (const timerData of timers) {
        scheduleTimer(client, timerData);
    }
}