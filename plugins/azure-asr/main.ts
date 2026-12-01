// Azure AI Speech 实时语音识别（WebSocket 流式，TypeScript 脚本插件）
//
// 职责划分：
//   JS    = 全部功能逻辑（连接时机、状态机、prebuffer、speech.config 组装、结果解析、回合切换）
//   宿主  = 仅提供通用原语：
//     host.ws         WebSocket 白名单（connect/sendText/sendBinary/close，事件走回调槽）
//     host.asr.emit*  结果回传桥
//     host.config / host.uuid
//
// 协议：见 libs/protocol.ts。要点：
//   1) 连上后先发 speech.config（声明音频格式），随后每帧音频用二进制帧发送；
//   2) 每个 turn 的第一帧音频前加 44 字节 WAV 头（服务端据此确认格式）；
//   3) 松手时发「空 payload 的音频帧」表示音频结束；
//   4) speech.hypothesis → 中间结果；speech.phrase → 最终结果；turn.end → 回合结束。
//      turn.end 后若仍在录音，按官方 SDK 行为重发 speech.config 并开新回合。
//
// TS 范式：host.ws 为 async 服务（await；失败 throw XimeError，try/catch 后 emitError 上报）。

import {
  buildAudioFrame,
  buildSpeechUrl,
  buildTextMessage,
  buildWavHeader,
  concatBytes,
  leadingCode,
  parseServerMessage,
} from './libs/protocol';

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const PREBUFFER_LIMIT = 300;

const KEY_SUBSCRIPTION = 'subscriptionKey';
const KEY_REGION = 'region';
const KEY_LANGUAGE = 'language';
const KEY_CUSTOM_LANGUAGE = 'customLanguage';
const KEY_PROFANITY = 'profanity';
const KEY_END_SILENCE = 'endSilenceTimeoutMs';
const KEY_ENDPOINT = 'endpoint';

const CUSTOM_LANGUAGE = '其他（自訂）';
const DEFAULT_REGION = 'eastasia（香港）';
const DEFAULT_LANGUAGE = 'zh-TW（繁體中文・台灣）';
const DEFAULT_PROFANITY = 'masked（遮蔽）';

/** 区域选项必须与 manifest.network.hosts 一一对应。 */
const REGION_OPTIONS = [
  'eastasia（香港）',
  'southeastasia（新加坡）',
  'australiaeast（澳洲東部）',
  'centralindia（印度中部）',
  'japaneast（日本東部）',
  'japanwest（日本西部）',
  'koreacentral（韓國中部）',
  'canadacentral（加拿大中部）',
  'canadaeast（加拿大東部）',
  'northeurope（北歐）',
  'westeurope（西歐）',
  'francecentral（法國中部）',
  'germanywestcentral（德國中西部）',
  'italynorth（意大利北部）',
  'norwayeast（挪威東部）',
  'swedencentral（瑞典中部）',
  'switzerlandnorth（瑞士北部）',
  'switzerlandwest（瑞士西部）',
  'uksouth（英國南部）',
  'ukwest（英國西部）',
  'uaenorth（阿聯酋北部）',
  'qatarcentral（卡塔爾中部）',
  'brazilsouth（巴西南部）',
  'centralus（美國中部）',
  'eastus（美國東部）',
  'eastus2（美國東部 2）',
  'northcentralus（美國中北部）',
  'southcentralus（美國中南部）',
  'westcentralus（美國中西部）',
  'westus（美國西部）',
  'westus2（美國西部 2）',
  'westus3（美國西部 3）',
  'southafricanorth（南非北部）',
];

let requestId = '';
let audioReady = false;
let prebuffer: Uint8Array[] = [];
/** 建连完成前收到 stop：置位后由 onWsOpen 在配置与缓冲音频之后补发结束帧。 */
let stopPending = false;
let stopped = false;
let cancelled = false;
/** 下一帧音频需要带 WAV 头（每个 turn 的第一帧）。 */
let needWavHeader = true;
/** 上一 turn 已结束、仍需继续录音：下一帧音频前要重发 speech.config。 */
let needTurnRestart = false;
let lastHypothesis = '';
let anyResult = false;
let noSpeechReported = false;
let sessionDone = false;

