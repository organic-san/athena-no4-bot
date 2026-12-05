const Discord = require('discord.js');
const { ChannelType, InteractionContextType } = require('discord.js');
const scheduledPoll = require('../../utility/scheduledPoll.js');
const isafe = require('../../utility/interactionSafe.js');

const NO_PERM_MSG = '你沒有使用此指令的權限。';
const MAX_RAW_OPTION_LEN = scheduledPoll.MAX_LABEL_LEN + scheduledPoll.MAX_DESC_LEN + 5;

function buildScheduleSubcommand(sub) {
    sub.setName('schedule')
        .setDescription('建立排程投票')
        .addStringOption(o => o
            .setName('title')
            .setDescription('投票標題&問題(300 字以內)')
            .setRequired(true)
            .setMaxLength(scheduledPoll.MAX_TITLE_LEN))
        .addStringOption(o => o
            .setName('time')
            .setDescription('預計建立時間(UTC+8，如 2026-12-06 20:00、12/06 20:00、20:00 或 +30m、+2h)')
            .setRequired(true)
            .setMaxLength(64))
        .addIntegerOption(o => o
            .setName('duration')
            .setDescription('投票持續時間(小時，1–768)')
            .setRequired(true)
            .setMinValue(scheduledPoll.MIN_DURATION_HOURS)
            .setMaxValue(scheduledPoll.MAX_DURATION_HOURS))
        .addStringOption(o => o
            .setName('option1')
            .setDescription('選項 1(格式：選項名稱 或 選項名稱 | 選項說明)')
            .setRequired(true)
            .setMaxLength(MAX_RAW_OPTION_LEN))
        .addStringOption(o => o
            .setName('option2')
            .setDescription('選項 2(格式：選項名稱 或 選項名稱 | 選項說明)')
            .setRequired(true)
            .setMaxLength(MAX_RAW_OPTION_LEN))
        .addAttachmentOption(o => o.setName('image1').setDescription('選項 1 圖片(PNG/JPG/GIF/WebP)'))
        .addAttachmentOption(o => o.setName('image2').setDescription('選項 2 圖片(PNG/JPG/GIF/WebP)'));

    for (let i = 3; i <= scheduledPoll.MAX_OPTIONS; i++) {
        sub.addStringOption(o => o
            .setName(`option${i}`)
            .setDescription(`選項 ${i}(格式：選項名稱 或 選項名稱 | 選項說明)`)
            .setMaxLength(MAX_RAW_OPTION_LEN));
        sub.addAttachmentOption(o => o
            .setName(`image${i}`)
            .setDescription(`選項 ${i} 圖片(PNG/JPG/GIF/WebP)`));
    }

    sub.addChannelOption(o => o
        .setName('channel')
        .setDescription('發布頻道')
        .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
        ));
    sub.addBooleanOption(o => o
        .setName('multiselect')
        .setDescription('是否允許多選(預設否)'));

    return sub;
}

