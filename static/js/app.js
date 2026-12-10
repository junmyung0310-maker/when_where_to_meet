// When2Meet & Where2Meet 통합 클라이언트 스크립트

// 전역 상태 (인증 - 보안을 위해 메모리에만 유지, 재접속 시 재입력 필수)
let authToken = null;
let currentUserId = null;
let isAppInitialized = false;

// 전역 상태 (When to Meet)
let currentRoom = null;
let currentSummary = null;
let currentRoomVersion = 0;
let selectedRecommendationKey = null;
let mySelectedSlots = new Set();
let isMouseDown = false;
let currentDragAction = 'add'; // 'add' or 'remove'
let lastDragCell = null; // { row, col }
let myScheduleGrid = []; // [row][col] = { td, slotKey }

// 모바일 UI 전용 상태
let isMobile = false;
let mobileActiveWhenSubtab = 'my'; // 'my' | 'group'
let mobileActiveWhereSubtab = 'inputs'; // 'inputs' | 'results'
let mobileTouchMode = 'scroll'; // 'scroll' | 'drag'
let selectedInspectSlot = null;

// 전역 상태 (Where to Meet)
let kakaoMap = null;
let mapMarkers = [];
let mapCustomOverlays = [];
let currentWhereResult = null;
let selectedCandidateStation = null;
let currentPurpose = 'study';
let lastWhereResultSignature = 'null';

// 실시간 동기화 상태
let realtimeTimer = null;
let isRealtimeFetching = false;
let visibilityListenerAttached = false;
const REALTIME_INTERVAL_MS = 3000;
const pendingTimeVotes = new Set();

const dayNames = ['일', '월', '화', '수', '목', '금', '토'];

// 모바일 기기 감지 및 뷰 동기화
function checkMobileDevice() {
  isMobile = window.innerWidth <= 900 || /Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
  document.documentElement.classList.toggle('is-mobile-device', isMobile);
  document.body.classList.toggle('is-mobile-device', isMobile);
  syncMobileViews();
}

function syncMobileViews() {
  const leftPanel = document.getElementById('whenLeftPanel');
  const rightPanel = document.getElementById('whenRightPanel');
  const btnSubMy = document.getElementById('btnSubtabMy');
  const btnSubGroup = document.getElementById('btnSubtabGroup');

  if (isMobile) {
    if (leftPanel && rightPanel) {
      if (mobileActiveWhenSubtab === 'my') {
        leftPanel.style.display = 'flex';
        rightPanel.style.display = 'none';
        if (btnSubMy) btnSubMy.classList.add('active');
        if (btnSubGroup) btnSubGroup.classList.remove('active');
      } else {
        leftPanel.style.display = 'none';
        rightPanel.style.display = 'flex';
        if (btnSubMy) btnSubMy.classList.remove('active');
        if (btnSubGroup) btnSubGroup.classList.add('active');
      }
    }

    const whereLeft = document.getElementById('whereLeftPanel');
    const whereRight = document.getElementById('whereRightPanel');
    const btnWhereInput = document.getElementById('btnWhereSubInput');
    const btnWhereResult = document.getElementById('btnWhereSubResult');

    if (whereLeft && whereRight) {
      if (mobileActiveWhereSubtab === 'inputs') {
        whereLeft.style.display = 'block';
        whereRight.style.display = 'none';
        if (btnWhereInput) btnWhereInput.classList.add('active');
        if (btnWhereResult) btnWhereResult.classList.remove('active');
      } else {
        whereLeft.style.display = 'none';
        whereRight.style.display = 'block';
        if (btnWhereInput) btnWhereInput.classList.remove('active');
        if (btnWhereResult) btnWhereResult.classList.add('active');
        if (kakaoMap) {
          setTimeout(() => { kakaoMap.relayout(); }, 100);
        }
      }
    }
  } else {
    // 데스크탑 화면: CSS 미디어 쿼리가 정상 작동하도록 인라인 display 제거
    if (leftPanel) leftPanel.style.display = '';
    if (rightPanel) rightPanel.style.display = '';
    const whereLeft = document.getElementById('whereLeftPanel');
    const whereRight = document.getElementById('whereRightPanel');
    if (whereLeft) whereLeft.style.display = '';
    if (whereRight) whereRight.style.display = '';
  }
}

// HTML 안전 이스케이프 유틸리티
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// 토스트 메시지 유틸
function showToast(msg) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2500);
}

// 날짜 포맷 헬퍼 (YYYY-MM-DD -> MM/DD (요일))
function formatDisplayDate(dateStr) {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
  const dayName = dayNames[d.getDay()];
  return {
    monthDay: `${parseInt(parts[1])}/${parseInt(parts[2])}`,
    dayName: `(${dayName})`,
    full: `${dateStr} (${dayName})`
  };
}

// 인증 토큰 포함 API 요청 래퍼
async function authFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    lockRoomToAuth('인증이 만료되었거나 유효하지 않습니다. 다시 로그인해주세요.');
    throw new Error('Unauthorized');
  }
  return res;
}

function lockRoomToAuth(message = '') {
  stopRealtimeSync();
  authToken = null;
  currentUserId = null;
  currentRoom = null;
  currentSummary = null;
  currentRoomVersion = 0;
  selectedRecommendationKey = null;
  lastWhereResultSignature = 'null';
  mySelectedSlots.clear();
  currentWhereResult = null;
  selectedCandidateStation = null;

  document.body.classList.add('auth-locked');
  const overlay = document.getElementById('roomAuthOverlay');
  if (overlay) overlay.style.display = 'flex';

  const badge = document.getElementById('loggedInUserBadge');
  const logoutBtn = document.getElementById('btnRoomLogout');
  if (badge) badge.style.display = 'none';
  if (logoutBtn) logoutBtn.style.display = 'none';

  const nameInput = document.getElementById('userNameInput');
  if (nameInput) nameInput.value = '';

  const uidInput = document.getElementById('authUserIdInput');
  const pwInput = document.getElementById('authPasswordInput');
  if (uidInput) uidInput.value = '';
  if (pwInput) pwInput.value = '';

  const errBox = document.getElementById('authErrorBox');
  if (errBox) {
    if (message) {
      errBox.textContent = message;
      errBox.style.display = 'block';
    } else {
      errBox.style.display = 'none';
    }
  }
  if (uidInput) uidInput.focus();
}

function setupRoomAuth() {
  const form = document.getElementById('roomAuthForm');
  const uidInput = document.getElementById('authUserIdInput');
  const pwInput = document.getElementById('authPasswordInput');
  const toggleBtn = document.getElementById('btnToggleAuthPw');
  const errBox = document.getElementById('authErrorBox');
  const submitBtn = document.getElementById('btnRoomAuthSubmit');
  const logoutBtn = document.getElementById('btnRoomLogout');

  if (toggleBtn && pwInput) {
    toggleBtn.addEventListener('click', () => {
      const isPw = pwInput.type === 'password';
      pwInput.type = isPw ? 'text' : 'password';
      toggleBtn.textContent = isPw ? '숨기기' : '보기';
    });
  }

  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      lockRoomToAuth('로그아웃되었습니다. 다시 아이디와 비밀번호를 입력해주세요.');
    });
  }

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (errBox) errBox.style.display = 'none';

      const userId = uidInput ? uidInput.value.trim() : '';
      const password = pwInput ? pwInput.value : '';

      if (!userId) {
        if (errBox) {
          errBox.textContent = '아이디를 입력해주세요.';
          errBox.style.display = 'block';
        }
        return;
      }
      if (!password) {
        if (errBox) {
          errBox.textContent = '비밀번호를 입력해주세요.';
          errBox.style.display = 'block';
        }
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '인증 확인 중...';
      }

      try {
        const res = await fetch(`/api/rooms/${ROOM_ID}/auth`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: userId, password: password })
        });
        const data = await res.json();

        if (!res.ok || !data.success) {
          if (errBox) {
            errBox.textContent = data.detail || '입장 인증에 실패했습니다.';
            errBox.style.display = 'block';
          }
          return;
        }

        // 보안: 비밀번호 입력값 즉시 비우기 & 토큰은 메모리에만 보관
        if (pwInput) pwInput.value = '';
        authToken = data.token;
        currentUserId = data.user_id;

        await enterRoomWorkspace(data.is_new);
      } catch (err) {
        console.error(err);
        if (errBox) {
          errBox.textContent = '서버와 통신 중 오류가 발생했습니다.';
          errBox.style.display = 'block';
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '확인하고 방 입장하기';
        }
      }
    });
  }

  if (uidInput) uidInput.focus();
}

async function enterRoomWorkspace(isNewUser = false) {
  document.body.classList.remove('auth-locked');
  const overlay = document.getElementById('roomAuthOverlay');
  if (overlay) overlay.style.display = 'none';

  const badge = document.getElementById('loggedInUserBadge');
  const logoutBtn = document.getElementById('btnRoomLogout');
  if (badge) {
    badge.textContent = `${currentUserId}`;
    badge.style.display = 'inline-flex';
  }
  if (logoutBtn) logoutBtn.style.display = 'inline-flex';

  const nameInput = document.getElementById('userNameInput');
  if (nameInput) nameInput.value = currentUserId;

  if (!isAppInitialized) {
    setupTabs();
    setupToolbar();
    setupMobileUI();
    setupShareModal();
    setupWhereTab();
    setupSynchronizedScroll();
    setupGlobalScheduleDrag();
    isAppInitialized = true;
  }

  syncMobileViews();
  await fetchRoomData();

  if (currentUserId) {
    loadUserSchedule(currentUserId, false);
  }

  if (!kakaoMap) {
    initKakaoMap();
  }
  await loadSavedWhereResult();
  startRealtimeSync();

  showToast(
    isNewUser
      ? `'${currentUserId}' 계정으로 등록되어 방에 입장했습니다.`
      : `'${currentUserId}'님 환영합니다!`
  );
}

// 초기 로드 (방 접속 시 항상 ID/PW 인증 게이트부터 표시)
document.addEventListener('DOMContentLoaded', () => {
  checkMobileDevice();
  window.addEventListener('resize', checkMobileDevice);
  setupRoomAuth();
});

