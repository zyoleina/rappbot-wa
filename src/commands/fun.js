'use strict';

const {
    refundQuotaOnly: coreRefundQuotaOnly
} = require('../core/quota');
const { fetchWithTimeout } = require('../core/limiter');

const tebakTebakanList = [
    { q: 'Gajah terbang kelihatan apanya?', a: ['kelihatan bohongnya', 'bohongnya'] },
    { q: 'Ikan apa yang paling sering berhenti?', a: ['ikan paus', 'paus'] },
    { q: 'Sayur apa yang jago nyanyi?', a: ['kolplay', 'coldplay'] },
    { q: 'Lele apa yang bisa terbang?', a: ['lelelawar', 'kelelawar'] },
    { q: 'Penyanyi luar negeri yang hobi sepedaan?', a: ['selena gowes', 'selena gomez'] },
    { q: 'Kenapa zombie kalau nyerang selalu rame-rame?', a: ['karena kalau sendiri zomblo', 'zomblo'] },
    { q: 'Huruf apa yang paling kedinginan?', a: ['huruf b', 'b'] },
    { q: 'Kucing apa yang paling kuno?', a: ['kucinggalan zaman', 'ketinggalan zaman'] },
    { q: 'Daun apa yang nggak pernah gugur?', a: ['daun telinga', 'telinga'] },
    { q: 'Pintu apa yang didorong sepuluh orang pun nggak bakal kebuka?', a: ['pintu geser', 'pintu tarik'] },
    { q: 'Benda apa yang kalau dipotong malah makin tinggi?', a: ['celana', 'celana panjang'] },
    { q: 'Kenapa air mata warnanya bening?', a: ['kalau hijau namanya air matcha', 'air matcha'] },
    { q: 'Sate apa yang asalnya dari luar angkasa?', a: ['sate lite', 'satelit'] },
    { q: 'Kopi apa yang paling pahit?', a: ['kopilih dia', 'kopilih dia daripada aku'] },
    { q: 'Hewan apa yang paling hening?', a: ['semut', 'semute'] },
    { q: 'Ayam apa yang paling bikin kesel?', a: ['ayamnya habis', 'ayam habis'] },
    { q: 'Makanan apa yang paling sadar posisi?', a: ['tahu diri'] },
    { q: 'Kenapa matahari tenggelam?', a: ['karena nggak bisa berenang', 'nggak bisa renang'] }
];

const khodamList = [
    { nama: 'Pocong Ceria', desc: 'Suka nge-prank tengah malam, tapi takut sama setan.' },
    { nama: 'Kuntilanak Pemalu', desc: 'Kalo ketemu orang langsung kabur, padahal dia yang hantu.' },
    { nama: 'Genderuwo Baik Hati', desc: 'Sering bantuin nenek-nenek nyebrang jalan (walaupun bikin takut).' },
    { nama: 'Tuyul Sawit', desc: 'Bukan nyolong duit, tapi nyolong buah kelapa sawit buat dijual.' },
    { nama: 'Sandal Jepit Sakti', desc: 'Bisa nempel di kaki selama 3 hari tanpa dilepas.' },
    { nama: 'Bakso Beranak', desc: 'Kalo dipanggil suka muncul tiba-tiba di mangkok.' },
    { nama: 'Monyet Belanda', desc: 'Hobinya nongkrong di pinggir jalan sambil ngopi.' },
    { nama: 'Kucing Oren', desc: 'Khodam paling berisik, suka minta makanan tapi gak pernah bayar.' },
    { nama: 'Naga Terbang', desc: 'Kalo kentut bisa bikin gempa 5 skala richter.' },
    { nama: 'Singa Pensiun', desc: 'Dulu garang, sekarang cuma bisa ngorok di teras rumah.' },
    { nama: 'Pesawat Kertas', desc: 'Setiap malam mimpi bisa terbang ke Eropa, tapi pas bangun masih di kasur.' },
    { nama: 'Batu Akik', desc: 'Kalo dibawa ke pasar bisa bikin penjualnya kebingungan.' }
];

