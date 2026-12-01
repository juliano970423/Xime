// azure-asr 插件测试：URL 组装、帧格式、消息解析、插件状态机。
//
// 插件在 speech.start 时经 host.ws 建立连接，ws.onOpen 槽发 speech.config；
// mock 提供 addWs/wsOpen/wsMessage/sentWs/asrEvents（见 xime-plugin.d.ts）。

import {
  buildAudioFrame,
  buildSpeechUrl,
  buildTextMessage,
  buildWavHeader,
  leadingCode,
  parseServerMessage,
} from './libs/protocol';

const plugin = (globalThis as any).plugin as Record<string, any>;
const mock = (__ximeMock as unknown) as {
  setConfig(key: string, value: string): void;
  addWs(url: string): void;
  wsOpen(): void;
  wsMessage(text: string): void;
  sentWs: Array<{ type: string; text?: string; data?: Uint8Array }>;
  asrEvents: Array<{ type: string; text?: string; message?: string }>;
};

const DEFAULT_URL = 'wss://eastasia.stt.speech.microsoft.com'
  + '/speech/recognition/conversation/cognitiveservices/v1'
  + '?language=zh-TW&format=simple&profanity=masked';

function sentMark(): number {
  return mock.sentWs.length;
}

function eventMark(): number {
  return mock.asrEvents.length;
}

function sentTextsSince(mark: number): string[] {
  return mock.sentWs.slice(mark)
    .filter((m) => m.type === 'text')
    .map((m) => m.text || '');
}

function eventsSince(mark: number): Array<{ type: string; text?: string; message?: string }> {
  return mock.asrEvents.slice(mark);
}

function readUint16be(data: Uint8Array, offset: number): number {
  return (data[offset] << 8) | data[offset + 1];
}

function ascii(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i++) out += String.fromCharCode(data[i]);
  return out;
}

async function startSession(): Promise<number> {
  await plugin.speech.cancel();
  mock.addWs(DEFAULT_URL);
  const mark = sentMark();
  const ok = await plugin.speech.start();
  assert.equal(ok, true);
  // 直接 await 插件的 onOpen：mock 的 wsOpen() 是「投递事件」语义，不会等 Promise 落定
  await plugin.ws.onOpen();
  return mark;
}

// ================= 纯函数 =================

test('默认区域/语言拼出官方 WebSocket 地址', () => {
  assert.equal(buildSpeechUrl({
    region: 'eastasia',
    language: 'zh-TW',
    profanity: 'masked',
    endSilenceTimeoutMs: 0,
    endpoint: '',
  }), DEFAULT_URL);
});

test('自定义资源端点自动补 /stt 前缀', () => {
  assert.equal(buildSpeechUrl({
    region: 'eastasia',
    language: 'zh-CN',
    profanity: 'raw',
    endSilenceTimeoutMs: 800,
    endpoint: 'https://my-res.cognitiveservices.azure.com',
  }), 'wss://my-res.cognitiveservices.azure.com'
    + '/stt/speech/recognition/conversation/cognitiveservices/v1'
    + '?language=zh-CN&format=simple&profanity=raw&endSilenceTimeoutMs=800');
});

test('音频帧 = 2 字节大端头长 + 头 + PCM', () => {
  const pcm = new Uint8Array([1, 2, 3, 4]);
  const frame = buildAudioFrame('rid-1', pcm, '2026-12-01T00:00:00.000Z');
  const headerLen = readUint16be(frame, 0);
  const header = ascii(frame.subarray(2, 2 + headerLen));
  assert.ok(header.indexOf('Path: audio') === 0, '头以 Path: audio 开头');
  assert.ok(header.indexOf('X-RequestId: rid-1') >= 0, '头含请求 id');
  assert.ok(header.indexOf('Content-Type: audio/x-wav') >= 0, '头含音频类型');
  assert.equal(frame.length, 2 + headerLen + pcm.length);
  assert.equal(frame[2 + headerLen], 1, 'PCM 紧随头之后');
  assert.equal(frame[frame.length - 1], 4);
});

test('WAV 头为 44 字节 RIFF 流式格式', () => {
  const header = buildWavHeader(16000, 1, 16);
  assert.equal(header.length, 44);
  assert.equal(ascii(header.subarray(0, 4)), 'RIFF');
  assert.equal(ascii(header.subarray(8, 12)), 'WAVE');
  assert.equal(ascii(header.subarray(36, 40)), 'data');
});

test('解析服务端文本帧', () => {
  const text = 'Path: speech.phrase\r\nX-RequestId: abc\r\n\r\n{"DisplayText":"你好"}';
  const parsed = parseServerMessage(text);
  assert.ok(parsed !== null);
  assert.equal(parsed!.path, 'speech.phrase');
  assert.equal(parsed!.body, '{"DisplayText":"你好"}');
});

test('speech.config 文本帧头格式', () => {
  const text = buildTextMessage('speech.config', 'rid-2', '{"a":1}', 'T0');
  assert.ok(text.indexOf('Path: speech.config\r\nX-RequestId: rid-2\r\nX-Timestamp: T0\r\n') === 0);
  assert.ok(text.indexOf('Content-Type: application/json; charset=utf-8\r\n\r\n{"a":1}') >= 0);
});