// 기능 전환 토글 스위치 (When to Meet <-> Where to Meet) 설정
function setupTabs() {
  const switchContainer = document.getElementById('modeSwitchContainer');
  const tabWhen = document.getElementById('tabBtnWhen');
  const tabWhere = document.getElementById('tabBtnWhere');
  const contentWhen = document.getElementById('whenTabContent');
  const contentWhere = document.getElementById('whereTabContent');
  const modeBadge = document.getElementById('currentModeBadge');

  if (!tabWhen || !tabWhere || !contentWhen || !contentWhere) return;

  function setMode(mode, showNotification = false) {
    if (mode === 'when') {
      if (switchContainer) switchContainer.classList.remove('where-active');
      tabWhen.classList.add('active');
      tabWhen.setAttribute('aria-pressed', 'true');
      tabWhere.classList.remove('active');
      tabWhere.setAttribute('aria-pressed', 'false');

      // 1. Where to Meet 화면 완전 숨김 (시간표 가림 원천 차단)
      contentWhere.classList.remove('active');
      contentWhere.style.display = 'none';

      // 2. When to Meet 시간표 화면만 온전히 단독 표시
      contentWhen.classList.add('active');
      contentWhen.style.display = 'flex';

      if (modeBadge) {
        modeBadge.textContent = '시간표 조율';
        modeBadge.className = 'nav-badge when-badge';
      }

      if (showNotification) {
        showToast('When to Meet (시간표 조율) 모드입니다.');
      }
    } else {
      if (switchContainer) switchContainer.classList.add('where-active');
      tabWhere.classList.add('active');
      tabWhere.setAttribute('aria-pressed', 'true');
      tabWhen.classList.remove('active');
      tabWhen.setAttribute('aria-pressed', 'false');

      // 1. When to Meet 시간표 화면 완전 숨김
      contentWhen.classList.remove('active');
      contentWhen.style.display = 'none';

      // 2. Where to Meet 화면만 온전히 단독 표시
      contentWhere.classList.add('active');
      contentWhere.style.display = 'flex';

      if (modeBadge) {
        modeBadge.textContent = '장소 찾기';
        modeBadge.className = 'nav-badge where-badge';
      }

      // Where 참여자 출발지 목록 동기화
      syncWhereParticipants();

      // 탭 전환 시 지도가 깨지지 않도록 relayout
      if (kakaoMap) {
        setTimeout(() => {
          kakaoMap.relayout();
          if (currentWhereResult && currentWhereResult.candidates) {
            fitMapBounds(currentWhereResult.origins, currentWhereResult.candidates);
          }
        }, 100);
      }

      if (showNotification) {
        showToast('Where to Meet (장소 찾기) 모드입니다.');
      }
    }
  }

  tabWhen.addEventListener('click', (e) => {
    e.stopPropagation();
    setMode('when', true);
  });

  tabWhere.addEventListener('click', (e) => {
    e.stopPropagation();
    setMode('where', true);
  });

  // 스위치 컨테이너 트랙 클릭 시에도 직관적인 토글 작동
  if (switchContainer) {
    switchContainer.addEventListener('click', (e) => {
      if (e.target === tabWhen || e.target === tabWhere || tabWhen.contains(e.target) || tabWhere.contains(e.target)) {
        return;
      }
      const isWhere = switchContainer.classList.contains('where-active');
      setMode(isWhere ? 'when' : 'where', true);
    });
  }

  // 초기 상태: 웬투밋(When to Meet) 시간표를 가리는 창 없이 한눈에 표시
  setMode('when', false);
}

// 툴바 및 컨트롤 버튼 이벤트
function setupToolbar() {
  document.getElementById('btnSelectAll').addEventListener('click', () => {
    if (!currentRoom) return;
    for (const d of currentRoom.dates) {
      for (const t of currentRoom.time_slots) {
        mySelectedSlots.add(`${d}_${t}`);
      }
    }
    renderMySchedule();
  });

  document.getElementById('btnClearAll').addEventListener('click', () => {
    mySelectedSlots.clear();
    renderMySchedule();
  });

  document.getElementById('btnSaveSchedule').addEventListener('click', saveMySchedule);
}

// 모바일 전용 인터랙션 및 UI 설정
function setupMobileUI() {
  const btnSubMy = document.getElementById('btnSubtabMy');
  const btnSubGroup = document.getElementById('btnSubtabGroup');

  if (btnSubMy) {
    btnSubMy.addEventListener('click', () => {
      mobileActiveWhenSubtab = 'my';
      syncMobileViews();
    });
  }

  if (btnSubGroup) {
    btnSubGroup.addEventListener('click', () => {
      mobileActiveWhenSubtab = 'group';
      syncMobileViews();
    });
  }

  const btnWhereInput = document.getElementById('btnWhereSubInput');
  const btnWhereResult = document.getElementById('btnWhereSubResult');

  if (btnWhereInput) {
    btnWhereInput.addEventListener('click', () => {
      mobileActiveWhereSubtab = 'inputs';
      syncMobileViews();
    });
  }

  if (btnWhereResult) {
    btnWhereResult.addEventListener('click', () => {
      mobileActiveWhereSubtab = 'results';
      syncMobileViews();
    });
  }

  // 모바일 퀵 셀렉트 버튼
  const btnMorning = document.getElementById('btnQuickMorning');
  const btnAfternoon = document.getElementById('btnQuickAfternoon');
  const btnEvening = document.getElementById('btnQuickEvening');
  const btnQuickAll = document.getElementById('btnQuickAll');
  const btnQuickClear = document.getElementById('btnQuickClear');

  function applyQuickPreset(type) {
    if (!currentRoom) return;
    const action = type === 'clear' ? 'remove' : 'add';

    currentRoom.dates.forEach(d => {
      currentRoom.time_slots.forEach(t => {
        const slotKey = `${d}_${t}`;
        const hour = parseInt(t.split(':')[0], 10);
        let match = false;

        if (type === 'morning') match = (hour < 12);
        else if (type === 'afternoon') match = (hour >= 12 && hour < 18);
        else if (type === 'evening') match = (hour >= 18);
        else if (type === 'all') match = true;
        else if (type === 'clear') match = true;

        if (match) {
          if (type === 'clear' || action === 'remove') {
            mySelectedSlots.delete(slotKey);
          } else {
            mySelectedSlots.add(slotKey);
          }
        }
      });
    });

    renderMySchedule();
    const labelMap = {
      morning: '오전 시간대',
      afternoon: '오후 시간대',
      evening: '저녁 시간대',
      all: '전체 시간대',
      clear: '전체'
    };
    showToast(type === 'clear' ? '전체 일정이 해제되었습니다.' : `${labelMap[type]}가 적용되었습니다.`);
  }

  if (btnMorning) btnMorning.addEventListener('click', () => applyQuickPreset('morning'));
  if (btnAfternoon) btnAfternoon.addEventListener('click', () => applyQuickPreset('afternoon'));
  if (btnEvening) btnEvening.addEventListener('click', () => applyQuickPreset('evening'));
  if (btnQuickAll) btnQuickAll.addEventListener('click', () => applyQuickPreset('all'));
  if (btnQuickClear) btnQuickClear.addEventListener('click', () => applyQuickPreset('clear'));

  // 모바일 터치 모드 토글 (탭/스크롤 vs 드래그 칠하기)
  const btnScrollMode = document.getElementById('btnTouchScrollMode');
  const btnDragMode = document.getElementById('btnTouchDragMode');

  function setTouchMode(mode) {
    mobileTouchMode = mode;
    if (btnScrollMode && btnDragMode) {
      if (mode === 'scroll') {
        btnScrollMode.classList.add('active');
        btnDragMode.classList.remove('active');
        showToast('탭/스크롤 모드: 칸 탭 시 선택, 편안한 스크롤 가능');
      } else {
        btnScrollMode.classList.remove('active');
        btnDragMode.classList.add('active');
        showToast('드래그 칠하기 모드: 문질러서 연속으로 칸 채우기');
      }
    }
  }

  if (btnScrollMode) btnScrollMode.addEventListener('click', () => setTouchMode('scroll'));
  if (btnDragMode) btnDragMode.addEventListener('click', () => setTouchMode('drag'));

  // 모바일 종합 시간표 터치 상세 인스펙터 닫기 & 내 일정 이동
  const mtiCloseBtn = document.getElementById('mtiCloseBtn');
  if (mtiCloseBtn) {
    mtiCloseBtn.addEventListener('click', () => {
      closeMobileTouchInspector();
    });
  }

  const btnMtiGo = document.getElementById('btnMtiGoMySchedule');
  if (btnMtiGo) {
    btnMtiGo.addEventListener('click', () => {
      mobileActiveWhenSubtab = 'my';
      syncMobileViews();
      showToast('내 가능 시간을 입력해주세요.');
    });
  }
}

function closeMobileTouchInspector() {
  const inspector = document.getElementById('mobileTouchInspector');
  if (inspector) inspector.style.display = 'none';
  if (selectedInspectSlot) {
    const prevCell = document.querySelector(`[data-slot="${selectedInspectSlot}"]`);
    if (prevCell) prevCell.classList.remove('selected-inspect-cell');
    selectedInspectSlot = null;
  }
}

