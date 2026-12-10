import functools
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import threading
import uuid
from typing import Dict, List, Optional, Any
from datetime import datetime
from dotenv import load_dotenv

load_dotenv()

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(DATA_DIR, exist_ok=True)
ROOMS_FILE = os.path.join(DATA_DIR, "rooms.json")

# 파일 저장소 동시성 보호: 읽기-수정-쓰기 사이의 lost update 방지
_storage_lock = threading.RLock()


def _locked(fn):
    """저장소 변경 함수를 프로세스 내 단일 락으로 직렬화하는 데코레이터"""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with _storage_lock:
            return fn(*args, **kwargs)
    return wrapper

# MongoDB connection cache
_mongo_client = None
_mongo_col = None
_mongo_checked = False

def _get_mongo_col():
    global _mongo_client, _mongo_col, _mongo_checked
    if _mongo_checked:
        return _mongo_col
    _mongo_checked = True
    uri = os.getenv("MONGODB_URI")
    if not uri:
        return None
    try:
        from pymongo import MongoClient
        _mongo_client = MongoClient(uri, serverSelectionTimeoutMS=4000)
        db = _mongo_client.get_database("ww2meet")
        col = db["rooms"]
        # Quick ping check
        _mongo_client.admin.command('ping')
        _mongo_col = col

        # If MongoDB is empty, automatically migrate existing local rooms.json
        if _mongo_col.count_documents({}) == 0 and os.path.exists(ROOMS_FILE):
            try:
                with open(ROOMS_FILE, "r", encoding="utf-8") as f:
                    local_rooms = json.load(f)
                if local_rooms:
                    for r_id, r_data in local_rooms.items():
                        doc = dict(r_data)
                        doc["_id"] = r_id
                        _mongo_col.replace_one({"_id": r_id}, doc, upsert=True)
                    print(f"[Storage] Successfully migrated {len(local_rooms)} local rooms to MongoDB Atlas!")
            except Exception as me:
                print(f"[Storage] Migration notice: {me}")

        return _mongo_col
    except Exception as e:
        print(f"[Storage] MongoDB connection notice: {e}. Falling back to local file storage.")
        _mongo_col = None
        return None

def _normalize_room(room: Dict[str, Any]) -> Dict[str, Any]:
    """레거시 방 데이터에 누락된 기본 필드를 채워 넣는다."""
    if not isinstance(room, dict):
        return room
    room.setdefault("users", {})
    room.setdefault("participants", {})
    room.setdefault("time_votes", {})
    room.setdefault("where_result", None)
    try:
        room["version"] = int(room.get("version", 0))
    except (TypeError, ValueError):
        room["version"] = 0
    return room


def _backup_corrupt_rooms_file() -> None:
    """손상된 rooms.json을 덮어쓰기 전에 별도 백업으로 보존한다."""
    try:
        backup = f"{ROOMS_FILE}.corrupt-{datetime.now().strftime('%Y%m%d%H%M%S')}"
        shutil.copy2(ROOMS_FILE, backup)
        print(f"[Storage] Corrupt rooms file backed up to {backup}")
    except Exception as e:
        print(f"[Storage] Failed to back up corrupt rooms file: {e}")


def _load_all_rooms() -> Dict[str, Any]:
    col = _get_mongo_col()
    if col is not None:
        try:
            rooms = {}
            for doc in col.find():
                r_id = doc.get("id") or str(doc.get("_id"))
                doc_copy = dict(doc)
                doc_copy["id"] = r_id
                doc_copy.pop("_id", None)
                rooms[r_id] = _normalize_room(doc_copy)
            return rooms
        except Exception as e:
            print(f"[Storage] MongoDB load failed: {e}. Falling back to file.")
    
    with _storage_lock:
        if not os.path.exists(ROOMS_FILE):
            return {}
        try:
            with open(ROOMS_FILE, "r", encoding="utf-8") as f:
                rooms = json.load(f)
            for room in rooms.values():
                _normalize_room(room)
            return rooms
        except Exception as e:
            print(f"[Storage] rooms.json load failed: {e}")
            _backup_corrupt_rooms_file()
            return {}

