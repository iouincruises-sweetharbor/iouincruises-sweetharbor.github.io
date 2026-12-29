/*!
 * 입수전 랭킹 v2 — 클라이언트 모듈 (Firebase 익명 로그인 + Cloud Firestore)
 * 프로젝트: ipsujeon-app (asia-northeast3, Spark 무료) · 설계: SCHEMA.md
 *
 * - 브라우저 전역 `window.IpsujeonRanking` 으로 노출한다 (클래식 <script> 로 로드).
 * - Firebase JS SDK v12.10.0 (modular) 를 gstatic CDN 에서 동적 import 한다.
 * - 모든 순위는 rules 로 검증된 `records` 에서 읽을 때마다 새로 계산한다.
 *   (users.totalVerifiedScore / teams.totalScore 는 표시·캐시용이며, 캐시 증가는
 *    firestore.rules 가 "같은 원자적 쓰기의 새 verified 기록 1건" 과 대조한다.)
 *
 * 허위 기록 4단계 방어막
 *   ① 수동 입력 = 랭킹 제외(manual_only, score 0)
 *   ② GPX = SHA-256 전역 중복 차단 + 이상치(속도·시각·심박) 있으면 pending_review
 *   ③ 동호회 신고(1인 1회) → 3건째 자동 pending_review 격리
 *   ④ shadowBanned · pending_review · rejected 는 순위에서 조용히 제외
 */