// 공유 링크 모달 설정
function setupShareModal() {
  const modal = document.getElementById('shareModal');
  const btnOpen = document.getElementById('btnShareModal');
  const btnClose = document.getElementById('btnCloseShareModal');

  // 현재 브라우저의 실제 접속 도메인/주소를 기준으로 공유 링크 생성
  const shareUrl = `${window.location.origin}/meet/${ROOM_ID}`;

  const roomInput = document.getElementById('shareRoomUrlInput') || document.getElementById('shareLanUrlInput');
  if (roomInput) {
    roomInput.value = shareUrl;
  }

  // 로컬 호스트나 사설 IP로 접속 중일 경우 안내 문구 추가
  const isLocalHost = window.location.hostname === 'localhost' || 
                      window.location.hostname === '127.0.0.1' || 
                      window.location.hostname.startsWith('10.') || 
                      window.location.hostname.startsWith('192.168.');
  
  const hintEl = document.getElementById('shareUrlHint');
  if (hintEl && isLocalHost) {
    hintEl.innerHTML = '<span style="color: #ea580c; font-weight: 600;">⚠️ 로컬(내 컴퓨터) 환경 주소입니다. 다른 네트워크의 친구가 접속하려면 배포된 도메인(Render 주소)을 이용해야 합니다.</span>';
  }

  if (btnOpen) {
    btnOpen.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modal) {
        modal.style.display = modal.style.display === 'none' ? 'block' : 'none';
        if (roomInput) {
          roomInput.focus();
          roomInput.select();
        }
      }
    });
  }

  if (btnClose && modal) {
    btnClose.addEventListener('click', () => {
      modal.style.display = 'none';
    });
  }

  document.addEventListener('click', (e) => {
    if (modal && !modal.contains(e.target) && e.target !== btnOpen) {
      modal.style.display = 'none';
    }
  });

  const copyBtn = document.getElementById('btnCopyShareUrl') || document.getElementById('btnCopyLanUrl');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(shareUrl).then(() => {
          showToast('모임 링크가 클립보드에 복사되었습니다!');
          if (modal) modal.style.display = 'none';
        }).catch(() => {
          copyFallback(shareUrl, modal);
        });
      } else {
        copyFallback(shareUrl, modal);
      }
    });
  }
}

function copyFallback(text, modal) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast('모임 링크가 클립보드에 복사되었습니다!');
    if (modal) modal.style.display = 'none';
  } catch (err) {
    showToast('복사에 실패했습니다. 링크를 직접 선택하여 복사해주세요.');
  }
  document.body.removeChild(ta);
}

