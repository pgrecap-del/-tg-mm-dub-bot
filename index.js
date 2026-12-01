import http from 'http';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { pipeline } from 'stream/promises';
import { Telegraf, Markup } from 'telegraf';
import { GoogleGenAI } from '@google/genai';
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

// သူများတွေ အများကြီး တစ်ပြိုင်နက် သုံးရင် Server RAM မပြည့်စေရန် Queue စနစ်
const jobQueue = [];
let isProcessing = false;

// ၁။ Bot စဖွင့်ရင် ဖြေကြားမယ့် စာနှင့် လမ်းညွှန်
const WELCOME_TEXT = `👋 **မင်္ဂလာပါ! AI Myanmar Video Dubbing & Subtitle Bot မှ ကြိုဆိုပါတယ်။**

ဒီ Bot က တရုတ်စကားပြော Video တွေကို—
✅ တရုတ်စကားပြောကနေ **မြန်မာစကားပြော** အဖြစ် ပြောင်းပေးပါမယ်။
✅ မူရင်းတရုတ်စာတန်းနေရာကို **Blur** လုပ်ပေးပါမယ်။
✅ **မြန်မာစာ Font မှန်မှန်** နဲ့ မြန်မာစာတန်း ပြန်ထိုးပေးပါမယ်။

📌 **အသုံးပြုပုံ အဆင့်ဆင့်**
၁။ ပြောင်းလဲချင်တဲ့ Video ဖိုင်ကို ဒီ Chat ထဲ တိုက်ရိုက် ပို့ပေးပါ။
၂။ File size သည် **20MB အောက်** ဖြစ်ရပါမယ် (စက္ကန့် ၃၀ မှ ၁ မိနစ်ဝန်းကျင် video များ ပိုမြန်ပါတယ်)။
၃။ Video ပို့ပြီးပါက AI မှ အသံပြောင်းခြင်းနှင့် စာတန်းထိုးခြင်းကို ၁-၂ မိနစ်ခန့် လုပ်ဆောင်ပြီး Video အသစ် ပြန်ပို့ပေးပါမယ်။

👇 အောက်ပါ ခလုတ်များကို နှိပ်ပြီး အသေးစိတ် ကြည့်နိုင်ပါတယ်:`;

const HELP_TEXT = `📖 **အသေးစိတ် အသုံးပြုနည်း & သတိပြုရန်များ**

• **Video ပို့နည်း:** Telegram မှ Video ကို Forward လုပ်၍ဖြစ်စေ၊ Gallery မှ ရွေး၍ဖြစ်စေ တိုက်ရိုက်ပို့ပါ။
• **တန်းစီစနစ် (Queue):** အသုံးပြုသူ များနေချိန်တွင် အလှည့်ကျ စနစ်ဖြင့် တစ်ခုပြီးတစ်ခု လုပ်ဆောင်ပေးပါမည်။
• **အကြံပြုချက်:** Video အရှည်ကြီးများကို ၁ မိနစ်စာ အပိုင်းလေးများ ဖြတ်ပြီး ပို့ပါက ပိုမိုမြန်ဆန်တိကျပါသည်။`;

bot.start((ctx) => {
  ctx.replyWithMarkdown(
    WELCOME_TEXT,
    Markup.inlineKeyboard([
      [Markup.button.callback('📖 အသုံးပြုနည်း အသေးစိတ်', 'SHOW_HELP')],
      [Markup.button.callback('📊 လက်ရှိ Bot အခြေအနေ', 'SHOW_STATUS')],
    ])
  );
});

bot.command('help', (ctx) => ctx.replyWithMarkdown(HELP_TEXT));

bot.action('SHOW_HELP', (ctx) => {
  ctx.answerCbQuery();
  ctx.replyWithMarkdown(HELP_TEXT);
});

bot.action('SHOW_STATUS', (ctx) => {
  ctx.answerCbQuery();
  ctx.reply(
    `🟢 Bot Status: Online (24/7 Active)\n⏳ လက်ရှိ တန်းစီနေသော Video အရေအတွက်: ${jobQueue.length} ခု`
  );
});

// ၂။ Gemini ဖြင့် တရုတ်စကားပြောကို နားထောင်ပြီး မြန်မာဘာသာပြန် + Subtitle အချိန်မှတ် ထုတ်ခြင်း
async function transcribeAndTranslate(videoPath) {
  const uploaded = await ai.files.upload({
    file: videoPath,
    mimeType: 'video/mp4',
  });

  let fileInfo = await ai.files.get({ name: uploaded.name });
  while (fileInfo.state === 'PROCESSING') {
    await new Promise((r) => setTimeout(r, 3000));
    fileInfo = await ai.files.get({ name: uploaded.name });
  }

  const prompt = `
ဤ video ထဲမှ တရုတ်စကားပြောများကို နားထောင်ပြီး သဘာဝကျသော မြန်မာစကားပြောပုံစံဖြင့် ဘာသာပြန်ပေးပါ။
အောက်ပါ JSON format အတိုင်းသာ တိတိကျကျ ပြန်ပေးပါ (အခြားစာသား မထည့်ပါနှင့်):
{
  "full_burmese_script": "မြန်မာလို အသံထွက်ဖတ်ရန် စာသားအပြည့်အစုံ",
  "subtitles": [
    { "start": "00:00:00,500", "end": "00:00:03,500", "text": "မြန်မာစာတန်း ၁" }
  ]
}
`;

  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [fileInfo, prompt],
  });

  await ai.files.delete({ name: uploaded.name });

  const cleanJson = response.text.replace(/```json|```/g, '').trim();
  return JSON.parse(cleanJson);
}

