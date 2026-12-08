const Discord = require('discord.js');
const { ChannelType, InteractionContextType } = require('discord.js');
const scheduledPoll = require('../../utility/scheduledPoll.js');
const scheduledMessage = require('../../utility/scheduledMessage.js');
const isafe = require('../../utility/interactionSafe.js');

const NO_PERM_MSG = '你沒有使用此指令的權限。';

function buildScheduleSubcommand(sub) {
    sub.setName('schedule')
        .setDescription('建立排程訊息（支援純文字、純圖片或圖文並發）')
        .addStringOption(o => o
            .setName('time')
            .setDescription('預計發布時間(UTC+8，如 2026-12-08 20:00、12/08 20:00、20:00 或 +30m、+2h)')
            .setRequired(true)
            .setMaxLength(64))
        .addStringOption(o => o
            .setName('content')
            .setDescription('要發布的訊息內容(2000 字以內，若只發圖片可留空)')
            .setMaxLength(scheduledPoll.MAX_MSG_LEN));

    for (let i = 1; i <= scheduledMessage.MAX_IMAGES; i++) {
        sub.addAttachmentOption(o => o
            .setName(`image${i}`)
            .setDescription(`附帶圖片 ${i}(PNG/JPG/GIF/WebP)`));
    }

    sub.addChannelOption(o => o
        .setName('channel')
        .setDescription('發布頻道(預設目前頻道)')
        .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
        ));

    return sub;
}