// 서버에서 방 데이터 가져오기
async function fetchRoomData() {
  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}`);
    if (!res.ok) throw new Error('방 데이터를 불러오지 못했습니다.');
    const data = await res.json();
    currentRoom = data.room;
    currentSummary = data.summary;
    currentRoomVersion = Number(data.room.version || 0);
    lastWhereResultSignature = JSON.stringify(currentRoom.where_result || null);

    updateHeaderInfo();
    renderMySchedule();
    renderGroupSchedule();
    renderTopRecommendations();
    renderParticipantChips();
    renderRequiredCheckboxes();
    syncWhereParticipants();
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.error(err);
    showToast('데이터 로딩 오류 발생');
  }
}

// =====================================================================
// 실시간 동기화 (조건부 폴링)
// =====================================================================

function stopRealtimeSync() {
  if (realtimeTimer) {
    clearInterval(realtimeTimer);
    realtimeTimer = null;
  }
}

function startRealtimeSync() {
  stopRealtimeSync();
  if (!authToken) return;

  if (!visibilityListenerAttached) {
    visibilityListenerAttached = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && authToken) {
        checkRealtimeUpdates();
      }
    });
  }

  realtimeTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      checkRealtimeUpdates();
    }
  }, REALTIME_INTERVAL_MS);
}

async function checkRealtimeUpdates() {
  if (isRealtimeFetching || !authToken || !currentRoom) return;
  isRealtimeFetching = true;
  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/state?since=${encodeURIComponent(currentRoomVersion)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.success) return;
    if (!data.changed) {
      if (typeof data.version === 'number') {
        currentRoomVersion = Math.max(currentRoomVersion, data.version);
      }
      return;
    }
    applyRoomState(data);
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.warn('실시간 동기화 확인 실패:', err);
  } finally {
    isRealtimeFetching = false;
  }
}

// 서버 상태를 화면에 반영한다. 내 미저장 시간표(mySelectedSlots)는 건드리지 않는다.
function applyRoomState(data) {
  if (!data || !data.room || !data.summary) return false;
  const incomingVersion = Number(data.version ?? data.room.version ?? 0);
  if (currentRoomVersion && incomingVersion <= currentRoomVersion) {
    return false;
  }

  currentRoom = data.room;
  currentSummary = data.summary;
  currentRoomVersion = incomingVersion;

  updateHeaderInfo();
  renderGroupSchedule();
  renderTopRecommendations();
  renderParticipantChips();
  renderRequiredCheckboxes();
  syncWhereParticipants();
  applyWhereResultIfChanged();
  updateWhereStaleIndicator();
  return true;
}

// 다른 사용자가 Where 결과를 갱신한 경우에만 결과 화면을 조용히 반영한다.
function applyWhereResultIfChanged() {
  const whereResult = currentRoom ? currentRoom.where_result : null;
  const signature = JSON.stringify(whereResult || null);
  if (signature === lastWhereResultSignature) return;
  lastWhereResultSignature = signature;
  if (!whereResult || !whereResult.success) return;
  renderWhereResultData(whereResult, true);
}

// 상단 헤더 참여자 수 업데이트
function updateHeaderInfo() {
  const pCount = Object.keys(currentRoom.participants || {}).length;
  document.getElementById('headerParticipantCount').textContent = `참여자: ${pCount}명`;
  document.getElementById('groupParticipantBadge').textContent = `${pCount}명 참여 중`;
  const mobileBadge = document.getElementById('mobileGroupCountBadge');
  if (mobileBadge) mobileBadge.textContent = `${pCount}명`;
}

// 내 일정 테이블 렌더링
function renderMySchedule() {
  if (!currentRoom) return;
  const table = document.getElementById('myScheduleTable');
  table.innerHTML = '';
  myScheduleGrid = [];

  const { dates, time_slots } = currentRoom;

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const emptyTh = document.createElement('th');
  emptyTh.style.width = '45px';
  emptyTh.textContent = '시간';
  headRow.appendChild(emptyTh);

  dates.forEach(d => {
    const th = document.createElement('th');
    const info = formatDisplayDate(d);
    th.innerHTML = `<span>${info.monthDay}</span><span class="th-day">${info.dayName}</span>`;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');

  time_slots.forEach((t, rowIdx) => {
    const tr = document.createElement('tr');
    const rowCells = [];

    const timeTd = document.createElement('td');
    timeTd.className = 'time-label';
    timeTd.textContent = t;
    tr.appendChild(timeTd);

    dates.forEach((d, colIdx) => {
      const slotKey = `${d}_${t}`;
      const td = document.createElement('td');
      td.className = 'slot-cell';
      td.dataset.slot = slotKey;
      td.dataset.row = String(rowIdx);
      td.dataset.col = String(colIdx);

      if (mySelectedSlots.has(slotKey)) {
        td.classList.add('my-selected');
      }

      td.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        isMouseDown = true;
        // 누르면 색칠, 이미 색칠된 칸을 누르면 지워지는 단일 토글 방식
        currentDragAction = mySelectedSlots.has(slotKey) ? 'remove' : 'add';
        lastDragCell = { row: rowIdx, col: colIdx };
        applySlotAction(td, slotKey, currentDragAction);
      });

      rowCells.push({ td, slotKey });
      tr.appendChild(td);
    });

    myScheduleGrid.push(rowCells);
    tbody.appendChild(tr);
  });

  table.appendChild(tbody);

  setupTouchDrag(table);
}

function applySlotAction(td, slotKey, action) {
  if (action === 'add') {
    mySelectedSlots.add(slotKey);
    td.classList.add('my-selected');
  } else {
    mySelectedSlots.delete(slotKey);
    td.classList.remove('my-selected');
  }
}

function applyCellAt(row, col, action) {
  const rowArr = myScheduleGrid[row];
  if (!rowArr) return;
  const cell = rowArr[col];
  if (!cell) return;
  applySlotAction(cell.td, cell.slotKey, action);
}

// 빠른 드래그 시에도 중간 칸이 빠지지 않도록 직선 경로의 모든 칸을 보간 처리
function applyGridLine(r0, c0, r1, c1, action) {
  let row = r0;
  let col = c0;
  const dr = Math.abs(r1 - r0);
  const dc = Math.abs(c1 - c0);
  const sr = r0 < r1 ? 1 : -1;
  const sc = c0 < c1 ? 1 : -1;

  applyCellAt(row, col, action);
  if (dr === 0 && dc === 0) return;

  let err = dr - dc;
  while (row !== r1 || col !== c1) {
    const e2 = 2 * err;
    if (e2 > -dc && row !== r1) {
      err -= dc;
      row += sr;
      applyCellAt(row, col, action);
    }
    if (e2 < dr && col !== c1) {
      err += dr;
      col += sc;
      applyCellAt(row, col, action);
    }
  }
}

function findCellCoordsFromPoint(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  const cell = el ? el.closest('#myScheduleTable .slot-cell') : null;
  if (cell && cell.dataset.row !== undefined && cell.dataset.col !== undefined) {
    return {
      row: parseInt(cell.dataset.row, 10),
      col: parseInt(cell.dataset.col, 10),
    };
  }

  if (!myScheduleGrid.length || !myScheduleGrid[0].length) return null;

  const firstRow = myScheduleGrid[0];
  const lastRow = myScheduleGrid[myScheduleGrid.length - 1];
  const firstRect = firstRow[0].td.getBoundingClientRect();
  const lastColRect = firstRow[firstRow.length - 1].td.getBoundingClientRect();
  const lastRowRect = lastRow[0].td.getBoundingClientRect();

  // 테이블 셀 영역 근처에서 빠르게 움직여 경계선/여백에 걸린 경우 가장 가까운 칸으로 매핑
  if (
    clientX < firstRect.left - 16 ||
    clientX > lastColRect.right + 16 ||
    clientY < firstRect.top - 16 ||
    clientY > lastRowRect.bottom + 16
  ) {
    return null;
  }

  let bestCol = 0;
  let minDx = Infinity;
  for (let c = 0; c < firstRow.length; c++) {
    const r = firstRow[c].td.getBoundingClientRect();
    if (clientX >= r.left && clientX <= r.right) {
      bestCol = c;
      break;
    }
    const center = (r.left + r.right) / 2;
    const dx = Math.abs(clientX - center);
    if (dx < minDx) {
      minDx = dx;
      bestCol = c;
    }
  }

  let bestRow = 0;
  let minDy = Infinity;
  for (let rIdx = 0; rIdx < myScheduleGrid.length; rIdx++) {
    const r = myScheduleGrid[rIdx][0].td.getBoundingClientRect();
    if (clientY >= r.top && clientY <= r.bottom) {
      bestRow = rIdx;
      break;
    }
    const center = (r.top + r.bottom) / 2;
    const dy = Math.abs(clientY - center);
    if (dy < minDy) {
      minDy = dy;
      bestRow = rIdx;
    }
  }

  return { row: bestRow, col: bestCol };
}

function setupGlobalScheduleDrag() {
  document.addEventListener('mousemove', (e) => {
    if (!isMouseDown) return;
    const coords = findCellCoordsFromPoint(e.clientX, e.clientY);
    if (!coords) return;

    if (lastDragCell) {
      applyGridLine(lastDragCell.row, lastDragCell.col, coords.row, coords.col, currentDragAction);
    } else {
      applyCellAt(coords.row, coords.col, currentDragAction);
    }
    lastDragCell = coords;
  });

  window.addEventListener('mouseup', () => {
    isMouseDown = false;
    lastDragCell = null;
  });
}

function setupTouchDrag(table) {
  if (table.dataset.dragBound === '1') return;
  table.dataset.dragBound = '1';

  let touchStartPos = { x: 0, y: 0 };
  let touchMoved = false;
  let lastTouchCell = null;

  table.addEventListener('touchstart', (e) => {
    const touch = e.touches[0];
    touchStartPos = { x: touch.clientX, y: touch.clientY };
    touchMoved = false;
    lastTouchCell = null;

    if (mobileTouchMode === 'drag') {
      const coords = findCellCoordsFromPoint(touch.clientX, touch.clientY);
      if (coords) {
        const cell = myScheduleGrid[coords.row]?.[coords.col];
        if (cell) {
          currentDragAction = mySelectedSlots.has(cell.slotKey) ? 'remove' : 'add';
          applyCellAt(coords.row, coords.col, currentDragAction);
          lastTouchCell = coords;
        }
      }
    }
  }, { passive: true });

  table.addEventListener('touchmove', (e) => {
    const touch = e.touches[0];
    const dx = Math.abs(touch.clientX - touchStartPos.x);
    const dy = Math.abs(touch.clientY - touchStartPos.y);
    if (dx > 8 || dy > 8) {
      touchMoved = true;
    }

    if (mobileTouchMode === 'drag') {
      e.preventDefault();
      const coords = findCellCoordsFromPoint(touch.clientX, touch.clientY);
      if (coords) {
        if (lastTouchCell) {
          applyGridLine(lastTouchCell.row, lastTouchCell.col, coords.row, coords.col, currentDragAction);
        } else {
          applyCellAt(coords.row, coords.col, currentDragAction);
        }
        lastTouchCell = coords;
      }
    }
    // scroll 모드에서는 기본 브라우저 스크롤을 방해하지 않음
  }, { passive: false });

  table.addEventListener('touchend', () => {
    if (mobileTouchMode === 'scroll' && !touchMoved) {
      const coords = findCellCoordsFromPoint(touchStartPos.x, touchStartPos.y);
      if (coords) {
        const cell = myScheduleGrid[coords.row]?.[coords.col];
        if (cell) {
          const action = mySelectedSlots.has(cell.slotKey) ? 'remove' : 'add';
          applyCellAt(coords.row, coords.col, action);
        }
      }
    }
    lastTouchCell = null;
  });
}

// 그룹 종합 시간표 렌더링
function renderGroupSchedule() {
  if (!currentRoom || !currentSummary) return;
  const table = document.getElementById('groupScheduleTable');
  table.innerHTML = '';

  const { dates, time_slots } = currentRoom;
  const { slot_stats, total_participants } = currentSummary;

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const emptyTh = document.createElement('th');
  emptyTh.style.width = '45px';
  emptyTh.textContent = '시간';
  headRow.appendChild(emptyTh);

  dates.forEach(d => {
    const th = document.createElement('th');
    const info = formatDisplayDate(d);
    th.innerHTML = `<span>${info.monthDay}</span><span class="th-day">${info.dayName}</span>`;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');

  time_slots.forEach(t => {
    const tr = document.createElement('tr');

    const timeTd = document.createElement('td');
    timeTd.className = 'time-label';
    timeTd.textContent = t;
    tr.appendChild(timeTd);

    dates.forEach(d => {
      const slotKey = `${d}_${t}`;
      const stat = slot_stats[slotKey] || { count: 0, ratio: 0, available_users: [], unavailable_users: [], all_required_available: true };
      
      const td = document.createElement('td');
      td.className = 'slot-cell';
      td.dataset.slot = slotKey;

      let heatLevel = 0;
      if (total_participants > 0 && stat.count > 0) {
        const ratio = stat.count / total_participants;
        heatLevel = Math.min(6, Math.max(1, Math.ceil(ratio * 6)));
      }
      td.classList.add(`group-heat-${heatLevel}`);

      if (currentSummary.required_participants && currentSummary.required_participants.length > 0) {
        if (stat.all_required_available && stat.count > 0) {
          td.classList.add('required-ok');
        }
      }

      // 데스크탑 마우스 호버 안내
      td.addEventListener('mouseenter', () => {
        showHoverDetails(d, t, stat);
      });

      td.addEventListener('mouseleave', () => {
        resetHoverDetails();
      });

      // 모바일 & 데스크탑 클릭/터치 인스펙터
      td.addEventListener('click', () => {
        showMobileTouchInspector(d, t, stat, td);
      });

      tr.appendChild(td);
    });

    tbody.appendChild(tr);
  });

  table.appendChild(tbody);

  // 재렌더 후에도 선택했던 모바일 인스펙터 셀/내용을 복원
  if (selectedInspectSlot) {
    const parts = selectedInspectSlot.split('_');
    if (parts.length >= 2) {
      const date = parts[0];
      const time = parts.slice(1).join('_');
      const cell = table.querySelector(`.slot-cell[data-slot="${selectedInspectSlot}"]`);
      const stat = currentSummary.slot_stats ? currentSummary.slot_stats[selectedInspectSlot] : null;
      if (cell) {
        cell.classList.add('selected-inspect-cell');
        const inspector = document.getElementById('mobileTouchInspector');
        if (inspector && inspector.style.display !== 'none') {
          showMobileTouchInspector(date, time, stat, cell);
        }
      }
    }
  }
}

// 모바일 종합 시간표 터치 상세 인스펙터 바텀 카드 표시
function showMobileTouchInspector(date, time, stat, tdEl) {
  selectedInspectSlot = `${date}_${time}`;
  document.querySelectorAll('#groupScheduleTable .slot-cell').forEach(c => c.classList.remove('selected-inspect-cell'));
  if (tdEl) tdEl.classList.add('selected-inspect-cell');

  const inspector = document.getElementById('mobileTouchInspector');
  if (!inspector) return;
  inspector.style.display = 'block';

  const info = formatDisplayDate(date);
  const total = currentSummary ? currentSummary.total_participants : 0;
  const count = stat ? stat.count : 0;

  const titleEl = document.getElementById('mtiTitle');
  if (titleEl) {
    titleEl.innerHTML = `<strong>${info.monthDay} ${info.dayName} ${time}</strong> <span style="color: #2563eb;">(${count}/${total}명 가능)</span>`;
  }

  const availCountEl = document.getElementById('mtiAvailCount');
  if (availCountEl) availCountEl.textContent = count;

  const availUsersEl = document.getElementById('mtiAvailUsers');
  if (availUsersEl) {
    if (stat && stat.available_users && stat.available_users.length > 0) {
      availUsersEl.textContent = stat.available_users.join(', ');
    } else {
      availUsersEl.textContent = '없음';
    }
  }

  const unavailCountEl = document.getElementById('mtiUnavailCount');
  const unavailUsers = (stat && stat.unavailable_users) ? stat.unavailable_users : [];
  if (unavailCountEl) unavailCountEl.textContent = unavailUsers.length;

  const unavailUsersEl = document.getElementById('mtiUnavailUsers');
  if (unavailUsersEl) {
    if (unavailUsers.length > 0) {
      unavailUsersEl.textContent = unavailUsers.join(', ');
    } else {
      unavailUsersEl.textContent = '전원 참석 가능!';
    }
  }

  // 상단 데스크탑 호버 정보도 함께 동기화
  showHoverDetails(date, time, stat);
}

function showHoverDetails(date, time, stat) {
  const titleEl = document.getElementById('hoverTimeTitle');
  const availTextEl = document.getElementById('hoverAvailText');
  const unavailTextEl = document.getElementById('hoverUnavailText');

  const info = formatDisplayDate(date);
  const total = currentSummary.total_participants;

  titleEl.innerHTML = `<strong>${info.monthDay}${info.dayName} ${time}</strong> <span style="color: #10b981; font-weight: 700;">(${stat.count}/${total}명)</span>`;

  const requiredSet = new Set(currentSummary.required_participants || []);
  
  if (stat.available_users && stat.available_users.length > 0) {
    const formattedAvail = stat.available_users.map(u => requiredSet.has(u) ? `<strong>${escapeHtml(u)}⭐</strong>` : escapeHtml(u));
    availTextEl.innerHTML = formattedAvail.join(', ');
  } else {
    availTextEl.textContent = '없음';
  }

  if (stat.unavailable_users && stat.unavailable_users.length > 0) {
    const formattedUnavail = stat.unavailable_users.map(u => requiredSet.has(u) ? `<strong>${escapeHtml(u)}⭐</strong>` : escapeHtml(u));
    unavailTextEl.innerHTML = formattedUnavail.join(', ');
  } else {
    unavailTextEl.textContent = '전원 가능';
  }
}

function resetHoverDetails() {
  document.getElementById('hoverTimeTitle').textContent = '시간표 위에 마우스를 올려보세요';
  document.getElementById('hoverAvailText').textContent = '-';
  document.getElementById('hoverUnavailText').textContent = '-';
}

// 필수 참석자(VIP) 선택 체크박스 목록 렌더링
function renderRequiredCheckboxes() {
  const container = document.getElementById('requiredParticipantsList');
  const countBadge = document.getElementById('requiredCountBadge');
  container.innerHTML = '';

  const participants = currentRoom ? currentRoom.participants : {};
  const names = Object.keys(participants);

  if (names.length === 0) {
    container.innerHTML = '<span style="color: #92400e; font-size: 0.75rem; opacity: 0.8;">참여자 등록 대기 중</span>';
    if (countBadge) countBadge.style.display = 'none';
    return;
  }

  const currentRequired = new Set(currentSummary.required_participants || []);
  if (countBadge) {
    countBadge.style.display = 'inline-block';
    countBadge.textContent = `${currentRequired.size}명 지정`;
  }

  names.forEach(name => {
    const isChecked = currentRequired.has(name);
    const item = document.createElement('label');
    item.style.cssText = `
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 7px;
      background: ${isChecked ? '#fef3c7' : '#ffffff'};
      border: 1px solid ${isChecked ? '#f59e0b' : '#cbd5e1'};
      border-radius: 12px;
      cursor: pointer;
      font-size: 0.75rem;
      font-weight: ${isChecked ? '700' : '500'};
      color: ${isChecked ? '#92400e' : '#374151'};
      user-select: none;
      white-space: nowrap;
      transition: all 0.15s ease;
    `;

    item.innerHTML = `
      <input type="checkbox" value="${escapeHtml(name)}" ${isChecked ? 'checked' : ''} style="accent-color: #f59e0b; cursor: pointer; transform: scale(0.85);">
      <span>${escapeHtml(name)}</span>
      ${isChecked ? '<span style="color: #d97706; font-size: 0.7rem;">⭐</span>' : ''}
    `;

    const chk = item.querySelector('input');
    chk.addEventListener('change', async () => {
      const allChecked = Array.from(container.querySelectorAll('input:checked')).map(el => el.value);
      await updateRequiredSelection(allChecked);
    });

    container.appendChild(item);
  });
}

// 서버에 필수 인원 명단 업데이트 요청
async function updateRequiredSelection(requiredNames) {
  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/required-participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ required_names: requiredNames })
    });
    const data = await res.json();
    if (data.success) {
      currentRoom = data.room;
      currentSummary = data.summary;
      currentRoomVersion = Math.max(currentRoomVersion, Number(data.room.version || 0));

      renderGroupSchedule();
      renderTopRecommendations();
      renderParticipantChips();
      renderRequiredCheckboxes();

      if (requiredNames.length > 0) {
        showToast(`⭐ 필수 인원(${requiredNames.join(', ')})이 반영되어 시간표가 갱신되었습니다.`);
      } else {
        showToast('필수 인원 지정이 해제되었습니다.');
      }
    }
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.error(err);
    showToast('필수 인원 설정 변경 중 오류가 발생했습니다.');
  }
}

// 최적 모임 시간 TOP 3 렌더링
function renderTopRecommendations() {
  const container = document.getElementById('recCardsContainer');
  const section = document.getElementById('topRecSection');
  container.innerHTML = '';

  const recs = currentSummary ? currentSummary.top_recommendations : [];
  if (!recs || recs.length === 0) {
    selectedRecommendationKey = null;
    section.style.display = 'none';
    return;
  }

  section.style.display = 'flex';

  // 선택했던 시간이 TOP 3에서 사라졌다면 선택 상태를 해제
  if (selectedRecommendationKey && !recs.some(r => r.rec_key === selectedRecommendationKey)) {
    selectedRecommendationKey = null;
  }

  recs.forEach((rec, idx) => {
    const card = document.createElement('div');
    const isSelectedRec = selectedRecommendationKey && rec.rec_key === selectedRecommendationKey;
    card.className = `rec-card-compact ${isSelectedRec ? 'selected' : ''}`;
    card.dataset.recKey = rec.rec_key;
    const rank = idx + 1;
    const info = formatDisplayDate(rec.date);
    const liked = Array.isArray(rec.liked_users) && rec.liked_users.includes(currentUserId);
    const likeCount = rec.like_count || 0;

    card.innerHTML = `
      <span class="rec-rank-badge rank-${rank}">TOP ${rank}</span>
      <span class="rec-time-compact">${info.monthDay}${info.dayName} <strong>${rec.start_time}~${rec.end_time}</strong></span>
      <span class="rec-members-tag-compact">${rec.available_count}/${rec.total_participants}명</span>
      ${rec.all_required_available && currentSummary.required_participants.length > 0 ? '<span class="rec-vip-tag-compact">⭐필수 인원</span>' : ''}
      <button type="button" class="rec-like-btn ${liked ? 'liked' : ''}" title="${liked ? '하트 취소' : '이 시간에 투표'}" aria-pressed="${liked}">
        <span class="rec-like-icon">${liked ? '❤️' : '🤍'}</span><span class="rec-like-count">${likeCount}</span>
      </button>
    `;

    card.addEventListener('mouseenter', () => {
      highlightTimeRange(rec.date, rec.start_time, rec.end_time);
    });
    card.addEventListener('mouseleave', () => {
      clearHighlights();
    });

    const likeBtn = card.querySelector('.rec-like-btn');
    if (likeBtn) {
      likeBtn.addEventListener('click', (e) => {
        // 카드 클릭(시간표 이동)과 하트 투표가 겹치지 않도록 분리
        e.stopPropagation();
        e.preventDefault();
        toggleTimeVote(rec, likeBtn);
      });
    }

    // 모바일/데스크탑 클릭 시 해당 시간 선택 + 종합 시간표로 스크롤
    card.addEventListener('click', () => {
      selectedRecommendationKey = rec.rec_key;
      container.querySelectorAll('.rec-card-compact').forEach(c => {
        c.classList.toggle('selected', c.dataset.recKey === rec.rec_key);
      });

      if (isMobile) {
        mobileActiveWhenSubtab = 'group';
        syncMobileViews();
      }
      highlightTimeRange(rec.date, rec.start_time, rec.end_time);
      const targetSlot = `${rec.date}_${rec.start_time}`;
      const targetEl = document.querySelector(`#groupScheduleTable [data-slot="${targetSlot}"]`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        const stat = (currentSummary && currentSummary.slot_stats) ? currentSummary.slot_stats[targetSlot] : null;
        showMobileTouchInspector(rec.date, rec.start_time, stat, targetEl);
      }
    });

    container.appendChild(card);
  });
}