// ၃။ မြန်မာအသံ (Burmese TTS) ဖန်တီးခြင်း
async function generateBurmeseVoice(text, outputAudioPath) {
  // my-MM-NilarNeural (အမျိုးသမီးအသံ) သို့မဟုတ် my-MM-ThihaNeural (အမျိုးသားအသံ)
  const tts = new EdgeTTS(text, 'my-MM-NilarNeural', { rate: '+5%' });
  const result = await tts.synthesize();
  const audioBuffer = Buffer.from(await result.audio.arrayBuffer());
  fs.writeFileSync(outputAudioPath, audioBuffer);
}

// ၄။ SRT ဖိုင်ရေးခြင်း
function createSrtFile(subtitles, srtPath) {
  const content = subtitles
    .map((item, index) => `${index + 1}\n${item.start} --> ${item.end}\n${item.text}\n`)
    .join('\n');
  fs.writeFileSync(srtPath, content, 'utf8');
}

// ၅။ FFmpeg ဖြင့် အောက်ခြေတရုတ်စာတန်းနေရာ Blur + မြန်မာစာတန်းထိုး + မြန်မာအသံ ပေါင်းထည့်ခြင်း
async function renderFinalVideo(inputVideo, inputAudio, srtPath, outputVideo) {
  const fontDir = path.resolve('./fonts');
  // Video အောက်ခြေ 18% နေရာကို crop ယူပြီး boxblur လုပ်ကာ ပြန်အုပ်ခြင်း + မြန်မာစာတန်းထိုးခြင်း
  const filterComplex = [
    '[0:v]split=2[base][subarea]',
    '[subarea]crop=iw:ih*0.18:0:ih*0.80,boxblur=15:5[blurred]',
    '[base][blurred]overlay=0:H*0.80[bg]',
    `[bg]subtitles='${srtPath}':fontsdir='${fontDir}':force_style='FontName=Noto Sans Myanmar,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=25'[vout]`,
  ].join(';');

  await execFileAsync(ffmpegPath, [
    '-y',
    '-i', inputVideo,
    '-i', inputAudio,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '1:a',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '28',
    '-c:a', 'aac',
    '-shortest',
    outputVideo,
  ]);
}

// Queue အလှည့်ကျ လုပ်ဆောင်ပေးမည့် Worker
async function processNextJob() {
  if (isProcessing || jobQueue.length === 0) return;
  isProcessing = true;

  const { ctx, video } = jobQueue.shift();
  const jobId = `${ctx.chat.id}_${Date.now()}`;
  const rawVideo = `/tmp/${jobId}_in.mp4`;
  const dubAudio = `/tmp/${jobId}_voice.mp3`;
  const srtFile = `/tmp/${jobId}_sub.srt`;
  const outVideo = `/tmp/${jobId}_out.mp4`;

  try {
    await ctx.reply('⏳ သင့် Video ကို စတင်ပြုလုပ်နေပါပြီ... (၁-၂ မိနစ်ခန့် ကြာနိုင်ပါသည်)');

    const fileLink = await ctx.telegram.getFileLink(video.file_id);
    const res = await fetch(fileLink.href);
    await pipeline(res.body, fs.createWriteStream(rawVideo));

    const translated = await transcribeAndTranslate(rawVideo);
    await generateBurmeseVoice(translated.full_burmese_script, dubAudio);
    createSrtFile(translated.subtitles, srtFile);
    await renderFinalVideo(rawVideo, dubAudio, srtFile, outVideo);

    await ctx.replyWithVideo(
      { source: outVideo },
      { caption: '✅ မြန်မာစကားပြော + မြန်မာစာတန်းထိုး ပြောင်းလဲပြီးပါပြီ!' }
    );
  } catch (err) {
    console.error('Job error:', err);
    await ctx.reply('❌ Video ပြုလုပ်ရာတွင် အခက်အခဲ ဖြစ်သွားပါသည်။ Video အတိုလေးဖြင့် ထပ်စမ်းကြည့်ပါ။');
  } finally {
    [rawVideo, dubAudio, srtFile, outVideo].forEach((f) => {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    });
    isProcessing = false;
    processNextJob();
  }
}

bot.on('video', (ctx) => {
  const video = ctx.message.video;
  if (video.file_size > 19 * 1024 * 1024) {
    return ctx.reply('⚠️ Telegram Bot ကန့်သတ်ချက်ကြောင့် 20MB အောက် Video များကိုသာ လက်ခံနိုင်ပါသည်။');
  }

  jobQueue.push({ ctx, video });
  if (isProcessing || jobQueue.length > 1) {
    ctx.reply(`📥 လက်ခံရရှိပါပြီ! လက်ရှိ တန်းစီနံပါတ် (${jobQueue.length}) တွင် ရှိနေပါသည်။`);
  }
  processNextJob();
});

bot.launch();

// Render Web Service အတွက် Health Check Server
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot is alive and running 24/7');
}).listen(PORT);