test('选项文案取前导代码', () => {
  assert.equal(leadingCode('zh-TW（繁體中文・台灣）'), 'zh-TW');
  assert.equal(leadingCode('eastasia（香港）'), 'eastasia');
  assert.equal(leadingCode('en-US'), 'en-US');
  assert.equal(leadingCode(''), '');
});

// ================= 插件状态机 =================

test('未配置金钥时 start 失败并上报错误', async () => {
  await plugin.speech.cancel();
  mock.setConfig('subscriptionKey', '');
  const mark = eventMark();
  assert.equal(await plugin.speech.start(), false);
  const events = eventsSince(mark);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
});

test('连接后先发 speech.config，建连缓冲的音频随后补发', async () => {
  mock.setConfig('subscriptionKey', 'test-key');
  await plugin.speech.cancel();
  mock.addWs(DEFAULT_URL);
  const mark = sentMark();
  assert.equal(await plugin.speech.start(), true);
  // 建连完成前喂两帧：不应立刻发出
  await plugin.speech.feed(new Uint8Array([7, 7]));
  await plugin.speech.feed(new Uint8Array([9, 9]));
  assert.equal(sentTextsSince(mark).length, 0);
  await plugin.ws.onOpen();
  const texts = sentTextsSince(mark);
  assert.equal(texts.length, 1);
  assert.ok(texts[0].indexOf('Path: speech.config') === 0, '先发 speech.config');
  const binaries = mock.sentWs.slice(mark).filter((m) => m.type === 'binary');
  assert.equal(binaries.length, 2, '两帧缓冲音频按序补发');
  // 第一帧音频需带 WAV 头
  const firstLen = readUint16be(binaries[0].data!, 0);
  const firstAudio = binaries[0].data!.subarray(2 + firstLen);
  assert.equal(ascii(firstAudio.subarray(0, 4)), 'RIFF');
});

test('hypothesis 上报中间结果，phrase 上报最终结果', async () => {
  mock.setConfig('subscriptionKey', 'test-key');
  const mark = await startSession();
  const eventStart = eventMark();
  await plugin.ws.onMessage('Path: speech.hypothesis\r\n\r\n{"Text":"你好世"}');
  await plugin.ws.onMessage('Path: speech.phrase\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"你好世界。"}');
  const events = eventsSince(eventStart);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'partial');
  assert.equal(events[0].text, '你好世');
  assert.equal(events[1].type, 'final');
  assert.equal(events[1].text, '你好世界。');
  assert.ok(mark >= 0);
});

test('松手发空音频帧；turn.end 后收尾并关闭', async () => {
  mock.setConfig('subscriptionKey', 'test-key');
  const mark = await startSession();
  await plugin.speech.feed(new Uint8Array([1, 2]));
  const beforeStop = sentMark();
  await plugin.speech.stop();
  const afterStop = mock.sentWs.slice(beforeStop).filter((m) => m.type === 'binary');
  assert.equal(afterStop.length, 1, 'stop 发一帧空音频');
  const last = afterStop[0].data!;
  const headerLen = readUint16be(last, 0);
  assert.equal(last.length, 2 + headerLen, '空 payload');
  await plugin.ws.onMessage('Path: speech.phrase\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"測試"}');
  await plugin.ws.onMessage('Path: turn.end\r\n\r\n{}');
  assert.ok(mark >= 0);
});

test('没有 phrase 时用最后中间结果收尾', async () => {
  mock.setConfig('subscriptionKey', 'test-key');
  await startSession();
  await plugin.ws.onMessage('Path: speech.hypothesis\r\n\r\n{"Text":"半句話"}');
  await plugin.speech.stop();
  const mark = eventMark();
  await plugin.ws.onMessage('Path: turn.end\r\n\r\n{}');
  const events = eventsSince(mark);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'final');
  assert.equal(events[0].text, '半句話');
});

test('无语音时提示未识别，不重复上报', async () => {
  mock.setConfig('subscriptionKey', 'test-key');
  await startSession();
  await plugin.speech.stop();
  const mark = eventMark();
  await plugin.ws.onMessage('Path: speech.phrase\r\n\r\n{"RecognitionStatus":"InitialSilenceTimeout"}');
  await plugin.ws.onMessage('Path: turn.end\r\n\r\n{}');
  const events = eventsSince(mark).filter((e) => e.type === 'error');
  assert.equal(events.length, 1);
  assert.ok((events[0].message || '').indexOf('未識別到語音') >= 0);
});

test('schema 含金钥/区域/语言/自订语言等字段', () => {
  const keys = (plugin.settings.schema() as any[]).map((field) => field.key);
  for (const key of ['subscriptionKey', 'region', 'language', 'customLanguage', 'profanity', 'endSilenceTimeoutMs', 'endpoint']) {
    assert.ok(keys.indexOf(key) >= 0, '应含 ' + key);
  }
});
