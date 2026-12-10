import base64
import hashlib
import hmac
import json
import os
import secrets
import socket
import time
from datetime import datetime
from typing import List, Optional
from fastapi import FastAPI, HTTPException, Header, Request, Query
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from dotenv import load_dotenv
import storage
import where

# 환경 변수 로드
load_dotenv()
KAKAO_JS_KEY = os.getenv("KAKAO_JS_KEY", "").strip()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
TEMPLATES_DIR = os.path.join(BASE_DIR, "templates")
AUTH_SECRET_FILE = os.path.join(BASE_DIR, "data", ".auth_secret")
TOKEN_TTL_SECONDS = 60 * 60 * 12  # 12시간


def _get_auth_secret() -> bytes:
    env_secret = os.getenv("AUTH_SECRET_KEY", "").strip()
    if env_secret:
        return env_secret.encode("utf-8")
    try:
        if os.path.exists(AUTH_SECRET_FILE):
            with open(AUTH_SECRET_FILE, "r", encoding="utf-8") as f:
                val = f.read().strip()
                if val:
                    return val.encode("utf-8")
        os.makedirs(os.path.dirname(AUTH_SECRET_FILE), exist_ok=True)
        generated = secrets.token_hex(32)
        with open(AUTH_SECRET_FILE, "w", encoding="utf-8") as f:
            f.write(generated)
        return generated.encode("utf-8")
    except Exception:
        return _FALLBACK_AUTH_SECRET


_FALLBACK_AUTH_SECRET = secrets.token_bytes(32)
AUTH_SECRET = _get_auth_secret()


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(data: str) -> bytes:
    pad = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + pad)


def _create_auth_token(room_id: str, user_id: str) -> str:
    payload = {
        "room_id": room_id,
        "user_id": user_id,
        "exp": int(time.time()) + TOKEN_TTL_SECONDS,
        "jti": secrets.token_hex(8),
    }
    payload_b64 = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(AUTH_SECRET, payload_b64.encode("ascii"), hashlib.sha256).digest()
    return f"{payload_b64}.{_b64u_encode(sig)}"


