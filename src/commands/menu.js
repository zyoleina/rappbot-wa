'use strict';

const fs = require('fs');
const { state } = require('../core/db');
const {
    COOLDOWN_FREE,
    COOLDOWN_PREMIUM,
    COOLDOWN_OWNER,
    MAX_FREE_QUOTA,
    MAX_PREMIUM_QUOTA,
    MAX_FREE_YT,
    MAX_PREMIUM_YT,
    MAX_FREE_SAUDIO,
    MAX_PREMIUM_SAUDIO,
    limitConfess,
    getTodayDate
} = require('../core/quota');
const { normalizeNumber, extractRawId } = require('../core/group');
const { isSafePublicHttpsUrl, log } = require('../core/limiter');
const config = require('../../config');

let sendInteractiveMessage = null;
try {
    ({ sendInteractiveMessage } = require('gifted-btns'));
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

function resolveMenuImage({
    menuImagePath = config.paths && config.paths.menuImagePath,
    menuImageUrl = config.api && config.api.menuImageUrl
} = {}) {
    const localPath = String(menuImagePath || '').trim();
    if (localPath) {
        try {
            if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
                return { image: fs.readFileSync(localPath), source: 'local' };
            }
        } catch (e) { /* Fall through to URL or text-only */ }
    }

    const remoteUrl = String(menuImageUrl || '').trim();
    if (remoteUrl && isSafePublicHttpsUrl(remoteUrl)) {
        return { image: { url: remoteUrl }, source: 'url' };
    }

    return null;
}