function configText(key: string): string {
  return (host.config.get(key) || '').trim();
}

function resolveRegion(): string {
  return leadingCode(configText(KEY_REGION) || DEFAULT_REGION);
}

function resolveLanguage(): string {
  const raw = configText(KEY_LANGUAGE) || DEFAULT_LANGUAGE;
  if (raw === CUSTOM_LANGUAGE) return configText(KEY_CUSTOM_LANGUAGE);
  return leadingCode(raw);
}

function resolveProfanity(): string {
  const code = leadingCode(configText(KEY_PROFANITY) || DEFAULT_PROFANITY);
  return code === 'raw' || code === 'removed' ? code : 'masked';
}

function resolveEndSilence(): number {
  const raw = configText(KEY_END_SILENCE);
  if (raw === '') return 0;
  const value = parseInt(raw, 10);
  if (isNaN(value) || value < 300 || value > 5000) return 0;
  return value;
}

function isConfigured(): boolean {
  if (configText(KEY_SUBSCRIPTION) === '') return false;
  if (resolveLanguage() === '') return false;
  return resolveRegion() !== '' || configText(KEY_ENDPOINT) !== '';
}

function getSettingsSchema(): XimeUiNode[] {
  return [
    {
      key: KEY_SUBSCRIPTION,
      label: 'Subscription Key',
      type: 'secret',
      required: true,
      placeholder: 'Azure 語音資源金鑰',
      helpText: '入口網站 → 語音資源 → 金鑰與端點（Key 1 或 Key 2）',
      section: '帳號',
    },
    {
      key: KEY_REGION,
      label: '區域',
      type: 'select',
      defaultValue: DEFAULT_REGION,
      options: REGION_OPTIONS,
      helpText: '金鑰所屬區域；金鑰與區域不一致會驗證失敗',
      section: '帳號',
    },
    {
      key: KEY_LANGUAGE,
      label: '識別語言',
      type: 'select',
      defaultValue: DEFAULT_LANGUAGE,
      options: [DEFAULT_LANGUAGE, 'zh-CN（簡體中文）', 'en-US（English）', CUSTOM_LANGUAGE],
      helpText: 'zh-TW 直接輸出繁體中文',
      section: '識別',
    },
    {
      key: KEY_CUSTOM_LANGUAGE,
      label: '自訂語言代碼',
      type: 'text',
      required: false,
      placeholder: '如 ja-JP、ko-KR',
      helpText: '僅在識別語言選「其他」時生效（BCP-47 語言代碼）',
      section: '識別',
    },
    {
      key: KEY_PROFANITY,
      label: '不雅用語',
      type: 'select',
      defaultValue: DEFAULT_PROFANITY,
      options: ['masked（遮蔽）', 'raw（保留）', 'removed（移除）'],
      section: '識別',
    },
    {
      key: KEY_END_SILENCE,
      label: '斷句靜音 (ms)',
      type: 'number',
      required: false,
      placeholder: '500',
      helpText: '可選 300–5000；越小越快出字，留空用服務端預設',
      section: '識別',
    },
    {
      key: KEY_ENDPOINT,
      label: '自訂端點',
      type: 'text',
      required: false,
      placeholder: 'https://<資源名>.cognitiveservices.azure.com',
      helpText: '主權雲或自訂網域時填寫，留空用上方區域',
      section: '進階',
    },
  ];
}

function buildConfigJson(): string {
  return JSON.stringify({
    context: {
      system: {
        name: 'SpeechSDK',
        version: '1.42.0',
        build: 'xime-plugin',
        lang: 'JavaScript',
      },
      os: { name: 'Android', version: '', platform: 'Android' },
      audio: {
        source: {
          type: 'Microphones',
          sampleRate: SAMPLE_RATE,
          channelCount: CHANNELS,
          bitsPerSample: BITS_PER_SAMPLE,
        },
      },
    },
  });
}

