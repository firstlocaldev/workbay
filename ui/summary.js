'use strict';

// Сводка окна: пилюли в шапке (сколько профилей работает, сколько всего, место на диске) и приборы-кольца
// (профили, память, ядра) с графиком за время, пока окно открыто. Значения только настоящие: из состояния и списка дисков.
// Нет данных — прочерк и пустое кольцо. Тексты вставляются через textContent.

(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const HISTORY = 40;            // точек графика (опрос раз в 1–3 секунды: это около двух минут)
  const SPARK_W = 100;
  const SPARK_H = 30;
  const RING_R = 18;
  const NO_VALUE = '—';
  const WARM_SHARE = 0.75;       // кольцо желтеет, когда занято больше этой доли
  const HOT_SHARE = 0.92;
  const MB_PER_GB = 1024;

  const $ = (id) => document.getElementById(id);
  const svg = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
    return node;
  };
  const text = (tag, className, value) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    return node;
  };

  const GAUGES = [
    { key: 'profiles', label: 'Профили', spark: true },
    { key: 'memory', label: 'Память: занято профилями', spark: true },
    { key: 'cores', label: 'Ядра', spark: true },
  ];
  const gauges = {};

  function buildGauge(def) {
    const node = document.createElement('div');
    node.className = 'gauge';
    node.dataset.level = 'none';
    node.style.setProperty('--v', '0');
    const ring = svg('svg', { class: 'gauge-ring', viewBox: '0 0 44 44', 'aria-hidden': 'true' });
    ring.append(svg('circle', { class: 'tr', cx: 22, cy: 22, r: RING_R, pathLength: 100 }), svg('circle', { class: 'fg', cx: 22, cy: 22, r: RING_R, pathLength: 100 }));
    const value = text('b', 'gauge-n', NO_VALUE);
    const spark = svg('svg', { class: 'gauge-spark', viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const line = svg('polyline', {});
    spark.append(line);
    node.append(ring, text('span', 'gauge-l', def.label), value, spark);
    $('gauges').append(node);
    return { node, value, line, history: [] };
  }

  function drawSpark(gauge) {
    const points = gauge.history;
    if (points.length < 2) {
      gauge.line.setAttribute('points', '');
      return;
    }
    gauge.line.setAttribute('points', points.map((share, i) => {
      const x = SPARK_W - (points.length - 1 - i) * SPARK_W / (HISTORY - 1);
      const y = SPARK_H - 3 - share * (SPARK_H - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' '));
  }

  /** share — доля 0..1 или null (нет данных); label — подпись внутри. */
  function setGauge(key, share, label, forcedLevel) {
    const gauge = gauges[key];
    if (!gauge) return;
    if (share === null) {
      gauge.node.dataset.level = 'none';
      gauge.node.style.setProperty('--v', '0');
      gauge.value.textContent = NO_VALUE;
      return;
    }
    const clamped = Math.min(1, Math.max(0, share));
    gauge.node.style.setProperty('--v', clamped.toFixed(3));
    gauge.node.dataset.level = forcedLevel || (clamped >= HOT_SHARE ? 'hot' : clamped >= WARM_SHARE ? 'warm' : 'ok');
    gauge.value.textContent = label;
    gauge.history.push(clamped);
    if (gauge.history.length > HISTORY) gauge.history.shift();
    drawSpark(gauge);
  }

  // Подписи плашек: «0 из 24 ГБ», «0 из 14», «0 из 3». ГБ — целые.
  const gbText = (mb) => String(Math.round(mb / MB_PER_GB));
  const memoryText = (runningMb, budgetMb) => `${gbText(runningMb)} из ${gbText(budgetMb)} ГБ`;
  const countText = (used, total) => `${used} из ${total}`;

  function setPills(profiles) {
    const running = profiles.filter((profile) => profile.state === 'running').length;
    $('hs-run-n').textContent = String(running);
    $('hs-run-dot').className = 'd ' + (running > 0 ? 'ok pulse' : 'off');
    $('hs-all-n').textContent = String(profiles.length);
  }

  /** Состояние с сервера (то же, что рисует окно). */
  function render(state) {
    if (!state || state.fatal !== null || !Array.isArray(state.profiles)) return;
    if (Object.keys(gauges).length === 0) for (const def of GAUGES) gauges[def.key] = buildGauge(def);
    const profiles = state.profiles;
    setPills(profiles);
    const running = profiles.filter((profile) => profile.state === 'running');
    setGauge('profiles', profiles.length > 0 ? running.length / profiles.length : null, countText(running.length, profiles.length));

    const resources = state.resources;
    if (!resources || !resources.memory || !resources.limits) {
      setGauge('memory', null, '');
      setGauge('cores', null, '');
      return;
    }
    const budgetMb = resources.memory.budgetMb;
    setGauge('memory', budgetMb > 0 ? resources.memory.runningMb / budgetMb : null, memoryText(resources.memory.runningMb, budgetMb), resources.memory.warning ? 'hot' : '');
    const maxCores = resources.limits.cpus.max;
    const usedCores = running.reduce((sum, profile) => sum + profile.cpus, 0);
    setGauge('cores', maxCores > 0 ? usedCores / maxCores : null, countText(usedCores, maxCores));
  }

  /** Свободное место на диске, где создаются профили (список дисков приходит с сервера). Нет данных — пилюля скрыта. */
  function setDisk(drive) {
    const pill = $('hs-disk');
    if (!drive) {
      pill.hidden = true;
      return;
    }
    $('hs-disk-n').textContent = `${drive.letter}: ${drive.freeGb} `;
    pill.hidden = false;
  }

  globalThis.workbaySummary = { render, setDisk, memoryText, countText };
})();