function buildMenuButtons({
    prefix = config.prefix,
    ownerNumber = config.ownerNumber,
    authorCredit = config.authorCredit
} = {}) {
    const interactiveButtons = [
        {
            name: 'single_select',
            buttonParamsJson: JSON.stringify({
                title: '📂 Buka Menu',
                sections: [
                    {
                        title: '📌 FITUR UMUM (GRATIS)',
                        rows: [
                            { id: `${prefix}menu`, title: 'Menu Utama', description: 'Tampilkan menu ini' },
                            { id: `${prefix}allmenu`, title: 'All Menu (Teks)', description: 'Menu untuk pengguna iPhone/Web' },
                            { id: `${prefix}instruksi`, title: 'Instruksi', description: 'Panduan penggunaan bot' },
                            { id: `${prefix}limit`, title: 'Cek Kuota', description: 'Sisa kuota & daftar limit fitur (.listlimit)' },
                            { id: `${prefix}ping`, title: 'Ping', description: 'Cek status bot' },
                            { id: `${prefix}info`, title: 'Info Bot', description: 'Info sistem & RAM' },
                            { id: `${prefix}myid`, title: 'ID Saya', description: 'Cek ID & status' }
                        ]
                    },
                    {
                        title: '🎨 MEDIA, STIKER & AI',
                        rows: [
                            { id: `${prefix}wow`, title: 'Leak Foto 1x [PREM]', description: 'Buka media sekali lihat' },
                            { id: `${prefix}s`, title: 'Sticker (.s / .sticker)', description: 'Foto/video jadi stiker 20fps' },
                            { id: `${prefix}smeme`, title: 'Sticker Meme (.smeme)', description: 'Stiker teks atas | bawah' },
                            { id: `${prefix}saudio`, title: 'Audio Sticker (.saudio)', description: 'Stiker video/foto + suara' },
                            { id: `${prefix}brat`, title: 'Sticker Brat (.brat)', description: 'Bikin stiker teks Brat' },
                            { id: `${prefix}toimg`, title: 'To Image (.toimg)', description: 'Reply stiker jadi gambar' },
                            { id: `${prefix}rbg`, title: 'Hapus BG (.rbg)', description: 'Reply gambar hapus background' },
                            { id: `${prefix}hd`, title: 'HD Upscale (.hd)', description: 'Reply gambar jernihkan ke HD' },
                            { id: `${prefix}ai`, title: 'Tanya AI (.ai)', description: 'Tanya AI (contoh: .ai halo)' }
                        ]
                    },
                    {
                        title: '📥 DOWNLOADER & MUSIK',
                        rows: [
                            { id: `${prefix}tt`, title: 'TikTok Video (.tt)', description: 'Download video TikTok' },
                            { id: `${prefix}ttmp3`, title: 'TikTok Audio (.ttmp3)', description: 'Ambil audio MP3 dari TikTok' },
                            { id: `${prefix}yt`, title: 'YouTube Video (.yt)', description: 'Download video YouTube (480p)' },
                            { id: `${prefix}ytmp3`, title: 'YouTube MP3 (.ytmp3)', description: 'Download audio dari link/judul' },
                            { id: `${prefix}lagu`, title: 'Cari Lagu (.lagu / .play)', description: 'Info Deezer + full audio MP3' }
                        ]
                    },
                    {
                        title: '🎮 HIBURAN & TOOLS LAIN',
                        rows: [
                            { id: `${prefix}lirik`, title: 'Lirik', description: 'Cari lirik lagu' },
                            { id: `${prefix}waifu`, title: 'Waifu', description: 'Gambar anime random' },
                            { id: `${prefix}meme`, title: 'Meme', description: 'Meme random' },
                            { id: `${prefix}quote`, title: 'Quote', description: 'Kata bijak random' },
                            { id: `${prefix}khodam`, title: 'Cek Khodam', description: 'Cek khodam kamu' },
                            { id: `${prefix}jodoh`, title: 'Jodoh', description: 'Hitung kecocokan' },
                            { id: `${prefix}tebak`, title: 'Tebak-tebakan', description: 'Game tebak-tebakan' },
                            { id: `${prefix}jawab`, title: 'Jawab', description: 'Jawab tebakan' }
                        ]
                    },
                    {
                        title: '👥 KHUSUS GRUP',
                        rows: [
                            { id: `${prefix}tagall`, title: 'Tag All', description: 'Tag semua member grup' },
                            { id: `${prefix}hidetag`, title: 'Hide Tag', description: 'Tag semua tanpa nama' },
                            { id: `${prefix}kick`, title: 'Kick Member', description: 'Keluarkan member dari grup' }
                        ]
                    },
                    {
                        title: '📩 KHUSUS PM (PREMIUM)',
                        rows: [
                            { id: `${prefix}confess`, title: 'Kirim Anonim', description: 'Kirim pesan rahasia ke nomor lain' },
                            { id: `${prefix}balas`, title: 'Balas Anonim', description: 'Balas pesan anonim terakhirmu' },
                            { id: `${prefix}stop`, title: 'Stop Anonim', description: 'Hentikan sesi anonim' },
                            { id: `${prefix}block`, title: 'Block Anonim', description: 'Blokir lawan bicara anonim' },
                            { id: `${prefix}tolakanonim`, title: 'Tolak Anonim', description: 'On/Off menerima pesan anonim' },
                            { id: `${prefix}lapor`, title: 'Laporkan Anonim', description: 'Laporkan pelecehan ke Owner' }
                        ]
                    },
                    {
                        title: '👑 KHUSUS OWNER',
                        rows: [
                            { id: `${prefix}private`, title: 'Private Mode', description: 'On/Off privasi bot' },
                            { id: `${prefix}antidel`, title: 'Anti-Delete', description: 'On/Off deteksi hapus pesan' },
                            { id: `${prefix}antitrap`, title: 'Anti-Trap (Stiker)', description: 'On/Off peringatan stiker trap' },
                            { id: `${prefix}antitoxic`, title: 'Anti-Toxic (Grup)', description: 'On/Off filter kata kasar' },
                            { id: `${prefix}blgc`, title: 'Blacklist Grup', description: 'Blacklist permanen & keluar grup' },
                            { id: `${prefix}unblgc`, title: 'Unblacklist Grup', description: 'Hapus grup dari blacklist' },
                            { id: `${prefix}listblgc`, title: 'List Blacklist Grup', description: 'Lihat daftar grup ter-blacklist' },
                            { id: `${prefix}bl`, title: 'Blacklist User', description: 'Blokir akses bot user pribadi' },
                            { id: `${prefix}unbl`, title: 'Unblacklist User', description: 'Hapus user dari blacklist' },
                            { id: `${prefix}listbl`, title: 'List Blacklist User', description: 'Lihat daftar user ter-blacklist' },
                            { id: `${prefix}addtrap`, title: 'Add Trap Blacklist', description: 'Reply audio trap untuk diblokir' },
                            { id: `${prefix}deltrap`, title: 'Del Trap Blacklist', description: 'Hapus audio dari blacklist' },
                            { id: `${prefix}resetwarn`, title: 'Reset Peringatan', description: 'Reset peringatan & ban trap user' },
                            { id: `${prefix}resetlimit`, title: 'Reset Limit', description: 'Reset kuota & sanksi user' },
                            { id: `${prefix}addowner`, title: 'Add Owner', description: 'Tambah owner baru' },
                            { id: `${prefix}delowner`, title: 'Del Owner', description: 'Hapus owner' },
                            { id: `${prefix}listowner`, title: 'List Owner', description: 'Lihat daftar owner' },
                            { id: `${prefix}addpremium`, title: 'Add Premium', description: 'Tambah premium' },
                            { id: `${prefix}delpremium`, title: 'Del Premium', description: 'Hapus premium' },
                            { id: `${prefix}listpremium`, title: 'List Premium', description: 'Lihat daftar premium' }
                        ]
                    }
                ]
            })
        }
    ];

    if (ownerNumber) {
        const waUrl = `https://wa.me/${ownerNumber}`;
        interactiveButtons.push({
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text: 'Chat Owner (Beli Prem)',
                url: waUrl,
                merchant_url: waUrl
            })
        });
    }

    if (authorCredit && authorCredit.githubUrl) {
        interactiveButtons.push({
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text: 'GitHub',
                url: authorCredit.githubUrl,
                merchant_url: authorCredit.githubUrl
            })
        });
    }

    return interactiveButtons;
}