module.exports = {
    tag: 'interaction',
    data: new Discord.SlashCommandBuilder()
        .setName('poll')
        .setDescription('建立排成投票')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(buildScheduleSubcommand)
        .addSubcommand(s => s
            .setName('list')
            .setDescription('查看目前設定的排成投票'))
        .addSubcommand(s => s
            .setName('cancel')
            .setDescription('取消排成投票')
            .addIntegerOption(o => o
                .setName('id')
                .setDescription('排程投票編號(可由 /poll list 查詢)')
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

        // ───────── /poll list ─────────
        if (sub === 'list') {
            const rows = scheduledPoll.listPendingPolls(interaction.guildId);
            if (rows.length === 0) {
                await interaction.reply({
                    content: '目前沒有待執行的排程投票。',
                    flags: Discord.MessageFlags.Ephemeral,
                    allowedMentions: { parse: [] },
                });
                return;
            }
            const lines = rows.map(r => {
                let opts = [];
                try { opts = JSON.parse(r.options_json); } catch { /* ignore */ }
                const imgCount = opts.filter(o => o.imageFile).length;
                const unix = Math.floor(r.scheduled_at / 1000);
                const state = r.status === 'publishing' ? '(發布中)' : '';
                const safeTitle = scheduledPoll.sanitizeSummary(r.title, 60);
                return `**#${r.id}**${state}｜${safeTitle}\n` +
                    `　頻道：<#${r.channel_id}>｜時間：<t:${unix}:F>(<t:${unix}:R>)｜時長：${r.duration_hours} 小時｜選項：${opts.length} 個(含圖片 ${imgCount} 張)｜建立者：<@${r.creator_id}>`;
            });
            const embed = new Discord.EmbedBuilder()
                .setTitle(`📅 待執行的排程投票(${rows.length} 筆)`)
                .setColor(0x5865F2)
                .setDescription(lines.join('\n\n').slice(0, 4096));
            await interaction.reply({
                embeds: [embed],
                flags: Discord.MessageFlags.Ephemeral,
                allowedMentions: { parse: [] },
            });
            return;
        }

        // ───────── /poll cancel ─────────
        if (sub === 'cancel') {
            const id = interaction.options.getInteger('id', true);
            const res = scheduledPoll.cancelPoll(interaction.guildId, id);
            if (!res.ok) {
                const msg = res.reason === 'not_found'
                    ? `找不到編號 **#${id}** 的排程投票。`
                    : `排程投票 **#${id}** 目前無法取消(可能已發布、正在發布中或已取消)。`;
                await interaction.reply({
                    content: msg,
                    flags: Discord.MessageFlags.Ephemeral,
                    allowedMentions: { parse: [] },
                });
                return;
            }
            await interaction.reply({
                content: `🗑️ 已取消排程投票 **#${id}**，並清除暫存圖片。`,
                flags: Discord.MessageFlags.Ephemeral,
                allowedMentions: { parse: [] },
            });
            return;
        }

        // ───────── /poll schedule ─────────
        if (sub === 'schedule') {
            // 下載並驗證圖片可能超過 3 秒，先以僅本人可見的方式 defer
            if (!await isafe.safeDefer(interaction, { flags: Discord.MessageFlags.Ephemeral })) return;

            const title = interaction.options.getString('title', true);
            const rawTime = interaction.options.getString('time', true);
            const duration = interaction.options.getInteger('duration', true);
            const allowMultiselect = interaction.options.getBoolean('multiselect') ?? false;
            const rawChannel = interaction.options.getChannel('channel') ?? interaction.channel;
            const targetChannel = (rawChannel && typeof rawChannel.permissionsFor === 'function')
                ? rawChannel
                : (rawChannel?.id ? await interaction.guild.channels.fetch(rawChannel.id).catch(() => null) : null);

            // 1. 跨伺服器／目標頻道權限檢查(同時確認執行者與機器人權限)
            if (!targetChannel || targetChannel.guildId !== interaction.guildId) {
                await isafe.safeRespond(interaction, { content: '目標頻道不屬於此伺服器。', allowedMentions: { parse: [] } });
                return;
            }
            const me = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);
            const permErr = scheduledPoll.checkChannelPermissions(targetChannel, interaction.member, me);
            if (permErr) {
                await isafe.safeRespond(interaction, { content: permErr, allowedMentions: { parse: [] } });
                return;
            }

            // 2. 解析預計建立時間
            const parsedTime = scheduledPoll.parseScheduleTime(rawTime);
            if (parsedTime.error) {
                await isafe.safeRespond(interaction, { content: parsedTime.error, allowedMentions: { parse: [] } });
                return;
            }

            // 3. 收集選項與對應圖片，並擋下「只傳圖片沒填對應選項文字」的誤操作
            const rawOptions = [];
            for (let i = 1; i <= scheduledPoll.MAX_OPTIONS; i++) {
                const rawText = interaction.options.getString(`option${i}`);
                const attachment = interaction.options.getAttachment(`image${i}`);
                if (!rawText && attachment) {
                    await isafe.safeRespond(interaction, {
                        content: `你上傳了 \`image${i}\`，但未填寫對應的 \`option${i}\` 選項名稱。`,
                        allowedMentions: { parse: [] },
                    });
                    return;
                }
                if (rawText) {
                    rawOptions.push({ rawText, attachment, index: i });
                }
            }

            // 4. 下載驗證圖片、寫入資料庫與暫存目錄、排入計時器
            try {
                const created = await scheduledPoll.createScheduledPoll({
                    guild: interaction.guild,
                    channel: targetChannel,
                    creatorId: interaction.user.id,
                    title,
                    rawOptions,
                    durationHours: duration,
                    allowMultiselect,
                    scheduledAtMs: parsedTime.timestampMs,
                });

                const unix = Math.floor(created.scheduledAtMs / 1000);
                const embed = new Discord.EmbedBuilder()
                    .setTitle(`✅ 已建立排程投票 #${created.id}`)
                    .setColor(0x57F287)
                    .addFields(
                        { name: '投票題目', value: created.title },
                        { name: '發布頻道', value: `<#${created.channelId}>`, inline: true },
                        { name: '預計建立時間', value: `<t:${unix}:F>(<t:${unix}:R>)`, inline: true },
                        { name: '投票持續時間', value: `${created.durationHours} 小時${created.allowMultiselect ? '(可多選)' : '(單選)'}`, inline: true },
                        { name: '選項與圖片', value: `共 ${created.optionCount} 個選項，附帶 ${created.imageCount} 張圖片` },
                    )
                    .setFooter({ text: `取消指令: /poll cancel id:${created.id}` });

                await isafe.safeRespond(interaction, {
                    embeds: [embed],
                    allowedMentions: { parse: [] },
                });
            } catch (err) {
                await isafe.safeRespond(interaction, {
                    content: `❌ 建立排程投票失敗：${scheduledPoll.sanitizeText(err.message, { allowNewlines: false })}`,
                    allowedMentions: { parse: [] },
                });
            }
        }
    },
};