def _save_all_rooms(rooms: Dict[str, Any]) -> None:
    with _storage_lock:
        col = _get_mongo_col()
        if col is not None:
            try:
                for r_id, r_data in rooms.items():
                    doc = dict(r_data)
                    doc["_id"] = r_id
                    col.replace_one({"_id": r_id}, doc, upsert=True)
            except Exception as e:
                print(f"[Storage] MongoDB save failed: {e}")

        # 원자적 파일 쓰기: 임시 파일에 기록 후 교체하여 중간 중단 시 손상 방지
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            tmp_file = f"{ROOMS_FILE}.tmp"
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(rooms, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_file, ROOMS_FILE)
        except Exception as e:
            print(f"[Storage] rooms.json save failed: {e}")

def generate_time_slots(start_time: str, end_time: str) -> List[str]:
    """
    start_time, end_time (예: '09:00', '22:00') 사이의 30분 단위 슬롯 생성.
    """
    slots = []
    sh, sm = map(int, start_time.split(":"))
    eh, em = map(int, end_time.split(":"))
    
    cur_minutes = sh * 60 + sm
    end_minutes = eh * 60 + em
    
    while cur_minutes < end_minutes:
        h = cur_minutes // 60
        m = cur_minutes % 60
        slots.append(f"{h:02d}:{m:02d}")
        cur_minutes += 30
        
    return slots

@_locked
def create_room(
    title: str, 
    dates: List[str], 
    time_start: str = "09:00", 
    time_end: str = "22:00",
    custom_id: Optional[str] = None
) -> Dict[str, Any]:
    rooms = _load_all_rooms()
    
    # 직관적인 방 주소(ID) 결정
    room_id = ""
    if custom_id and custom_id.strip():
        # 영문, 숫자, 하이픈, 언더스코어만 허용
        sanitized = re.sub(r'[^a-zA-Z0-9_\-]', '', custom_id.strip().lower())
        if sanitized and sanitized not in rooms:
            room_id = sanitized
            
    if not room_id:
        # 기억하기 쉬운 형태 (meet-xxxxxx)
        room_id = f"meet-{uuid.uuid4().hex[:6]}"
        while room_id in rooms:
            room_id = f"meet-{uuid.uuid4().hex[:6]}"
    
    # 시간 슬롯 생성
    time_slots = generate_time_slots(time_start, time_end)
    
    room_data = {
        "id": room_id,
        "title": title.strip() if title.strip() else "모임 일정 조율",
        "dates": sorted(dates),
        "time_start": time_start,
        "time_end": time_end,
        "time_slots": time_slots,
        "users": {},  # user_id -> {id, pw_salt, pw_hash, created_at}
        "participants": {},  # name -> {name, is_required, available_slots: [...], origin, lat, lng, updated_at}
        "time_votes": {},  # rec_key -> [user_id, ...]
        "where_result": None,
        "version": 1,
        "created_at": datetime.now().isoformat()
    }
    
    rooms[room_id] = room_data
    _save_all_rooms(rooms)
    return room_data

@_locked
def get_room(room_id: str) -> Optional[Dict[str, Any]]:
    col = _get_mongo_col()
    if col is not None:
        try:
            doc = col.find_one({"_id": room_id})
            if doc:
                doc_copy = dict(doc)
                doc_copy["id"] = room_id
                doc_copy.pop("_id", None)
                return _normalize_room(doc_copy)
            return None
        except Exception as e:
            print(f"[Storage] MongoDB get_room failed: {e}")
    rooms = _load_all_rooms()
    return rooms.get(room_id)

@_locked
def save_participant_schedule(
    room_id: str, 
    name: str, 
    available_slots: List[str],
    origin: str = "",
    is_required: Optional[bool] = None
) -> Optional[Dict[str, Any]]:
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return None
    
    room = rooms[room_id]
    name = name.strip()
    if not name:
        return None
        
    # 기존 필수 참석자 및 출발지 좌표 보존
    existing_p = room["participants"].get(name, {})
    if is_required is None:
        required_flag = existing_p.get("is_required", False)
    else:
        required_flag = bool(is_required)
        
    new_origin = origin.strip() if origin.strip() else existing_p.get("origin", "")
    lat = existing_p.get("lat")
    lng = existing_p.get("lng")
    nearest_station = existing_p.get("nearest_station")
    if new_origin != existing_p.get("origin", ""):
        lat = None
        lng = None
        nearest_station = None

    p_entry = {
        "name": name,
        "is_required": required_flag,
        "available_slots": available_slots,
        "has_schedule": True,
        "origin": new_origin,
        "updated_at": datetime.now().isoformat()
    }
    if lat is not None and lng is not None:
        p_entry["lat"] = lat
        p_entry["lng"] = lng
    if nearest_station is not None:
        p_entry["nearest_station"] = nearest_station

    room["participants"][name] = p_entry
    _bump_room_version(room)
    _save_all_rooms(rooms)
    return room