module.exports = {
    tag: 'interaction',
    data: new Discord.SlashCommandBuilder()
        .setName('timer-message')
        .setDescription('排程發布訊息與圖片')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(buildScheduleSubcommand)
        .addSubcommand(s => s
            .setName('list')
            .setDescription('查看目前待執行的排程訊息'))
        .addSubcommand(s => s
            .setName('cancel')
            .setDescription('取消指定編號的排程訊息')
            .addIntegerOption(o => o
                .setName('id')
                .setDescription('排程訊息編號(可由 /timer-message list 查詢)')
                .setRequired(true)
                .setMinValue(1))),

    async execute(client, interaction) {
        if (!interaction.guild) {
            await interaction.reply({ content: '此指令只能在伺服器內使用。', flags: Discord.MessageFlags.Ephemeral });
            return;
        }
        if (!scheduledPoll.canManagePolls(interaction)) {
            await interaction.reply({ content: NO_PERM_MSG, flags: Discord.MessageFlags.Ephemeral });
            return;
        }

        const sub = interaction.options.getSubcommand();

        // ───────── /timer-message list ─────────
        if (sub === 'list') {
            const rows = scheduledMessage.listPendingMessages(interaction.guildId);
            if (rows.length === 0) {
                await interaction.reply({
                    content: '目前沒有待執行的排程訊息。',
                    flags: Discord.MessageFlags.Ephemeral,
                    allowedMentions: { parse: [] },
                });
                return;
            }
            const lines = rows.map(r => {
                let imgs = [];
                try { imgs = JSON.parse(r.images_json || '[]'); } catch { /* ignore */ }
                const unix = Math.floor(r.scheduled_at / 1000);
                const state = r.status === 'publishing' ? '(發布中)' : '';
                const preview = r.content ? scheduledPoll.sanitizeSummary(r.content, 60) : '(純圖片訊息)';
                return `**#${r.id}**${state}｜${preview}\n` +
                    `　頻道：<#${r.channel_id}>｜時間：<t:${unix}:F>(<t:${unix}:R>)｜圖片：${imgs.length} 張｜建立者：<@${r.creator_id}>`;
            });
            const embed = new Discord.EmbedBuilder()
                .setTitle(`📅 待執行的排程訊息(${rows.length} 筆)`)
                .setColor(0x5865F2)
                .setDescription(lines.join('\n\n').slice(0, 4096));
            await interaction.reply({
                embeds: [embed],
                flags: Discord.MessageFlags.Ephemeral,
                allowedMentions: { parse: [] },
            });
            return;
        }

        // ───────── /timer-message cancel ─────────
        if (sub === 'cancel') {
            const id = interaction.options.getInteger('id', true);
            const res = scheduledMessage.cancelMessage(interaction.guildId, id);
            if (!res.ok) {
                const msg = res.reason === 'not_found'
                    ? `找不到編號 **#${id}** 的排程訊息。`
                    : `排程訊息 **#${id}** 目前無法取消(可能已發布、正在發布中或已取消)。`;
                await interaction.reply({
                    content: msg,
                    flags: Discord.MessageFlags.Ephemeral,
                    allowedMentions: { parse: [] },
                });
                return;
            }
            await interaction.reply({
                content: `🗑️ 已取消排程訊息 **#${id}**，並清除暫存圖片。`,
                flags: Discord.MessageFlags.Ephemeral,
                allowedMentions: { parse: [] },
            });
            return;
        }

        // ───────── /timer-message schedule ─────────
        if (sub === 'schedule') {
            // 下載並驗證圖片可能超過 3 秒，先 defer 佔位（比照 /poll schedule 公開顯示結果）
            if (!await isafe.safeDefer(interaction)) return;

            const rawTime = interaction.options.getString('time', true);
            const content = interaction.options.getString('content') ?? '';
            const rawChannel = interaction.options.getChannel('channel') ?? interaction.channel;
            const targetChannel = (rawChannel && typeof rawChannel.permissionsFor === 'function')
                ? rawChannel
                : (rawChannel?.id ? await interaction.guild.channels.fetch(rawChannel.id).catch(() => null) : null);

            // 1. 跨伺服器／目標頻道權限檢查
            if (!targetChannel || targetChannel.guildId !== interaction.guildId) {
                await isafe.safeRespond(interaction, { content: '目標頻道不屬於此伺服器。', allowedMentions: { parse: [] } });
                return;
            }
            const me = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);
            const permErr = scheduledPoll.checkChannelPermissions(targetChannel, interaction.member, me, { requirePolls: false });
            if (permErr) {
                await isafe.safeRespond(interaction, { content: permErr, allowedMentions: { parse: [] } });
                return;
            }

            // 2. 解析預計發布時間
            const parsedTime = scheduledPoll.parseScheduleTime(rawTime);
            if (parsedTime.error) {
                await isafe.safeRespond(interaction, { content: parsedTime.error, allowedMentions: { parse: [] } });
                return;
            }

            // 3. 收集附件圖片
            const attachments = [];
            for (let i = 1; i <= scheduledMessage.MAX_IMAGES; i++) {
                const attachment = interaction.options.getAttachment(`image${i}`);
                if (attachment) attachments.push({ attachment, index: i });
            }

            // 4. 下載驗證圖片、寫入資料庫與暫存目錄、排入計時器
            try {
                const created = await scheduledMessage.createScheduledMessage({
                    guild: interaction.guild,
                    channel: targetChannel,
                    creatorId: interaction.user.id,
                    content,
                    attachments,
                    scheduledAtMs: parsedTime.timestampMs,
                });

                const unix = Math.floor(created.scheduledAtMs / 1000);
                const preview = created.content
                    ? (created.content.length > 300 ? `${created.content.slice(0, 299)}…` : created.content)
                    : '(無文字，僅發布圖片)';
                const embed = new Discord.EmbedBuilder()
                    .setTitle(`✅ 已建立排程訊息 #${created.id}`)
                    .setColor(0x57F287)
                    .addFields(
                        { name: '訊息內容預覽', value: preview },
                        { name: '發布頻道', value: `<#${created.channelId}>`, inline: true },
                        { name: '預計發布時間', value: `<t:${unix}:F>(<t:${unix}:R>)`, inline: true },
                        { name: '附帶圖片', value: `${created.imageCount} 張`, inline: true },
                    )
                    .setFooter({ text: `取消指令: /timer-message cancel id:${created.id}` });

                await isafe.safeRespond(interaction, {
                    embeds: [embed],
                    allowedMentions: { parse: [] },
                });
            } catch (err) {
                await isafe.safeRespond(interaction, {
                    content: `❌ 建立排程訊息失敗：${scheduledPoll.sanitizeText(err.message, { allowNewlines: false })}`,
                    allowedMentions: { parse: [] },
                });
            }
        }
    },
};