// TOP 3 카드 하트 투표 (낙관적 UI + 서버 응답으로 보정)
async function toggleTimeVote(rec, buttonEl) {
  if (!rec || !rec.rec_key || pendingTimeVotes.has(rec.rec_key)) return;
  pendingTimeVotes.add(rec.rec_key);

  const wasLiked = Array.isArray(rec.liked_users) && rec.liked_users.includes(currentUserId);
  const prevCount = rec.like_count || 0;

  // 즉시 화면 반영 (폴링 응답이 늦게 도착해도 version 비교로 되돌아가지 않음)
  rec.liked_users = wasLiked
    ? (rec.liked_users || []).filter(u => u !== currentUserId)
    : [...(rec.liked_users || []), currentUserId];
  rec.like_count = Math.max(0, prevCount + (wasLiked ? -1 : 1));

  if (buttonEl) {
    buttonEl.classList.toggle('liked', !wasLiked);
    buttonEl.setAttribute('aria-pressed', String(!wasLiked));
    const iconEl = buttonEl.querySelector('.rec-like-icon');
    const countEl = buttonEl.querySelector('.rec-like-count');
    if (iconEl) iconEl.textContent = wasLiked ? '🤍' : '❤️';
    if (countEl) countEl.textContent = String(rec.like_count);
  }

  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/time-votes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rec_key: rec.rec_key })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.detail || '하트 투표 저장에 실패했습니다.');
    }
    applyRoomState(data);
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    // 실패 시 낙관적 변경 롤백
    rec.liked_users = wasLiked
      ? [...(rec.liked_users || []), currentUserId]
      : (rec.liked_users || []).filter(u => u !== currentUserId);
    rec.like_count = prevCount;
    renderTopRecommendations();
    showToast(err.message || '하트 투표 저장 중 오류가 발생했습니다.');
  } finally {
    pendingTimeVotes.delete(rec.rec_key);
  }
}

// 시간표 동기화 스크롤 설정
function setupSynchronizedScroll() {
  const left = document.getElementById('myScheduleWrapper');
  const right = document.getElementById('groupScheduleTableContainer');
  if (!left || !right) return;

  let isSyncingLeft = false;
  let isSyncingRight = false;

  left.addEventListener('scroll', () => {
    if (!isSyncingLeft) {
      isSyncingRight = true;
      right.scrollTop = left.scrollTop;
      right.scrollLeft = left.scrollLeft;
    }
    isSyncingLeft = false;
  });

  right.addEventListener('scroll', () => {
    if (!isSyncingRight) {
      isSyncingLeft = true;
      left.scrollTop = right.scrollTop;
      left.scrollLeft = right.scrollLeft;
    }
    isSyncingRight = false;
  });
}

function highlightTimeRange(date, startTime, endTime) {
  const cells = document.querySelectorAll('#groupScheduleTable .slot-cell');
  cells.forEach(td => {
    const slotKey = td.dataset.slot;
    if (!slotKey) return;
    const [d, t] = slotKey.split('_');
    if (d === date && t >= startTime && t < endTime) {
      td.classList.add('highlight-member');
    } else {
      td.classList.add('dim-member');
    }
  });
}

function clearHighlights() {
  const cells = document.querySelectorAll('#groupScheduleTable .slot-cell');
  cells.forEach(td => {
    td.classList.remove('highlight-member', 'dim-member');
  });
}