const offlineQuotes = [
    { q: 'Kesuksesan tidak akan datang, tapi kurir paket pasti datang.', a: 'Anonim' },
    { q: 'Jangan menyerah, hari esok akan lebih baik (kalo ada duit).', a: 'Anonim' },
    { q: 'Hidup ini singkat, jadi lakukan apa yang membuatmu bahagia (asal jangan ditangkap polisi).', a: 'Anonim' },
    { q: 'Cinta itu buta, tapi tetap aja gak bisa lihat saldo ATM.', a: 'Anonim' },
    { q: 'Jomblo itu pilihan, tapi dipilih terus juga gak enak.', a: 'Anonim' }
];

const quizState = {
    activeQuiz: {},
    quizAttempts: {},
    userScores: {},
    quizTimers: new Map()
};

function resolveRefundOnly(ctx) {
    return typeof ctx.refundQuotaOnly === 'function'
        ? ctx.refundQuotaOnly
        : () => coreRefundQuotaOnly(ctx.tx);
}

// Pure random .jodoh calculation
function computeJodoh(args, rng = Math.random) {
    const rawInput = (Array.isArray(args) ? args.join(' ') : String(args || '')).trim();
    if (!rawInput.includes('&')) return { ok: false };
    const [nama1, nama2] = rawInput.split('&').map((v) => v.trim());
    if (!nama1 || !nama2) return { ok: false };

    const persen = Math.floor(rng() * 100) + 1;
    let pesan = '';
    if (persen > 90) pesan = '💍 *LANGSUNG NIKAH AJA!* Jangan pikir panjang, langsung tembak aja!';
    else if (persen > 70) pesan = '🔥 *COCOK BANGET!* Ini sih udah jodohnya, tinggal nunggu halal aja.';
    else if (persen > 50) pesan = '😏 *BISA DI-COBA.* Tapi tetep waspada, jangan sampai ditinggal di pelaminan.';
    else if (persen > 30) pesan = '🤔 *HMM...* Mending jadi teman, daripada nanti sakit hati.';
    else pesan = '💔 *MENDING JOMBLO.* Lebih baik fokus cari duit daripada cari dia.';

    return { ok: true, nama1, nama2, persen, pesan };
}

