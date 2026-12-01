// Azure AI Speech WebSocket 协议的纯函数工具（帧组装 / 消息解析 / URL 拼接）。
//
// 协议（与官方 Speech SDK 的 wire protocol 一致）：
//   text 帧 = "Path: <消息名>\r\nX-RequestId: <id>\r\nX-Timestamp: <iso8601>\r\n
//              Content-Type: application/json; charset=utf-8\r\n\r\n<json>"
//   音频帧 = 2 字节大端 header 长度 + header（Path: audio / Content-Type: audio/x-wav）+ PCM
//   每个回合（turn）的第一帧音频需带 44 字节 WAV 头，服务端据此确认采样格式。
//
// 这里不依赖 TextEncoder/TextDecoder（宿主沙箱未保证提供），UTF-8 手写编码。

export const CRLF = '\r\n';

export interface ServerMessage {
  /** 消息名（小写，如 speech.phrase）。 */
  path: string;
  /** JSON 文本体（无体时为空串）。 */
  body: string;
}

export interface AzureEndpointOptions {
  /** 区域代码（如 eastasia）。 */
  region: string;
  /** BCP-47 语言（如 zh-TW）。 */
  language: string;
  /** masked / raw / removed。 */
  profanity: string;
  /** 断句静音毫秒；<=0 表示用服务端默认。 */
  endSilenceTimeoutMs: number;
  /** 自定义端点（https://host[/path]）；空串表示按区域拼官方地址。 */
  endpoint: string;
}

const COGNITIVE_PATH = '/speech/recognition/conversation/cognitiveservices/v1';
const COGNITIVE_CUSTOM_PATH = '/stt/speech/recognition/conversation/cognitiveservices/v1';

/** 拼 Azure 实时识别 WebSocket URL。 */
export function buildSpeechUrl(opts: AzureEndpointOptions): string {
  const endpoint = (opts.endpoint || '').trim();
  let host: string;
  let path: string;
  if (endpoint !== '') {
    const stripped = stripScheme(endpoint).replace(/\/+$/, '');
    const slash = stripped.indexOf('/');
    host = slash >= 0 ? stripped.substring(0, slash) : stripped;
    const rest = slash >= 0 ? stripped.substring(slash) : '';
    if (rest.indexOf('/speech/') >= 0 || rest.indexOf('/stt/') >= 0) {
      // 用户直接给了完整路径，原样使用
      path = rest;
    } else if (host.indexOf('cognitiveservices.azure.') >= 0) {
      // 资源级自订网域（含 .azure.cn / .azure.us）需要 /stt 前缀
      path = COGNITIVE_CUSTOM_PATH;
    } else {
      path = COGNITIVE_PATH;
    }
  } else {
    host = (opts.region || 'eastasia') + '.stt.speech.microsoft.com';
    path = COGNITIVE_PATH;
  }

  const params: string[] = [];
  if (opts.language) params.push('language=' + opts.language);
  params.push('format=simple');
  if (opts.profanity) params.push('profanity=' + opts.profanity);
  if (opts.endSilenceTimeoutMs > 0) {
    params.push('endSilenceTimeoutMs=' + opts.endSilenceTimeoutMs);
  }
  return 'wss://' + host + path + '?' + params.join('&');
}

/** 去掉 URL 的 scheme（http/https/ws/wss），保留 host+path。 */
export function stripScheme(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf('://');
  return idx >= 0 ? trimmed.substring(idx + 3) : trimmed;
}

/** 拼 Speech 协议文本帧。 */
export function buildTextMessage(
  path: string,
  requestId: string,
  body: string,
  timestamp: string,
): string {
  return 'Path: ' + path + CRLF
    + 'X-RequestId: ' + requestId + CRLF
    + 'X-Timestamp: ' + timestamp + CRLF
    + 'Content-Type: application/json; charset=utf-8' + CRLF + CRLF
    + body;
}

/** 拼音频二进制帧：2 字节大端 header 长度 + header + PCM。 */
export function buildAudioFrame(
  requestId: string,
  pcm: Uint8Array,
  timestamp: string,
): Uint8Array {
  const header = utf8Encode('Path: audio' + CRLF
    + 'X-RequestId: ' + requestId + CRLF
    + 'X-Timestamp: ' + timestamp + CRLF
    + 'Content-Type: audio/x-wav' + CRLF);
  const frame = new Uint8Array(2 + header.length + pcm.length);
  frame[0] = (header.length >> 8) & 0xff;
  frame[1] = header.length & 0xff;
  frame.set(header, 2);
  frame.set(pcm, 2 + header.length);
  return frame;
}

/** 44 字节流式 WAV 头（长度字段为 0）。 */
export function buildWavHeader(sampleRate: number, channels: number, bitsPerSample: number): Uint8Array {
  const blockAlign = (channels * bitsPerSample) >> 3;
  const byteRate = sampleRate * blockAlign;
  const header = new Uint8Array(44);
  writeAscii(header, 0, 'RIFF');
  writeUint32le(header, 4, 0);
  writeAscii(header, 8, 'WAVE');
  writeAscii(header, 12, 'fmt ');
  writeUint32le(header, 16, 16);
  writeUint16le(header, 20, 1);
  writeUint16le(header, 22, channels);
  writeUint32le(header, 24, sampleRate);
  writeUint32le(header, 28, byteRate);
  writeUint16le(header, 32, blockAlign);
  writeUint16le(header, 34, bitsPerSample);
  writeAscii(header, 36, 'data');
  writeUint32le(header, 40, 0);
  return header;
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 解析服务端文本帧；缺少 Path 头时返回 null。 */
export function parseServerMessage(text: string): ServerMessage | null {
  const sep = text.indexOf(CRLF + CRLF);
  const head = sep >= 0 ? text.substring(0, sep) : text;
  const body = sep >= 0 ? text.substring(sep + 4) : '';
  let path = '';
  const lines = head.split(CRLF);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx > 0 && line.substring(0, idx).trim().toLowerCase() === 'path') {
      path = line.substring(idx + 1).trim().toLowerCase();
      break;
    }
  }
  return path === '' ? null : { path: path, body: body };
}

/** 选项文案 "zh-TW（繁體中文）" → "zh-TW"；无括号原样返回。 */
export function leadingCode(label: string): string {
  const trimmed = (label || '').trim();
  if (trimmed === '') return '';
  const open = trimmed.indexOf('（');
  return (open > 0 ? trimmed.substring(0, open) : trimmed).trim();
}

/** 手写 UTF-8 编码（沙箱不保证有 TextEncoder）。 */
export function utf8Encode(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function writeAscii(out: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    out[offset + i] = text.charCodeAt(i) & 0xff;
  }
}

function writeUint16le(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >> 8) & 0xff;
}

function writeUint32le(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >> 8) & 0xff;
  out[offset + 2] = (value >> 16) & 0xff;
  out[offset + 3] = (value >> 24) & 0xff;
}