def _require_room_user(room_id: str, authorization: Optional[str]) -> tuple[dict, str]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="방 입장을 위해 아이디와 비밀번호 인증이 필요합니다.")
    token = authorization[7:].strip()
    if "." not in token:
        raise HTTPException(status_code=401, detail="유효하지 않은 인증 토큰입니다.")
    payload_b64, sig_b64 = token.split(".", 1)
    expected_sig = _b64u_encode(
        hmac.new(AUTH_SECRET, payload_b64.encode("ascii"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig_b64, expected_sig):
        raise HTTPException(status_code=401, detail="인증 서명이 유효하지 않습니다. 다시 로그인해주세요.")
    try:
        payload = json.loads(_b64u_decode(payload_b64).decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=401, detail="손상된 인증 토큰입니다.")

    if payload.get("room_id") != room_id:
        raise HTTPException(status_code=401, detail="해당 모임 방에 대한 인증 권한이 없습니다.")
    if int(payload.get("exp", 0)) < int(time.time()):
        raise HTTPException(status_code=401, detail="인증이 만료되었습니다. 다시 로그인해주세요.")

    room = storage.get_room(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="모임 방을 찾을 수 없습니다.")

    user_id = payload.get("user_id", "")
    if not user_id or not storage.user_exists_in_room(room, user_id):
        raise HTTPException(status_code=401, detail="등록된 사용자 정보를 찾을 수 없습니다. 다시 로그인해주세요.")

    return room, user_id

os.makedirs(STATIC_DIR, exist_ok=True)
os.makedirs(TEMPLATES_DIR, exist_ok=True)

app = FastAPI(title="When2Meet & Where2Meet", version="1.3.0")

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
templates = Jinja2Templates(directory=TEMPLATES_DIR)


def get_local_ip() -> str:
    """외부(로컬 LAN)에서 접속 가능한 현재 컴퓨터의 IP 주소를 반환"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip


class CreateRoomRequest(BaseModel):
    title: str
    dates: List[str]
    time_start: str = "09:00"
    time_end: str = "22:00"
    custom_id: Optional[str] = None


class SaveScheduleRequest(BaseModel):
    name: str
    available_slots: List[str]
    origin: Optional[str] = ""
    is_required: Optional[bool] = None


class UpdateRequiredRequest(BaseModel):
    required_names: List[str]


class SaveOriginRequest(BaseModel):
    name: str
    origin: str


class WhereRequest(BaseModel):
    purpose: str = "study"
    # 선택한 TOP 3 카드의 rec_key. 지정 시 해당 시간에 가능한 인원만 계산 대상으로 사용
    rec_key: Optional[str] = None
    # available: 선택 시간 가능 인원 / required: 필수 인원만 / all: 전체 인원
    attendance_mode: str = "available"


class ToggleTimeVoteRequest(BaseModel):
    rec_key: str


class RoomAuthRequest(BaseModel):
    user_id: str
    password: str


@app.get("/api/network-info")
async def get_network_info():
    """다른 컴퓨터 공유를 위한 서버 IP 및 포트 정보 반환"""
    return {
        "local_ip": get_local_ip(),
        "port": 8000
    }


@app.get("/", response_class=HTMLResponse)
async def index_page(request: Request):
    """홈 화면: 모임 방 생성"""
    local_ip = get_local_ip()
    return templates.TemplateResponse(
        request=request, 
        name="index.html", 
        context={"local_ip": local_ip}
    )


@app.post("/api/rooms")
async def create_new_room(data: CreateRoomRequest):
    """새 모임 방 생성 API (직관적인 custom_id 지원)"""
    if not data.dates:
        raise HTTPException(status_code=400, detail="최소 하루 이상의 날짜를 선택해야 합니다.")
    
    room = storage.create_room(
        title=data.title,
        dates=data.dates,
        time_start=data.time_start,
        time_end=data.time_end,
        custom_id=data.custom_id
    )
    return {"success": True, "room": storage.sanitize_room(room)}


@app.post("/api/rooms/{room_id}/auth")
async def authenticate_room_user(room_id: str, data: RoomAuthRequest):
    """방 입장 전 사용자 ID/PW 인증(기존 ID 검증 또는 신규 등록) 및 세션 토큰 발급"""
    result = storage.authenticate_or_register_user(room_id, data.user_id, data.password)
    if not result["ok"]:
        err_type = result.get("error")
        status = 404 if err_type == "not_found" else (401 if err_type == "unauthorized" else 400)
        raise HTTPException(status_code=status, detail=result["detail"])

    user_id = result["user_id"]
    token = _create_auth_token(room_id, user_id)
    return {
        "success": True,
        "user_id": user_id,
        "token": token,
        "is_new": result["is_new"],
    }


# 직관적인 신규 주소: /meet/{room_id}
@app.get("/meet/{room_id}", response_class=HTMLResponse)
async def meet_page(room_id: str, request: Request):
    """직관적인 모임 방 화면: 일정 조율 및 Where to Meet 실제 지도/추천 화면"""
    room = storage.get_room(room_id)
    if not room:
        return RedirectResponse(url="/?error=room_not_found")
    local_ip = get_local_ip()
    return templates.TemplateResponse(
        request=request, 
        name="room.html", 
        context={
            "room": storage.sanitize_room(room),
            "local_ip": local_ip,
            "kakao_js_key": KAKAO_JS_KEY
        }
    )


# 이전 /room/{room_id} 하위 호환성 유지 리다이렉트
@app.get("/room/{room_id}", response_class=HTMLResponse)
async def room_page_redirect(room_id: str):
    return RedirectResponse(url=f"/meet/{room_id}")


@app.get("/api/rooms/{room_id}")
async def get_room_data(room_id: str, authorization: Optional[str] = Header(None)):
    """방 정보 및 종합 통계/추천 시간대 조회 API (인증 필수)"""
    room, current_user = _require_room_user(room_id, authorization)

    summary = storage.calculate_group_summary(room)
    return {
        "success": True,
        "current_user": current_user,
        "room": storage.sanitize_room(room),
        "summary": summary
    }


@app.get("/api/rooms/{room_id}/state")
async def get_room_state(
    room_id: str,
    since: int = Query(-1, description="클라이언트가 마지막으로 받은 방 version"),
    authorization: Optional[str] = Header(None),
):
    """
    실시간 동기화용 경량 상태 조회 API.
    version이 동일하면 changed=False만 반환해 불필요한 전체 응답을 줄인다.
    """
    room, current_user = _require_room_user(room_id, authorization)
    version = int(room.get("version", 0))

    if since >= 0 and since == version:
        return {"success": True, "changed": False, "version": version}

    return {
        "success": True,
        "changed": True,
        "version": version,
        "current_user": current_user,
        "room": storage.sanitize_room(room),
        "summary": storage.calculate_group_summary(room),
    }


@app.post("/api/rooms/{room_id}/availability")
async def save_availability(room_id: str, data: SaveScheduleRequest, authorization: Optional[str] = Header(None)):
    """참여자 가능 일정 저장 API (본인 일정만 저장 가능)"""
    room, current_user = _require_room_user(room_id, authorization)
    target_name = data.name.strip()
    if not target_name:
        raise HTTPException(status_code=400, detail="이름을 입력해주세요.")
    if target_name != current_user:
        raise HTTPException(status_code=403, detail="본인의 일정만 입력 및 수정할 수 있습니다.")

    # 방에 존재하는 시간 슬롯만 저장 허용 (임의의 슬롯 키 누적 방지)
    valid_slots = {
        f"{d}_{t}"
        for d in room.get("dates", [])
        for t in room.get("time_slots", [])
    }
    sanitized_slots = sorted({
        str(slot) for slot in (data.available_slots or [])
        if str(slot) in valid_slots
    })

    updated_room = storage.save_participant_schedule(
        room_id=room_id,
        name=current_user,
        available_slots=sanitized_slots,
        origin=data.origin or "",
        is_required=data.is_required
    )
    
    if not updated_room:
        raise HTTPException(status_code=404, detail="모임 방을 찾을 수 없습니다.")
        
    summary = storage.calculate_group_summary(updated_room)
    return {
        "success": True,
        "message": f"'{current_user}'님의 일정이 성공적으로 저장되었습니다.",
        "room": storage.sanitize_room(updated_room),
        "summary": summary
    }


@app.post("/api/rooms/{room_id}/required-participants")
async def update_required_participants(room_id: str, data: UpdateRequiredRequest, authorization: Optional[str] = Header(None)):
    """
    모임 참여자 리스트에서 필수 인원 일괄 지정/해제 API
    선택 즉시 종합 시간표 및 최적 모임 시간이 실시간으로 재계산됩니다.
    """
    _require_room_user(room_id, authorization)
    updated_room = storage.update_required_participants(
        room_id=room_id,
        required_names=data.required_names
    )
    if not updated_room:
        raise HTTPException(status_code=404, detail="모임 방을 찾을 수 없습니다.")
        
    summary = storage.calculate_group_summary(updated_room)
    return {
        "success": True,
        "message": "필수 인원 목록이 갱신되었습니다.",
        "room": storage.sanitize_room(updated_room),
        "summary": summary
    }


@app.post("/api/rooms/{room_id}/origin")
async def save_origin(room_id: str, data: SaveOriginRequest, authorization: Optional[str] = Header(None)):
    """Where to Meet 출발지 업데이트 API (본인 출발지만 입력/수정 가능)"""
    _, current_user = _require_room_user(room_id, authorization)
    target_name = data.name.strip()
    if target_name != current_user:
        raise HTTPException(status_code=403, detail="자신의 출발지만 입력할 수 있으며, 다른 팀원의 출발지는 수정할 수 없습니다.")

    updated = storage.save_participant_origin(room_id, current_user, data.origin)
    if not updated:
        raise HTTPException(status_code=404, detail="방을 찾을 수 없습니다.")
    return {
        "success": True,
        "room": storage.sanitize_room(updated),
        "summary": storage.calculate_group_summary(updated),
        "version": int(updated.get("version", 0)),
    }


@app.post("/api/rooms/{room_id}/time-votes")
async def toggle_time_vote(
    room_id: str,
    data: ToggleTimeVoteRequest,
    authorization: Optional[str] = Header(None),
):
    """TOP 3 최적 모임 시간 카드에 대한 하트 투표 토글 API"""
    room, current_user = _require_room_user(room_id, authorization)
    rec_key = (data.rec_key or "").strip()
    if not rec_key:
        raise HTTPException(status_code=400, detail="rec_key가 필요합니다.")

    allowed_keys = storage.current_top_rec_keys(room)
    try:
        updated_room = storage.toggle_time_vote(
            room_id,
            current_user,
            rec_key,
            allowed_keys=allowed_keys,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if not updated_room:
        raise HTTPException(status_code=404, detail="모임 방을 찾을 수 없습니다.")

    return {
        "success": True,
        "room": storage.sanitize_room(updated_room),
        "summary": storage.calculate_group_summary(updated_room),
        "version": int(updated_room.get("version", 0)),
    }


# =====================================================================
# Where to Meet (공평한 중간 장소 찾기) API
# =====================================================================

@app.post("/api/rooms/{room_id}/where")
async def calculate_where(room_id: str, data: WhereRequest, authorization: Optional[str] = Header(None)):
    """
    Where to Meet 중간 지점 및 목적별 장소 계산 API:
    저장된 참여자들의 출발지를 기반으로 공평성 최적 역과 목적별 장소 산출 후 방에 저장.
    rec_key가 지정되면 해당 TOP 3 시간에 가능한 인원만 대상으로 계산한다.
    """
    room, _ = _require_room_user(room_id, authorization)

    mode = (data.attendance_mode or "available").strip()
    if mode not in {"available", "required", "all"}:
        raise HTTPException(status_code=400, detail="attendance_mode는 available, required, all 중 하나여야 합니다.")

    summary = storage.calculate_group_summary(room)
    rec_key = (data.rec_key or "").strip()
    selected_rec = None
    if rec_key:
        selected_rec = next(
            (r for r in summary.get("top_recommendations", []) if r.get("rec_key") == rec_key),
            None,
        )
        if not selected_rec:
            raise HTTPException(status_code=400, detail="현재 TOP 3 추천에 없는 시간입니다.")

    allowed_names = None
    if selected_rec and mode != "all":
        allowed_names = set(selected_rec.get("available_users", []))
        if mode == "required":
            allowed_names &= set(summary.get("required_participants", []))

    scope = {
        "attendance_mode": mode,
        "selected_rec_key": rec_key or None,
        "selected_date": selected_rec.get("date") if selected_rec else None,
        "selected_start_time": selected_rec.get("start_time") if selected_rec else None,
        "selected_end_time": selected_rec.get("end_time") if selected_rec else None,
        "selected_available_users": sorted(allowed_names) if allowed_names is not None else None,
        "fallback_to_all": False,
    }

    target_room = room
    if allowed_names is not None:
        filtered_participants = {
            name: p for name, p in room.get("participants", {}).items()
            if name in allowed_names
        }
        origin_ready = [
            name for name, p in filtered_participants.items()
            if (p.get("origin") or "").strip()
        ]
        if len(origin_ready) < 2:
            # 선택 인원이 너무 적으면 전체 인원 기준으로 자동 폴백
            scope["fallback_to_all"] = True
            scope["fallback_reason"] = "선택한 시간에 출발지를 입력한 참석자가 2명 미만입니다."
        else:
            target_room = dict(room)
            target_room["participants"] = filtered_participants

    # 외부 API 호출이 많은 계산은 스레드풀에서 실행해 이벤트 루프 블로킹을 방지
    result = await run_in_threadpool(where.calculate_where_to_meet, target_room, data.purpose)

    if scope["fallback_to_all"]:
        result.setdefault("warnings", []).append(scope["fallback_reason"] + " 전체 인원 기준으로 계산했습니다.")

    scope["calculated_participants"] = sorted(
        o.get("name") for o in result.get("origins", []) if o.get("found")
    )
    result["scope"] = scope
    result["calculated_at"] = datetime.now().isoformat()

    # 성공한 결과만 저장해 실패 결과가 기존 성공 결과를 덮어쓰지 않도록 한다.
    if result.get("success"):
        saved_room = storage.save_where_result(
            room_id,
            result,
            updated_participants=target_room.get("participants"),
        )
        if saved_room:
            result["version"] = int(saved_room.get("version", 0))

    return result


@app.get("/api/rooms/{room_id}/where")
async def get_where(room_id: str, authorization: Optional[str] = Header(None)):
    """Where to Meet 마지막 계산 결과 조회 API"""
    room, _ = _require_room_user(room_id, authorization)
    
    where_res = room.get("where_result")
    if not where_res:
        return {"success": False, "message": "아직 계산된 중간 장소 결과가 없습니다."}
    return where_res


@app.get("/api/rooms/{room_id}/where/places")
async def get_places(
    room_id: str, 
    station: str = Query(..., description="지하철역 이름"),
    lat: float = Query(..., description="위도"),
    lng: float = Query(..., description="경도"),
    purpose: str = Query("study", description="모임 목적 (study, cafe, dinner, drink)"),
    authorization: Optional[str] = Header(None),
):
    """특정 지하철역 주변의 모임 목적 맞춤형 추천 장소 반환 API"""
    _require_room_user(room_id, authorization)

    station_dict = {"name": station, "lat": lat, "lng": lng}
    places = await run_in_threadpool(where.search_places, station_dict, purpose)
    return {"success": True, "places": places}


if __name__ == "__main__":
    import uvicorn
    local_ip = get_local_ip()
    port = 8000
    print("\n" + "="*65)
    print("🚀 When2Meet & Where2Meet 서버 시작!")
    print(f"👉 내 컴퓨터 접속 주소:     http://localhost:{port}")
    print(f"🌐 다른 컴퓨터/스마트폰 접속: http://{local_ip}:{port}")
    print("="*65 + "\n")
    
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=True)