// 참여자 명단 칩 렌더링
function renderParticipantChips() {
  const container = document.getElementById('participantChipsList');
  container.innerHTML = '';

  const participants = currentRoom ? currentRoom.participants : {};
  const names = Object.keys(participants);

  if (names.length === 0) {
    container.innerHTML = '<span style="color: var(--text-muted); font-size: 0.82rem;">아직 등록된 참여자가 없습니다.</span>';
    return;
  }

  names.forEach(name => {
    const p = participants[name];
    const chip = document.createElement('div');
    chip.className = 'p-chip';
    chip.innerHTML = `
      <span>${escapeHtml(name)}</span>
      ${p.is_required ? '<span class="required-badge">⭐ 필수</span>' : ''}
    `;

    chip.addEventListener('click', () => {
      if (name === currentUserId) {
        const savedSlots = new Set(p.available_slots || []);
        const isDirty = savedSlots.size !== mySelectedSlots.size
          || Array.from(savedSlots).some(slot => !mySelectedSlots.has(slot));
        if (isDirty && !window.confirm('저장하지 않은 일정 변경이 있습니다. 저장된 일정으로 되돌릴까요?')) {
          return;
        }
        loadUserSchedule(name, true);
      } else {
        showToast(`'${name}' 님의 가능 시간은 마우스를 올려 확인할 수 있습니다. (본인 일정만 수정 가능)`);
      }
    });

    chip.addEventListener('mouseenter', () => {
      const availSet = new Set(p.available_slots || []);
      const cells = document.querySelectorAll('#groupScheduleTable .slot-cell');
      cells.forEach(td => {
        const slotKey = td.dataset.slot;
        if (availSet.has(slotKey)) {
          td.classList.add('highlight-member');
        } else {
          td.classList.add('dim-member');
        }
      });
    });

    chip.addEventListener('mouseleave', () => {
      clearHighlights();
    });

    container.appendChild(chip);
  });
}

function loadUserSchedule(name, notify = true) {
  if (!currentRoom || !currentRoom.participants) return;
  const p = currentRoom.participants[name];
  if (!p) {
    if (notify) showToast(`'${name}' 님의 등록된 일정이 없습니다. 새로 입력하세요.`);
    return;
  }

  mySelectedSlots = new Set(p.available_slots || []);
  renderMySchedule();
  if (notify) showToast(`'${name}' 님의 일정을 불러왔습니다.`);
}

// 내 일정 저장하기
async function saveMySchedule() {
  const name = currentUserId || document.getElementById('userNameInput').value.trim();

  if (!name) {
    showToast('방 입장 인증이 필요합니다.');
    return;
  }

  const payload = {
    name: name,
    available_slots: Array.from(mySelectedSlots),
    origin: ''
  };

  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/availability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (data.success) {
      showToast(data.message || '일정이 성공적으로 저장되었습니다!');

      currentRoom = data.room;
      currentSummary = data.summary;
      currentRoomVersion = Math.max(currentRoomVersion, Number(data.room.version || 0));

      updateHeaderInfo();
      renderGroupSchedule();
      renderTopRecommendations();
      renderParticipantChips();
      renderRequiredCheckboxes();
      syncWhereParticipants();

      if (isMobile) {
        mobileActiveWhenSubtab = 'group';
        syncMobileViews();
        showToast('일정 저장 완료! 모임 종합 시간표로 이동했습니다.');
      }
    } else {
      showToast('저장 실패: ' + (data.detail || ''));
    }
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.error(err);
    showToast('서버 저장 중 오류가 발생했습니다.');
  }
}


// =====================================================================
// WHERE TO MEET (공평한 중간 장소 추천) 클라이언트 로직
// =====================================================================

function initKakaoMap() {
  const mapContainer = document.getElementById('kakaoMap');
  const fallbackNotice = document.getElementById('mapFallbackNotice');

  if (!window.kakao || !window.kakao.maps) {
    if (fallbackNotice) {
      fallbackNotice.style.display = 'flex';
      fallbackNotice.innerHTML = `
        <div style="text-align: center; padding: 20px;">
          <p style="font-size: 1.1rem; font-weight: 700; margin-bottom: 6px;">카카오 지도 SDK 대기 중</p>
          <p style="font-size: 0.8rem; color: #64748b;">
            ${KAKAO_JS_KEY ? '카카오 지도 라이브러리를 로드하고 있습니다.' : '카카오 JavaScript 키가 .env에 설정되지 않았습니다.'}
          </p>
        </div>
      `;
    }
    return;
  }

  window.kakao.maps.load(() => {
    try {
      const options = {
        center: new kakao.maps.LatLng(37.5665, 126.9780), // 서울 시청 중심
        level: 8
      };
      kakaoMap = new kakao.maps.Map(mapContainer, options);
      if (fallbackNotice) fallbackNotice.style.display = 'none';

      // 줌 컨트롤 추가
      const zoomControl = new kakao.maps.ZoomControl();
      kakaoMap.addControl(zoomControl, kakao.maps.ControlPosition.RIGHT);

      if (currentWhereResult && currentWhereResult.candidates) {
        fitMapBounds(currentWhereResult.origins, currentWhereResult.candidates);
      }
    } catch (e) {
      console.error('Kakao Map init failed:', e);
      if (fallbackNotice) fallbackNotice.style.display = 'flex';
    }
  });
}

function setupWhereTab() {
  // 모임 목적 카드 클릭
  document.querySelectorAll('.purpose-card').forEach(card => {
    card.addEventListener('click', async () => {
      document.querySelectorAll('.purpose-card').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      currentPurpose = card.dataset.purpose;
      const purposeName = card.querySelector('.purpose-name').textContent;
      showToast(`'${purposeName}' 모임 목적이 선택되었습니다.`);

      // 이미 선택된 후보 역이 있다면 해당 역의 장소 목록을 실시간으로 다시 조회
      if (selectedCandidateStation) {
        await fetchPlacesForStation(selectedCandidateStation, currentPurpose);
      }
    });
  });

  // 최적 중간 지점 계산 버튼
  const btnCalc = document.getElementById('btnRunWhereCalc');
  if (btnCalc) {
    btnCalc.addEventListener('click', runWhereCalculation);
  }
}

// Where to Meet 계산 실행 API 호출
async function runWhereCalculation() {
  const btnCalc = document.getElementById('btnRunWhereCalc');
  const statusText = document.getElementById('whereCalcStatusText');
  
  btnCalc.disabled = true;
  btnCalc.innerHTML = '⏳ 계산 중...';
  if (statusText) statusText.textContent = '대중교통 경로 및 공평성 계산 중...';

  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/where`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        purpose: currentPurpose,
        rec_key: selectedRecommendationKey,
        attendance_mode: 'available'
      })
    });

    const data = await res.json();
    currentWhereResult = data;

    renderWhereWarnings(data.warnings || []);

    if (data.success && data.candidates && data.candidates.length > 0) {
      if (currentRoom && currentRoom.participants && Array.isArray(data.origins)) {
        data.origins.forEach(orig => {
          if (orig.found && currentRoom.participants[orig.name]) {
            currentRoom.participants[orig.name].lat = orig.lat;
            currentRoom.participants[orig.name].lng = orig.lng;
            currentRoom.participants[orig.name].nearest_station = orig.nearest_station || '';
          }
        });
        syncWhereParticipants();
      }
      if (typeof data.version === 'number') {
        currentRoomVersion = Math.max(currentRoomVersion, data.version);
      }
      lastWhereResultSignature = JSON.stringify(data);
      selectedCandidateStation = data.candidates[0]; // 1위 역 기본 선택
      renderWhereResultData(data, false);
      const scope = data.scope || {};
      const scopeMsg = scope.selected_rec_key
        ? (scope.fallback_to_all ? ' (선택 인원 부족으로 전체 인원 기준)' : ' (선택한 시간 가능 인원 기준)')
        : '';
      showToast(`최적 중간 장소 1위 '${selectedCandidateStation.name}' 계산 완료!${scopeMsg}`);
      if (statusText) statusText.textContent = `1위: ${selectedCandidateStation.name}`;

      if (isMobile) {
        mobileActiveWhereSubtab = 'results';
        syncMobileViews();
      }
    } else {
      const warnMsg = (data.warnings && data.warnings.length > 0) 
        ? data.warnings[0] 
        : '중간 장소를 계산할 수 없습니다. 출발지를 확인해주세요.';
      showToast(warnMsg);
      if (statusText) statusText.textContent = '계산 실패';
    }
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.error(err);
    showToast('중간 지점 계산 중 오류가 발생했습니다.');
    if (statusText) statusText.textContent = '오류 발생';
  } finally {
    btnCalc.disabled = false;
    btnCalc.innerHTML = '최적 중간 지점 계산하기';
  }
}

// 저장된 결과 복원
async function loadSavedWhereResult() {
  try {
    const res = await authFetch(`/api/rooms/${ROOM_ID}/where`);
    if (!res.ok) return;
    const data = await res.json();
    renderWhereResultData(data, false);
  } catch (e) {
    console.warn('Saved where result load skipped:', e);
  }
}

// Where 결과 데이터를 화면에 반영한다.
// preserveSelection=true 이면 사용자가 고른 역을 서버 값으로 덮어쓰지 않는다.
function renderWhereResultData(data, preserveSelection = false) {
  if (!data || !data.success || !data.candidates || data.candidates.length === 0) return;

  const prevStationName = selectedCandidateStation ? selectedCandidateStation.name : null;

  currentWhereResult = data;

  const matched = (preserveSelection && prevStationName)
    ? data.candidates.find(c => c.name === prevStationName)
    : null;
  selectedCandidateStation = matched || data.candidates[0];

  // 결과의 목적과 장소 목록은 항상 함께 표시되어야 하므로 purpose도 서버 값으로 맞춘다.
  if (data.purpose) {
    currentPurpose = data.purpose;
    document.querySelectorAll('.purpose-card').forEach(c => {
      c.classList.toggle('selected', c.dataset.purpose === currentPurpose);
    });
  }

  renderWhereWarnings(data.warnings || []);
  renderWhereCandidates(data.candidates);
  renderWhereTransitChart(selectedCandidateStation);
  renderWherePlaces(data.places || []);
  renderMapMarkers(data.origins || [], data.candidates || [], selectedCandidateStation);

  const statusText = document.getElementById('whereCalcStatusText');
  if (statusText) statusText.textContent = `1위: ${data.candidates[0].name}`;
  updateWhereStaleIndicator();
}

// 경고/안내 배너 렌더링
function renderWhereWarnings(warnings) {
  const box = document.getElementById('whereWarningsContainer');
  if (!box) return;

  if (!warnings || warnings.length === 0) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  box.style.display = 'block';
  box.innerHTML = `
    <div style="font-weight: 700; margin-bottom: 4px;">⚠️ 안내 사항</div>
    <ul style="margin: 0; padding-left: 18px;">
      ${warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}
    </ul>
  `;
}

// 추천 역 순위 카드 목록 렌더링
function renderWhereCandidates(candidates) {
  const container = document.getElementById('whereCandidatesList');
  if (!container) return;
  container.innerHTML = '';

  if (!candidates || candidates.length === 0) {
    container.innerHTML = `
      <div class="where-empty-notice">
        추천할 수 있는 역을 찾지 못했습니다.
      </div>
    `;
    return;
  }

  // 기존 선택 역이 새 결과에도 존재하면 같은 역을 선택 상태로 유지
  if (selectedCandidateStation) {
    const matched = candidates.find(c => c.name === selectedCandidateStation.name);
    selectedCandidateStation = matched || candidates[0];
  } else {
    selectedCandidateStation = candidates[0];
  }

  candidates.forEach(cand => {
    const isSelected = selectedCandidateStation && selectedCandidateStation.name === cand.name;
    const card = document.createElement('div');
    card.className = `where-candidate-card ${isSelected ? 'active' : ''}`;
    card.dataset.name = cand.name;
    card.dataset.rank = String(cand.rank);
    
    // 랭크 배지 색상
    let rankBadgeClass = 'rank-badge-other';
    if (cand.rank === 1) rankBadgeClass = 'rank-badge-1';
    else if (cand.rank === 2) rankBadgeClass = 'rank-badge-2';
    else if (cand.rank === 3) rankBadgeClass = 'rank-badge-3';

    card.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
        <div style="display: flex; align-items: center; gap: 6px;">
          <span class="cand-rank-badge ${rankBadgeClass}">${cand.rank}위</span>
          <span class="cand-station-name">${escapeHtml(cand.name)}</span>
        </div>
        <span class="cand-max-time">최대 <strong>${cand.max_time}분</strong></span>
      </div>
      <div class="cand-metrics-row">
        <span>최대 편차: <strong>${cand.diff}분</strong></span>
        <span>·</span>
        <span>소요시간 합계: <strong>${cand.total}분</strong></span>
      </div>
    `;

    card.addEventListener('click', async () => {
      await selectWhereStation(cand);
    });

    container.appendChild(card);
  });
}

