export const MAX_RETRIES = 3;

const stages = new Map([
  ['starting', '正在建立连接…'],
  ['loading_world', '正在加载世界书与剧情…'],
  ['thinking', '云端思考中…'],
  ['tool', '正在调用工具…'],
  ['writing', '正在输出正文…']
]);

function healthOf(stream, now) {
  const silence = now - stream.lastPulseAt;
  if (stream.retryAttempt || silence >= 25000) return 'reconnecting';
  return silence >= 12000 ? 'delayed' : 'live';
}

function statusLabel(stream, health) {
  if (stream.retryAttempt) {
    return `连接中断，正在重连 (${stream.retryAttempt}/${MAX_RETRIES})…`;
  }
  if (stream.text && /\S/.test(stream.text)) {
    if (health === 'reconnecting') return '连接长时间无响应';
    return health === 'delayed' ? '响应延迟…' : '';
  }
  if (stream.stage === 'tool' && stream.toolName) return `正在调用工具 · ${stream.toolName}…`;
  return stream.label || stages.get(stream.stage) || stages.get('starting');
}

function formatElapsed(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function streamStatus(stream, now) {
  const health = healthOf(stream, now);
  const time = formatElapsed(now - stream.elapsedOrigin);
  return { health, label: statusLabel(stream, health), time };
}