(function (global) {
  'use strict';

  const SDK_BASE = 'https://www.gstatic.com/firebasejs/12.10.0';

  // ── 정책 상수 (본앱 index.html 의 GPX 검증 기준과 동일) ──
  const SPORTS = { swim: '바다수영', surf: '서핑', sup: 'SUP' };
  const SCORE_UNIT_M = 100;            // 100m = 1점
  const GPX_SPEED_SWIM_MAX = 6.0;      // km/h — 초과 시 'speed_check'
  const GPX_SPEED_SUP_MAX = 15.0;      // km/h — 초과 시 'speed_strong'
  const VERIFIED_MAX_SPEED_KMH = 8.0;  // 서버 규칙(verifiedPhysicsOk) 절대 상한
  const GPX_FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
  const GPX_HR_STATIC_MIN_SAMPLES = 10;
  const MIN_TEAM_MEMBERS = 3;
  const RANKING_FLAG_TEXT = {
    speed_check: '평균 속도 확인 필요 (6km/h 초과)',
    speed_strong: '평균 속도 강한 경고 (15km/h 초과 · 보트·차량 의심)',
    future_time: '미래 시각 (시작·종료가 현재보다 10분 이상 미래)',
    time_reverse: '시간 역전 (종료 시각이 시작 시각보다 빠름)',
    hr_static: '심박 고정값 의심 (샘플 10개 이상이 모두 같은 값)',
    too_short: '검증에 필요한 최소 시간(60초)·거리가 부족',
    out_of_range: '거리·시간이 허용 범위를 벗어나 보정됨',
  };

  let _sdk = null;
  let _cfg = null;
  let _app = null;
  let _auth = null;
  let _db = null;

  function loadSdk() {
    if (_sdk) return _sdk;
    _sdk = Promise.all([
      import(SDK_BASE + '/firebase-app.js'),
      import(SDK_BASE + '/firebase-auth.js'),
      import(SDK_BASE + '/firebase-firestore.js'),
    ]).then(([appMod, authMod, fsMod]) => Object.assign({}, appMod, authMod, fsMod));
    return _sdk;
  }

  function extError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  // ───────────────────────── 초기화 · 로그인 ─────────────────────────
  async function init(firebaseConfig) {
    const sdk = await loadSdk();
    if (!_app) _app = sdk.initializeApp(firebaseConfig);
    if (!_auth) _auth = sdk.getAuth(_app);
    if (!_db) _db = sdk.getFirestore(_app);
    _cfg = firebaseConfig;
    return { app: _app, auth: _auth, db: _db };
  }

  async function ensureAuth() {
    if (!_auth) throw extError('not_initialized', 'IpsujeonRanking.init(config) 를 먼저 호출하세요');
    if (_auth.currentUser) return _auth.currentUser;
    const sdk = await loadSdk();
    const cred = await sdk.signInAnonymously(_auth);
    return cred.user;
  }

  async function currentUid() {
    const u = await ensureAuth();
    return u.uid;
  }

  // ───────────────────────── 유틸 ─────────────────────────
  function tsToDate(v) {
    if (!v) return null;
    if (typeof v.toDate === 'function') return v.toDate();
    if (v instanceof Date) return v;
    if (typeof v === 'number') return new Date(v);
    return null;
  }
  function normalizeTeamName(name) {
    return String(name == null ? '' : name)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '')
      .slice(0, 30);
  }
  function normalizeFlags(flags) {
    if (!Array.isArray(flags)) return [];
    const out = [];
    for (const f of flags) {
      const code = typeof f === 'string' ? f : (f && f.code);
      if (typeof code === 'string' && code && !out.includes(code) && out.length < 10) out.push(code.slice(0, 30));
    }
    return out;
  }
  function round1(n) { return Math.round(n * 10) / 10; }
  function scoreForDistance(distanceM) { return Math.floor(Math.max(0, Number(distanceM) || 0) / SCORE_UNIT_M); }

  // ───────────────────────── 프로필 ─────────────────────────
  async function getMyProfile() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const snap = await sdk.getDoc(sdk.doc(_db, 'users', uid));
    if (!snap.exists()) return null;
    const d = snap.data();
    return Object.assign({ uid }, d, {
      createdAt: tsToDate(d.createdAt), updatedAt: tsToDate(d.updatedAt),
    });
  }

  /** 프로필이 없으면 생성, 있으면 수정. teamId 는 null | active 팀 문서 ID */
  async function saveProfile(input) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const cur = await getMyProfile();
    const nickname = String(input.nickname == null ? (cur && cur.nickname) || '' : input.nickname).trim();
    const sport = String(input.sport == null ? (cur && cur.sport) || 'swim' : input.sport);
    const region = String(input.region == null ? (cur && cur.region) || '' : input.region).trim().slice(0, 20);
    const teamId = input.teamId === undefined ? (cur ? (cur.teamId || null) : null) : (input.teamId || null);
    if (nickname.length < 2 || nickname.length > 12) throw extError('invalid_nickname', '닉네임은 2~12자로 입력해 주세요');
    if (!SPORTS[sport]) throw extError('invalid_sport', '종목은 바다수영·서핑·SUP 중 하나여야 해요');
    const ref = sdk.doc(_db, 'users', uid);
    if (!cur) {
      const data = {
        nickname, teamId, sport, region,
        totalVerifiedScore: 0, verifiedCount: 0, flagCount: 0, shadowBanned: false,
        createdAt: sdk.serverTimestamp(), updatedAt: sdk.serverTimestamp(),
      };
      if (input.testOnly === true) data.testOnly = true;
      await sdk.setDoc(ref, data);
      return Object.assign({ uid }, data, { createdAt: new Date(), updatedAt: new Date() });
    }
    const patch = { nickname, teamId, sport, region, updatedAt: sdk.serverTimestamp() };
    if (input.testOnly === true) patch.testOnly = true;
    await sdk.updateDoc(ref, patch);
    return Object.assign({}, cur, patch, { uid, updatedAt: new Date() });
  }

  /** 내 점수 캐시를 records 재집계값으로 '내림'만 한다(자기치유). */
  async function healMyTotals() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const uRef = sdk.doc(_db, 'users', uid);
    const uSnap = await sdk.getDoc(uRef);
    if (!uSnap.exists()) return null;
    const u = uSnap.data();
    const recSnap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'records'), sdk.where('uid', '==', uid)));
    let score = 0, cnt = 0;
    recSnap.forEach(d => { const r = d.data(); if (r.verifyStatus === 'verified') { score += Number(r.score) || 0; cnt += 1; } });
    if (score < (u.totalVerifiedScore || 0) || cnt < (u.verifiedCount || 0)) {
      await sdk.updateDoc(uRef, { totalVerifiedScore: score, verifiedCount: cnt, updatedAt: sdk.serverTimestamp() });
      return { totalVerifiedScore: score, verifiedCount: cnt, healed: true };
    }
    return { totalVerifiedScore: u.totalVerifiedScore || 0, verifiedCount: u.verifiedCount || 0, healed: false };
  }

  /** 내 팀 등록 신청 철회 (pending 상태일 때만) */
  async function withdrawTeamRequest(normalizedName) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const nn = normalizeTeamName(normalizedName);
    const ref = sdk.doc(_db, 'team_requests', nn);
    const snap = await sdk.getDoc(ref);
    if (!snap.exists()) return { ok: true, existed: false };
    if (snap.data().requesterUid !== uid) throw extError('not_owner', '본인 신청만 철회할 수 있어요');
    await sdk.deleteDoc(ref);
    return { ok: true, existed: true };
  }

  /** 내 데이터 전체 삭제 + 익명 Auth 계정 삭제 (privacy 삭제권) */
  async function deleteMyAuthAccount() {
    const sdk = await loadSdk();
    const user = await ensureAuth();
    await deleteAllMyData();
    await sdk.deleteUser(user);
    return { ok: true };
  }

  /** 팀 전체 삭제(탈퇴) 시: 기록·해시·신고 등 내 데이터 정리 (계정 삭제용) */
  async function deleteAllMyData() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const recSnap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'records'), sdk.where('uid', '==', uid)));
    for (const d of recSnap.docs) {
      const r = d.data();
      await sdk.deleteDoc(d.ref);
      if (r.fileHash) {
        try {
          const hRef = sdk.doc(_db, 'file_hashes', r.fileHash);
          const h = await sdk.getDoc(hRef);
          if (h.exists() && h.data().uid === uid) await sdk.deleteDoc(hRef);
        } catch (e) { /* ignore */ }
      }
    }
    const repSnap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'reports'), sdk.where('reporterUid', '==', uid)));
    for (const d of repSnap.docs) { try { await sdk.deleteDoc(d.ref); } catch (e) { /* 대상 기록이 살아 있으면 규칙상 삭제 불가 */ } }
    const reqSnap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'team_requests'), sdk.where('requesterUid', '==', uid)));
    for (const d of reqSnap.docs) { if (d.data().status === 'pending') { try { await sdk.deleteDoc(d.ref); } catch (e) { /* ignore */ } } }
    try { await sdk.deleteDoc(sdk.doc(_db, 'users', uid)); } catch (e) { /* ignore */ }
    return { ok: true };
  }

  // ───────────────────────── 팀 ─────────────────────────
  async function listActiveTeams() {
    const sdk = await loadSdk();
    await ensureAuth();
    const snap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'teams'), sdk.where('status', '==', 'active')));
    const rows = snap.docs.map(d => {
      const t = d.data();
      return { id: d.id, name: t.name || d.id, normalizedName: t.normalizedName || d.id, region: t.region || '', status: t.status, createdAt: tsToDate(t.createdAt) };
    });
    rows.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    return rows;
  }

  async function requestTeam(input) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const requestedName = String((input && input.name) || '').trim().replace(/\s+/g, ' ').slice(0, 30);
    const nn = normalizeTeamName(requestedName);
    if (nn.length < 2) throw extError('invalid_name', '팀명은 한글·영문·숫자 포함 2자 이상으로 입력해 주세요');
    const region = String((input && input.region) || '').trim().slice(0, 20);
    const reason = String((input && input.reason) || '').trim().slice(0, 200);
    const tSnap = await sdk.getDoc(sdk.doc(_db, 'teams', nn));
    if (tSnap.exists()) throw extError('team_exists', '이미 등록된 공식 팀명이에요. 아래 팀 목록에서 선택해 주세요');
    const reqRef = sdk.doc(_db, 'team_requests', nn);
    const rSnap = await sdk.getDoc(reqRef);
    if (rSnap.exists()) throw extError('request_exists', '같은 팀명으로 이미 등록 신청된 건이 있어요');
    const data = {
      requestedName, normalizedName: nn, region, requesterUid: uid, reason,
      status: 'pending', createdAt: sdk.serverTimestamp(),
    };
    if (input && input.testOnly === true) data.testOnly = true;
    await sdk.setDoc(reqRef, data);
    return { id: nn, normalizedName: nn, requestedName, region, reason, status: 'pending' };
  }

  async function myTeamRequests() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const snap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'team_requests'), sdk.where('requesterUid', '==', uid)));
    const rows = snap.docs.map(d => Object.assign({ id: d.id }, d.data(), { createdAt: tsToDate(d.data().createdAt) }));
    rows.sort((a, b) => (b.createdAt ? b.createdAt.getTime() : 0) - (a.createdAt ? a.createdAt.getTime() : 0));
    return rows;
  }

  // ───────────────────── 순위 (읽을 때마다 재계산) ─────────────────────
  async function fetchRankData() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const [usersSnap, recSnap, teams, myProfile] = await Promise.all([
      sdk.getDocs(sdk.collection(_db, 'users')),
      sdk.getDocs(sdk.query(sdk.collection(_db, 'records'), sdk.where('verifyStatus', '==', 'verified'))),
      listActiveTeams(),
      getMyProfile(),
    ]);
    const users = usersSnap.docs.map(d => Object.assign({ uid: d.id }, d.data()));
    const records = recSnap.docs.map(d => Object.assign({ id: d.id }, d.data()));
    return { uid, users, records, teams, myProfile };
  }

  /** 순수 계산 함수 — 렌더러·테스트에서 그대로 사용 */
  function computeRankings(data) {
    const meUid = data.uid;
    const teamById = new Map(data.teams.map(t => [t.id, t]));
    const agg = new Map(); // uid -> {score, count}
    for (const r of data.records) {
      if (!r || !r.uid) continue;
      const a = agg.get(r.uid) || { score: 0, count: 0 };
      a.score += Number(r.score) || 0;
      a.count += 1;
      agg.set(r.uid, a);
    }
    const overall = [];
    for (const u of data.users) {
      if (u.shadowBanned === true) continue;            // ④ 조용한 차단
      const a = agg.get(u.uid) || { score: 0, count: 0 };
      if (a.count < 1) continue;
      const t = u.teamId ? teamById.get(u.teamId) : null;
      overall.push({
        uid: u.uid, nickname: u.nickname || '이름 없음',
        teamId: u.teamId || null, teamName: t ? t.name : null,
        sport: u.sport || null, region: u.region || '',
        totalVerifiedScore: a.score, verifiedCount: a.count,
        isMe: u.uid === meUid,
      });
    }
    overall.sort((a, b) => (b.totalVerifiedScore - a.totalVerifiedScore) || (b.verifiedCount - a.verifiedCount) || a.uid.localeCompare(b.uid));
    overall.forEach((r, i) => { r.rank = i + 1; });

    // 팀 집계 — 현재 그 팀 소속인 비차단 구성원의 검증 기록만 합산
    const teamStats = new Map(); // teamId -> {memberCount, totalScore, scoredUids:Set}
    for (const u of data.users) {
      if (u.shadowBanned === true) continue;
      if (!u.teamId || !teamById.has(u.teamId)) continue;
      const s = teamStats.get(u.teamId) || { memberCount: 0, totalScore: 0, scoredUids: new Set() };
      s.memberCount += 1;
      teamStats.set(u.teamId, s);
    }
    const userById = new Map(data.users.map(u => [u.uid, u]));
    for (const r of data.records) {
      if (!r || !r.teamId || !teamById.has(r.teamId)) continue;
      const owner = userById.get(r.uid);
      if (!owner || owner.shadowBanned === true) continue;
      if (owner.teamId !== r.teamId) continue;            // 이적·탈퇴 기록 제외
      const s = teamStats.get(r.teamId);
      if (!s) continue;
      s.totalScore += Number(r.score) || 0;
      if ((Number(r.score) || 0) > 0) s.scoredUids.add(r.uid);
    }
    const teams = data.teams.map(t => {
      const s = teamStats.get(t.id) || { memberCount: 0, totalScore: 0, scoredUids: new Set() };
      const avgScore = s.memberCount > 0 ? round1(s.totalScore / s.memberCount) : 0;
      return {
        id: t.id, name: t.name, region: t.region || '',
        memberCount: s.memberCount, activeScorers: s.scoredUids.size,
        totalScore: s.totalScore, avgScore,
        official: s.memberCount >= MIN_TEAM_MEMBERS,   // 공식 순위는 3명 이상 활성 팀만
        isMine: !!(data.myProfile && data.myProfile.teamId === t.id),
      };
    });
    teams.sort((a, b) => (Number(b.official) - Number(a.official)) || (b.totalScore - a.totalScore) || (b.avgScore - a.avgScore) || a.name.localeCompare(b.name, 'ko'));
    let rank = 0;
    teams.forEach(t => { if (t.official) t.rank = ++rank; });
    const myTeamId = data.myProfile ? (data.myProfile.teamId || null) : null;
    const myTeamRows = myTeamId ? overall.filter(r => r.teamId === myTeamId).map((r, i) => Object.assign({}, r, { teamRank: i + 1 })) : [];
    const myRow = overall.find(r => r.isMe) || null;
    return { overall, teams, myTeamId, myTeamRows, myRow, minTeamMembers: MIN_TEAM_MEMBERS };
  }

  async function loadRanking() {
    const data = await fetchRankData();
    return computeRankings(data);
  }
  async function loadOverallRanking() {
    return (await loadRanking()).overall;
  }
  async function loadTeamRanking() {
    const r = await loadRanking();
    return { teams: r.teams, myTeamId: r.myTeamId, myTeamRows: r.myTeamRows, minTeamMembers: r.minTeamMembers };
  }

  // ───────────────────────── 기록 ─────────────────────────
  function mapRecordDoc(d) {
    const r = d.data();
    return Object.assign({ id: d.id }, r, {
      recordedAt: tsToDate(r.recordedAt), createdAt: tsToDate(r.createdAt),
      flags: Array.isArray(r.flags) ? r.flags : [],
    });
  }

  async function loadMyRecords() {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const snap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'records'), sdk.where('uid', '==', uid)));
    const rows = snap.docs.map(mapRecordDoc);
    rows.sort((a, b) => ((b.recordedAt ? b.recordedAt.getTime() : 0) - (a.recordedAt ? a.recordedAt.getTime() : 0)));
    return rows;
  }

  async function loadAllRecords() {
    // 신고 화면 등에서 쓰는 공개 목록(검증 기록만)
    const sdk = await loadSdk();
    await ensureAuth();
    const snap = await sdk.getDocs(sdk.query(sdk.collection(_db, 'records'), sdk.where('verifyStatus', '==', 'verified')));
    return snap.docs.map(mapRecordDoc).sort((a, b) => ((b.recordedAt ? b.recordedAt.getTime() : 0) - (a.recordedAt ? a.recordedAt.getTime() : 0)));
  }

  function normalizeRecordedAt(dt) {
    let d = dt == null ? new Date() : (dt instanceof Date ? dt : new Date(dt));
    if (isNaN(d.getTime())) d = new Date();
    const now = Date.now();
    // 규칙: 2020-01-01 이후 ~ 현재+10분 이하 (초과분은 now 로 보정 — pending_review 플래그는 그대로 유지)
    if (d.getTime() > now + GPX_FUTURE_TOLERANCE_MS || d.getTime() < Date.UTC(2020, 0, 2)) d = new Date(now);
    return d;
  }

  /** ① 수동 입력 — 개인 일지 전용 (랭킹 제외: manual_only, score 0) */
  async function submitManualRecord(input) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const profile = await getMyProfile();
    if (!profile) throw extError('no_profile', '먼저 내 프로필을 저장해 주세요');
    const sport = String(input.sport || profile.sport || 'swim');
    if (!SPORTS[sport]) throw extError('invalid_sport', '종목이 올바르지 않아요');
    const beach = String(input.beach || '').trim().slice(0, 30) || '해운대';
    const distanceM = Math.min(50000, Math.max(0, Math.round(Number(input.distanceM) || 0)));
    const durationSec = Math.min(43200, Math.max(0, Math.round(Number(input.durationSec) || 0)));
    let avgHr = input.avgHr == null || input.avgHr === '' ? null : Math.round(Number(input.avgHr));
    if (avgHr != null && (!isFinite(avgHr) || avgHr < 30 || avgHr > 250)) avgHr = null;
    const data = {
      uid, teamId: profile.teamId || null, sport, beach,
      distanceM, durationSec, avgHr,
      source: 'manual', fileHash: null, flags: [],
      verifyStatus: 'manual_only', score: 0, flagCount: 0,
      recordedAt: sdk.Timestamp.fromDate(normalizeRecordedAt(input.recordedAt)),
      createdAt: sdk.serverTimestamp(),
    };
    if (input.testOnly === true) data.testOnly = true;
    const ref = sdk.doc(sdk.collection(_db, 'records'));
    await sdk.setDoc(ref, data);
    return { recordId: ref.id, verifyStatus: 'manual_only', score: 0, flags: [] };
  }

  /**
   * ② GPX 기록 — fileHash(64 hex) 전역 중복 차단 + 이상치 판정 + 원자적 쓰기
   * input: { fileHash, sport, beach, distanceM, durationSec, avgHr, flags, recordedAt, testOnly }
   * flags: 문자열 코드 배열 또는 { code, text } 배열
   */
  async function submitGpxRecord(input) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const profile = await getMyProfile();
    if (!profile) throw extError('no_profile', '먼저 내 프로필을 저장해 주세요');
    const hash = String(input.fileHash || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw extError('invalid_hash', 'GPX 파일 해시(SHA-256 64자)가 올바르지 않아요');
    const sport = String(input.sport || profile.sport || 'swim');
    if (!SPORTS[sport]) throw extError('invalid_sport', '종목이 올바르지 않아요');
    const beach = String(input.beach || '').trim().slice(0, 30) || '해운대';

    // 중복 사전 확인(친절한 안내용 — 최종 차단은 규칙의 file_hashes create 가 한다)
    const hRef = sdk.doc(_db, 'file_hashes', hash);
    const hSnap = await sdk.getDoc(hRef);
    if (hSnap.exists()) throw extError('duplicate_gpx', '이미 등록된 동일한 GPX 파일입니다 (중복 차단)');

    let distanceM = Math.round(Number(input.distanceM) || 0);
    let durationSec = Math.round(Number(input.durationSec) || 0);
    const codes = normalizeFlags(input.flags);
    let clamped = false;
    if (distanceM > 50000) { distanceM = 50000; clamped = true; }
    if (distanceM < 0) { distanceM = 0; clamped = true; }
    if (durationSec > 43200) { durationSec = 43200; clamped = true; }
    if (durationSec < 0) { durationSec = 0; clamped = true; }
    if (clamped && !codes.includes('out_of_range')) codes.push('out_of_range');
    const avgSpeed = durationSec > 0 ? (distanceM / 1000) / (durationSec / 3600) : Infinity;
    if (!codes.includes('speed_strong') && avgSpeed > GPX_SPEED_SUP_MAX) codes.push('speed_strong');
    if (!codes.includes('speed_check') && avgSpeed > GPX_SPEED_SWIM_MAX && !codes.includes('speed_strong')) codes.push('speed_check');
    if (codes.length === 0 && (distanceM < 1 || durationSec < 60)) codes.push('too_short');
    // 규칙의 서버측 절대 상한(평균 8km/h) — 이상치 코드가 빠져 있어도 여기서 격리 방향으로만 보정
    if (codes.length === 0 && avgSpeed > VERIFIED_MAX_SPEED_KMH) codes.push('speed_check');

    let avgHr = input.avgHr == null || input.avgHr === '' ? null : Math.round(Number(input.avgHr));
    if (avgHr != null && (!isFinite(avgHr) || avgHr < 30 || avgHr > 250)) avgHr = null;

    const quarantined = codes.length > 0;
    const verifyStatus = quarantined ? 'pending_review' : 'verified';
    const score = verifyStatus === 'verified' ? scoreForDistance(distanceM) : 0;

    const recRef = sdk.doc(sdk.collection(_db, 'records'));
    const record = {
      uid, teamId: profile.teamId || null, sport, beach,
      distanceM, durationSec, avgHr,
      source: 'gpx', fileHash: hash, flags: codes,
      verifyStatus, score, flagCount: 0,
      recordedAt: sdk.Timestamp.fromDate(normalizeRecordedAt(input.recordedAt)),
      createdAt: sdk.serverTimestamp(),
    };
    if (input.testOnly === true) record.testOnly = true;

    const batch = sdk.writeBatch(_db);
    batch.set(recRef, record);
    batch.set(hRef, { uid, recordId: recRef.id, createdAt: sdk.serverTimestamp() });
    let cacheUpdated = false;
    if (verifyStatus === 'verified' && score > 0) {
      batch.update(sdk.doc(_db, 'users', uid), {
        totalVerifiedScore: (Number(profile.totalVerifiedScore) || 0) + score,
        verifiedCount: (Number(profile.verifiedCount) || 0) + 1,
        lastRecordId: recRef.id,
        updatedAt: sdk.serverTimestamp(),
      });
      cacheUpdated = true;
    }
    try {
      await batch.commit();
    } catch (e) {
      const code = (e && e.code) || '';
      if (code === 'permission-denied') {
        // 경합 중복 등으로 규칙에 막힌 경우 — 해시 존재 여부를 다시 확인해 안내
        try {
          const again = await sdk.getDoc(hRef);
          if (again.exists()) throw extError('duplicate_gpx', '이미 등록된 동일한 GPX 파일입니다 (중복 차단)');
        } catch (inner) { if (inner && inner.code === 'duplicate_gpx') throw inner; }
        throw extError('rule_denied', '기록이 서버 규칙에 의해 거부되었어요 (값 형식·물리 상한 확인)');
      }
      if (code === 'already-exists') throw extError('duplicate_gpx', '이미 등록된 동일한 GPX 파일입니다 (중복 차단)');
      throw e;
    }
    return { recordId: recRef.id, verifyStatus, score, flags: codes, avgSpeedKmh: isFinite(avgSpeed) ? round1(avgSpeed) : null, cacheUpdated };
  }

  /** ③ 이상 신고 — 1인 1회. 3건째에 자동 pending_review 격리(score 0) */
  async function reportRecord(recordId, reason) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const rid = String(recordId || '');
    const why = String(reason || '').trim().slice(0, 200) || '이상 기록 신고';
    if (why.length < 2) throw extError('invalid_reason', '신고 사유를 선택해 주세요');
    const recRef = sdk.doc(_db, 'records', rid);
    const repRef = sdk.doc(_db, 'reports', rid + '_' + uid);
    const [recSnap, repSnap] = await Promise.all([sdk.getDoc(recRef), sdk.getDoc(repRef)]);
    if (!recSnap.exists()) throw extError('not_found', '신고할 기록을 찾을 수 없어요');
    const rec = recSnap.data();
    if (rec.uid === uid) throw extError('own_record', '본인 기록은 신고할 수 없어요');
    if (repSnap.exists()) throw extError('already_reported', '이미 신고한 기록이에요');
    if (!['verified', 'pending_review'].includes(rec.verifyStatus)) throw extError('not_reportable', '신고할 수 있는 상태의 기록이 아니에요');
    const nextFlags = (Number(rec.flagCount) || 0) + 1;
    const quarantine = nextFlags >= 3;
    const batch = sdk.writeBatch(_db);
    batch.set(repRef, { recordId: rid, reporterUid: uid, reason: why, createdAt: sdk.serverTimestamp() });
    batch.update(recRef, {
      flagCount: nextFlags,
      verifyStatus: quarantine ? 'pending_review' : rec.verifyStatus,
      score: quarantine ? 0 : rec.score,
    });
    await batch.commit();
    return { recordId: rid, flagCount: nextFlags, quarantined: quarantine };
  }

  /** 내 기록 삭제 (삭제권) — 연결된 해시도 함께 제거 */
  async function deleteMyRecord(record) {
    const sdk = await loadSdk();
    const uid = await currentUid();
    const recId = typeof record === 'string' ? record : record.id;
    const recRef = sdk.doc(_db, 'records', recId);
    const snap = await sdk.getDoc(recRef);
    if (snap.exists() && snap.data().uid !== uid) throw extError('not_owner', '본인 기록만 삭제할 수 있어요');
    const hash = snap.exists() ? snap.data().fileHash : (record && record.fileHash) || null;
    if (snap.exists()) await sdk.deleteDoc(recRef);
    if (hash) {
      try {
        const hRef = sdk.doc(_db, 'file_hashes', hash);
        const h = await sdk.getDoc(hRef);
        if (h.exists() && h.data().uid === uid && h.data().recordId === recId) await sdk.deleteDoc(hRef);
      } catch (e) { /* ignore */ }
    }
    try { await healMyTotals(); } catch (e) { /* ignore */ }
    return { ok: true, recordId: recId };
  }

  // ───────────────────── GPX 파싱 · SHA-256 · 이상치 판정 ─────────────────────
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371.0088;
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  async function sha256Hex(arrayBuffer) {
    if (!global.crypto || !global.crypto.subtle) throw extError('no_subtle', '이 환경에서는 SHA-256 을 계산할 수 없어요');
    const buf = await global.crypto.subtle.digest('SHA-256', arrayBuffer);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /** 본앱 evaluateGpxVerification 과 같은 기준의 이상치 판정 */
  function evaluateGpxFlags(t, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const out = [];
    const dur = (t.durationSec != null && isFinite(Number(t.durationSec))) ? Number(t.durationSec) : null;
    const distKm = Number(t.distKm) || 0;
    let avgSpeed = null;
    if (dur != null && dur > 0) avgSpeed = distKm / (dur / 3600);
    else if (dur === 0 && distKm > 0) avgSpeed = Infinity;
    if (avgSpeed != null && avgSpeed > GPX_SPEED_SUP_MAX) {
      out.push({ code: 'speed_strong', level: 'strong', text: RANKING_FLAG_TEXT.speed_strong });
    } else if (avgSpeed != null && avgSpeed > GPX_SPEED_SWIM_MAX) {
      out.push({ code: 'speed_check', level: 'warn', text: RANKING_FLAG_TEXT.speed_check });
    }
    const startTs = t.startTs != null ? Number(t.startTs) : null;
    const endTs = t.endTs != null ? Number(t.endTs) : startTs;
    if ((startTs != null && startTs > now + GPX_FUTURE_TOLERANCE_MS) || (endTs != null && endTs > now + GPX_FUTURE_TOLERANCE_MS)) {
      out.push({ code: 'future_time', level: 'warn', text: RANKING_FLAG_TEXT.future_time });
    }
    if (t.firstTs != null && t.lastTs != null && Number(t.lastTs) < Number(t.firstTs)) {
      out.push({ code: 'time_reverse', level: 'warn', text: RANKING_FLAG_TEXT.time_reverse });
    }
    const hrCount = Number(t.hrCount) || 0;
    if (hrCount >= GPX_HR_STATIC_MIN_SAMPLES && t.minHr != null && t.maxHr != null && Number(t.maxHr) - Number(t.minHr) === 0) {
      out.push({ code: 'hr_static', level: 'warn', text: RANKING_FLAG_TEXT.hr_static });
    }
    return { flags: out, avgSpeedKmh: (avgSpeed != null && isFinite(avgSpeed)) ? round1(avgSpeed) : null };
  }

  /** GPX 텍스트 파싱 → 기록 후보 + 이상치 플래그 (프로토타입용 경량 파서, 본앱 parseGpxText 와 같은 산식) */
  function parseGpxAndVerify(text, fileName) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(text || ''), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw extError('invalid_gpx', 'GPX 파일을 읽을 수 없어요 (XML 형식 오류)');
    const all = doc.getElementsByTagName('*');
    const pts = [];
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const ln = (el.localName || el.nodeName || '').toLowerCase();
      if (ln !== 'trkpt') continue;
      const lat = Number(el.getAttribute('lat')), lon = Number(el.getAttribute('lon'));
      if (!isFinite(lat) || !isFinite(lon)) continue;
      let ts = null, hr = null;
      for (let c = 0; c < el.children.length; c++) {
        const ch = el.children[c];
        const cl = (ch.localName || ch.nodeName || '').toLowerCase();
        if (cl === 'time') { const v = Date.parse(String(ch.textContent || '').trim()); if (isFinite(v)) ts = v; }
        else if (cl === 'hr' || cl === 'heartrate') { const v = Number(String(ch.textContent || '').trim()); if (isFinite(v) && v > 0) hr = v; }
      }
      if (hr == null) {
        // Garmin·Apple 등은 <extensions><TrackPointExtension><hr> 안에 심박을 넣는다
        const desc = el.getElementsByTagName('*');
        for (let c = 0; c < desc.length; c++) {
          const cl = (desc[c].localName || desc[c].nodeName || '').toLowerCase();
          if (cl === 'hr' || cl === 'heartrate') { const v = Number(String(desc[c].textContent || '').trim()); if (isFinite(v) && v > 0) { hr = v; break; } }
        }
      }
      pts.push({ lat, lng: lon, ts, hr });
    }
    if (pts.length < 2) throw extError('invalid_gpx', 'GPX 파일에 경로 점(trkpt)이 2개 미만이에요');
    let distKm = 0;
    for (let i = 1; i < pts.length; i++) distKm += haversineKm(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    let firstTs = null, lastTs = null;
    for (const p of pts) { if (p.ts == null) continue; if (firstTs == null) firstTs = p.ts; lastTs = p.ts; }
    const startTs = firstTs, endTs = lastTs;
    const durationSec = (startTs != null && endTs != null && endTs >= startTs) ? Math.round((endTs - startTs) / 1000) : null;
    let hrSum = 0, hrCount = 0, minHr = null, maxHr = null;
    for (const p of pts) {
      if (p.hr == null) continue;
      hrSum += p.hr; hrCount += 1;
      if (minHr == null || p.hr < minHr) minHr = p.hr;
      if (maxHr == null || p.hr > maxHr) maxHr = p.hr;
    }
    const avgHr = hrCount ? Math.round(hrSum / hrCount) : null;
    const track = {
      name: String(fileName || 'watch.gpx').replace(/\.gpx$/i, ''),
      distKm: Math.round(distKm * 100) / 100,
      distanceM: Math.round(distKm * 1000),
      durationSec: durationSec == null ? 0 : durationSec,
      startTs, endTs, firstTs, lastTs, hrCount, minHr, maxHr, avgHr,
      rawCount: pts.length,
    };
    const v = evaluateGpxFlags(track, Date.now());
    return Object.assign(track, {
      flags: v.flags, flagsCodes: v.flags.map(f => f.code),
      avgSpeedKmh: v.avgSpeedKmh,
      verifyStatus: v.flags.length ? 'pending_review' : 'verified',
      score: v.flags.length ? 0 : scoreForDistance(track.distanceM),
      recordedAt: startTs != null ? new Date(startTs) : new Date(),
    });
  }

  global.IpsujeonRanking = {
    // 정책 상수
    SPORTS, SCORE_UNIT_M, MIN_TEAM_MEMBERS, VERIFIED_MAX_SPEED_KMH, GPX_SPEED_SWIM_MAX, GPX_SPEED_SUP_MAX, RANKING_FLAG_TEXT,
    // 초기화·인증
    init, ensureAuth, currentUid,
    // 프로필
    getMyProfile, saveProfile, healMyTotals, deleteAllMyData, deleteMyAuthAccount,
    // 팀
    listActiveTeams, requestTeam, myTeamRequests, withdrawTeamRequest, normalizeTeamName,
    // 순위
    computeRankings, loadRanking, loadOverallRanking, loadTeamRanking,
    // 기록
    loadMyRecords, loadAllRecords, submitManualRecord, submitGpxRecord, reportRecord, deleteMyRecord,
    // GPX
    parseGpxAndVerify, evaluateGpxFlags, sha256Hex, scoreForDistance,
  };
})(typeof window !== 'undefined' ? window : globalThis);
