/* Spartan Rush — endless obstacle runner (vanilla JS, zero deps) */
(() => {
  const cv = document.getElementById('game');
  const cx = cv.getContext('2d');
  const W = cv.width, H = cv.height, GROUND = 260;

  const TIERS = [
    { name: 'Sprint', at: 0,     bg: '#223044', speedMul: 1.0 },
    { name: 'Super',  at: 5000,  bg: '#2b3a2e', speedMul: 1.25 },
    { name: 'Beast',  at: 10000, bg: '#3a2630', speedMul: 1.55 },
  ];

  // type: required action, geometry (w,h above ground; wire hangs overhead)
  const OBSTACLES = {
    fire:     { act: 'jump',  w: 36,  h: 36, emoji: '🔥', tier: 0 },
    wall:     { act: 'jump',  w: 24,  h: 62, emoji: '🧱', tier: 0 },
    wire:     { act: 'crawl', w: 100, h: 0,  emoji: '🪢', tier: 0, gap: 34 },
    mud:      { act: 'jump',  w: 110, h: 14, emoji: '💧', tier: 1 },
    slipwall: { act: 'jump',  w: 30,  h: 80, emoji: '🛝', tier: 1 },
    spear:    { act: 'tap',   w: 40,  h: 56, emoji: '🎯', tier: 2 },
  };
  const SPEAR_RANGE = 300; // px before player where a spear throw counts

  const M_PER_PX = 0.25, BASE_SPEED = 330, GRAV = 2300, JUMP_V = -840;
  const BURPEE_TIME = 3, BURPEES_PER_MISS = 5, STAM_PER_MISS = 20;

  let st; // game state
  function reset() {
    st = {
      running: false, t: 0, dist: 0, speed: BASE_SPEED, tier: 0,
      burpees: 0, stamina: 100, burpeeT: 0, trifecta: false,
      py: GROUND, vy: 0, crawling: false, airborne: false,
      obstacles: [], spawnIn: 1.5, banner: null, bannerT: 0, cleared: 0,
    };
  }
  reset();

  // ---------- input ----------
  const keys = { down: false };
  function actionPress() {       // jump OR spear throw
    if (!st.running || st.burpeeT > 0) return;
    const sp = st.obstacles.find(o => o.type === 'spear' && !o.done &&
      o.x - PX < SPEAR_RANGE && o.x + OBSTACLES.spear.w > PX);
    if (sp) { sp.done = 'hit'; st.cleared++; flash('SPEAR HIT! 🎯'); return; }
    if (!st.airborne) { st.vy = JUMP_V; st.airborne = true; }
  }
  addEventListener('keydown', e => {
    if (e.code === 'Space' || e.code === 'ArrowUp') { e.preventDefault(); actionPress(); }
    if (e.code === 'ArrowDown') { e.preventDefault(); keys.down = true; }
  });
  addEventListener('keyup', e => { if (e.code === 'ArrowDown') keys.down = false; });
  cv.addEventListener('touchstart', e => {
    e.preventDefault();
    const y = e.touches[0].clientY - cv.getBoundingClientRect().top;
    if (y > cv.clientHeight / 2) keys.down = true; else actionPress();
  }, { passive: false });
  cv.addEventListener('touchend', () => { keys.down = false; });

  // ---------- spawning ----------
  function pickType() {
    const pool = Object.keys(OBSTACLES).filter(k => OBSTACLES[k].tier <= st.tier);
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const PX = 120, PW = 30, PH = 50, PH_CRAWL = 22;

  // ---------- update ----------
  function update(dt) {
    if (!st.running) return;
    if (st.burpeeT > 0) { st.burpeeT -= dt; return; } // world frozen during burpees

    st.t += dt;
    const tierDef = TIERS[st.tier];
    st.speed = BASE_SPEED * tierDef.speedMul * (1 + Math.min(st.t / 240, 0.3));
    st.dist += st.speed * dt * M_PER_PX;

    // tier progression
    if (st.tier < 2 && st.dist >= TIERS[st.tier + 1].at) {
      st.tier++;
      flash(`${TIERS[st.tier].name.toUpperCase()} TIER! AROO!`);
      if (st.tier === 2) st.trifecta = true; // survived into Beast
    }

    // player physics
    st.crawling = keys.down && !st.airborne;
    if (st.airborne) {
      st.vy += GRAV * dt; st.py += st.vy * dt;
      if (st.py >= GROUND) { st.py = GROUND; st.vy = 0; st.airborne = false; }
    }

    // spawn
    st.spawnIn -= dt;
    if (st.spawnIn <= 0) {
      const type = pickType();
      st.obstacles.push({ type, x: W + 40, done: null });
      st.spawnIn = (1.1 + Math.random() * 1.1) * (BASE_SPEED / st.speed) + (type === 'spear' ? 0.6 : 0);
    }

    // move + collide
    const ph = st.crawling ? PH_CRAWL : PH;
    const pTop = st.py - ph, pBot = st.py;
    for (const o of st.obstacles) {
      o.x -= st.speed * dt;
      const d = OBSTACLES[o.type];
      if (o.done) continue;
      const overl = o.x < PX + PW && o.x + d.w > PX;
      if (o.type === 'spear') {
        if (o.x + d.w < PX) { o.done = 'miss'; penalty('Spear missed!'); }
        continue;
      }
      if (!overl) continue;
      if (d.act === 'crawl') {
        const barY = GROUND - d.gap;
        if (pTop < barY) { o.done = 'miss'; penalty('Caught the wire!'); }
        else if (o.x + d.w < PX + PW + 4) { o.done = 'hit'; st.cleared++; }
      } else { // jump obstacles: AABB vs obstacle box
        const oTop = GROUND - d.h;
        if (pBot > oTop + 2 && pTop < GROUND) { o.done = 'miss'; penalty('Hit the ' + o.type + '!'); }
        else if (o.x + d.w < PX) { o.done = 'hit'; st.cleared++; }
      }
    }
    st.obstacles = st.obstacles.filter(o => o.x > -150);
    if (st.bannerT > 0) st.bannerT -= dt;
  }

  function penalty(msg) {
    st.burpees += BURPEES_PER_MISS;
    st.stamina -= STAM_PER_MISS;
    st.burpeeT = BURPEE_TIME;
    flash(`${msg} +${BURPEES_PER_MISS} burpees 💪`);
    if (st.stamina <= 0) endRace(true);
  }
  function flash(msg) { st.banner = msg; st.bannerT = 2; }

  // ---------- render ----------
  function draw() {
    cx.fillStyle = TIERS[st.tier].bg; cx.fillRect(0, 0, W, H);
    // ground
    cx.fillStyle = '#5a4632'; cx.fillRect(0, GROUND, W, H - GROUND);
    cx.fillStyle = '#6d5740';
    for (let i = 0; i < 12; i++) cx.fillRect(((i * 97 - (st.dist / M_PER_PX * 0.9) % 97) + W) % W, GROUND + 14, 40, 4);

    // obstacles
    cx.textBaseline = 'bottom';
    for (const o of st.obstacles) {
      const d = OBSTACLES[o.type];
      if (o.type === 'wire') {
        cx.strokeStyle = '#ccc'; cx.lineWidth = 3;
        cx.beginPath(); cx.moveTo(o.x, GROUND - d.gap); cx.lineTo(o.x + d.w, GROUND - d.gap); cx.stroke();
        cx.font = '16px serif';
        for (let s = 8; s < d.w; s += 22) cx.fillText('✴️', o.x + s, GROUND - d.gap + 8);
      } else {
        cx.font = `${Math.max(d.h, 30)}px serif`;
        cx.globalAlpha = o.done === 'hit' ? 0.35 : 1;
        cx.fillText(d.emoji, o.x, GROUND + (o.type === 'mud' ? 6 : 0));
        cx.globalAlpha = 1;
      }
      if (o.type === 'spear' && !o.done && o.x - PX < SPEAR_RANGE && o.x > PX) {
        cx.fillStyle = '#f5c542'; cx.font = 'bold 14px sans-serif';
        cx.fillText('PRESS JUMP TO THROW!', o.x - 60, GROUND - 70);
      }
    }

    // player
    cx.font = '44px serif';
    if (st.burpeeT > 0) {
      cx.fillText(Math.floor(st.burpeeT * 4) % 2 ? '🧎' : '🙇', PX - 6, GROUND + 2);
      cx.fillStyle = '#f5c542'; cx.font = 'bold 18px sans-serif';
      cx.fillText(`BURPEES! ${Math.ceil(st.burpeeT)}s`, PX - 30, GROUND - 70);
    } else if (st.crawling) {
      cx.fillText('🤸', PX - 8, GROUND + 4);
    } else {
      cx.fillText('🏃', PX - 8, st.py + 2);
    }

    // banner
    if (st.bannerT > 0 && st.banner) {
      cx.fillStyle = 'rgba(0,0,0,.55)'; cx.fillRect(W / 2 - 180, 30, 360, 36);
      cx.fillStyle = '#f5c542'; cx.font = 'bold 18px sans-serif'; cx.textAlign = 'center';
      cx.fillText(st.banner, W / 2, 56); cx.textAlign = 'left';
    }

    // HUD
    hDist.textContent = `${Math.floor(st.dist)} m`;
    hTier.textContent = TIERS[st.tier].name + (st.trifecta ? ' 🏅' : '');
    hBurp.textContent = st.burpees;
    hStam.textContent = Math.max(0, st.stamina);
  }

  // ---------- loop ----------
  let last = 0;
  function loop(ts) {
    const dt = Math.min((ts - last) / 1000, 0.05); last = ts;
    update(dt); draw(); requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // ---------- overlay / flow ----------
  const overlay = document.getElementById('overlay');
  const ovTitle = document.getElementById('ovTitle');
  const ovStats = document.getElementById('ovStats');
  const nameInput = document.getElementById('nameInput');
  const startBtn = document.getElementById('startBtn');
  const hDist = document.getElementById('hDist'), hTier = document.getElementById('hTier'),
        hBurp = document.getElementById('hBurp'), hStam = document.getElementById('hStam');

  nameInput.value = localStorage.getItem('sr-name') || '';

  startBtn.addEventListener('click', () => {
    const name = (nameInput.value.trim() || 'Spartan').slice(0, 20);
    localStorage.setItem('sr-name', name);
    reset(); st.running = true;
    overlay.classList.add('hidden');
  });
  document.getElementById('endbtn').addEventListener('click', () => { if (st.running) endRace(false); });

  async function endRace(dnf) {
    st.running = false;
    const name = localStorage.getItem('sr-name') || 'Spartan';
    const result = { name, distance: Math.floor(st.dist), tier: TIERS[st.tier].name, trifecta: st.trifecta };
    const pb = Number(localStorage.getItem('sr-pb') || 0);
    if (result.distance > pb) localStorage.setItem('sr-pb', result.distance);
    ovTitle.textContent = dnf ? 'DNF — OUT OF STAMINA 😵' : 'RACE COMPLETE! 🏁';
    ovStats.innerHTML =
      `<b>${result.distance} m</b> · tier <b>${result.tier}</b> · ${st.cleared} obstacles · ${st.burpees} burpees` +
      (st.trifecta ? ' · <span class="badge">TRIFECTA 🏅</span>' : '') +
      `<br/>Personal best: ${Math.max(pb, result.distance)} m`;
    startBtn.textContent = 'Race Again';
    overlay.classList.remove('hidden');
    await submitScore(result);
    loadBoard();
  }

  // ---------- leaderboard ----------
  const list = document.getElementById('boardList');
  const src = document.getElementById('boardSrc');
  async function submitScore(r) {
    try {
      await fetch('/api/scores', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r),
      });
    } catch { /* offline — PB already saved locally */ }
  }
  async function loadBoard() {
    try {
      const res = await fetch('/api/scores');
      if (!res.ok) throw 0;
      const rows = await res.json();
      list.innerHTML = rows.length
        ? rows.map(r => `<li><b>${esc(r.name)}</b> — ${r.distance} m · ${esc(r.tier)}${r.trifecta ? ' 🏅' : ''}</li>`).join('')
        : '<li>No scores yet — be the first Spartan!</li>';
      src.textContent = 'global · Azure Table Storage';
    } catch {
      const pb = localStorage.getItem('sr-pb');
      list.innerHTML = pb
        ? `<li><b>${esc(localStorage.getItem('sr-name') || 'You')}</b> — ${pb} m (personal best)</li>`
        : '<li>offline — play to set a personal best</li>';
      src.textContent = 'offline mode · localStorage';
    }
  }
  function esc(s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }
  loadBoard();
})();