function buildMenuFooter(authorCredit = config.authorCredit) {
    return `Pilih Kategori Menu • ${authorCredit.shortCredit}`;
}

function formatRoleLabel({ isPrimaryOwner, isAddedOwner, isPremium }) {
    if (isPrimaryOwner) return '👑 Owner';
    if (isAddedOwner) return '👑 Owner+';
    if (isPremium) return '⭐ Premium';
    return '👤 Free User';
}

const commands = [
    {
        name: 'menu',
        aliases: ['help'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, isPrimaryOwner, isAddedOwner, isPremium, prefix = config.prefix }) {
            const role = formatRoleLabel({ isPrimaryOwner, isAddedOwner, isPremium });
            const botName = config.botDisplayName;
            const ownerNumber = config.ownerNumber;
            const authorCredit = config.authorCredit;
            const resolvedImage = resolveMenuImage();

            const bodyText = `╭───〔 🌸 *${botName}* 〕───
│
│ ╭─「 *INFO BOT* 」
│ │ 👤 Status  : *${role}*
│ │ 🔒 Private : *${state.settings.private ? 'ON' : 'OFF'}*
│ ╰──────────────
│
│ Silakan klik tombol di bawah untuk
│ melihat daftar fitur atau chat Owner.
│
│ _*Catatan: Jika tombol tidak muncul (iPhone/WA Web), ketik ${prefix}allmenu*_
│
╰──────────────────────
   ✧  *${botName}*  ✧`;

            const plainFallbackText = `${bodyText}\n\n${authorCredit.creditBlock}`;

            try {
                if (typeof sendInteractiveMessage !== 'function') {
                    throw new Error('gifted-btns unavailable');
                }
                const interactiveButtons = buildMenuButtons({ prefix, ownerNumber, authorCredit });

                const payload = {
                    text: bodyText,
                    footer: buildMenuFooter(authorCredit),
                    interactiveButtons
                };
                if (resolvedImage) payload.image = resolvedImage.image;

                await sendInteractiveMessage(sock, sender, payload, { quoted: msg });
            } catch (err) {
                log.error(`❌ Gagal kirim menu: ${err.message}`);
                if (resolvedImage) {
                    await sock.sendMessage(sender, { image: resolvedImage.image, caption: plainFallbackText }, { quoted: msg });
                } else {
                    await sock.sendMessage(sender, { text: plainFallbackText }, { quoted: msg });
                }
            }
        }
    },
    {
        name: 'allmenu',
        aliases: ['menuall'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, isPrimaryOwner, isAddedOwner, isPremium, prefix = config.prefix }) {
            const role = formatRoleLabel({ isPrimaryOwner, isAddedOwner, isPremium });
            const textAllMenu = `╭━━━━「 *SEMUA FITUR* 」━━━━⬣
┃
┃ 👤 *Status:* ${role}
┃
┃ 📌 *1. UTAMA*
┃ • ${prefix}menu / ${prefix}allmenu
┃ • ${prefix}limit / ${prefix}cekkuota
┃ • ${prefix}ping / ${prefix}info / ${prefix}myid
┃
┃ 🎨 *2. MEDIA & STIKER*
┃ • ${prefix}sticker / ${prefix}stiker (Foto & Video)
┃ • ${prefix}smeme <atas | bawah>
┃ • ${prefix}saudio <video/foto> (Stiker + Suara)
┃ • ${prefix}toimage / ${prefix}toimg
┃ • ${prefix}brat <teks> / ${prefix}removebg / ${prefix}hd
┃
┃ 🤖 *3. AI & HIBURAN*
┃ • ${prefix}ai / ${prefix}chatgpt <teks>
┃ • ${prefix}quote / ${prefix}quotes
┃ • ${prefix}tebak / ${prefix}jawab <jawaban>
┃ • ${prefix}cekkhodam / ${prefix}khodam <nama>
┃ • ${prefix}jodoh <nama1> & <nama2>
┃ • ${prefix}waifu / ${prefix}meme / ${prefix}lirik <judul>
┃
┃ ⭐ *4. PREMIUM TOOLS*
┃ • ${prefix}wow / ${prefix}rvo / ${prefix}leak
┃   _(Reply foto/video sekali lihat)_
┃
┃ 📥 *5. DOWNLOADER*
┃ • ${prefix}tiktok / ${prefix}tt / ${prefix}ttmp3 <link>
┃ • ${prefix}yt / ${prefix}ytmp3 / ${prefix}lagu <link/judul>
┃
┃ 📩 *6. KHUSUS PM (PREMIUM)*
┃ • ${prefix}confess <nomor> <pesan> (Mulai Anonim)
┃ • ${prefix}balas <pesan> (Balas Anonim)
┃ • ${prefix}stop / ${prefix}block
┃ • ${prefix}tolakanonim (On/Off)
┃ • ${prefix}lapor (Laporkan Abuse)
┃
┃ 👥 *7. KHUSUS GRUP*
┃ • ${prefix}tagall <pesan> / ${prefix}hidetag <pesan> / ${prefix}kick
┃
┃ 👑 *8. KHUSUS OWNER*
┃ • ${prefix}private / ${prefix}antidel / ${prefix}antitoxic / ${prefix}antitrap
┃ • ${prefix}setlog / ${prefix}update
┃ • ${prefix}blgc / ${prefix}unblgc / ${prefix}listblgc (Blacklist Grup)
┃ • ${prefix}bl / ${prefix}unbl / ${prefix}listbl (Blacklist User)
┃ • ${prefix}addtrap / ${prefix}deltrap / ${prefix}testtrap (Trap Audio)
┃ • ${prefix}resetwarn <nomor/reply/all>
┃ • ${prefix}resetlimit <nomor>
┃ • ${prefix}addowner / ${prefix}delowner / ${prefix}listowner
┃ • ${prefix}addpremium / ${prefix}delpremium / ${prefix}listpremium
┃
╰━━━━━━━━━━━━━━━━━━━━⬣`;
            await sock.sendMessage(sender, { text: textAllMenu }, { quoted: msg });
        }
    },
    {
        name: 'owner',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender }) {
            const ownerNumber = config.ownerNumber;
            const displayName = config.ownerDisplayName || `Owner ${config.botDisplayName}`;
            const creditBlock = config.authorCredit.creditBlock;
            if (!ownerNumber) {
                await sock.sendMessage(sender, {
                    text: `👤 *${displayName}*\n\nNomor Owner belum dikonfigurasi.\n\n${creditBlock}`
                }, { quoted: msg });
                return;
            }
            const ownerJid = `${ownerNumber}@s.whatsapp.net`;
            await sock.sendMessage(sender, {
                text: `👤 *OWNER BOT*\n\nSilakan hubungi Owner jika butuh bantuan atau ingin membeli Premium.\n\n${creditBlock}`,
                mentions: [ownerJid],
                contacts: {
                    displayName,
                    contacts: [{
                        vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:${displayName}\nTEL;type=CELL;type=VOICE;waid=${ownerNumber}:+${ownerNumber}\nEND:VCARD`
                    }]
                }
            }, { quoted: msg });
        }
    },
    {
        name: 'instruksi',
        aliases: ['tutor', 'cara', 'panduan'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, prefix = config.prefix }) {
            const textInstruksi = `╭━━━━「 *PANDUAN* 」━━━━⬣
┃
┃ • ${prefix}sticker (Foto/Video) / ${prefix}smeme / ${prefix}toimage
┃ • ${prefix}saudio <video/foto> (Stiker + Suara)
┃ • ${prefix}brat <teks> / ${prefix}removebg / ${prefix}hd
┃ • ${prefix}ai / ${prefix}quote / ${prefix}tebak / ${prefix}jawab
┃ • ${prefix}khodam / ${prefix}jodoh / ${prefix}waifu / ${prefix}meme
┃ • ${prefix}lirik / ${prefix}tiktok / ${prefix}yt / ${prefix}lagu / ${prefix}info / ${prefix}limit
┃ • ${prefix}tagall / ${prefix}hidetag / ${prefix}kick
┃
┃ 📩 *KHUSUS PM (PREMIUM):*
┃ • ${prefix}confess <nomor> <pesan>
┃ • ${prefix}balas <pesan> / ${prefix}stop / ${prefix}block
┃ • ${prefix}tolakanonim / ${prefix}lapor
┃
┃ ⭐ *PREMIUM TOOLS:*
┃ • ${prefix}wow (Buka foto/video 1x lihat)
┃
┃ 👑 *OWNER TOOLS:*
┃ • ${prefix}private / ${prefix}antidel / ${prefix}antitoxic / ${prefix}antitrap
┃ • ${prefix}addtrap / ${prefix}deltrap / ${prefix}testtrap (Trap Audio)
┃ • ${prefix}resetwarn <nomor/reply/all>
┃ • ${prefix}resetlimit <nomor>
┃ • ${prefix}add/del/list owner & premium
┃
┃ ⚠️ *CATATAN KUOTA HARIAN:*
┃ • Free: ${MAX_FREE_QUOTA}x Utama | ${MAX_FREE_YT}x YT/Lagu | ${MAX_FREE_SAUDIO}x Audio Sticker
┃ • Premium: ${MAX_PREMIUM_QUOTA}x Utama | ${MAX_PREMIUM_YT}x YT/Lagu | ${MAX_PREMIUM_SAUDIO}x Audio Sticker | ${limitConfess.premium}x Anonim
┃ • Owner: Bebas. Reset limit pukul 00:00 WIB.
┃
╰━━━━━━━━━━━━━━━━━━━━⬣`;
            await sock.sendMessage(sender, { text: textInstruksi }, { quoted: msg });
        }
    },
    {
        name: 'limit',
        aliases: ['ceklimit', 'cekkuota', 'listlimit'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, content, sender, senderJid, unifiedId, isOwner, isPremium }) {
            const ctxInfo = content.extendedTextMessage?.contextInfo;
            const mentionedJid = ctxInfo?.mentionedJid?.[0] || ctxInfo?.participant;
            const isSelf = !mentionedJid || mentionedJid === senderJid;
            const targetJid = isSelf ? senderJid : mentionedJid;
            const targetId = isSelf ? unifiedId : extractRawId(targetJid);

            const targetIsOwner = isSelf
                ? isOwner
                : Boolean(
                    (config.ownerNumber && targetId === normalizeNumber(config.ownerNumber))
                    || state.addedOwners.includes(targetId)
                );
            const targetIsPrem = targetIsOwner || (isSelf ? isPremium : state.premiumUsers.includes(targetId));

            const today = getTodayDate();
            const rawTargetData = state.dailyLimits[targetId];
            const tData = (!rawTargetData || rawTargetData.date !== today)
                ? { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today }
                : rawTargetData;

            const kastaLabel = targetIsOwner ? '👑 OWNER' : (targetIsPrem ? '💎 PREMIUM' : '🆓 FREE USER');
            const cdDetik = targetIsOwner ? (COOLDOWN_OWNER / 1000) : (targetIsPrem ? (COOLDOWN_PREMIUM / 1000) : (COOLDOWN_FREE / 1000));

            const maxMain = targetIsOwner ? '∞' : (targetIsPrem ? MAX_PREMIUM_QUOTA : MAX_FREE_QUOTA);
            const sisaMain = targetIsOwner ? '∞' : Math.max(0, maxMain - (tData.count || 0));

            const maxYt = targetIsOwner ? '∞' : (targetIsPrem ? MAX_PREMIUM_YT : MAX_FREE_YT);
            const sisaYt = targetIsOwner ? '∞' : Math.max(0, maxYt - (tData.ytCount || 0));

            const maxSaudio = targetIsOwner ? '∞' : (targetIsPrem ? MAX_PREMIUM_SAUDIO : MAX_FREE_SAUDIO);
            const sisaSaudio = targetIsOwner ? '∞' : Math.max(0, maxSaudio - (tData.saudioCount || 0));

            const maxConfess = targetIsOwner ? '∞' : (targetIsPrem ? limitConfess.premium : limitConfess.free);
            const sisaConfess = targetIsOwner ? '∞' : Math.max(0, maxConfess - (tData.confessCount || 0));

            const limitText = `📊 *STATUS & DAFTAR LIMIT FITUR* 📊

👤 *User:* @${targetId}
🏅 *Kasta Akun:* ${kastaLabel}
⏱️ *Cooldown:* ${cdDetik} detik

━━━ *SISA KUOTA HARI INI* ━━━
📦 *Kuota Utama:* ${sisaMain} / ${maxMain}
🎬 *YouTube & Lagu:* ${sisaYt} / ${maxYt}
🔊 *Audio Sticker:* ${sisaSaudio} / ${maxSaudio}
🎭 *Anonim (Confess):* ${sisaConfess} / ${maxConfess}

━━━ *LIST LIMIT PER KASTA* ━━━
1️⃣ *Kuota Utama* (${MAX_FREE_QUOTA}x Free | ${MAX_PREMIUM_QUOTA}x Prem)
   ↳ _.s, .smeme, .brat, .toimg, .hd, .rbg, .ai, .tt, .ttmp3, .leak_
2️⃣ *YouTube & Lagu* (${MAX_FREE_YT}x Free | ${MAX_PREMIUM_YT}x Prem)
   ↳ _.yt, .ytmp3, .lagu, .play, .deezer_
3️⃣ *Audio Sticker* (${MAX_FREE_SAUDIO}x Free | ${MAX_PREMIUM_SAUDIO}x Prem)
   ↳ _.saudio_
4️⃣ *Anonim / Confess* (${limitConfess.free}x Free | ${limitConfess.premium}x Prem)
   ↳ _.confess_
5️⃣ *Fitur Ringan* (♾️ *UNLIMITED* Semua Kasta)
   ↳ _.lirik, .meme, .waifu, .quote, .khodam, .jodoh, .tebak_

⏰ *Reset Kuota:* Setiap pukul 00:00 WIB`;

            await sock.sendMessage(sender, { text: limitText, mentions: [targetJid] }, { quoted: msg });
        }
    }
];

module.exports = {
    commands,
    resolveMenuImage,
    buildMenuButtons,
    buildMenuFooter
};