function friendlyError(message: string): string {
  const text = message || '連線失敗';
  if (text.indexOf('401') >= 0) return '驗證失敗（401）：金鑰或區域不匹配';
  if (text.indexOf('403') >= 0) return '無權限（403）：請確認語音資源狀態與配額';
  if (text.indexOf('429') >= 0) return '請求過多（429）：請稍後再試或檢查配額';
  if (text.indexOf('400') >= 0) return '請求參數錯誤（400）：請檢查語言代碼';
  return text;
}

function reportNoSpeech(): void {
  if (noSpeechReported) return;
  noSpeechReported = true;
  host.asr.emitError('未識別到語音');
}

async function safeClose(): Promise<void> {
  try {
    await host.ws.close();
  } catch (e) {
    // 已关闭或宿主异常：忽略
  }
}

function resetState(): void {
  requestId = '';
  audioReady = false;
  prebuffer = [];
  stopPending = false;
  stopped = false;
  needWavHeader = true;
  needTurnRestart = false;
  lastHypothesis = '';
  anyResult = false;
  noSpeechReported = false;
  sessionDone = false;
}

async function sendConfig(): Promise<void> {
  await host.ws.sendText(
    buildTextMessage('speech.config', requestId, buildConfigJson(), new Date().toISOString()),
  );
}

async function sendAudio(pcm: Uint8Array): Promise<void> {
  let payload = pcm;
  if (needWavHeader) {
    payload = concatBytes(buildWavHeader(SAMPLE_RATE, CHANNELS, BITS_PER_SAMPLE), pcm);
    needWavHeader = false;
  }
  await host.ws.sendBinary(buildAudioFrame(requestId, payload, new Date().toISOString()));
}

/** 空 payload 的音频帧：告诉服务端本次音频结束。 */
async function sendEndOfAudio(): Promise<void> {
  await host.ws.sendBinary(
    buildAudioFrame(requestId, new Uint8Array(0), new Date().toISOString()),
  );
}

// ================= 启动 =================

async function start(): Promise<boolean> {
  if (!isConfigured()) {
    host.asr.emitError('未配置 Subscription Key / 區域 / 語言，請在插件設定中填寫');
    return false;
  }
  resetState();
  cancelled = false;
  requestId = host.uuid().replace(/-/g, '');
  const connectionId = host.uuid();
  const headers: Record<string, string> = {
    'Ocp-Apim-Subscription-Key': configText(KEY_SUBSCRIPTION),
    'X-ConnectionId': connectionId,
    // 官方 SDK 同时下发小写 connectionId，保持一致
    connectionId: connectionId,
  };
  const url = buildSpeechUrl({
    region: resolveRegion(),
    language: resolveLanguage(),
    profanity: resolveProfanity(),
    endSilenceTimeoutMs: resolveEndSilence(),
    endpoint: configText(KEY_ENDPOINT),
  });
  try {
    await host.ws.connect(url, headers);
  } catch (e) {
    host.asr.emitError(friendlyError((e as Error).message));
    return false;
  }
  return true;
}

// ================= WebSocket 事件（状态机） =================

async function onWsOpen(): Promise<void> {
  try {
    await sendConfig();
  } catch (e) {
    host.asr.emitError(friendlyError((e as Error).message));
    await safeClose();
    return;
  }
  audioReady = true;
  // 建连期间缓存的开头音频按录制顺序补发
  const pending = prebuffer;
  prebuffer = [];
  for (const pcm of pending) {
    try {
      await sendAudio(pcm);
    } catch (e) {
      host.asr.emitError(friendlyError((e as Error).message));
      return;
    }
  }
  if (stopPending) {
    stopPending = false;
    try {
      await sendEndOfAudio();
    } catch (e) {
      host.asr.emitError(friendlyError((e as Error).message));
    }
  }
}

function parseJson(text: string): Record<string, any> | null {
  try {
    const value = JSON.parse(text);
    return value === null || value === undefined ? null : (value as Record<string, any>);
  } catch (e) {
    return null;
  }
}

