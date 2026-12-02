 
  
   

   import http from 'http';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { pipeline } from 'stream/promises';
import { Telegraf, Markup } from 'telegraf';
import { GoogleGenAI, createPartFromUri } from '@google/genai';
import ffmpegPath from 'ffmpeg-static';
import { EdgeTTS } from 'edge-tts-universal';

const execFileAsync = promisify(execFile);

const BOT_TOKEN = process.env.BOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!BOT_TOKEN || !GEMINI_API_KEY) {
  console.error('BOT_TOKEN or GEMINI_API_KEY is missing!');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

const jobQueue = [];
const retryJobs = new Map();
let isProcessing = false;

const WELCOME_TEXT = `👋 **မင်္ဂလာပါ! AI Myanmar Video Dubbing & TikTok Pack Bot**

တရုတ် Video တွေကို မြန်မာအသံ + မြန်မာစာတန်း ပြောင်းပေးပြီး **Dubbed Video + Cover ပုံ + TikTok Caption & Hashtags (#)** ပါ တစ်ခါတည်း ထုတ်ပေးပါမယ်။

📌 **အသုံးပြုပုံ**
• Video ဖိုင်ကို တိုက်ရိုက်ပို့ပါ (သို့မဟုတ် Direct MP4 Link / Google Drive Link ပို့ပါ)။
• Telegram ထဲက ထွက်သွားလည်း Server ပေါ်မှာ နောက်ကွယ်က ဆက်လုပ်နေပြီး \`%\` အခြေအနေကိုလည်း ပြပေးပါမယ်။
• Error တက်ရင် **🔁 ပြန်လုပ်မယ်** ခလုတ်နှိပ်ပြီး ထပ်လုပ်လို့ ရပါတယ်။`;

bot.start((ctx) => {
  ctx.replyWithMarkdown(
    WELCOME_TEXT,
    Markup.inlineKeyboard([
      [Markup.button.callback('📊 Queue အခြေအနေ', 'SHOW_STATUS')],
    ])
  );
});

bot.action('SHOW_STATUS', (ctx) => {
  ctx.answerCbQuery();
  ctx.reply(
    `🟢 Bot Status: Online\n⏳ Background Queue ထဲ ကျန်ရှိနေသော Job: ${jobQueue.length} ခု\n⚙️ လက်ရှိ လုပ်ဆောင်နေမှု: ${isProcessing ? 'Yes (Running)' : 'Idle'}`
  );
});

bot.action(/^RETRY_(.+)$/, async (ctx) => {
  const retryId = ctx.match[1];
  const savedJob = retryJobs.get(retryId);

  if (!savedJob) {
    return ctx.answerCbQuery('ဒီ Job အချက်အလက် မရှိတော့ပါ။ Video/Link ကို ထပ်ပို့ပေးပါ။', {
      show_alert: true,
    });
  }

  await ctx.answerCbQuery('🔁 ပြန်လုပ်ဖို့ Queue ထဲ ထည့်လိုက်ပါပြီ!');
  jobQueue.push({
    ...savedJob,
    retryId,
  });
  await ctx.reply('🔁 အရင် Video/Link ကို ပြန်လုပ်ဖို့ Queue ထဲ ထည့်ပြီးပါပြီ။ နောက်ကွယ်မှာ ဆက်လုပ်သွားပါမယ်!');
  processNextJob();
});

function buildProgressBar(percent) {
  const clamped = Math.max(0, Math.min(100, percent));
  const totalBlocks = 10;
  const filled = Math.round((clamped / 100) * totalBlocks);
  return '▓'.repeat(filled) + '░'.repeat(totalBlocks - filled);
}

async function updateProgress(chatId, statusMsgId, percent, stepText) {
  if (!statusMsgId) return;
  const bar = buildProgressBar(percent);
  const text =
    `⏳ **နောက်ကွယ် (Background) မှာ လုပ်ဆောင်နေပါပြီ**\n` +
    `Telegram ကနေ ထွက်ထားလည်း ဆက်လုပ်သွားပါမယ်!\n\n` +
    `📊 **ပြီးစီးမှု: ${percent}%**\n` +
    `\`[${bar}]\`\n` +
    `🔹 ${stepText}`;

  try {
    await bot.telegram.editMessageText(chatId, statusMsgId, undefined, text, {
      parse_mode: 'Markdown',
    });
  } catch {
    // Message text မပြောင်းလဲရင် သို့မဟုတ် edit limit ဖြစ်ရင် ကျော်သွားမယ်
  }
}

function resolveDownloadUrl(inputUrl) {
  const driveMatch =
    inputUrl.match(/\/d\/([a-zA-Z0-9_-]+)/) || inputUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (inputUrl.includes('drive.google.com') && driveMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
  }
  return inputUrl;
}

async function downloadFromUrl(url, destPath) {
  const targetUrl = resolveDownloadUrl(url.trim());
  const res = await fetch(targetUrl, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status}) for URL: ${targetUrl}`);
  }
  await pipeline(res.body, fs.createWriteStream(destPath));
}

function isRetryableGeminiError(err) {
  const msg = JSON.stringify(err) + (err?.message || '');
  return (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('high demand')
  );
}

async function generateContentWithAutoRetry(contents, maxRetries = 3) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents,
      });
    } catch (err) {
      lastError = err;
      if (!isRetryableGeminiError(err) || attempt === maxRetries) {
        throw err;
      }
      const waitMs = (attempt + 1) * 6000;
      console.log(`Gemini busy (503/429). Auto-retrying in ${waitMs / 1000}s... (${attempt + 1}/${maxRetries})`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastError;
}

async function transcribeAndTranslate(videoPath, chatId, statusMsgId) {
  const uploaded = await ai.files.upload({
    file: videoPath,
    mimeType: 'video/mp4',
  });

  let fileInfo = await ai.files.get({ name: uploaded.name });
  while (fileInfo.state === 'PROCESSING') {
    await new Promise((r) => setTimeout(r, 4000));
    fileInfo = await ai.files.get({ name: uploaded.name });
  }

  if (fileInfo.state !== 'ACTIVE') {
    throw new Error(`Gemini file processing failed with state: ${fileInfo.state}`);
  }

  await updateProgress(chatId, statusMsgId, 40, 'Gemini AI ဖြင့် မြန်မာဘာသာပြန် နှင့် Caption/Hashtag ထုတ်နေသည်...');

  const prompt = `
ဤ video ထဲမှ တရုတ်စကားပြောများကို နားထောင်ပြီး သဘာဝကျသော မြန်မာစကားပြောပုံစံဖြင့် ဘာသာပြန်ပေးပါ။
ထို့အပြင် TikTok (TT) မှာ တင်ရန် ဆွဲဆောင်မှုရှိသော မြန်မာ Caption နှင့် သက်ဆိုင်ရာ Hashtags (#) များကိုပါ ထုတ်ပေးပါ။
အောက်ပါ JSON format အတိုင်းသာ တိတိကျကျ ပြန်ပေးပါ (အခြားစာသား မထည့်ပါနှင့်):
{
  "full_burmese_script": "မြန်မာလို အသံထွက်ဖတ်ရန် စာသားအပြည့်အစုံ",
  "tiktok_caption": "TikTok မှာ တင်ရန် စိတ်ဝင်စားဖွယ် Caption စာသား",
  "hashtags": ["#မြန်မာ", "#tiktokmyanmar", "#စိတ်ဝင်စားဖွယ်"],
  "subtitles": [
    { "start": "00:00:00,500", "end": "00:00:03,500", "text": "မြန်မာစာတန်း ၁" }
  ]
}
`;

  const filePart = createPartFromUri(fileInfo.uri, fileInfo.mimeType || 'video/mp4');

  let response;
  try {
    response = await generateContentWithAutoRetry([filePart, prompt], 3);
  } catch (err) {
    if (isRetryableGeminiError(err) && chatId) {
      await bot.telegram
        .sendMessage(chatId, '⚠️ Gemini server ခဏတာ လူများနေလို့ နောက်ကွယ်မှာ အလိုအလျောက် ထပ်စမ်းကြည့်ခဲ့ပေမဲ့ မအောင်မြင်သေးပါဘူး။')
        .catch(() => {});
    }
    throw err;
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => {});
  }

  const cleanJson = response.text.replace(/```json|```/g, '').trim();
  return JSON.parse(cleanJson);
}

async function generateBurmeseVoice(text, outputAudioPath) {
  const tts = new EdgeTTS(text, 'my-MM-NilarNeural', { rate: '+5%' });
  const result = await tts.synthesize();
  const audioBuffer = Buffer.from(await result.audio.arrayBuffer());
  fs.writeFileSync(outputAudioPath, audioBuffer);
}

function createSrtFile(subtitles, srtPath) {
  const content = subtitles
    .map((item, index) => `${index + 1}\n${item.start} --> ${item.end}\n${item.text}\n`)
    .join('\n');
  fs.writeFileSync(srtPath, content, 'utf8');
}

async function renderFinalVideo(inputVideo, inputAudio, srtPath, outputVideo) {
  const fontDir = path.resolve('./fonts');
  const filterComplex = [
    '[0:v]split=2[base][subarea]',
    '[subarea]crop=iw:ih*0.18:0:ih*0.80,boxblur=15:5[blurred]',
    '[base][blurred]overlay=0:H*0.80[bg]',
    `[bg]subtitles='${srtPath}':fontsdir='${fontDir}':force_style='FontName=Noto Sans Myanmar,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=25'[vout]`,
  ].join(';');

  await execFileAsync(ffmpegPath, [
    '-y',
    '-i',
    inputVideo,
    '-i',
    inputAudio,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '1:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '28',
    '-c:a',
    'aac',
    '-shortest',
    outputVideo,
  ]);
}

async function extractCoverImage(videoPath, coverPath) {
  await execFileAsync(ffmpegPath, [
    '-y',
    '-ss',
    '00:00:05',
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    coverPath,
  ]);
}

async function processNextJob() {
  if (isProcessing || jobQueue.length === 0) return;
  isProcessing = true;

  const job = jobQueue.shift();
  const chatId = job.chatId;
  const retryId = job.retryId;
  const jobId = `${chatId}_${Date.now()}`;
  const rawVideo = `/tmp/${jobId}_in.mp4`;
  const dubAudio = `/tmp/${jobId}_voice.mp3`;
  const srtFile = `/tmp/${jobId}_sub.srt`;
  const outVideo = `/tmp/${jobId}_out.mp4`;
  const coverImage = `/tmp/${jobId}_cover.jpg`;

  let statusMsgId = null;

  try {
    const sentMsg = await bot.telegram.sendMessage(
      chatId,
      `⏳ **နောက်ကွယ် (Background) မှာ စတင်လုပ်ဆောင်နေပါပြီ**\nTelegram ကနေ ထွက်ထားလည်း ဆက်လုပ်သွားပါမယ်!\n\n📊 **ပြီးစီးမှု: 10%**\n\`[${buildProgressBar(10)}]\`\n🔹 Video ဖိုင် Download ဆွဲနေသည်...`,
      { parse_mode: 'Markdown' }
    );
    statusMsgId = sentMsg.message_id;

    if (job.type === 'telegram_video') {
      const fileLink = await bot.telegram.getFileLink(job.fileId);
      const res = await fetch(fileLink.href);
      if (!res.ok || !res.body) {
        throw new Error(`Telegram file download failed (${res.status})`);
      }
      await pipeline(res.body, fs.createWriteStream(rawVideo));
    } else if (job.type === 'url') {
      await downloadFromUrl(job.url, rawVideo);
    }

    await updateProgress(chatId, statusMsgId, 30, 'Gemini AI ဆီ Video Upload တင်နေသည်...');
    const translated = await transcribeAndTranslate(rawVideo, chatId, statusMsgId);

    await updateProgress(chatId, statusMsgId, 55, 'မြန်မာအသံ (Voice) ဖန်တီးနေသည်...');
    await generateBurmeseVoice(translated.full_burmese_script, dubAudio);
    createSrtFile(translated.subtitles, srtFile);

    await updateProgress(chatId, statusMsgId, 75, 'Blur + စာတန်း + အသံ Video Render လုပ်နေသည်...');
    await renderFinalVideo(rawVideo, dubAudio, srtFile, outVideo);

    await updateProgress(chatId, statusMsgId, 90, 'Cover ပုံ ထုတ်ယူပြီး Telegram ထဲ ပို့နေသည်...');
    await extractCoverImage(outVideo, coverImage).catch(() => {});

    const tagsText = Array.isArray(translated.hashtags)
      ? translated.hashtags.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')
      : '';

    const ttPackMessage =
      `🎬 **TikTok Caption & Hashtags**\n\n` +
      `${translated.tiktok_caption || ''}\n\n` +
      `${tagsText}`;

    await bot.telegram.sendMessage(chatId, ttPackMessage);

    if (fs.existsSync(coverImage)) {
      await bot.telegram.sendPhoto(chatId, { source: coverImage }, { caption: '🖼 TikTok Cover ပုံ' });
    }

    await bot.telegram.sendVideo(
      chatId,
      { source: outVideo },
      { caption: '✅ မြန်မာစကားပြော + မြန်မာစာတန်းထိုး ပြီးပါပြီ!' }
    );

    await updateProgress(chatId, statusMsgId, 100, 'အားလုံး ပြီးစီးပါပြီ!');

    if (retryId) {
      retryJobs.delete(retryId);
    }
  } catch (err) {
    console.error('Job error:', err);
    await bot.telegram.sendMessage(
      chatId,
      `❌ လုပ်ဆောင်ရာတွင် အခက်အခဲ ဖြစ်သွားပါသည်:\n${err.message || err}`,
      retryId
        ? Markup.inlineKeyboard([
            [Markup.button.callback('🔁 ပြန်လုပ်မယ်', `RETRY_${retryId}`)],
          ])
        : undefined
    );
  } finally {
    [rawVideo, dubAudio, srtFile, outVideo, coverImage].forEach((f) => {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    });
    isProcessing = false;
    processNextJob();
  }
}

bot.on('video', (ctx) => {
  const retryId = `${ctx.chat.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const jobData = {
    chatId: ctx.chat.id,
    type: 'telegram_video',
    fileId: ctx.message.video.file_id,
    retryId,
  };
  retryJobs.set(retryId, jobData);
  jobQueue.push(jobData);
  ctx.reply('📥 Queue ထဲ ထည့်ပြီးပါပြီ! နောက်ကွယ်မှာ ဆက်လုပ်သွားပါမယ်။');
  processNextJob();
});

bot.on('text', (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('http://') || text.startsWith('https://')) {
    const retryId = `${ctx.chat.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const jobData = {
      chatId: ctx.chat.id,
      type: 'url',
      url: text,
      retryId,
    };
    retryJobs.set(retryId, jobData);
    jobQueue.push(jobData);
    ctx.reply('📥 Link ကို Queue ထဲ ထည့်ပြီးပါပြီ! နောက်ကွယ်မှာ ဆက်လုပ်သွားပါမယ်။');
    processNextJob();
  }
});

bot.launch();

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot is alive and running 24/7');
}).listen(PORT);