def _bump_room_version(room: Dict[str, Any]) -> int:
    new_ver = int(room.get("version", 0)) + 1
    room["version"] = new_ver
    return new_ver

def _hash_password(password: str, salt: Optional[str] = None) -> tuple[str, str]:
    """PBKDF2-HMAC-SHA256으로 솔트 기반 비밀번호 해시 생성"""
    if not salt:
        salt = secrets.token_hex(16)
    pw_hash = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt.encode("utf-8"),
        120_000,
    ).hex()
    return salt, pw_hash


def _verify_password(password: str, salt: str, expected_hash: str) -> bool:
    """상수 시간 비교로 비밀번호 해시 검증"""
    if not salt or not expected_hash:
        return False
    _, computed = _hash_password(password, salt)
    return hmac.compare_digest(computed, expected_hash)


def sanitize_room(room: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """클라이언트 응답 전 민감한 인증 정보(해시/솔트) 제거"""
    if room is None:
        return None
    clean = dict(room)
    users = clean.pop("users", {}) or {}
    clean["registered_users"] = list(users.keys())
    clean.setdefault("time_votes", {})
    clean.setdefault("where_result", None)
    clean["version"] = int(clean.get("version", 0))
    return clean


@_locked
def authenticate_or_register_user(room_id: str, user_id: str, password: str) -> Dict[str, Any]:
    """
    방 입장 시 사용자 ID/PW 검증 또는 신규 계정 등록.
    - 기존 ID가 있으면 비밀번호 해시 검증 (불일치 시 거부)
    - 신규 ID면 4자 이상 비밀번호로 솔트 해싱 후 등록
    """
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return {"ok": False, "error": "not_found", "detail": "모임 방을 찾을 수 없습니다."}

    uid = (user_id or "").strip()
    if not uid or len(uid) > 30:
        return {"ok": False, "error": "bad_request", "detail": "아이디는 1~30자로 입력해주세요."}
    if not password:
        return {"ok": False, "error": "bad_request", "detail": "비밀번호를 입력해주세요."}
    if len(password) > 128:
        return {"ok": False, "error": "bad_request", "detail": "비밀번호는 128자 이하로 입력해주세요."}

    room = rooms[room_id]
    users = room.setdefault("users", {})

    if uid in users:
        rec = users[uid]
        if not _verify_password(password, rec.get("pw_salt", ""), rec.get("pw_hash", "")):
            return {
                "ok": False,
                "error": "unauthorized",
                "detail": "아이디 또는 비밀번호가 일치하지 않습니다. (이미 등록된 아이디인 경우 정확한 비밀번호를 입력해주세요.)",
            }
        return {"ok": True, "user_id": uid, "is_new": False}

    if len(password) < 4:
        return {"ok": False, "error": "bad_request", "detail": "새 계정의 비밀번호는 최소 4자 이상 입력해주세요."}

    salt, pw_hash = _hash_password(password)
    users[uid] = {
        "id": uid,
        "pw_salt": salt,
        "pw_hash": pw_hash,
        "created_at": datetime.now().isoformat(),
    }
    _bump_room_version(room)
    _save_all_rooms(rooms)
    return {"ok": True, "user_id": uid, "is_new": True}


def user_exists_in_room(room: Dict[str, Any], user_id: str) -> bool:
    users = room.get("users", {}) or {}
    return user_id in users


@_locked
def save_participant_origin(room_id: str, name: str, origin: str) -> Optional[Dict[str, Any]]:
    """
    참여자의 출발지(origin)를 저장. 출발지가 변경되면 기존 lat, lng 좌표 캐시를 초기화.
    """
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return None
    room = rooms[room_id]
    clean_name = name.strip()
    clean_origin = origin.strip()
    participants = room.setdefault("participants", {})

    if clean_name in participants:
        p = participants[clean_name]
        if p.get("origin") != clean_origin:
            p["origin"] = clean_origin
            p.pop("lat", None)
            p.pop("lng", None)
            p.pop("nearest_station", None)
            p["updated_at"] = datetime.now().isoformat()
            _bump_room_version(room)
            _save_all_rooms(rooms)
    else:
        participants[clean_name] = {
            "name": clean_name,
            "is_required": False,
            "available_slots": [],
            "has_schedule": False,
            "origin": clean_origin,
            "updated_at": datetime.now().isoformat(),
        }
        _bump_room_version(room)
        _save_all_rooms(rooms)
    return room

@_locked
def save_where_result(
    room_id: str,
    result: Dict[str, Any],
    updated_participants: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Where to Meet 계산 결과 및 좌표 캐시를 해당 모임 방에 영구 저장"""
    # 실패 결과로 기존 성공 결과를 덮어쓰지 않는다.
    if not isinstance(result, dict) or not result.get("success"):
        return get_room(room_id)
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return None
    rooms[room_id]["where_result"] = result
    if updated_participants:
        room_parts = rooms[room_id].get("participants", {})
        for name, p_data in updated_participants.items():
            if name in room_parts and p_data.get("lat") is not None and p_data.get("lng") is not None:
                room_parts[name]["lat"] = p_data["lat"]
                room_parts[name]["lng"] = p_data["lng"]
                if "nearest_station" in p_data:
                    room_parts[name]["nearest_station"] = p_data["nearest_station"]
    _bump_room_version(rooms[room_id])
    _save_all_rooms(rooms)
    return rooms[room_id]

@_locked
def update_required_participants(room_id: str, required_names: List[str]) -> Optional[Dict[str, Any]]:
    """
    모임 참여자 리스트에서 필수 인원 목록을 지정/갱신
    """
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return None
        
    room = rooms[room_id]
    req_set = set(required_names)
    
    for p_name, p_data in room.get("participants", {}).items():
        p_data["is_required"] = (p_name in req_set)
        
    _bump_room_version(room)
    _save_all_rooms(rooms)
    return room


def current_top_rec_keys(room: Dict[str, Any]) -> List[str]:
    """현재 TOP 3 추천 카드의 rec_key 목록"""
    summary = calculate_group_summary(room)
    return [rec["rec_key"] for rec in summary.get("top_recommendations", []) if rec.get("rec_key")]


@_locked
def toggle_time_vote(
    room_id: str,
    user_id: str,
    rec_key: str,
    allowed_keys: Optional[List[str]] = None,
) -> Optional[Dict[str, Any]]:
    """최적 모임 시간 후보(rec_key)에 대한 사용자의 하트 선호도를 토글"""
    rooms = _load_all_rooms()
    if room_id not in rooms:
        return None
    clean_key = (rec_key or "").strip()
    if not clean_key:
        raise ValueError("rec_key가 비어 있습니다.")

    room = rooms[room_id]
    time_votes = room.setdefault("time_votes", {})
    voters = list(time_votes.get(clean_key, []))
    is_adding = user_id not in voters

    # 새 투표는 현재 TOP 3에 존재하는 카드에만 허용한다.
    # 이미 눌린 하트의 취소는 추천이 바뀐 뒤에도 허용한다.
    if is_adding and allowed_keys is not None and clean_key not in set(allowed_keys):
        raise ValueError("현재 TOP 3 추천에 없는 시간입니다.")

    if is_adding:
        voters.append(user_id)
    else:
        voters = [v for v in voters if v != user_id]

    if voters:
        time_votes[clean_key] = voters
    else:
        time_votes.pop(clean_key, None)

    _bump_room_version(room)
    _save_all_rooms(rooms)
    return room

def _participant_has_schedule(participant: Dict[str, Any]) -> bool:
    """
    일정을 실제로 제출한 참여자인지 판별한다.
    - 신규 데이터는 has_schedule 플래그를 사용
    - 레거시 데이터는 available_slots가 비어 있지 않으면 제출한 것으로 간주
    출발지만 입력한 참여자는 전체 인원/히트맵 분모에서 제외한다.
    """
    if "has_schedule" in participant:
        return bool(participant.get("has_schedule"))
    return bool(participant.get("available_slots"))


def calculate_group_summary(room: Dict[str, Any]) -> Dict[str, Any]:
    """
    그룹 참여자들의 가능한 시간대 통계 및 TOP 3 추천 시간대 계산
    """
    dates = room.get("dates", [])
    time_slots = room.get("time_slots", [])
    all_participants = room.get("participants", {})
    participants = {
        name: p for name, p in all_participants.items()
        if _participant_has_schedule(p)
    }
    active_names = set(participants.keys())

    total_participants = len(participants)
    required_participants = [
        p.get("name", name)
        for name, p in all_participants.items()
        if p.get("is_required")
    ]
    total_required = len(required_participants)

    # 슬롯별 통계
    slot_stats = {}
    for d in dates:
        for t in time_slots:
            slot_key = f"{d}_{t}"
            available_users = []
            required_users_available = []

            for p_name, p_data in participants.items():
                if slot_key in p_data.get("available_slots", []):
                    available_users.append(p_name)
                    if p_name in required_participants:
                        required_users_available.append(p_name)

            slot_stats[slot_key] = {
                "date": d,
                "time": t,
                "count": len(available_users),
                "ratio": (len(available_users) / total_participants) if total_participants > 0 else 0,
                "available_users": available_users,
                "unavailable_users": [p for p in active_names if p not in available_users],
                "all_required_available": (len(required_users_available) == total_required) if total_required > 0 else True,
                "required_count": len(required_users_available),
                "total_required": total_required
            }

    # 연속 블록 및 TOP 3 추천 계산
    top_recommendations = _find_top_recommendations(dates, time_slots, slot_stats, total_participants, total_required)
    time_votes = room.get("time_votes", {}) or {}
    for rec in top_recommendations:
        rec_key = f"{rec['date']}_{rec['start_time']}_{rec['end_time']}"
        voters = [u for u in time_votes.get(rec_key, []) if isinstance(u, str)]
        rec["rec_key"] = rec_key
        rec["liked_users"] = voters
        rec["like_count"] = len(voters)

    return {
        "total_participants": total_participants,
        "required_participants": required_participants,
        "slot_stats": slot_stats,
        "top_recommendations": top_recommendations
    }

def _find_top_recommendations(dates, time_slots, slot_stats, total_participants, total_required):
    if total_participants == 0:
        return []

    candidate_blocks = []

    for d in dates:
        i = 0
        while i < len(time_slots):
            for block_len in [4, 3, 2, 1]:
                if i + block_len <= len(time_slots):
                    sub_slots = time_slots[i:i+block_len]
                    sub_keys = [f"{d}_{t}" for t in sub_slots]

                    common_available = None
                    all_required_ok = True

                    for k in sub_keys:
                        st = slot_stats[k]
                        if not st["all_required_available"]:
                            all_required_ok = False
                        u_set = set(st["available_users"])
                        if common_available is None:
                            common_available = u_set
                        else:
                            common_available = common_available.intersection(u_set)

                    count = len(common_available) if common_available is not None else 0
                    if count > 0:
                        start_t = sub_slots[0]
                        last_t = sub_slots[-1]
                        lh, lm = map(int, last_t.split(":"))
                        end_minutes = lh * 60 + lm + 30
                        end_t = f"{end_minutes // 60:02d}:{end_minutes % 60:02d}"

                        score = 0
                        if total_required > 0 and all_required_ok:
                            score += 1000
                        elif total_required > 0 and not all_required_ok:
                            score -= 500
                        score += count * 100
                        score += block_len * 10

                        candidate_blocks.append({
                            "date": d,
                            "start_time": start_t,
                            "end_time": end_t,
                            "duration_minutes": block_len * 30,
                            "available_count": count,
                            "total_participants": total_participants,
                            "available_users": sorted(list(common_available)),
                            "all_required_available": all_required_ok,
                            "score": score
                        })
            i += 1

    candidate_blocks.sort(key=lambda x: (x["score"], x["available_count"], x["duration_minutes"]), reverse=True)

    # 서로 겹치지 않는 후보만 TOP 3로 선정한다.
    # 후보가 부족하면 겹치는 카드를 억지로 채우지 않고 있는 만큼만 반환한다.
    top3 = []
    for cand in candidate_blocks:
        is_dup = False
        for chosen in top3:
            if cand["date"] == chosen["date"] and (
                (cand["start_time"] <= chosen["start_time"] < cand["end_time"]) or
                (chosen["start_time"] <= cand["start_time"] < chosen["end_time"])
            ):
                is_dup = True
                break
        if not is_dup:
            top3.append(cand)
            if len(top3) == 3:
                break

    return top3
