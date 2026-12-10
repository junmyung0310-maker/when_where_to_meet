from unittest.mock import patch
from fastapi.testclient import TestClient
from main import app
import storage
import where as where_module

client = TestClient(app)


def auth_headers(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def _delete_test_room(room_id: str) -> None:
    col = storage._get_mongo_col()
    if col is not None:
        try:
            col.delete_one({"_id": room_id})
        except Exception:
            pass
    rooms = storage._load_all_rooms()
    if room_id in rooms:
        del rooms[room_id]
        storage._save_all_rooms(rooms)


def test_custom_url_and_required_flow():
    # 0. 멱등성을 위해 기존 테스트 룸 초기화
    col = storage._get_mongo_col()
    if col is not None:
        try:
            col.delete_one({"_id": "team-study-2026"})
        except Exception:
            pass
    rooms = storage._load_all_rooms()
    if 'team-study-2026' in rooms:
        del rooms['team-study-2026']
        storage._save_all_rooms(rooms)

    # 1. 네트워크 정보 확인
    res = client.get('/api/network-info')
    assert res.status_code == 200
    net_data = res.json()
    assert 'local_ip' in net_data

    # 2. 직관적인 커스텀 ID로 방 생성 (/meet/team-study-2026)
    create_payload = {
        'title': '직관적 URL 테스트 회의',
        'dates': ['2026-11-20', '2026-11-21'],
        'time_start': '10:00',
        'time_end': '18:00',
        'custom_id': 'team-study-2026'
    }
    res = client.post('/api/rooms', json=create_payload)
    assert res.status_code == 200
    room = res.json()['room']
    assert room['id'] == 'team-study-2026', f"Expected room_id 'team-study-2026', got {room['id']}"
    assert 'users' not in room

    # 3. 직관적인 /meet/{room_id} 접속 및 UI.md 반영 확인
    res = client.get('/meet/team-study-2026')
    assert res.status_code == 200
    assert '직관적 URL 테스트 회의' in res.text
    assert 'roomAuthOverlay' in res.text
    assert '최적 모임 시간' in res.text
    assert 'AI 최적 추천 TOP 3' not in res.text
    assert '필수 인원' in res.text
    assert 'VIP 지정' not in res.text
    assert 'modeAddBtn' not in res.text
    assert 'modeRemoveBtn' not in res.text
    assert 'btnAddWhereParticipant' not in res.text

    # 4. 이전 /room/{room_id} 리다이렉트 확인
    res = client.get('/room/team-study-2026', follow_redirects=False)
    assert res.status_code in (301, 302, 307)
    assert '/meet/team-study-2026' in res.headers['location']

    # 5. 미인증 상태 API 접근 차단 확인 (401)
    res = client.get('/api/rooms/team-study-2026')
    assert res.status_code == 401

    # 6. ID / PW 인증 및 보안 검증
    # 짧은 비밀번호 거부
    res = client.post('/api/rooms/team-study-2026/auth', json={'user_id': '김준명', 'password': '12'})
    assert res.status_code == 400

    # 참여자 3명 등록 및 토큰 발급
    tokens = {}
    for uid, pw in [('김준명', 'pass1234'), ('유한영', 'pass5678'), ('이랑', 'pass9999')]:
        auth_res = client.post('/api/rooms/team-study-2026/auth', json={'user_id': uid, 'password': pw})
        assert auth_res.status_code == 200
        auth_data = auth_res.json()
        assert auth_data['success'] is True
        assert auth_data['user_id'] == uid
        tokens[uid] = auth_data['token']

    # 재접속 시 비밀번호 틀리면 거부 (401)
    bad_res = client.post('/api/rooms/team-study-2026/auth', json={'user_id': '김준명', 'password': 'wrong'})
    assert bad_res.status_code == 401

    # 재접속 시 올바른 비밀번호면 성공 (200)
    re_res = client.post('/api/rooms/team-study-2026/auth', json={'user_id': '김준명', 'password': 'pass1234'})
    assert re_res.status_code == 200
    tokens['김준명'] = re_res.json()['token']

    # 저장된 비밀번호가 평문이 아닌 해시 형태이며, API 응답에는 노출되지 않는지 검증
    raw_room = storage.get_room('team-study-2026')
    assert raw_room['users']['김준명']['pw_hash'] != 'pass1234'
    assert raw_room['users']['김준명']['pw_salt']

    # 7. 참여자 3명이 본인 토큰으로 시간표 등록
    res = client.post('/api/rooms/team-study-2026/availability', headers=auth_headers(tokens['김준명']), json={
        'name': '김준명',
        'available_slots': ['2026-11-20_14:00', '2026-11-20_14:30', '2026-11-20_15:00', '2026-11-20_15:30']
    })
    assert res.status_code == 200
    assert 'users' not in res.json()['room']

    res = client.post('/api/rooms/team-study-2026/availability', headers=auth_headers(tokens['유한영']), json={
        'name': '유한영',
        'available_slots': ['2026-11-20_14:30', '2026-11-20_15:00', '2026-11-20_15:30', '2026-11-20_16:00']
    })
    assert res.status_code == 200

    res = client.post('/api/rooms/team-study-2026/availability', headers=auth_headers(tokens['이랑']), json={
        'name': '이랑',
        'available_slots': ['2026-11-20_15:00', '2026-11-20_15:30', '2026-11-20_16:00', '2026-11-20_16:30']
    })
    assert res.status_code == 200

    # 8. 타인의 일정 및 출발지 수정 시도 차단 (403)
    res = client.post('/api/rooms/team-study-2026/availability', headers=auth_headers(tokens['김준명']), json={
        'name': '이랑',
        'available_slots': []
    })
    assert res.status_code == 403

    res = client.post('/api/rooms/team-study-2026/origin', headers=auth_headers(tokens['김준명']), json={
        'name': '김준명',
        'origin': '강남역'
    })
    assert res.status_code == 200

    res = client.post('/api/rooms/team-study-2026/origin', headers=auth_headers(tokens['김준명']), json={
        'name': '유한영',
        'origin': '홍대입구역'
    })
    assert res.status_code == 403

    # 참여자 목록 조회 (인증 토큰 포함)
    res = client.get('/api/rooms/team-study-2026', headers=auth_headers(tokens['김준명']))
    assert res.status_code == 200
    data = res.json()
    assert 'users' not in data['room']
    assert data['room']['participants']['김준명']['origin'] == '강남역'
    assert data['summary']['total_participants'] == 3
    assert len(data['summary']['required_participants']) == 0

    # 9. 필수 인원 지정 및 최적 모임 시간 재계산 검증
    res = client.post('/api/rooms/team-study-2026/required-participants', headers=auth_headers(tokens['김준명']), json={
        'required_names': ['김준명', '이랑']
    })
    assert res.status_code == 200
    updated_data = res.json()
    req_list = updated_data['summary']['required_participants']
    assert set(req_list) == {'김준명', '이랑'}

    slot_1500 = updated_data['summary']['slot_stats']['2026-11-20_15:00']
    assert slot_1500['all_required_available'] is True
    assert slot_1500['count'] == 3

    slot_1400 = updated_data['summary']['slot_stats']['2026-11-20_14:00']
    assert slot_1400['all_required_available'] is False

    top1 = updated_data['summary']['top_recommendations'][0]
    assert top1['all_required_available'] is True
    assert '김준명' in top1['available_users'] and '이랑' in top1['available_users']

    print('\n======================================================')
    print('🎉 인증 보안 + UI.md 반영 + 필수 인원 전체 테스트 통과!')
    print('======================================================')


def test_heart_votes_state_sync_and_where_result_guard():
    """하트 투표 1인 1표, TOP 3 키 검증, version 상태 조회, Where 실패 결과 보존 검증"""
    room_id = 'heart-vote-2026'

    # 멱등성: 기존 테스트 방 제거
    col = storage._get_mongo_col()
    if col is not None:
        try:
            col.delete_one({"_id": room_id})
        except Exception:
            pass
    rooms = storage._load_all_rooms()
    if room_id in rooms:
        del rooms[room_id]
        storage._save_all_rooms(rooms)

    res = client.post('/api/rooms', json={
        'title': '하트 투표 테스트',
        'dates': ['2026-12-01'],
        'time_start': '10:00',
        'time_end': '12:00',
        'custom_id': room_id,
    })
    assert res.status_code == 200

    tokens = {}
    for uid, pw in [('하트A', 'pass1234'), ('하트B', 'pass5678')]:
        auth_res = client.post(f'/api/rooms/{room_id}/auth', json={'user_id': uid, 'password': pw})
        assert auth_res.status_code == 200
        tokens[uid] = auth_res.json()['token']

    slots = ['2026-12-01_10:00', '2026-12-01_10:30', '2026-12-01_11:00', '2026-12-01_11:30']
    for uid in ('하트A', '하트B'):
        res = client.post(
            f'/api/rooms/{room_id}/availability',
            headers=auth_headers(tokens[uid]),
            json={'name': uid, 'available_slots': slots},
        )
        assert res.status_code == 200

    data = client.get(f'/api/rooms/{room_id}', headers=auth_headers(tokens['하트A'])).json()
    rec = data['summary']['top_recommendations'][0]
    rec_key = rec['rec_key']
    initial_version = data['room']['version']

    # 동일 version이면 changed=False (실시간 폴링 경량 응답)
    state = client.get(
        f'/api/rooms/{room_id}/state?since={initial_version}',
        headers=auth_headers(tokens['하트A']),
    ).json()
    assert state['success'] is True
    assert state['changed'] is False
    assert state['version'] == initial_version

    # 출발지 변경도 version을 올려 팀원 화면에 실시간 동기화되어야 한다.
    res = client.post(
        f'/api/rooms/{room_id}/origin',
        headers=auth_headers(tokens['하트B']),
        json={'name': '하트B', 'origin': '강남역'},
    )
    assert res.status_code == 200
    origin_payload = res.json()
    assert origin_payload['room']['participants']['하트B']['origin'] == '강남역'
    assert 'summary' in origin_payload
    state = client.get(
        f'/api/rooms/{room_id}/state?since={initial_version}',
        headers=auth_headers(tokens['하트A']),
    ).json()
    assert state['changed'] is True
    assert state['version'] > initial_version
    assert state['room']['participants']['하트B']['origin'] == '강남역'

    # 하트 추가
    res = client.post(
        f'/api/rooms/{room_id}/time-votes',
        headers=auth_headers(tokens['하트A']),
        json={'rec_key': rec_key},
    )
    assert res.status_code == 200
    voted = next(r for r in res.json()['summary']['top_recommendations'] if r['rec_key'] == rec_key)
    assert voted['like_count'] == 1
    assert voted['liked_users'] == ['하트A']

    # 같은 사용자가 다시 누르면 취소
    res = client.post(
        f'/api/rooms/{room_id}/time-votes',
        headers=auth_headers(tokens['하트A']),
        json={'rec_key': rec_key},
    )
    assert res.status_code == 200
    voted = next(r for r in res.json()['summary']['top_recommendations'] if r['rec_key'] == rec_key)
    assert voted['like_count'] == 0

    # 두 사용자가 각각 1표
    for uid in ('하트A', '하트B'):
        res = client.post(
            f'/api/rooms/{room_id}/time-votes',
            headers=auth_headers(tokens[uid]),
            json={'rec_key': rec_key},
        )
        assert res.status_code == 200
    voted = next(r for r in res.json()['summary']['top_recommendations'] if r['rec_key'] == rec_key)
    assert voted['like_count'] == 2
    assert set(voted['liked_users']) == {'하트A', '하트B'}

    # TOP 3에 없는 임의 키는 거부
    res = client.post(
        f'/api/rooms/{room_id}/time-votes',
        headers=auth_headers(tokens['하트A']),
        json={'rec_key': '2099-01-01_00:00_02:00'},
    )
    assert res.status_code == 400

    # Where 실패 결과는 기존 성공 결과를 덮어쓰지 않는다.
    success_result = {'success': True, 'candidates': [{'name': '강남역', 'rank': 1}], 'origins': []}
    storage.save_where_result(room_id, success_result)
    storage.save_where_result(room_id, {'success': False, 'warnings': ['계산 실패']})
    saved = storage.get_room(room_id)['where_result']
    assert saved['success'] is True
    assert saved['candidates'][0]['name'] == '강남역'

    # 레거시 방(version 없음)은 0에서 시작해 첫 변경 시 1로 증가해야 한다.
    rooms = storage._load_all_rooms()
    rooms['legacy-version-test'] = {
        'id': 'legacy-version-test',
        'title': 'legacy',
        'dates': ['2026-12-01'],
        'time_slots': ['10:00'],
        'users': {},
        'participants': {},
        'created_at': '2026-01-01T00:00:00',
    }
    storage._save_all_rooms(rooms)
    legacy = storage.sanitize_room(storage.get_room('legacy-version-test'))
    assert legacy['version'] == 0
    storage.save_participant_origin('legacy-version-test', '레거시', '강남역')
    assert storage.get_room('legacy-version-test')['version'] == 1
    storage._save_all_rooms({k: v for k, v in storage._load_all_rooms().items() if k != 'legacy-version-test'})

    print('\n🎉 하트 투표 / 상태 동기화 / Where 실패 보존 테스트 통과!')


def test_where_uses_selected_recommendation_scope():
    """선택한 TOP 3 시간의 가능 인원만 Where 계산 대상으로 전달되는지 검증"""
    room_id = 'where-scope-2026'
    _delete_test_room(room_id)

    res = client.post('/api/rooms', json={
        'title': 'Where 연동 테스트',
        'dates': ['2026-12-02'],
        'time_start': '10:00',
        'time_end': '12:00',
        'custom_id': room_id,
    })
    assert res.status_code == 200

    tokens = {}
    origins = {'범위A': '강남역', '범위B': '홍대입구역', '범위C': '잠실역'}
    for uid in origins:
        auth_res = client.post(f'/api/rooms/{room_id}/auth', json={'user_id': uid, 'password': 'pass1234'})
        assert auth_res.status_code == 200
        tokens[uid] = auth_res.json()['token']

    # A는 전체 시간 가능, B는 앞 2칸만 가능, C는 일정 미입력(출발지만 입력)
    all_slots = ['2026-12-02_10:00', '2026-12-02_10:30', '2026-12-02_11:00', '2026-12-02_11:30']
    client.post(
        f'/api/rooms/{room_id}/availability',
        headers=auth_headers(tokens['범위A']),
        json={'name': '범위A', 'available_slots': all_slots},
    )
    client.post(
        f'/api/rooms/{room_id}/availability',
        headers=auth_headers(tokens['범위B']),
        json={'name': '범위B', 'available_slots': all_slots[:2]},
    )
    for uid, origin in origins.items():
        client.post(
            f'/api/rooms/{room_id}/origin',
            headers=auth_headers(tokens[uid]),
            json={'name': uid, 'origin': origin},
        )

    data = client.get(f'/api/rooms/{room_id}', headers=auth_headers(tokens['범위A'])).json()
    rec = data['summary']['top_recommendations'][0]
    rec_key = rec['rec_key']
    assert set(rec['available_users']) == {'범위A', '범위B'}

    captured = {}

    def fake_where(room, purpose='study'):
        captured['names'] = sorted(room.get('participants', {}).keys())
        captured['purpose'] = purpose
        return {
            'success': True,
            'origins': [
                {'name': name, 'input': 'test', 'found': True, 'lat': 37.5, 'lng': 127.0}
                for name in captured['names']
            ],
            'candidates': [
                {'name': '시청역', 'lat': 37.56, 'lng': 126.97, 'rank': 1,
                 'max_time': 30, 'diff': 5, 'total': 20}
            ],
            'places': [],
            'warnings': [],
        }

    with patch.object(where_module, 'calculate_where_to_meet', side_effect=fake_where):
        res = client.post(
            f'/api/rooms/{room_id}/where',
            headers=auth_headers(tokens['범위A']),
            json={'purpose': 'cafe', 'rec_key': rec_key, 'attendance_mode': 'available'},
        )
    assert res.status_code == 200
    result = res.json()
    assert result['success'] is True
    assert captured['purpose'] == 'cafe'
    # 일정을 제출하지 않은 C는 계산 대상에서 제외된다.
    assert captured['names'] == ['범위A', '범위B']
    assert result['scope']['selected_rec_key'] == rec_key
    assert result['scope']['selected_available_users'] == ['범위A', '범위B']

    # Where에서도 현재 TOP 3에 없는 시간 키는 거부한다.
    res = client.post(
        f'/api/rooms/{room_id}/where',
        headers=auth_headers(tokens['범위A']),
        json={'purpose': 'study', 'rec_key': '2099-01-01_00:00_02:00', 'attendance_mode': 'available'},
    )
    assert res.status_code == 400

    # 필수 인원 모드에서 대상이 2명 미만이면 전체 인원으로 폴백한다.
    storage.update_required_participants(room_id, ['범위A'])
    captured.clear()
    with patch.object(where_module, 'calculate_where_to_meet', side_effect=fake_where):
        res = client.post(
            f'/api/rooms/{room_id}/where',
            headers=auth_headers(tokens['범위A']),
            json={'purpose': 'study', 'rec_key': rec_key, 'attendance_mode': 'required'},
        )
    assert res.status_code == 200
    result = res.json()
    assert result['scope']['fallback_to_all'] is True
    assert captured['names'] == ['범위A', '범위B', '범위C']

    _delete_test_room(room_id)
    print('\n🎉 선택 시간 기반 Where 범위 필터 테스트 통과!')


if __name__ == '__main__':
    test_custom_url_and_required_flow()
    test_heart_votes_state_sync_and_where_result_guard()
    test_where_uses_selected_recommendation_scope()
