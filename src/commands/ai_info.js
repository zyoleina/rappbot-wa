'use strict';

const os = require('os');

const config = require('../../config');
const {
    refundQuota: coreRefundQuota,
    refundQuotaOnly: coreRefundQuotaOnly
} = require('../core/quota');
const { fetchWithTimeout, log } = require('../core/limiter');

function resolveRefundFns(ctx) {
    const doRefund = typeof ctx.refundQuota === 'function'
        ? ctx.refundQuota
        : () => coreRefundQuota(ctx.tx);
    const doRefundOnly = typeof ctx.refundQuotaOnly === 'function'
        ? ctx.refundQuotaOnly
        : () => coreRefundQuotaOnly(ctx.tx);
    return { doRefund, doRefundOnly };
}

const commands = [
    {
        name: 'ai',
        aliases: ['chatgpt'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, sender, isGroup, args, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (!args[0]) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: 'Mau nanya apa? Contoh: .ai Apa itu Termux?' }, { quoted: msg });
                return;
            }
            const prompt = args.join(' ');
            if (prompt.length > 500) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Pertanyaan terlalu panjang! Maksimal 500 karakter.' }, { quoted: msg });
                return;
            }

            await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
            if (!isGroup) await sock.sendMessage(sender, { text: '🤔 *Otak AI sedang memanas...*' }, { quoted: msg });

            try {
                const personaPrompt = `[Kamu adalah asisten bot WhatsApp yang cerdas, ramah, sedikit receh, dan menjawab dengan bahasa Indonesia yang santai tapi sopan. Jawab pertanyaan berikut dengan ringkas dan jelas: ${prompt}]`;
                const res = await fetchWithTimeout(`https://text.pollinations.ai/${encodeURIComponent(personaPrompt)}`);
                const result = await res.text();

                if (!result || !result.trim()) throw new Error('Respons AI kosong');

                if (result.includes('Free limit reached') || result.includes('Please wait')) {
                    doRefund();
                    await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    const match = result.match(/wait (\d+) seconds/);
                    await sock.sendMessage(sender, { text: `⏳ Server AI limit. Coba lagi dalam *${match ? match[1] : 'beberapa'} detik*.` }, { quoted: msg });
                    return;
                }
                await sock.sendMessage(sender, { text: result + quotaFooter }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`AI Error: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal menghubungi server AI.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'lirik',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            const { sock, msg, sender, args } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (!args[0]) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: 'Format: .lirik <judul>' }, { quoted: msg });
                return;
            }
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const res = await fetchWithTimeout(
                    `https://lrclib.net/api/search?q=${encodeURIComponent(args.join(' '))}`,
                    { headers: { 'User-Agent': 'Bot/1.0' } }
                );
                const data = await res.json();
                if (!data || data.length === 0) throw new Error('Not found');
                if (!data[0].plainLyrics) throw new Error('Instrumental');
                await sock.sendMessage(sender, {
                    text: `🎵 *${data[0].trackName}*\n${data[0].artistName}\n\n${data[0].plainLyrics}`
                }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Lirik tidak ditemukan atau instrumental.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'ping',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender }) {
            const start = Date.now();
            await sock.sendMessage(sender, { text: '⏳ Menghitung ping...' }, { quoted: msg });
            const latency = Date.now() - start;
            const uptime = process.uptime();
            const hours = Math.floor(uptime / 3600);
            const minutes = Math.floor((uptime % 3600) / 60);
            const seconds = Math.floor(uptime % 60);

            let respon = '';
            if (latency < 100) respon = 'Ngebut kayak Supra! 🏎️';
            else if (latency < 500) respon = 'Lumayan, aman terkendali. 🚶‍♂️';
            else respon = 'Lemot banget, mending pakai modem 3! 🐢';

            await sock.sendMessage(sender, {
                text: `🏓 *PONG!*\n\n⚡ *Kecepatan:* ${latency} ms\n${respon}\n⏳ *Uptime:* ${hours}j ${minutes}m ${seconds}s`
            }, { quoted: msg });
        }
    },
    {
        name: 'info',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender }) {
            const uptime = process.uptime();
            const memoryUsage = process.memoryUsage();
            const usedRam = (memoryUsage.rss / 1024 / 1024 / 1024).toFixed(2);
            const totalMem = (os.totalmem() / 1024 / 1024 / 1024).toFixed(2);
            const teksInfo = `💻 *INFO SISTEM BOT*\n\n⏱️ *Uptime:* ${Math.floor(uptime / 3600)}j ${Math.floor((uptime % 3600) / 60)}m ${Math.floor(uptime % 60)}s\n💾 *RAM Bot:* ${usedRam} GB / ${totalMem} GB\n🖥️ *OS:* ${os.type()} ${os.release()}\n⚙️ *Node.js:* ${process.version}\n\n${config.authorCredit.creditBlock}`;
            await sock.sendMessage(sender, { text: teksInfo }, { quoted: msg });
        }
    },
    {
        name: 'myid',
        aliases: ['id'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isOwner, isPremium }) {
            await sock.sendMessage(sender, {
                text: `🪪 *ID KAMU:* ${unifiedId}\n*STATUS:* ${isOwner ? 'OWNER' : (isPremium ? 'PREMIUM' : 'FREE USER')}`
            }, { quoted: msg });
        }
    }
];

module.exports = { commands };