async function onWsMessage(text: string): Promise<void> {
  const message = parseServerMessage(text);
  if (message === null) return;

  if (message.path === 'turn.start') {
    lastHypothesis = '';
    return;
  }

  if (message.path === 'speech.hypothesis' || message.path === 'speech.fragment') {
    const body = parseJson(message.body);
    if (body === null) return;
    const hypothesis = body.Text || '';
    if (hypothesis !== '') {
      lastHypothesis = hypothesis;
      host.asr.emitPartial(hypothesis);
    }
    return;
  }

  if (message.path === 'speech.phrase') {
    const body = parseJson(message.body);
    if (body === null) return;
    const status = body.RecognitionStatus || '';
    if (status === 'Success') {
      const finalText = body.DisplayText || body.Text || '';
      if (finalText !== '') {
        anyResult = true;
        lastHypothesis = '';
        host.asr.emitFinal(finalText);
      }
    } else if (status === 'NoMatch' || status === 'InitialSilenceTimeout' || status === 'BabbleTimeout') {
      reportNoSpeech();
    } else if (status === 'Error') {
      host.asr.emitError('Azure 識別錯誤：' + (body.ErrorDetails || '未知錯誤'));
    }
    return;
  }

  if (message.path === 'turn.end') {
    needWavHeader = true;
    if (stopped) {
      await finishStop();
    } else {
      // 回合结束但用户还在说：下一帧音频开新回合（先 speech.config，再带 WAV 头）
      needTurnRestart = true;
      lastHypothesis = '';
    }
  }
}

function onWsError(message: string): void {
  if (cancelled || sessionDone) return;
  host.asr.emitError(friendlyError(message));
}

function onWsClose(): void {
  if (!cancelled && !sessionDone) {
    if (lastHypothesis !== '') {
      host.asr.emitFinal(lastHypothesis);
      lastHypothesis = '';
      anyResult = true;
    } else if (stopped && !anyResult) {
      reportNoSpeech();
    }
  }
  sessionDone = true;
  audioReady = false;
}

// ================= 音频数据（主 App 每帧提交，JS 决策） =================

async function processAudioChunk(pcm: Uint8Array): Promise<void> {
  if (cancelled || sessionDone || stopped) return;
  if (!audioReady) {
    prebuffer.push(pcm);
    if (prebuffer.length > PREBUFFER_LIMIT) prebuffer.shift();
    return;
  }
  if (needTurnRestart) {
    needTurnRestart = false;
    try {
      await sendConfig();
    } catch (e) {
      host.asr.emitError(friendlyError((e as Error).message));
      return;
    }
  }
  try {
    await sendAudio(pcm);
  } catch (e) {
    host.asr.emitError(friendlyError((e as Error).message));
  }
}

/** 收尾：没拿到最终结果就用最后的中間结果顶替，否则提示无语音。 */
async function finishStop(): Promise<void> {
  if (sessionDone) return;
  if (!anyResult) {
    if (lastHypothesis !== '') {
      anyResult = true;
      const text = lastHypothesis;
      lastHypothesis = '';
      host.asr.emitFinal(text);
    } else {
      reportNoSpeech();
    }
  }
  sessionDone = true;
  await safeClose();
}

async function stop(): Promise<void> {
  if (requestId === '') return;
  stopped = true;
  if (!audioReady) {
    if (host.ws.getState() !== 3) {
      // 还在建连：等 onWsOpen 补发配置与缓冲音频后再发结束帧
      stopPending = true;
      return;
    }
  } else if (needTurnRestart) {
    // 回合已结束且之后没有新音频：不必再发结束帧，直接收尾
    await finishStop();
    return;
  }
  try {
    await sendEndOfAudio();
  } catch (e) {
    host.asr.emitError(friendlyError((e as Error).message));
  }
}

async function cancel(): Promise<void> {
  cancelled = true;
  sessionDone = true;
  const wasActive = requestId !== '';
  resetState();
  if (wasActive) await safeClose();
}

const plugin = definePlugin({
  speech: {
    isConfigured,
    configure: () => true,
    feed: processAudioChunk,
    start,
    stop,
    cancel,
  },

  settings: {
    schema: getSettingsSchema,
  },

  ws: {
    onOpen: onWsOpen,
    onMessage: onWsMessage,
    onError: onWsError,
    onClose: onWsClose,
  },
});

export default plugin;
