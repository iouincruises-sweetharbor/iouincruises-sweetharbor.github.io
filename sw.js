/* 입수전 - 바다수영·서핑·SUP · 최소 서비스 워커 (2026-12-30 · Web Share Target + 기종별 3초 가이드)
 * - POST /share-target: 운동앱 「공유 → 입수전」으로 넘어온 .gpx 를 임시 캐시(ipsujeon-share-v1)에 넣고
 *   /?tab=timer&shared=1 로 303 리다이렉트 (페이지가 꺼내 기존 GPX 파이프라인에 통과 → 임시 캐시 삭제)
 * - HTML/문서: 네트워크 우선 → 실패 시 캐시 폴백 (매일 갱신되는 실측 데이터가 바로 반영되도록)
 * - 같은 출처 이미지·아이콘·랭킹 모듈: 캐시 우선 → 없으면 네트워크 후 캐시 저장
 * - 외부 출처(쿠팡·지도·OpenStreetMap·Firebase 등) 요청은 가로채지 않음
 */
const CACHE_NAME = "ipsujeon-shell-v24";
const SHARE_CACHE_NAME = "ipsujeon-share-v1";
const SHARE_CACHE_URL = "/__ipsujeon_shared_gpx__";
const SHARE_MAX_BYTES = 8 * 1024 * 1024;

const SHELL = [
  "index.html",
  "firebase-config.js",
  "ranking-module.js",
  "privacy.html",
  "terms.html",
  "delete-account.html",
  "manifest.json",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-512-maskable.png",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png",
  "assets/mascot.png",
  "assets/backdrops/e3.jpg",
  "assets/leaflet/leaflet.js",
  "assets/leaflet/leaflet.css",
  "assets/gear/antifog.png",
  "assets/gear/boots.png",
  "assets/gear/buoy.png",
  "assets/gear/drybag.png",
  "assets/gear/gloves.png",
  "assets/gear/leash.png",
  "assets/gear/lifejacket-auto.png",
  "assets/gear/lifejacket-belt.png",
  "assets/gear/phonecase.png",
  "assets/gear/poncho-micro.png",
  "assets/gear/poncho-surf.png",
  "assets/gear/rashguard.png",
  "assets/gear/towel.png",
  "assets/gear/wax-cold.png",
  "assets/gear/wax-cool.png",
  "assets/gear/wetsuit.png",
  "assets/local/gmap-haeundae-food.jpg",
  "assets/local/gmap-haeundae-stay.jpg",
  "assets/local/gmap-haeundae-park.jpg",
  "assets/local/gmap-gwangan-food.jpg",
  "assets/local/gmap-gwangan-stay.jpg",
  "assets/local/gmap-gwangan-park.jpg",
  "assets/local/gmap-songjeong-food.jpg",
  "assets/local/gmap-songjeong-stay.jpg",
  "assets/local/gmap-songjeong-park.jpg",
  "assets/local/gmap-dadaepo-food.jpg",
  "assets/local/gmap-dadaepo-stay.jpg",
  "assets/local/gmap-dadaepo-park.jpg",
  "assets/local/gmap-ilgwang-food.jpg",
  "assets/local/gmap-ilgwang-stay.jpg",
  "assets/local/gmap-ilgwang-park.jpg",
  "assets/local/gmap-imnang-food.jpg",
  "assets/local/gmap-imnang-stay.jpg",
  "assets/local/gmap-imnang-park.jpg",
  "assets/local/gmap-jinha-food.jpg",
  "assets/local/gmap-jinha-stay.jpg",
  "assets/local/gmap-jinha-park.jpg",
  "assets/local/gmap-gyeongpo-food.jpg",
  "assets/local/gmap-gyeongpo-stay.jpg",
  "assets/local/gmap-gyeongpo-park.jpg",
  "assets/local/gmap-sokcho-food.jpg",
  "assets/local/gmap-sokcho-stay.jpg",
  "assets/local/gmap-sokcho-park.jpg",
  "assets/local/gmap-sangju-food.jpg",
  "assets/local/gmap-sangju-stay.jpg",
  "assets/local/gmap-sangju-park.jpg",
  "assets/local/gmap-yeosu-food.jpg",
  "assets/local/gmap-yeosu-stay.jpg",
  "assets/local/gmap-yeosu-park.jpg",
  "assets/local/gmap-daecheon-food.jpg",
  "assets/local/gmap-daecheon-stay.jpg",
  "assets/local/gmap-daecheon-park.jpg",
  "assets/local/gmap-eulwangni-food.jpg",
  "assets/local/gmap-eulwangni-stay.jpg",
  "assets/local/gmap-eulwangni-park.jpg",
  "assets/local/gmap-hamdeok-food.jpg",
  "assets/local/gmap-hamdeok-stay.jpg",
  "assets/local/gmap-hamdeok-park.jpg",
  "assets/local/gmap-hyeopjae-food.jpg",
  "assets/local/gmap-hyeopjae-stay.jpg",
  "assets/local/gmap-hyeopjae-park.jpg",
  "local-festival.jpg",
  "local-gov24.jpg",
  "local-travel.jpg",
  "overseas-cebu.jpg",
  "overseas-danang.jpg",
  "overseas-esim.jpg",
  "overseas-okinawa.jpg",
  "overseas-tsushima.jpg",
  "timeline-mermaid.jpg",
  "watch-apple.jpg",
  "watch-galaxy.jpg",
  "watch-garmin.jpg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 📤 Web Share Target — 운동앱 「공유 → 입수전」으로 넘어온 .gpx 를 임시 캐시에 저장 후 타이머 탭으로 303
function shareTargetRedirect(flag) {
  return Response.redirect(new URL("/?tab=timer&shared=" + flag, self.location.origin).href, 303);
}

async function handleShareTarget(request) {
  try {
    const form = await request.formData();
    let file = null;
    try { file = form.get("gpx"); } catch (e) { file = null; }
    // 파일 대신 문자열/없음으로 넘어오면 오류 없이 빈 공유로 안내
    if (file && typeof file === "object" && typeof file.arrayBuffer === "function" && file.size > 0 && file.size <= SHARE_MAX_BYTES) {
      const buf = await file.arrayBuffer();
      const name = encodeURIComponent(String(file.name || "shared.gpx").slice(0, 120)).slice(0, 300);
      const cache = await caches.open(SHARE_CACHE_NAME);
      await cache.put(
        new Request(new URL(SHARE_CACHE_URL, self.location.origin).href),
        new Response(buf, {
          headers: {
            "content-type": "application/octet-stream",
            "x-ipsujeon-filename": name
          }
        })
      );
      return shareTargetRedirect("1");
    }
  } catch (e) {}
  return shareTargetRedirect("empty");
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 외부 서비스는 브라우저 기본 처리

  // 📤 공유 대상: POST /share-target (또는 .../share-target) — multipart .gpx 수신
  if (req.method === "POST" && (url.pathname === "/share-target" || url.pathname.endsWith("/share-target"))) {
    event.respondWith(handleShareTarget(req));
    return;
  }

  if (req.method !== "GET") return;

  // 문서(HTML): 네트워크 우선 → 오프라인일 때만 캐시
  if (req.mode === "navigate" || (req.headers.get("accept") || "").includes("text/html")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match("index.html")))
    );
    return;
  }

  // 이미지·아이콘 등: 캐시 우선(stale-while-revalidate 느낌으로 백그라운드 갱신은 생략)
  event.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