const commands = [
    {
        name: 'meme',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender }) {
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const res = await fetchWithTimeout('https://meme-api.com/gimme');
                const data = await res.json();
                await sock.sendMessage(sender, { image: { url: data.url }, caption: `😂 *${data.title}*\n👤 u/${data.author}` }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal ambil meme.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'waifu',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender }) {
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const res = await fetchWithTimeout('https://nekos.best/api/v2/waifu');
                const data = await res.json();
                await sock.sendMessage(sender, { image: { url: data.results[0].url }, caption: '🌸 Waifu untukmu.' }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                const fallbackUrl = 'https://i.pinimg.com/736x/8e/9c/51/8e9c51f8c99f8c12d27f6731489c8a45.jpg';
                await sock.sendMessage(sender, { image: { url: fallbackUrl }, caption: '🌸 Random Waifu untukmu.' }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            }
        }
    },
    {
        name: 'quote',
        aliases: ['quotes'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender }) {
            try {
                const res = await fetchWithTimeout('https://zenquotes.io/api/random');
                const data = await res.json();
                await sock.sendMessage(sender, { text: `*"${data[0].q}"*\n\n— ${data[0].a}` }, { quoted: msg });
            } catch (err) {
                const rand = offlineQuotes[Math.floor(Math.random() * offlineQuotes.length)];
                await sock.sendMessage(sender, { text: `*"${rand.q}"*\n\n— ${rand.a}` }, { quoted: msg });
            }
        }
    },
    {
        name: 'cekkhodam',
        aliases: ['khodam'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            const { sock, msg, sender, args } = ctx;
            const doRefundOnly = resolveRefundOnly(ctx);
            if (!args[0]) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: 'Format: .khodam <namamu>' }, { quoted: msg });
                return;
            }
            const k = khodamList[Math.floor(Math.random() * khodamList.length)];
            await sock.sendMessage(sender, {
                text: `🔮 *KHODAM*\nNama: *${args.join(' ')}*\nKhodam: *${k.nama}*\n_"${k.desc}"_`
            }, { quoted: msg });
        }
    },
    {
        name: 'jodoh',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            const { sock, msg, sender, args, rng } = ctx;
            const doRefundOnly = resolveRefundOnly(ctx);
            const result = computeJodoh(args, typeof rng === 'function' ? rng : Math.random);
            if (!result.ok) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: 'Format: .jodoh <nama1> & <nama2>' }, { quoted: msg });
                return;
            }
            await sock.sendMessage(sender, {
                text: `💖 *RAMALAN JODOH*\n\n${result.nama1} ❤️ ${result.nama2}\n\nPersentase: *${result.persen}%*\n\n${result.pesan}`
            }, { quoted: msg });
        }
    },
    {
        name: 'tebak',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, unifiedId }) {
            const quizKey = `${sender}:${unifiedId}`;
            if (quizState.activeQuiz[quizKey]) {
                await sock.sendMessage(sender, { text: '❌ Masih ada soal aktif!' }, { quoted: msg });
                return;
            }
            const q = tebakTebakanList[Math.floor(Math.random() * tebakTebakanList.length)];
            quizState.activeQuiz[quizKey] = Array.isArray(q.a) ? q.a.map((v) => v.toLowerCase()) : [q.a.toLowerCase()];
            quizState.quizAttempts[quizKey] = 0;

            const timer = setTimeout(async () => {
                if (!quizState.activeQuiz[quizKey]) return;
                const answer = quizState.activeQuiz[quizKey][0];
                delete quizState.activeQuiz[quizKey];
                delete quizState.quizAttempts[quizKey];
                quizState.quizTimers.delete(quizKey);
                try {
                    await sock.sendMessage(sender, { text: `⏰ Waktu habis! Jawabannya: *${answer}*` });
                } catch (e) {}
            }, 30000);

            quizState.quizTimers.set(quizKey, timer);
            await sock.sendMessage(sender, { text: `🧩 *TEBAK*\n\n${q.q}\n\nJawab: *.jawab <jawaban>*` }, { quoted: msg });
        }
    },
    {
        name: 'jawab',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, unifiedId, args }) {
            const quizKey = `${sender}:${unifiedId}`;
            if (!quizState.activeQuiz[quizKey]) {
                await sock.sendMessage(sender, { text: '❌ Tidak ada soal aktif.' }, { quoted: msg });
                return;
            }
            if (!args[0]) {
                await sock.sendMessage(sender, { text: 'Format: *.jawab <jawaban>*' }, { quoted: msg });
                return;
            }
            const userAns = args.join(' ').trim().toLowerCase();
            if (quizState.activeQuiz[quizKey].includes(userAns)) {
                quizState.userScores[unifiedId] = (quizState.userScores[unifiedId] || 0) + 10;
                clearTimeout(quizState.quizTimers.get(quizKey));
                quizState.quizTimers.delete(quizKey);
                delete quizState.activeQuiz[quizKey];
                delete quizState.quizAttempts[quizKey];
                await sock.sendMessage(sender, {
                    text: `✅ *BENAR!* +10 Poin (Total: ${quizState.userScores[unifiedId]})`
                }, { quoted: msg });
            } else {
                quizState.quizAttempts[quizKey]++;
                if (quizState.quizAttempts[quizKey] >= 3) {
                    const answer = quizState.activeQuiz[quizKey][0];
                    clearTimeout(quizState.quizTimers.get(quizKey));
                    quizState.quizTimers.delete(quizKey);
                    delete quizState.activeQuiz[quizKey];
                    delete quizState.quizAttempts[quizKey];
                    await sock.sendMessage(sender, { text: `❌ *SALAH 3x!* Jawabannya: *${answer}*` }, { quoted: msg });
                } else {
                    await sock.sendMessage(sender, {
                        text: `❌ *SALAH!* Sisa: *${3 - quizState.quizAttempts[quizKey]}x*`
                    }, { quoted: msg });
                }
            }
        }
    }
];

module.exports = {
    commands,
    quizState,
    tebakTebakanList,
    khodamList,
    offlineQuotes,
    computeJodoh
};
