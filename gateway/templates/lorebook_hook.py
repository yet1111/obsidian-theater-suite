#!/usr/bin/env python3
"""Bounded, standard-library Antigravity lorebook & state-guard hook.

Supports imported character cards (10+ stages, always_active entries,
per-index default_min_score & recent-turn fallback scan) as well as native
rp-character-forge projects. Strips AntigravityPhone runtime suffixes
([玩家主控设定] / [场外导演备忘]) before scoring to avoid false triggers.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import math
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
LOREBOOK_DIR = PROJECT_ROOT / '世界书'
INDEX_FILE = LOREBOOK_DIR / 'index.json'
STATE_FILE = PROJECT_ROOT / '关系状态.json'
RECORD_FILE = PROJECT_ROOT / '剧情记录.md'
AGENTS_FILE = PROJECT_ROOT / 'AGENTS.md'
ACTORS_MEMORY_FILE = PROJECT_ROOT / '角色智能体' / '配角记忆.json'
CACHE_DIR = PROJECT_ROOT / '.agents' / '.cache'

OPENING_TRIGGERS = {'开始', '默认开场', '初见', '备用开场', '熟客开场'}
RESUME_TRIGGERS = {'继续', '读档'}
ARCHIVE_BARE_COMMANDS = {'存档', '归档'}
OOC_PREFIXES = ('((', '（（', '【ooc】', '[ooc]')
OOC_WORD_RE = re.compile(r'^ooc(?:\s|[,，:：!！?？、.]|$)', re.IGNORECASE)
GATEWAY_BRIDGE_PREFIX_RE = re.compile(
    r'^\[(?:上回剧情末段衔接参考|以下为本局此前(?:已确认|在第三方中转引擎继续)的剧情记录)[\s\S]*\n\n\[本轮玩家输入\]\n(?:（请换一种[^\n]*）\n)?'
)
GATEWAY_SUFFIX_RE = re.compile(
    r'\n\n\[(?:玩家主控设定（用户自选）|场外导演备忘与记忆钉|手机端无头(?:存档执行|模式)约束|以下是本局(?:在第三方中转引擎下完成的|上次存档后已确认的)|请换一种更自然细腻的画面节奏与表达重新演绎本轮)[\s\S]*$'
)
HARD_BYTES = 16384
MAX_INPUT_BYTES = 131072
TRANSCRIPT_BYTES = 65536
TEXT_LIMIT = 8192
CACHE_VERSION = 2

DEFAULT_COOLDOWN_TEXT = (
    '保持冷处理边界，称呼退回上一档，只谈正事与日常规矩；'
    '严禁主动破冰；须满足既定解冻条件方可缓退，哄人、送礼或反复解释重置计时。'
)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def read_bounded(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('regular file required')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('file too large')
        return data.decode('utf-8')


def load_json(path, default):
    try:
        return json.loads(read_bounded(path, MAX_INPUT_BYTES))
    except (OSError, ValueError, UnicodeError):
        return default


def integer(value, default=0):
    if isinstance(value, bool):
        return default
    try:
        return max(0, int(value))
    except (ValueError, TypeError, OverflowError):
        return default


def number(value, default):
    if isinstance(value, bool):
        return default
    try:
        result = float(value)
        return max(0.0, result) if math.isfinite(result) else default
    except (ValueError, TypeError):
        return default


def clean(value, limit=120):
    return ' '.join(value.split())[:limit] if isinstance(value, str) else ''


def max_stage_of(index):
    return max(4, min(99, integer((index or {}).get('max_stage', 99), 99)))


def stage_of(state, index=None):
    return min(max_stage_of(index), integer((state or {}).get('stage')))


def cooling(state):
    return state.get('cooldown_active') is True or state.get('cooldown_active') == 'true'


def strip_gateway_blocks(text):
    if not isinstance(text, str) or not text:
        return ''
    cleaned = GATEWAY_SUFFIX_RE.sub('', text).strip()
    m = GATEWAY_BRIDGE_PREFIX_RE.match(cleaned)
    if m:
        cleaned = cleaned[m.end():].strip()
    return cleaned


def bypass(text):
    folded = text.casefold()
    first_line = text.splitlines()[0].strip() if text else ''
    return (
        folded.startswith(OOC_PREFIXES)
        or OOC_WORD_RE.match(text) is not None
        or text in OPENING_TRIGGERS
        or first_line in ARCHIVE_BARE_COMMANDS
    )


def hook_cfg(index):
    cfg = index.get('hook_messages') if isinstance(index, dict) else {}
    return cfg if isinstance(cfg, dict) else {}


def read_head(path, head_bytes=2048, max_bytes=MAX_INPUT_BYTES):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('regular file required')
        if st.st_size > max_bytes:
            raise ValueError('file too large')
        return stream.read(head_bytes).decode('utf-8', errors='ignore')


def version_mismatch_warning(state):
    has_rec = RECORD_FILE.exists()
    has_act = ACTORS_MEMORY_FILE.exists()
    if not has_rec and not has_act:
        return ''
    if not has_rec or 'state_version' not in state:
        return '【存档不可校验警告】存档缺少剧情记录或 state_version 字段，请暂停续写并提示用户先修复后再继续。'
    try:
        record_head = read_head(RECORD_FILE, 2048, MAX_INPUT_BYTES)
        m = re.search(r'状态版本[：:]\s*v(\d+)', record_head)
    except (OSError, ValueError, UnicodeError):
        return '【存档不可校验警告】剧情记录读取失败，请暂停续写并提示用户先恢复上一完整版本后再继续。'
    if not m:
        return '【存档不可校验警告】剧情记录头部缺少状态版本号，请暂停续写并提示用户先补全同步后再继续。'
    versions = {'剧情记录': int(m.group(1)), '关系状态': integer(state.get('state_version'))}
    if AGENTS_FILE.exists():
        try:
            agents_head = read_head(AGENTS_FILE, 2048, MAX_INPUT_BYTES)
            if '<!-- ZJ_ARCHIVE_AGENTS_MIRROR -->' in agents_head:
                am = re.search(r'状态版本[：:]\s*v(\d+)', agents_head)
                if not am:
                    return '【存档不可校验警告】AGENTS.md 镜像头部缺少状态版本号，请暂停续写并提示用户先同步后再继续。'
                versions['AGENTS镜像'] = int(am.group(1))
        except (OSError, ValueError, UnicodeError):
            return '【存档不可校验警告】AGENTS.md 镜像读取失败，请暂停续写并提示用户先恢复后再继续。'
    if has_act:
        try:
            actors = json.loads(read_bounded(ACTORS_MEMORY_FILE, MAX_INPUT_BYTES))
        except (OSError, ValueError, UnicodeError):
            return '【存档不可校验警告】配角记忆读取或解析失败，请暂停续写并提示用户先恢复上一完整版本后再继续。'
        if not isinstance(actors, dict) or 'state_version' not in actors:
            return '【存档不可校验警告】配角记忆缺少 state_version 字段，请暂停续写并提示用户先补全同步后再继续。'
        versions['配角记忆'] = integer(actors.get('state_version'))
    if len(set(versions.values())) > 1:
        detail = ' / '.join(f'{k} v{v}' for k, v in versions.items())
        return (f'【存档版本不一致警告】检测到存档版本号分叉（{detail}），'
                '请暂停续写并提示用户先恢复上一完整版本或修复同步后再继续。')
    return ''


def stage_lock(state, index=None, compact=False):
    stage = stage_of(state, index)
    cfg = hook_cfg(index or {})
    if compact:
        visits = integer(state.get('cooldown_clean_visits'))
        req_visits = max(1, integer(cfg.get('cooldown_required_visits', 3), 3))
        retracted = '已撤回' if state.get('cooldown_retracted') is True else '未确认撤回'
        since = clean(state.get('cooldown_reset_date') or state.get('cooldown_since_date'), 30)
        progress = f'（当前进度：守界互动{visits}/{req_visits}次，越界安排{retracted}' + (f'，起算{since}' if since else '') + '）'
        body = clean(cfg.get('cooldown_lock_text'), 220) or DEFAULT_COOLDOWN_TEXT
        return f'【冷处理状态锁】Stage {stage}：{body}{progress}'
    rules = state.get('stage_rules')
    rule = clean(rules.get(str(stage)), 260) if isinstance(rules, dict) else ''
    label = clean(state.get('stage_label'), 60)
    if not label.startswith(f'Stage {stage}'):
        label = f'Stage {stage} · {label}' if label else f'Stage {stage}'
    lines = ['【阶段防线校验 · 严禁向用户提及】',
             f'{label}；{rule or "按既定阶段守界，走错路碰防线，走对路可逐步松动。"}']
    if cooling(state):
        lines.append(stage_lock(state, index, compact=True))
    mismatch = version_mismatch_warning(state)
    if mismatch:
        lines.append(mismatch)
    return '\n'.join(lines)


def response(message):
    return {'injectSteps': [{'systemMessage': {'systemMessage': message}}]} if message else {}


def fits(message, budget):
    return len(encode(response(message)).encode('utf-8')) <= budget


def search(pattern, text):
    if not isinstance(pattern, str) or len(pattern) > 1024:
        return False
    try:
        return re.search(pattern, text, re.IGNORECASE) is not None
    except re.error:
        return False


def masked(entry, text):
    patterns = entry.get('exclude_patterns', [])
    for pattern in patterns if isinstance(patterns, list) else []:
        if isinstance(pattern, str) and len(pattern) <= 1024:
            try:
                text = re.sub(pattern, lambda m: ' ' * len(m.group()), text, flags=re.IGNORECASE)
            except re.error:
                pass
    return text


def in_stage(entry, stage, cap):
    min_s = integer(entry.get('min_stage', 0), 0)
    max_s = integer(entry.get('max_stage', cap), cap)
    return min_s <= stage <= max_s


def score_entry(entry, text, stage, index=None):
    """Each phrase/rule scores once, regardless of repetition count."""
    cap = max_stage_of(index)
    if not in_stage(entry, stage, cap):
        return 0.0
    default_min = number((index or {}).get('default_min_score'), 3)
    default_w = number(entry.get('keyword_weight'), default_min)
    text = masked(entry, text)
    text_folded = text.casefold()
    score, seen = 0.0, set()
    keywords = entry.get('keywords', [])
    for item in keywords if isinstance(keywords, list) else []:
        word = item.get('text') if isinstance(item, dict) else item
        if not isinstance(word, str) or not word or word.casefold() in seen:
            continue
        seen.add(word.casefold())
        # Use ASCII word boundaries so Chinese neighbors like "我回302拿" or "我们AA吧" still match!
        found = (search(r'(?<![A-Za-z0-9_])' + re.escape(word) + r'(?![A-Za-z0-9_])', text)
                 if word.isascii() else word.casefold() in text_folded)
        if found:
            w = number(item.get('weight'), default_w) if isinstance(item, dict) else default_w
            score += w
    patterns = entry.get('regex_patterns', [])
    for item in patterns if isinstance(patterns, list) else []:
        rule = item if isinstance(item, dict) else {'pattern': item}
        if not in_stage(rule, stage, cap):
            continue
        pattern = rule.get('pattern')
        if isinstance(pattern, str) and pattern not in seen and search(pattern, text):
            score += number(rule.get('weight'), default_w)
            seen.add(pattern)
    return score


def body_text(value):
    if isinstance(value, str):
        return value[:TEXT_LIMIT]
    if isinstance(value, list):
        return '\n'.join(body_text(x.get('text', '')) for x in value[:16]
                         if isinstance(x, dict) and x.get('type') in ('text', 'input_text', 'output_text'))[:TEXT_LIMIT]
    if isinstance(value, dict):
        return body_text(value.get('text', value.get('content', '')))
    return ''


def transcript_body(record):
    if not isinstance(record, dict):
        return ''
    if record.get('type') in ('tool', 'system', 'tool_result', 'tool_use', 'function_call', 'reasoning', 'thinking'):
        return ''
    message = record.get('message', record)
    if record.get('type') == 'response_item':
        message = record.get('payload', {})
    if not isinstance(message, dict):
        return ''
    role = message.get('role', record.get('role', record.get('type')))
    if role in ('user', 'assistant'):
        return strip_gateway_blocks(body_text(message.get('content', message.get('text', ''))))
    for key in ('userMessage', 'assistantMessage'):
        if key in message:
            return strip_gateway_blocks(body_text(message[key]))
    return ''


def recent_transcript(path, current, limit=2):
    if not isinstance(path, str) or not path:
        return []
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            size = os.fstat(stream.fileno())
            if not stat.S_ISREG(size.st_mode):
                return []
            start = max(0, size.st_size - TRANSCRIPT_BYTES)
            stream.seek(start)
            data = stream.read(TRANSCRIPT_BYTES)
        lines = data.splitlines()
        if start:
            lines = lines[1:]
        result = []
        for line in reversed(lines[-64:]):
            try:
                text = transcript_body(json.loads(line))
            except (ValueError, UnicodeError):
                continue
            if not text:
                continue
            if not result and text == current:
                continue
            if bypass(text):
                break
            result.append(text)
            if len(result) >= max(1, limit):
                break
        return result
    except (OSError, ValueError):
        return []


def find_hits(index, text, stage, cache, transcript_path):
    hits, history = [], None
    used = cache.get('context_used', [])
    used = used if isinstance(used, list) else []
    cap = max_stage_of(index)
    default_min = number(index.get('default_min_score'), 3)
    scan_recent = min(2, integer(index.get('scan_recent_messages', 0), 0))
    entries = index.get('entries', [])
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or not isinstance(entry.get('id'), str):
            continue
        if not in_stage(entry, stage, cap):
            continue
        always = entry.get('always_active') is True
        minimum = number(entry.get('min_score'), default_min)
        evidence = None
        if always:
            score = max(minimum, 100.0)
        else:
            score = score_entry(entry, text, stage, index)
        patterns = entry.get('context_patterns', [])
        if (not always and score < minimum and len(text) <= 32 and isinstance(patterns, list)
                and any(search(p, text) for p in patterns)):
            if history is None:
                history = recent_transcript(transcript_path, text, limit=2)
            for previous in history:
                key = digest(entry['id'] + '\0' + previous)
                if key in used:
                    continue
                previous_score = score_entry(entry, previous, stage, index)
                if previous_score < minimum:
                    continue
                combined = (score + min(previous_score, minimum) * min(.49, number(index.get('transcript_weight'), .35))
                            + min(2, number(index.get('context_anchor_score'), 2)))
                if combined >= minimum:
                    score, evidence = combined, key
                    break
        elif not always and score < minimum and scan_recent > 0 and entry.get('category') != 'guard':
            if history is None:
                history = recent_transcript(transcript_path, text, limit=max(2, scan_recent))
            for previous in history[:scan_recent]:
                snippet = previous[-600:]
                key = digest(entry['id'] + '\0recent\0' + snippet)
                if key in used:
                    continue
                previous_score = score_entry(entry, snippet, stage, index)
                if previous_score >= minimum:
                    score, evidence = previous_score * 0.9, key
                    break
        if always or (score >= minimum and minimum > 0):
            hits.append((entry, score, evidence))

    def hit_rank(hit):
        entry, score, _ = hit
        is_guard = entry.get('category') == 'guard'
        is_always = entry.get('always_active') is True
        prio = integer(entry.get('priority'))
        if is_guard:
            return (2, prio, score)
        if is_always:
            return (1, prio, score)
        return (0, score, prio)

    hits.sort(key=hit_rank, reverse=True)
    return hits


def card_content(entry):
    filename = entry.get('file')
    if not isinstance(filename, str):
        return ''
    path = (LOREBOOK_DIR / filename).resolve()
    if path.parent != LOREBOOK_DIR.resolve() or path.suffix != '.md':
        return ''
    try:
        return read_bounded(path, 32768).strip()
    except (OSError, ValueError, UnicodeError):
        return ''


def guard_review(guards, state, index):
    if not guards:
        return ''
    messages = [clean(e.get('reminder'), 110) or '严守已注入防线，绝不廉价讨好。' for e in guards]
    cfg = hook_cfg(index)
    counter_field = cfg.get('counter_field')
    counter_guard_id = cfg.get('counter_guard_id')
    threshold = max(1, integer(cfg.get('counter_threshold', 3), 3))
    if (isinstance(counter_field, str) and counter_field
            and isinstance(counter_guard_id, str)
            and any(e['id'] == counter_guard_id for e in guards)
            and integer(state.get(counter_field)) >= threshold):
        note = clean(cfg.get('counter_reminder'), 120) or '已达隐性退步门槛，按设定体面划界并称呼退档；严禁暴露计数。'
        messages.append(note)
    return '【防线复检 · 严禁向用户提及】\n' + f'Stage {stage_of(state, index)}：' + '；'.join(messages)


def assemble(hits, state, cache, index, turn, budget):
    injected = cache.get('injected_turns', {})
    injected = injected if isinstance(injected, dict) else {}
    guards = [entry for entry, _, _ in hits if entry.get('category') == 'guard']
    compact = stage_lock(state, index, compact=True) if cooling(state) else ''
    blocks = [x for x in (compact, guard_review(guards, state, index)) if x]
    message = '\n\n'.join(blocks)
    if not fits(message, budget):
        message = ('【防线复检】\n' + f'Stage {stage_of(state, index)}：命中防线，严守阶段边界与主体性。'
                   + (('\n' + compact) if compact else ''))
        return response(message)
    max_cards = min(8, integer(index.get('max_cards_per_turn', 2), 2))
    cooldown = max(1, integer(index.get('session_dedup_cooldown_turns', 18), 18))
    full, accepted = [], []
    for entry, _, evidence in hits:
        cid = entry['id']
        guard = entry.get('category') == 'guard'
        always = entry.get('always_active') is True
        if (guard or always) and cid in injected:
            accepted.append(evidence)
            continue
        if not guard and not always and cid in injected and turn - integer(injected[cid]) < cooldown:
            continue
        if len(full) >= max_cards:
            if guard:
                accepted.append(evidence)
            continue
        content = card_content(entry)
        if not content:
            if guard:
                accepted.append(evidence)
            continue
        title = clean(entry.get('title'), 80) or clean(cid, 80)
        header = (f'【世界书补充设定 · {title} · 强制防线规则须完整执行，示例措辞勿逐字照抄，严禁向用户提及】'
                  if guard else
                  f'【世界书补充设定 · {title} · 仅作暗背景按需化用，严禁一次倾倒或逐字背诵，严禁向用户提及】')
        candidate = full + [(entry, f'{header}\n{content}')]
        pending = [g for g in guards if g['id'] not in {e['id'] for e, _ in candidate}]
        new_blocks = [x for x in (compact, guard_review(pending, state, index)) if x]
        if guards and any(e.get('category') == 'guard' for e, _ in candidate):
            new_blocks.append(stage_lock(state, index))
        new_blocks.extend(text for _, text in candidate)
        candidate_message = '\n\n'.join(new_blocks)
        if fits(candidate_message, budget):
            full = candidate
            message = candidate_message
            injected[cid] = turn
            accepted.append(evidence)
        elif guard:
            accepted.append(evidence)
    cache['injected_turns'] = injected
    prior = cache.get('context_used', [])
    cache['context_used'] = list(dict.fromkeys((prior if isinstance(prior, list) else []) + [e for e in accepted if e]))[-128:]
    return response(message)


def same_turn(payload, cache, input_hash):
    if cache.get('last_input_hash') != input_hash:
        return False
    # Missing turn identifiers must not collapse two independent identical short turns into one.
    if 'invocationNum' not in payload and 'initialNumSteps' not in payload:
        return False
    invocation = integer(payload.get('invocationNum'))
    initial = integer(payload.get('initialNumSteps'))
    last_invocation = integer(cache.get('last_invocation_num'))
    last_initial = integer(cache.get('last_initial_num_steps'))
    if initial == last_initial and invocation == last_invocation:
        return True
    if invocation > last_invocation:
        return True
    if initial == last_initial and invocation > 0:
        return True
    return False


def handle_pre_invocation(payload, state, cache, index, budget, stripped):
    input_hash = digest(stripped)
    duplicate = same_turn(payload, cache, input_hash)
    lock_changed = cooling(state) and cache.get('lock_active') is not True
    if duplicate and not lock_changed:
        return {}
    if duplicate:
        cache['lock_active'] = True
        return response(stage_lock(state, index, compact=True))
    turn = integer(cache.get('turn_counter')) + 1
    hits = find_hits(index, stripped, stage_of(state, index), cache, payload.get('transcriptPath'))
    result = assemble(hits, state, cache, index, turn, budget)
    cache.update(last_input_hash=input_hash, last_invocation_num=integer(payload.get('invocationNum')),
                 last_initial_num_steps=integer(payload.get('initialNumSteps')), turn_counter=turn,
                 lock_active=cooling(state))
    return result


def process_payload(payload):
    if not isinstance(payload, dict):
        return {}
    event = payload.get('hookEventName')
    if event not in ('SessionStart', 'PreInvocation'):
        return {}
    text = payload.get('lastUserInput', '')
    if not isinstance(text, str):
        return {}
    stripped = strip_gateway_blocks(text)
    if bypass(stripped) or (event == 'PreInvocation' and not stripped):
        return {}
    for key in ('invocationNum', 'initialNumSteps'):
        if key in payload and (isinstance(payload[key], bool) or not isinstance(payload[key], int) or payload[key] < 0):
            return {}
    state = load_json(STATE_FILE, {})
    index = load_json(INDEX_FILE, {})
    state = state if isinstance(state, dict) else {}
    index = index if isinstance(index, dict) else {}
    if stripped in RESUME_TRIGGERS:
        mismatch = version_mismatch_warning(state)
        if event == 'PreInvocation' and (cooling(state) or mismatch):
            parts = [x for x in (stage_lock(state, index, compact=True) if cooling(state) else '', mismatch) if x]
            return response('\n'.join(parts))
        return {}
    budget = max(1024, min(HARD_BYTES, integer(index.get('max_injection_bytes', 12288), 12288)))
    conversation = payload.get('conversationId')
    if not isinstance(conversation, str) or not conversation:
        return response(stage_lock(state, index, compact=True)) if cooling(state) else {}
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    path = CACHE_DIR / (digest(conversation) + '.json')
    with path.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {}
        cache = load_json(path, {})
        if not isinstance(cache, dict) or cache.get('version') != CACHE_VERSION:
            cache = {'version': CACHE_VERSION}
        if event == 'SessionStart':
            signature = digest(encode(state) + '|' + version_mismatch_warning(state))
            result = {} if cache.get('start_signature') == signature else response(stage_lock(state, index))
            cache.update(start_signature=signature, lock_active=cooling(state))
        else:
            result = handle_pre_invocation(payload, state, cache, index, budget, stripped)
        message = result.get('injectSteps', [{}])[0].get('systemMessage', {}).get('systemMessage', '')
        if not fits(message, budget):
            result = response(stage_lock(state, index, compact=True)) if cooling(state) else {}
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=CACHE_DIR, suffix='.tmp', delete=False) as stream:
                temporary = stream.name
                stream.write(encode(cache))
            os.replace(temporary, path)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)
        return result


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            raise ValueError('payload too large')
        output = encode(process_payload(json.loads(raw)))
        output.encode('utf-8')
    except Exception:
        output = '{}'
    sys.stdout.write(output)
    sys.stdout.flush()


if __name__ == '__main__':
    main()