// 카드/지도 마커 어디서 클릭해도 동일한 선택 로직을 사용한다.
async function selectWhereStation(cand) {
  if (!cand) return;
  selectedCandidateStation = cand;

  document.querySelectorAll('.where-candidate-card').forEach(c => {
    c.classList.toggle('active', c.dataset.name === cand.name);
  });
  document.querySelectorAll('.map-station-overlay').forEach(el => {
    el.classList.toggle('selected', el.dataset.stationName === cand.name);
  });

  renderWhereTransitChart(cand);
  highlightCandidateMarker(cand);
  await fetchPlacesForStation(cand, currentPurpose);
}

// 참여자별 이동 시간 막대 차트 렌더링
function renderWhereTransitChart(station) {
  const chartBox = document.getElementById('whereTransitChart');
  const titleName = document.getElementById('whereSelectedStationName');
  const diffBadge = document.getElementById('whereDiffBadge');

  if (titleName) titleName.textContent = station ? station.name : '-';
  if (diffBadge) {
    if (station) {
      diffBadge.style.display = 'inline-block';
      diffBadge.textContent = `최대 편차 ${station.diff}분`;
    } else {
      diffBadge.style.display = 'none';
    }
  }

  if (!chartBox || !station || !station.times) {
    if (chartBox) {
      chartBox.innerHTML = '<div style="font-size: 0.78rem; color: var(--text-muted); text-align: center; padding: 10px;">이동 시간 정보가 없습니다.</div>';
    }
    return;
  }

  chartBox.innerHTML = '';
  const entries = Object.entries(station.times);
  const maxTime = station.max_time || 60;

  entries.forEach(([name, minutes]) => {
    const isBottleneck = minutes === station.max_time && entries.length > 1;
    const ratio = Math.max(8, Math.min(100, Math.round((minutes / maxTime) * 100)));

    const row = document.createElement('div');
    row.className = 'transit-bar-row';
    row.innerHTML = `
      <span class="transit-user-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      <div class="transit-bar-track">
        <div class="transit-bar-fill ${isBottleneck ? 'bottleneck' : ''}" style="width: ${ratio}%;">
          <span class="transit-bar-label">${minutes}분</span>
        </div>
      </div>
      ${isBottleneck ? '<span class="transit-bottleneck-tag">최대소요</span>' : '<span style="width: 48px;"></span>'}
    `;
    chartBox.appendChild(row);
  });
}

// 특정 역 주변 장소 목록 API 호출 및 렌더링
async function fetchPlacesForStation(station, purpose) {
  const container = document.getElementById('wherePlaceList');
  const titleEl = document.getElementById('wherePlaceStationTitle');
  if (titleEl) titleEl.textContent = station.name;

  if (container) {
    container.innerHTML = '<div style="font-size: 0.78rem; color: var(--text-muted); text-align: center; padding: 10px;">장소를 검색하고 있습니다...</div>';
  }

  try {
    const url = `/api/rooms/${ROOM_ID}/where/places?station=${encodeURIComponent(station.name)}&lat=${station.lat}&lng=${station.lng}&purpose=${purpose}`;
    const res = await authFetch(url);
    const data = await res.json();
    if (data.success) {
      renderWherePlaces(data.places || []);
    }
  } catch (err) {
    if (err && err.message === 'Unauthorized') return;
    console.error(err);
    if (container) {
      container.innerHTML = '<div style="font-size: 0.78rem; color: #ef4444; text-align: center; padding: 10px;">장소 검색 중 오류가 발생했습니다.</div>';
    }
  }
}

