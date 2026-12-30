#!/usr/bin/env python3
"""data/status.json 검사기.

1) 형식 검사  — 화면이 읽는 키와 타입이 맞는지
2) 공개 금지 검사 — 공개 저장소에 올리면 안 되는 개인정보 패턴

사용:
    python3 scripts/validate_status.py
    python3 scripts/validate_status.py --quiet   # 문제 없으면 요약만
종료 코드: 0 = 통과, 1 = 커밋하면 안 됨
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "status.json"

CHAR_IDS = {"chuchu","haram","keyring","vee","naver","naver2","muse","harammuse","manus","felo"}
MSG_FROM_IDS = CHAR_IDS | {"boss"}          # boss = 이은석 님(대표) 직접 발신
MSG_TO_IDS = CHAR_IDS | {"boss", "all"}   # boss = 이은석 님에게 보내는 답장(출첵 응답)
# 2026-12-05: 자리 신설 전에 다른 기기가 쌓아 둔 기록(63개·최대 581자)을 지우지 않도록 상한을 올림
# 2026-12-30: 마누스·펠로 신설 공지까지 기존 80개를 지우지 않고 보관하도록 80→100 상향
MSG_MAX = 100
MSG_TEXT_LIMIT = 700
ATT_KINDS = {"image", "file"}
ATT_MAX_COUNT = 3
ATT_MAX_BYTES = 800 * 1024                  # 첨부 하나(원본) 상한
ATT_TOTAL_BYTES = 1600 * 1024               # 한 메시지 첨부 합계 상한
STATUS_WORDS = {"발행 완료", "예약", "예정", "진행 중", "공개 완료", "대기"}

# 공개 저장소에 올리면 안 되는 패턴 -------------------------------------------------
FORBIDDEN = [
    ("휴대전화번호", re.compile(r"(?<![\d-])01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?![\d-])")),
    ("유선전화번호", re.compile(r"(?<![\d-])0(?:2|3[1-3]|4[1-4]|5[1-5]|6[1-4]|70)[-.\s]?\d{3,4}[-.\s]?\d{4}(?![\d-])")),
    ("이메일 주소", re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]{2,}")),
    ("주민등록번호", re.compile(r"(?<!\d)\d{6}-\d{7}(?!\d)")),
    ("계좌·카드번호", re.compile(r"(?<![/\d])\d{10,}(?![\d/])")),
    ("비밀번호 표기", re.compile(r"(?i)(password|passwd|비밀번호|pw)\s*[:=]\s*\S+")),
]

FORBIDDEN_WORDS = ["주민등록", "계좌번호", "카드번호", "api key", "api_key", "secret", "token"]

# 기계가 만든 소통칸 메시지 id(예: 20261209T042653-0474)는 사람이 쓴 내용이 아니고
# 전화번호·계좌 패턴과 우연히 닮기만 하므로 개인정보 검사에서 뺀다(2026-12-16).
SKIP_PII_PATHS = re.compile(r"^\$\.messages\[\d+\]\.id$")


def walk(node, path="$"):
    """(경로, 문자열) 쌍을 모두 돌려준다."""
    if isinstance(node, dict):
        for k, v in node.items():
            yield from walk(v, f"{path}.{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from walk(v, f"{path}[{i}]")
    elif isinstance(node, str):
        yield path, node


def check_schema(d: dict) -> list[str]:
    errs: list[str] = []
    for key in ("schema", "updated_at", "characters", "youtube", "publishing", "campaigns", "timeline"):
        if key not in d:
            errs.append(f"필수 키 없음: {key}")
    if errs:
        return errs

    try:
        dt.datetime.fromisoformat(str(d["updated_at"]))
    except ValueError:
        errs.append("updated_at 이 ISO 8601 형식이 아님 (예: 2026-11-27T14:30:00+09:00)")

    chars = d["characters"]
    if not isinstance(chars, list) or len(chars) != 10:
        errs.append("characters 는 10개여야 함")
    else:
        seen = set()
        for i, c in enumerate(chars):
            for k in ("id", "name", "mark", "color", "device", "role", "state", "now", "duties"):
                if k not in c:
                    errs.append(f"characters[{i}] 에 '{k}' 없음")
            if c.get("id") not in CHAR_IDS:
                errs.append(f"characters[{i}].id '{c.get('id')}' 는 chuchu/haram/keyring/vee/naver/naver2/muse/harammuse/manus/felo 중 하나여야 함")
            if c.get("id") in seen:
                errs.append(f"characters[{i}].id 중복: {c.get('id')}")
            seen.add(c.get("id"))
            for k in ("color", "deep"):
                v = c.get(k, "")
                if v and not re.fullmatch(r"#[0-9A-Fa-f]{6}", v):
                    errs.append(f"characters[{i}].{k} 는 #RRGGBB 형식이어야 함")

    for i, day in enumerate(d.get("youtube") or []):
        for k in ("date", "label", "time", "state", "slots"):
            if k not in day:
                errs.append(f"youtube[{i}] 에 '{k}' 없음")
        if "count" in day and not isinstance(day["count"], int):
            errs.append(f"youtube[{i}].count 는 숫자여야 함")
        for j, s in enumerate(day.get("slots") or []):
            for k in ("channel", "type", "title", "url"):
                if k not in s:
                    errs.append(f"youtube[{i}].slots[{j}] 에 '{k}' 없음")
            u = str(s.get("url", ""))
            if u and not u.startswith("https://"):
                errs.append(f"youtube[{i}].slots[{j}].url 은 https 여야 함")

    for i, p in enumerate(d.get("publishing") or []):
        for k in ("platform", "name", "account", "owner", "slot", "title", "status"):
            if k not in p:
                errs.append(f"publishing[{i}] 에 '{k}' 없음")
        if p.get("status") not in STATUS_WORDS:
            errs.append(f"publishing[{i}].status '{p.get('status')}' 는 {sorted(STATUS_WORDS)} 중 하나여야 함")

    for i, t in enumerate(d.get("timeline") or []):
        for k in ("time", "label", "owner", "done"):
            if k not in t:
                errs.append(f"timeline[{i}] 에 '{k}' 없음")
        if not re.fullmatch(r"\d{2}:\d{2}", str(t.get("time", ""))):
            errs.append(f"timeline[{i}].time 은 HH:MM 이어야 함")
        if not isinstance(t.get("done"), bool):
            errs.append(f"timeline[{i}].done 은 true/false 여야 함")

    for i, b in enumerate((d.get("campaigns") or [])):
        for k in ("id", "icon", "title", "headline"):
            if k not in b:
                errs.append(f"campaigns[{i}] 에 '{k}' 없음")

    # 채널 편성표 / 항목별 트랙 — 없어도 되지만(예전 현황판 호환), 있으면 규격을 지킨다
    for i, ch in enumerate(d.get("channels") or []):
        for k in ("name", "plan", "state"):
            if k not in ch:
                errs.append(f"channels[{i}] 에 '{k}' 없음")

    for i, t in enumerate(d.get("tracks") or []):
        for k in ("id", "icon", "title", "headline", "items"):
            if k not in t:
                errs.append(f"tracks[{i}] 에 '{k}' 없음")
        if not isinstance(t.get("items"), list) or not t.get("items"):
            errs.append(f"tracks[{i}].items 는 1개 이상의 배열이어야 함")
            continue
        for j, it in enumerate(t["items"]):
            for k in ("time", "text"):
                if k not in it:
                    errs.append(f"tracks[{i}].items[{j}] 에 '{k}' 없음")
            if it.get("who") and it.get("who") not in CHAR_IDS:
                errs.append(f"tracks[{i}].items[{j}].who '{it.get('who')}' 는 chuchu/haram/keyring/vee/naver/naver2/muse/harammuse/manus/felo 중 하나여야 함")
            if "done" in it and not isinstance(it["done"], bool):
                errs.append(f"tracks[{i}].items[{j}].done 은 true/false 여야 함")

    # 소통칸 messages — 없어도 되지만(예전 현황판 호환), 있으면 규격을 지킨다
    msgs = d.get("messages")
    if msgs is not None:
        if not isinstance(msgs, list):
            errs.append("messages 는 배열이어야 함")
        else:
            if len(msgs) > MSG_MAX:
                errs.append(f"messages 는 최근 {MSG_MAX}개까지만 둡니다 (지금 {len(msgs)}개)")
            seen_ids = set()
            for i, m in enumerate(msgs):
                if not isinstance(m, dict):
                    errs.append(f"messages[{i}] 는 객체여야 함")
                    continue
                for k in ("id", "at", "from", "to"):
                    if k not in m:
                        errs.append(f"messages[{i}] 에 '{k}' 없음")
                if m.get("from") not in MSG_FROM_IDS:
                    errs.append(f"messages[{i}].from '{m.get('from')}' 는 chuchu/haram/keyring/vee/naver/naver2/muse/harammuse/manus/felo/boss 중 하나여야 함")
                if m.get("to") not in MSG_TO_IDS:
                    errs.append(f"messages[{i}].to '{m.get('to')}' 는 chuchu/haram/keyring/vee/naver/naver2/muse/harammuse/manus/felo/boss/all 중 하나여야 함")
                try:
                    dt.datetime.fromisoformat(str(m.get("at")))
                except ValueError:
                    errs.append(f"messages[{i}].at 이 ISO 8601 형식이 아님")
                atts = m.get("attachments")
                has_att = isinstance(atts, list) and len(atts) > 0
                text = m.get("text")
                if not isinstance(text, str) or (not text.strip() and not has_att):
                    errs.append(f"messages[{i}].text 가 비어 있음 (첨부가 있으면 비워도 됨)")
                elif isinstance(text, str) and len(text) > MSG_TEXT_LIMIT:
                    errs.append(f"messages[{i}].text 가 {MSG_TEXT_LIMIT}자를 넘음 ({len(text)}자)")
                if atts is not None:
                    errs.extend(check_attachments(atts, f"messages[{i}].attachments"))
                if m.get("id") in seen_ids and m.get("id"):
                    errs.append(f"messages[{i}].id 중복: {m.get('id')}")
                seen_ids.add(m.get("id"))
    return errs


def _b64_bytes(data: str) -> int:
    """base64 문자열이 담는 원본 바이트 수(대략)."""
    s = str(data or "")
    pad = s.count("=")
    return max(0, (len(s) // 4) * 3 - pad)


def check_attachments(atts, where: str) -> list[str]:
    errs: list[str] = []
    if not isinstance(atts, list):
        return [f"{where} 는 배열이어야 함"]
    if len(atts) > ATT_MAX_COUNT:
        errs.append(f"{where} 는 {ATT_MAX_COUNT}개까지 (지금 {len(atts)}개)")
    total = 0
    for j, a in enumerate(atts):
        if not isinstance(a, dict):
            errs.append(f"{where}[{j}] 는 객체여야 함")
            continue
        name = a.get("name")
        if not isinstance(name, str) or not name.strip():
            errs.append(f"{where}[{j}].name 이 비어 있음")
        elif len(name) > 120:
            errs.append(f"{where}[{j}].name 이 120자를 넘음")
        kind = a.get("kind")
        if kind is not None and kind not in ATT_KINDS:
            errs.append(f"{where}[{j}].kind '{kind}' 는 image/file 중 하나여야 함")
        typ = a.get("type")
        if typ is not None and (not isinstance(typ, str) or len(typ) > 80):
            errs.append(f"{where}[{j}].type 이 올바르지 않음")
        data = a.get("data")
        if not isinstance(data, str) or not data:
            errs.append(f"{where}[{j}].data 가 비어 있음 (base64)")
            continue
        n = _b64_bytes(data)
        total += n
        if n > ATT_MAX_BYTES:
            errs.append(f"{where}[{j}] 가 {ATT_MAX_BYTES // 1024}KB를 넘음 ({n // 1024}KB)")
        thumb = a.get("thumb")
        if thumb is not None and not isinstance(thumb, str):
            errs.append(f"{where}[{j}].thumb 이 올바르지 않음")
        size = a.get("size")
        if size is not None and not isinstance(size, int):
            errs.append(f"{where}[{j}].size 는 숫자여야 함")
    if total > ATT_TOTAL_BYTES:
        errs.append(f"{where} 합계가 {ATT_TOTAL_BYTES // 1024}KB를 넘음 ({total // 1024}KB)")
    return errs


def strip_attachment_data(node):
    """개인정보 검사는 글자만 본다 — 사진·파일 본문(base64)은 숫자 나열이라 오탐이 난다."""
    if isinstance(node, dict):
        out = {}
        for k, v in node.items():
            if k in ("data", "thumb") and isinstance(v, str):
                out[k] = "<첨부>"
            else:
                out[k] = strip_attachment_data(v)
        return out
    if isinstance(node, list):
        return [strip_attachment_data(v) for v in node]
    return node


def check_privacy(d: dict) -> list[str]:
    d = strip_attachment_data(d)
    errs: list[str] = []
    for path, text in walk(d):
        if SKIP_PII_PATHS.match(path):
            continue
        for name, rx in FORBIDDEN:
            for m in rx.finditer(text):
                snippet = text[max(0, m.start() - 12): m.end() + 12].replace("\n", " ")
                errs.append(f"[{name}] {path} … {snippet} …")
        low = text.lower()
        for w in FORBIDDEN_WORDS:
            if w in low:
                errs.append(f"[금지어 '{w}'] {path} … {text[:60]}")
    return errs


def summary(d: dict) -> str:
    lines = []
    lines.append(f"갱신 {d['updated_at']}  ·  기록 {d.get('updated_by', '-')}")
    lines.append(f"머리말  {d.get('headline', '')}")
    for c in d["characters"]:
        lines.append(f"  · {c['name']:<6} ({c['device']}) [{c['state']}] {c['now']}")
    for day in d["youtube"]:
        lines.append(f"  · 유튜브 {day['label']} {day['time']} — {len(day['slots'])}편 / {day['state']}")
    for p in d["publishing"]:
        lines.append(f"  · {p['platform']:<7} {p['slot']} {p['name']:<10} {p['status']}  {p['title'][:34]}")
    for ch in d.get("channels") or []:
        lines.append(f"  · 채널 {ch['name']:<14} {ch['plan']} [{ch['state']}]")
    for t in d.get("tracks") or []:
        items = t.get("items") or []
        done_n = sum(1 for i in items if i.get("done"))
        lines.append(f"  · 항목 {t['title']:<14} {done_n}/{len(items)} 완료 · {t.get('owner', '')}")
    done = sum(1 for t in d["timeline"] if t["done"])
    lines.append(f"  · 타임라인 {done}/{len(d['timeline'])} 완료")
    msgs = d.get("messages") or []
    if msgs:
        last = sorted(msgs, key=lambda m: str(m.get("at") or ""))[-1]
        lines.append(f"  · 소통칸 {len(msgs)}개 · 최근 {str(last.get('at'))[:16]} {last.get('from')} → {last.get('to')}")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--quiet", action="store_true", help="통과 시 요약만 출력")
    args = ap.parse_args()

    if not DATA.exists():
        print(f"✗ 데이터 파일이 없습니다: {DATA}")
        return 1

    try:
        raw = DATA.read_text(encoding="utf-8")
        d = json.loads(raw)
    except json.JSONDecodeError as e:
        print(f"✗ JSON 문법 오류: {e}")
        return 1

    schema_errs = check_schema(d)
    privacy_errs = check_privacy(d)

    if schema_errs:
        print("✗ 형식 오류")
        for e in schema_errs:
            print("   -", e)
    if privacy_errs:
        print("✗ 공개하면 안 되는 정보가 들어 있습니다 (이대로 커밋 금지)")
        for e in privacy_errs:
            print("   -", e)

    if schema_errs or privacy_errs:
        return 1

    if not args.quiet:
        print("✓ 검사 통과 — 형식·공개 범위 모두 문제 없음\n")
        print(summary(d))
        print(f"\n{len(d['characters'])}명 캐릭터 · {sum(len(x['slots']) for x in d['youtube'])}개 예약 슬롯 · "
              f"{len(d['publishing'])}개 발행 항목 · {len(d['timeline'])}개 일정 · {len(d.get('messages') or [])}개 소통칸 메시지")
    else:
        print("✓ 검사 통과")
    return 0


if __name__ == "__main__":
    sys.exit(main())