// 목적별 추천 장소 카드 목록 렌더링
function renderWherePlaces(places) {
  const container = document.getElementById('wherePlaceList');
  if (!container) return;
  container.innerHTML = '';

  if (!places || places.length === 0) {
    container.innerHTML = `
      <div style="font-size: 0.78rem; color: var(--text-muted); text-align: center; padding: 12px;">
        추천된 역 인근에서 조건에 맞는 장소를 찾지 못했습니다.
      </div>
    `;
    return;
  }

  places.forEach((p, idx) => {
    const card = document.createElement('div');
    card.className = 'place-card-item';
    card.innerHTML = `
      <div class="place-card-header">
        <div style="display: flex; align-items: center; gap: 6px;">
          <span class="place-rank-num">${idx + 1}</span>
          <strong class="place-name">${escapeHtml(p.name)}</strong>
        </div>
        <span class="place-distance">${p.distance}m</span>
      </div>
      <div class="place-address">${escapeHtml(p.address)}</div>
      <div class="place-footer">
        <span class="place-category">${escapeHtml(p.category)}</span>
        ${p.url ? `<a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer" class="place-link-btn">카카오맵 바로가기 ↗</a>` : ''}
      </div>
    `;
    container.appendChild(card);
  });
}

// 카카오 지도 마커 및 인포 오버레이 렌더링
function renderMapMarkers(origins, candidates, selectedStation) {
  if (!kakaoMap) return;

  // 기존 마커 및 오버레이 제거
  clearMapMarkers();

  const bounds = new kakao.maps.LatLngBounds();
  let hasPoints = false;

  // 1. 참여자 출발지 마커들 (파란색/기본 핀 + 커스텀 오버레이 이름표)
  origins.forEach(orig => {
    if (orig.found && orig.lat && orig.lng) {
      const pos = new kakao.maps.LatLng(orig.lat, orig.lng);
      bounds.extend(pos);
      hasPoints = true;

      // 마커 생성
      const marker = new kakao.maps.Marker({
        position: pos,
        map: kakaoMap
      });
      mapMarkers.push(marker);

      // 이름 오버레이 (매핑된 가장 가까운 기준 지하철역 함께 표시)
      const overlayContent = document.createElement('div');
      overlayContent.className = 'map-user-overlay';
      const stSuffix = orig.nearest_station ? ` (${escapeHtml(orig.nearest_station)})` : '';
      overlayContent.innerHTML = `<span>${escapeHtml(orig.name)}${stSuffix}</span>`;

      const overlay = new kakao.maps.CustomOverlay({
        position: pos,
        content: overlayContent,
        yAnchor: 2.2
      });
      overlay.setMap(kakaoMap);
      mapCustomOverlays.push(overlay);
    }
  });

  // 2. 후보 지하철역 마커들 (1위 강조 핀, 2/3위 보조 핀)
  candidates.forEach(cand => {
    const pos = new kakao.maps.LatLng(cand.lat, cand.lng);
    bounds.extend(pos);
    hasPoints = true;

    const isTop1 = cand.rank === 1;
    const isSelected = selectedStation && selectedStation.name === cand.name;

    // 커스텀 역 핀 오버레이
    const stOverlayEl = document.createElement('div');
    stOverlayEl.className = `map-station-overlay ${isTop1 ? 'top1' : ''} ${isSelected ? 'selected' : ''}`;
    stOverlayEl.dataset.stationName = cand.name;
    stOverlayEl.innerHTML = `
      <span class="station-rank">${cand.rank}위</span>
      <span class="station-label">${escapeHtml(cand.name)}</span>
    `;

    stOverlayEl.addEventListener('click', () => {
      // 카드와 동일한 선택 함수 사용 → 카드 active/지도 selected 상태가 함께 갱신됨
      selectWhereStation(cand);
    });

    const overlay = new kakao.maps.CustomOverlay({
      position: pos,
      content: stOverlayEl,
      yAnchor: 1.2
    });
    overlay.setMap(kakaoMap);
    mapCustomOverlays.push(overlay);
  });

  // 모든 핀이 화면에 보이도록 Bounds 자동 조정
  if (hasPoints) {
    kakaoMap.setBounds(bounds);
  }
}

function clearMapMarkers() {
  mapMarkers.forEach(m => m.setMap(null));
  mapMarkers = [];
  mapCustomOverlays.forEach(o => o.setMap(null));
  mapCustomOverlays = [];
}

function highlightCandidateMarker(cand) {
  if (!kakaoMap || !cand) return;
  kakaoMap.panTo(new kakao.maps.LatLng(cand.lat, cand.lng));
  
  // 지도 상의 오버레이 선택 클래스 갱신
  document.querySelectorAll('.map-station-overlay').forEach(el => {
    el.classList.toggle('selected', el.dataset.stationName === cand.name);
  });
}

function fitMapBounds(origins, candidates) {
  if (!kakaoMap) return;
  const bounds = new kakao.maps.LatLngBounds();
  let hasPt = false;

  (origins || []).forEach(o => {
    if (o.found && o.lat && o.lng) {
      bounds.extend(new kakao.maps.LatLng(o.lat, o.lng));
      hasPt = true;
    }
  });

  (candidates || []).forEach(c => {
    if (c.lat && c.lng) {
      bounds.extend(new kakao.maps.LatLng(c.lat, c.lng));
      hasPt = true;
    }
  });

  if (hasPt) {
    kakaoMap.setBounds(bounds);
  }
}

// Where 탭 출발지 목록 동기화 (본인 출발지만 입력 가능, 타인 출발지는 수정 불가)
// 전체 innerHTML 재생성 대신 행 단위로 갱신해 입력 중인 값/포커스를 보존한다.
function syncWhereParticipants() {
  const container = document.getElementById('whereOriginInputsList');
  if (!container) return;

  const participants = currentRoom ? (currentRoom.participants || {}) : {};
  const registeredUsers = currentRoom ? (currentRoom.registered_users || []) : [];

  const nameSet = new Set();
  if (currentUserId) nameSet.add(currentUserId);
  Object.keys(participants).forEach(n => nameSet.add(n));
  registeredUsers.forEach(n => nameSet.add(n));

  const displayNames = Array.from(nameSet);
  const desiredSet = new Set(displayNames);
  const emptyNotice = container.querySelector('.where-empty-notice');

  if (displayNames.length === 0) {
    container.querySelectorAll('.origin-input-row').forEach(row => row.remove());
    if (!emptyNotice) {
      const notice = document.createElement('div');
      notice.className = 'where-empty-notice';
      notice.style.padding = '14px 10px';
      notice.style.textAlign = 'center';
      notice.style.fontSize = '0.8rem';
      notice.style.color = 'var(--text-muted)';
      notice.style.background = '#f8fafc';
      notice.style.borderRadius = '8px';
      notice.style.border = '1px dashed #cbd5e1';
      notice.innerHTML = `
        <span>아직 등록된 팀원이 없습니다.</span><br>
        <span style="font-size: 0.74rem; color: #64748b; margin-top: 4px; display: inline-block;">
          방에 입장한 팀원들이 각자의 출발지를 입력할 수 있습니다.
        </span>
      `;
      container.appendChild(notice);
    }
    return;
  }

  if (emptyNotice) emptyNotice.remove();

  // 사라진 참여자 행만 제거
  container.querySelectorAll('.origin-input-row').forEach(row => {
    if (!desiredSet.has(row.dataset.user)) row.remove();
  });

  displayNames.forEach(name => {
    const p = participants[name] || {};
    let row = Array.from(container.querySelectorAll('.origin-input-row'))
      .find(r => r.dataset.user === name);

    if (!row) {
      createOriginInputRow(container, name, p.origin || '', p.nearest_station || '');
      return;
    }

    const input = row.querySelector('input');
    if (!input) return;

    // 포커스 중이거나 아직 저장되지 않은 입력(dirty)은 절대 덮어쓰지 않는다.
    const isFocused = document.activeElement === input;
    const isDirty = input.dataset.dirty === '1';
    if (!isFocused && !isDirty) {
      const nextOrigin = p.origin || '';
      if (input.value !== nextOrigin) {
        input.value = nextOrigin;
        if (input.dataset.savedValue !== undefined) {
          input.dataset.savedValue = nextOrigin;
        }
        // 다른 팀원이 방금 출발지를 바꾼 것을 놓치지 않도록 잠깐 강조
        flashOriginRow(row);
      }
    }

    // 기준 역 힌트도 함께 갱신해 출발지 변경이 즉시 보이도록 한다.
    syncOriginNearestHint(row, p.nearest_station || '');
  });
}

function syncOriginNearestHint(row, nearestStation) {
  if (!row) return;
  const hint = row.querySelector('.origin-nearest-hint');
  if (!nearestStation) {
    if (hint) hint.remove();
    return;
  }
  const html = `기준 역: <strong>${escapeHtml(nearestStation)}</strong>`;
  if (hint) {
    if (hint.innerHTML !== html) hint.innerHTML = html;
    return;
  }
  const hintEl = document.createElement('div');
  hintEl.className = 'origin-nearest-hint';
  hintEl.innerHTML = html;
  row.appendChild(hintEl);
}

function flashOriginRow(row) {
  if (!row) return;
  row.classList.remove('origin-row-updated');
  // 애니메이션 재시작을 위한 강제 리플로우
  void row.offsetWidth;
  row.classList.add('origin-row-updated');
  if (row._originFlashTimer) clearTimeout(row._originFlashTimer);
  row._originFlashTimer = setTimeout(() => {
    row.classList.remove('origin-row-updated');
  }, 1600);
}

// 현재 Where 결과가 계산된 이후 출발지가 바뀌었는지 확인한다.
function isWhereResultStale() {
  if (!currentWhereResult || !currentWhereResult.success || !currentRoom) return false;
  const participants = currentRoom.participants || {};
  const resultOrigins = new Map();

  (currentWhereResult.origins || []).forEach(origin => {
    if (!origin || !origin.name) return;
    resultOrigins.set(origin.name, String(origin.input || '').trim());
  });

  for (const [name, p] of Object.entries(participants)) {
    const currentOrigin = String((p && p.origin) || '').trim();
    if (currentOrigin) {
      if (!resultOrigins.has(name)) return true;
      if (resultOrigins.get(name) !== currentOrigin) return true;
    } else if (resultOrigins.get(name)) {
      return true;
    }
  }
  return false;
}

// 출발지가 바뀐 뒤에는 결과가 오래된 값임을 명확히 표시한다.
function updateWhereStaleIndicator() {
  const statusText = document.getElementById('whereCalcStatusText');
  if (!statusText) return;

  if (isWhereResultStale()) {
    statusText.textContent = '⚠️ 출발지가 변경됨 · 재계산 필요';
    statusText.style.color = '#b45309';
    return;
  }

  const topCandidate = (currentWhereResult && currentWhereResult.success && currentWhereResult.candidates)
    ? currentWhereResult.candidates[0]
    : null;
  if (topCandidate) {
    statusText.textContent = `1위: ${topCandidate.name}`;
    statusText.style.color = '#2563eb';
  }
}

function createOriginInputRow(container, name, originVal, nearestStation = '') {
  const isSelf = (name === currentUserId);
  const row = document.createElement('div');
  row.className = `origin-input-row ${isSelf ? 'is-self' : 'is-locked'}`;
  row.dataset.user = name;
  row.innerHTML = `
    <span class="origin-user-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
    <input 
      type="text" 
      class="form-control origin-field-input" 
      placeholder="${isSelf ? '장소, 주소 또는 역 (예: 북악산, 강남역)' : '미입력 (본인만 입력 가능)'}"
      value="${escapeHtml(originVal)}"
      ${isSelf ? '' : 'readonly disabled'}
    >
    <span class="${isSelf ? 'origin-self-badge' : 'origin-lock-badge'}">
      ${isSelf ? '내 출발지' : '🔒 수정불가'}
    </span>
    ${nearestStation ? `<div class="origin-nearest-hint">기준 역: <strong>${escapeHtml(nearestStation)}</strong></div>` : ''}
  `;

  if (!isSelf) {
    container.appendChild(row);
    return;
  }

  const input = row.querySelector('input');
  input.dataset.savedValue = originVal || '';

  // 입력 중에는 폴링이 값을 덮어쓰지 않도록 dirty 표시
  input.addEventListener('input', () => {
    input.dataset.dirty = '1';
  });

  const handleSaveOrigin = async () => {
    const val = input.value.trim();
    if (val === (input.dataset.savedValue || '') && input.dataset.dirty !== '1') return;

    try {
      const res = await authFetch(`/api/rooms/${ROOM_ID}/origin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: currentUserId, origin: val })
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        input.dataset.savedValue = val;
        delete input.dataset.dirty;
        showToast(`'${currentUserId}'님의 출발지('${val || '미입력'}')가 저장되었습니다.`);

        if (data.room && data.summary) {
          // 저장 직후에도 다른 팀원의 출발지/일정 변경분까지 한 번에 반영한다.
          applyRoomState({
            room: data.room,
            summary: data.summary,
            version: data.version ?? data.room.version ?? 0,
          });
        } else if (currentRoom) {
          if (!currentRoom.participants) currentRoom.participants = {};
          if (!currentRoom.participants[currentUserId]) {
            currentRoom.participants[currentUserId] = { name: currentUserId, available_slots: [], origin: val };
          } else {
            currentRoom.participants[currentUserId].origin = val;
            delete currentRoom.participants[currentUserId].lat;
            delete currentRoom.participants[currentUserId].lng;
            delete currentRoom.participants[currentUserId].nearest_station;
          }
          currentRoomVersion = Math.max(currentRoomVersion, Number(data.version ?? 0));
          syncWhereParticipants();
          updateHeaderInfo();
          updateWhereStaleIndicator();
        }
      } else {
        const errData = await res.json().catch(() => ({}));
        showToast(errData.detail || '출발지 저장에 실패했습니다.');
      }
    } catch (e) {
      if (e && e.message === 'Unauthorized') return;
      console.error(e);
      showToast('출발지 저장 중 통신 오류가 발생했습니다.');
    }
  };

  input.addEventListener('change', handleSaveOrigin);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      input.blur();
    }
  });

  container.appendChild(row);
}
