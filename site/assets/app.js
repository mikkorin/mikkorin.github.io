/**
 * Клиент статической версии «Хоккей на Чемпионате».
 *
 * По умолчанию данные приходят из data/snapshot.json — его собирает
 * scripts/fetch-data.mjs на GitHub Actions. Браузер сам не может ходить на
 * championat.com: страницы не отдают CORS-заголовки, а Rambler Comments
 * принимает запросы только с Origin championat.com.
 *
 * Если перед подключением скрипта задать window.API_BASE (например,
 * https://example.com), клиент переключится на живой бэкенд по маршрутам
 * /api/matches, /api/match/:id, /api/comments/:id — это тот же контракт,
 * что у Mini App. Пустая строка означает «живой API на том же origin».
 */
(function () {
  'use strict';

  var DEFAULT_INTERVAL_MS = 30000;
  var SOON_WINDOW_MS = 60 * 60 * 1000;
  var MOSCOW = 'Europe/Moscow';
  // Несколько запросов подряд с одного адреса сервер пропускает, дальше — пауза.
  // Клиент уважает паузу и не дёргает API, пока тот не истёк.
  var FEED_REUSE_MS = 3000;
  // Живые адреса API: window.API_BASES (массив) или window.API_BASE (строка).
  // Пустой массив → статический снимок. Адреса проверяются по очереди:
  // первым идёт адрес, доступный из России, дальше — запасные.
  var API_BASES = (function () {
    if (typeof window === 'undefined') return [];
    if (Array.isArray(window.API_BASES)) return window.API_BASES.slice();
    if (typeof window.API_BASE === 'string') return [window.API_BASE];
    return [];
  })();
  // 'path' → /api/matches, 'query' → ?route=matches (так работают Yandex Cloud Functions).
  var API_STYLE = (typeof window !== 'undefined' && window.API_STYLE) || 'path';
  var SNAPSHOT_URL = 'data/snapshot.json';
  // Предельное ожидание ответа живого API, мс.
  var API_TIMEOUT_MS = 6000;

  var state = {
    matches: [],
    today: '',
    details: {},
    matchId: null,
    userPickedMatch: false,
    apiIndex: 0,
    feedSupported: true,
    liveBroken: false,
    snapshotMode: false,
    detail: null,
    comments: null,
    generatedAt: null,
    updatedAt: null,
    // До какого момента сервер просит не дёргать API.
    cooldownUntil: 0,
    // Последний ответ feed: два таймера страницы не должны делать два запроса.
    feedCache: null,
    // Запрос feed, который сейчас в полёте: к нему можно присоединиться.
    feedPending: null,
    intervals: {
      broadcast: DEFAULT_INTERVAL_MS,
      comments: DEFAULT_INTERVAL_MS,
    },
    timers: {
      broadcast: null,
      comments: null,
    },
  };

  var el = {
    globalMeta: document.getElementById('global-meta'),
    refreshAll: document.getElementById('refresh-all'),
    matchPicker: document.getElementById('match-picker'),
    matchSelect: document.getElementById('match-select'),
    matchStatus: document.getElementById('match-status'),
    matchLink: document.getElementById('match-link'),
    broadcastBody: document.getElementById('broadcast-body'),
    broadcastFoot: document.getElementById('broadcast-foot'),
    broadcastRefresh: document.getElementById('broadcast-refresh'),
    broadcastInterval: document.getElementById('broadcast-interval'),
    commentsBody: document.getElementById('comments-body'),
    commentsFoot: document.getElementById('comments-foot'),
    commentsRefresh: document.getElementById('comments-refresh'),
    commentsInterval: document.getElementById('comments-interval'),
  };

  /* ------------------------------------------------------------- helpers --- */

  function create(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function clockTime(date) {
    try {
      return new Intl.DateTimeFormat('ru-RU', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: MOSCOW,
      }).format(date);
    } catch (error) {
      return date.toLocaleTimeString('ru-RU');
    }
  }

  /** Подпись со временем обновления; помечает режим снимка и паузу сервера. */
  function metaText() {
    var stamp = clockTime(new Date(state.generatedAt || state.updatedAt || Date.now()));
    var suffix = state.snapshotMode ? ' · снимок' : '';
    if (state.cooldownUntil > Date.now()) {
      suffix += ' · пауза ' + clockTime(new Date(state.cooldownUntil));
    }
    return 'Данные обновлены в ' + stamp + suffix;
  }

  function relative(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var minutes = Math.round((Date.now() - date.getTime()) / 60000);
    if (minutes < 1) return 'только что';
    if (minutes < 60) return minutes + ' мин назад';
    var hours = Math.round(minutes / 60);
    if (hours < 24) return hours + ' ч назад';
    var days = Math.round(hours / 24);
    return days + ' дн назад';
  }

  function setBusy(button, busy) {
    button.classList.toggle('loading', busy);
    button.disabled = busy;
  }

  function showState(node, message, isError) {
    node.textContent = message || '';
    node.classList.toggle('error', Boolean(isError));
    node.hidden = !message;
  }

  function skeleton(node, count) {
    clear(node);
    for (var i = 0; i < count; i += 1) node.appendChild(create('div', 'skeleton'));
  }

  function getJson(url) {
    // Таймаут обязателен: из России домен workers.dev не отвечает, а запрос
    // может висеть вместо того, чтобы отвалиться, — и тогда страница не грузится.
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () {
          controller.abort();
        }, API_TIMEOUT_MS)
      : null;
    var options = { headers: { accept: 'application/json' } };
    if (controller) options.signal = controller.signal;

    return fetch(url, options)
      .then(function (response) {
        return response.json().then(function (payload) {
          if (!response.ok) {
            var error = new Error(payload && payload.message ? payload.message : 'Ошибка запроса');
            error.status = response.status;
            var retryAfter = response.headers.get('retry-after');
            if (retryAfter) error.retryAfter = Number(retryAfter) || 0;
            throw error;
          }
          return payload;
        });
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  /* -------------------------------------------------------------- hockey --- */

  /** Матч ещё не начался, но до старта меньше часа. */
  function startsSoon(match) {
    if (!match || !match.startsAt) return false;
    var diff = new Date(match.startsAt).getTime() - Date.now();
    return diff > 0 && diff <= SOON_WINDOW_MS;
  }

  /** Матч идёт: идёт период, перерыв, буллит, овертайм. */
  function isLiveStatus(status) {
    return /период|тайм|таймаут|буллит|овертайм|перерыв/i.test(status || '');
  }

  function isLive(match) {
    if (!match) return false;
    if (match.live) return true;
    return isLiveStatus(match.status);
  }

  /** Статус матча с учётом окна «скоро начнётся». */
  function statusOf(match) {
    if (!match) return '';
    if (isLive(match)) return match.status || 'Идёт';
    if (startsSoon(match)) return 'Скоро начнется';
    return match.status || '';
  }

  function matchLabel(match) {
    var score = match.score && match.score !== '– : –' ? ' ' + match.score : '';
    var status = statusOf(match);
    return (
      match.date +
      ' ' +
      match.time +
      ' · ' +
      match.home +
      ' — ' +
      match.away +
      score +
      (status ? ' (' + status + ')' : '')
    );
  }

  /** Предпочитает идущий матч, затем ближайший сегодняшний, затем последний. */
  function preferredMatch() {
    var todays = state.matches.filter(function (m) {
      return m.date === state.today;
    });
    var live = todays.filter(isLive);
    if (live.length) return live[0];
    var upcoming = todays.filter(function (m) {
      return !m.played;
    });
    if (upcoming.length) return upcoming[0];
    if (todays.length) return todays[todays.length - 1];
    return state.matches[state.matches.length - 1];
  }

  function currentMatch() {
    for (var i = 0; i < state.matches.length; i += 1) {
      if (state.matches[i].id === state.matchId) return state.matches[i];
    }
    return null;
  }

  /** Сигнатура текущего списка матчей — чтобы не пересобирать select заново. */
  var renderedMatchIds = '';

  function renderMatchOptions() {
    if (!state.matches.length) {
      clear(el.matchSelect);
      var empty = create('option', null, 'Матчи не найдены');
      empty.value = '';
      el.matchSelect.appendChild(empty);
      el.matchSelect.disabled = true;
      renderedMatchIds = '';
      return;
    }

    var resolved =
      state.matchId && state.matches.some(function (m) { return m.id === state.matchId; })
        ? state.matchId
        : preferredMatch().id;
    state.matchId = resolved;

    var signature = state.matches
      .map(function (m) {
        return m.id;
      })
      .join(',');

    if (signature === renderedMatchIds) {
      // Состав матчей не изменился — обновляем подписи на месте, чтобы не сбрасывать выбор.
      for (var i = 0; i < state.matches.length; i += 1) {
        if (el.matchSelect.options[i]) {
          el.matchSelect.options[i].textContent = matchLabel(state.matches[i]);
        }
      }
      el.matchSelect.value = resolved;
      return;
    }

    renderedMatchIds = signature;
    clear(el.matchSelect);
    el.matchSelect.disabled = false;
    state.matches.forEach(function (match) {
      var option = create('option', null, matchLabel(match));
      option.value = match.id;
      el.matchSelect.appendChild(option);
    });
    el.matchSelect.value = resolved;
  }

  /* ----------------------------------------------------------- rendering --- */

  function renderBroadcast() {
    var match = currentMatch();
    var detail = state.detail;
    var body = el.broadcastBody;
    clear(body);

    if (!match) {
      showState(body, 'Матч не выбран', false);
      el.broadcastFoot.textContent = '';
      return;
    }

    if (!detail) {
      var missing = create('p', 'state');
      missing.textContent =
        'Подробности этого матча попадут в следующую сборку. Пока можно смотреть трансляцию на Championat.com.';
      body.appendChild(missing);
    } else {
      var lines = detail.broadcast || [];
      if (!lines.length) {
        var note = create('p', 'state');
        note.textContent = detail.preview
          ? detail.preview
          : 'Текстовая трансляция пока не появилась — трансляция начнётся перед матчем.';
        body.appendChild(note);
      } else {
        lines.forEach(function (line) {
          // Заголовки периодов расширенной трансляции liveresult.ru.
          if (line.header) {
            body.appendChild(create('div', 'line line-header', line.text));
            return;
          }
          var row = create('div', 'line');
          if (line.goal) row.classList.add('line-goal');
          row.appendChild(create('div', 'line-minute', line.minute || ''));
          var lineBody = create('div', 'line-body');
          var text = create('p', 'line-text');
          text.appendChild(document.createTextNode(line.text));
          if (line.score) text.appendChild(create('span', 'line-score', line.score));
          if (line.name) text.appendChild(create('span', 'line-score', line.name));
          lineBody.appendChild(text);
          row.appendChild(lineBody);
          body.appendChild(row);
        });
      }
    }

    // Статус со страницы матча точнее, чем в списке: там «1-й период», «2-й период»,
    // «Овертайм», а в списке — только «Не начался» или «Завершён».
    var status = (detail && detail.status) || statusOf(match);
    var liveNow = isLive(match) || isLiveStatus(status);
    var parts = [];
    if (status) parts.push('Статус: ' + status);
    if (detail && detail.score) parts.push('Счёт: ' + detail.score);
    parts.push('Обновлено в ' + clockTime(new Date(state.updatedAt || state.generatedAt || Date.now())));
    // Championat.com ведёт трансляцию не для всех матчей — тогда ход матча берётся с liveresult.ru.
    if (detail && detail.broadcastSource) {
      parts.push('источник: ' + detail.broadcastSource + (detail.broadcastExtended ? ', расширенная трансляция' : ''));
    }
    el.broadcastFoot.textContent = parts.join(' · ');
    if (detail && detail.broadcastUrl) {
      var sourceLink = create('a', null, 'трансляция на liveresult.ru');
      sourceLink.href = detail.broadcastUrl;
      sourceLink.target = '_blank';
      sourceLink.rel = 'noopener noreferrer';
      el.broadcastFoot.appendChild(document.createTextNode(' · '));
      el.broadcastFoot.appendChild(sourceLink);
    }

    el.matchLink.href = (detail && detail.url) || match.url || '#';
    el.matchStatus.textContent = liveNow
      ? 'Идёт: ' + (status || '')
      : status || 'матч не выбран';
    el.matchStatus.classList.toggle('badge-live', liveNow);
    el.matchStatus.classList.toggle('badge-soon', !liveNow && startsSoon(match));
  }

  function renderComments() {
    var match = currentMatch();
    var comments = state.comments;
    var body = el.commentsBody;
    clear(body);

    function renderNode(comment) {
      var node = create('div', 'comment');
      var head = create('div', 'comment-head');
      head.appendChild(create('span', 'comment-author', comment.author));
      head.appendChild(create('span', null, relative(comment.createdAt)));
      head.appendChild(create('span', null, clockTime(new Date(comment.createdAt))));
      node.appendChild(head);
      node.appendChild(create('p', 'comment-text', comment.text));
      if (comment.children && comment.children.length) {
        var children = create('div', 'comment-children');
        comment.children.forEach(function (child) {
          children.appendChild(renderNode(child));
        });
        node.appendChild(children);
      }
      return node;
    }

    var roots = (comments && comments.roots) || [];
    if (!comments) {
      var missing = create('p', 'state');
      missing.textContent =
        'Комментарии к этому матчу появятся в следующей сборке. Пока их можно читать на Championat.com.';
      body.appendChild(missing);
    } else if (!roots.length) {
      var empty = create('p', 'state');
      empty.textContent = 'Комментариев к этому матчу пока нет.';
      body.appendChild(empty);
    } else {
      roots.forEach(function (comment) {
        body.appendChild(renderNode(comment));
      });
    }

    el.commentsFoot.textContent = '';
    if (comments) {
      el.commentsFoot.appendChild(
        document.createTextNode(
          'Всего комментариев: ' +
            (comments.total || roots.length) +
            ' · обновлено в ' +
            clockTime(new Date(state.updatedAt || state.generatedAt || Date.now())) +
            ' · ',
        ),
      );
    }
    var link = create('a', null, 'Открыть комментарии на Championat.com');
    link.href = (comments && comments.sourceUrl) || (match && match.url) || '#';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    el.commentsFoot.appendChild(link);
  }

  /* -------------------------------------------------------------- loading --- */

  /** Живой API доступен: есть адрес и он ещё не отвалился. */
  function liveAvailable() {
    return API_BASES.length > 0 && state.apiIndex < API_BASES.length && !state.liveBroken;
  }

  /** Приводит запись адреса к виду { base, style }. */
  function baseSpec(entry) {
    if (typeof entry === 'string') return { base: entry, style: API_STYLE };
    return { base: entry.base || '', style: entry.style || API_STYLE };
  }

  /** Собирает адрес запроса по выбранному стилю маршрутов. */
  function apiUrl(spec, route, id, force) {
    var base = spec.base;
    var url;
    if (spec.style === 'query') {
      url = base + '?route=' + route;
      if (id) url += '&id=' + encodeURIComponent(id);
      if (force) url += '&refresh=1';
    } else {
      url = base + '/api/' + route;
      if (id) url += '/' + encodeURIComponent(id);
      if (force) url += '?refresh=1';
    }
    return url;
  }

  /**
   * Обходит живые адреса по очереди. Возвращает true, если данные получены,
   * false — если ни один адрес не ответил.
   */
  function tryLive(call) {
    if (!liveAvailable()) return Promise.resolve(false);
    // Сервер попросил подождать: адрес рабочий, но запросы сейчас лишние.
    if (state.cooldownUntil > Date.now()) return Promise.resolve(false);
    return call(baseSpec(API_BASES[state.apiIndex])).then(
      function () {
        return true;
      },
      function (error) {
        if (isRateLimited(error)) {
          // Это не поломка адреса — сервер просит подождать.
          state.cooldownUntil = Date.now() + (error.retryAfter || 5) * 1000;
          throw error;
        }
        // Этот адрес не отвечает — пробуем следующий.
        state.apiIndex += 1;
        if (state.apiIndex >= API_BASES.length) return false;
        return tryLive(call);
      },
    );
  }

  /** Пауза сервера: это не поломка адреса. */
  function isRateLimited(error) {
    return !!(error && error.status === 429);
  }

  /** Текст ошибки для пользователя. */
  function errorText(error) {
    if (isRateLimited(error)) {
      var wait = Math.max(1, Math.ceil((state.cooldownUntil - Date.now()) / 1000));
      return 'Сервер просит подождать ' + wait + ' с — запрос пропущен';
    }
    return error && error.message ? error.message : 'Неизвестная ошибка';
  }

  /** Пауза сервера: старые данные оставляем, ничего не подменяем. */
  function keepOnRateLimit(error) {
    if (!isRateLimited(error)) throw error;
  }

  /** Загружает список матчей из локального снимка. */
  function loadSnapshotMatches(force) {
    var url = SNAPSHOT_URL;
    if (force) url += '?t=' + Date.now(); // обходим кэш CDN GitHub Pages
    return getJson(url).then(function (snapshot) {
      state.matches = snapshot.matches || [];
      state.today = snapshot.today || '';
      state.details = snapshot.details || {};
      state.generatedAt = snapshot.generatedAt || null;
      state.snapshotMode = true;
    });
  }

  /**
   * Загружает список матчей: с живого бэкенда, а при недоступности — из снимка.
   */
  function loadMatches(force) {
    return tryLive(function (base) {
      return getJson(apiUrl(base, 'matches', null, force)).then(function (payload) {
        state.matches = payload.matches || [];
        state.today = payload.today || '';
        state.updatedAt = payload.updatedAt || null;
        state.snapshotMode = false;
      });
    }).then(function (ok) {
      if (ok) return;
      // Пауза сервера: снимок не подменяем, дождёмся следующего обновления.
      if (state.cooldownUntil > Date.now()) return;
      // Живой API недоступен (например, домен заблокирован) — откатываемся на снимок.
      state.liveBroken = true;
      return loadSnapshotMatches(force);
    }, keepOnRateLimit);
  }

  /**
   * Переносит счёт и статус из страницы матча в запись списка,
   * чтобы подпись выбранного матча обновлялась вместе с трансляцией.
   */
  function syncMatchFromDetail(matchId, detail) {
    if (!detail) return;
    for (var i = 0; i < state.matches.length; i += 1) {
      var entry = state.matches[i];
      if (entry.id !== matchId) continue;
      if (detail.score) entry.score = detail.score;
      if (detail.status) {
        entry.status = detail.status;
        entry.live = isLiveStatus(detail.status);
      }
      return;
    }
  }

  /** Загружает трансляцию выбранного матча. */
  function loadDetail(matchId, force) {
    return tryLive(function (base) {
      return getJson(apiUrl(base, 'match', matchId, force)).then(function (payload) {
        state.detail = payload.match || null;
        state.updatedAt = payload.updatedAt || state.updatedAt;
        syncMatchFromDetail(matchId, state.detail);
      });
    }).then(function (ok) {
      if (ok) return;
      if (state.cooldownUntil > Date.now()) return; // пауза: оставляем прежние данные
      state.detail = state.details[matchId] || null;
      syncMatchFromDetail(matchId, state.detail);
    }, keepOnRateLimit);
  }

  /** Раскладывает ответ feed по состоянию страницы. */
  function applyFeed(payload) {
    if (payload.matches) {
      state.matches = payload.matches;
      state.today = payload.today || state.today;
      state.generatedAt = payload.updatedAt || state.generatedAt;
      state.updatedAt = payload.updatedAt || state.updatedAt;
    }
    if (payload.match) {
      state.detail = payload.match;
      syncMatchFromDetail(state.matchId, payload.match);
    }
    if (payload.comments) {
      state.comments = {
        roots: payload.comments.roots || [],
        total: payload.comments.total || 0,
        sourceUrl: payload.comments.sourceUrl || null,
      };
    }
    state.snapshotMode = false;
  }

  /**
   * Один запрос на всё: список матчей, трансляция и комментарии.
   * Серверы, где такого маршрута нет, отвечают 404 — тогда клиент
   * возвращается к трём отдельным запросам.
   */
  function loadFeed(force) {
    if (!state.feedSupported) return Promise.resolve(false);
    // Таймеры трансляции и комментариев срабатывают почти одновременно:
    // второму отдаём свежий ответ первого, чтобы не жечь вызовы функции.
    var cached = state.feedCache;
    if (!force && cached && cached.id === state.matchId && Date.now() - cached.at < FEED_REUSE_MS) {
      applyFeed(cached.payload);
      return Promise.resolve(true);
    }
    // Первый запрос ещё в полёте — второй ждёт тот же самый ответ.
    if (!force && state.feedPending && state.feedPending.id === state.matchId) {
      return state.feedPending.promise.then(
        function () {
          return true;
        },
        function () {
          return false;
        },
      );
    }
    var promise = tryLive(function (base) {
      return getJson(apiUrl(base, 'feed', state.matchId, force)).then(function (payload) {
        applyFeed(payload);
        state.feedCache = { at: Date.now(), id: state.matchId, payload: payload };
      });
    }).then(
      function (ok) {
        // Адрес не ответил — но если это пауза сервера, маршрут feed в порядке.
        if (!ok && state.cooldownUntil <= Date.now()) state.feedSupported = false;
        return ok;
      },
      function (error) {
        if (error && error.status === 404) state.feedSupported = false;
        return false;
      },
    );
    var pending = { id: state.matchId, promise: promise };
    state.feedPending = pending;
    var clearPending = function () {
      if (state.feedPending === pending) state.feedPending = null;
    };
    promise.then(clearPending, clearPending);
    return promise;
  }

  /** Загружает комментарии выбранного матча. */
  function loadComments(matchId, force) {
    return tryLive(function (base) {
      return getJson(apiUrl(base, 'comments', matchId, force)).then(function (payload) {
        state.comments = {
          roots: payload.roots || [],
          total: payload.total || 0,
          sourceUrl: payload.sourceUrl || null,
        };
        state.updatedAt = payload.updatedAt || state.updatedAt;
      });
    }).then(function (ok) {
      if (ok) return;
      if (state.cooldownUntil > Date.now()) return; // пауза: оставляем прежние данные
      var detail = state.details[matchId] || null;
      state.comments = detail
        ? { roots: detail.comments || [], total: detail.commentsTotal || 0, sourceUrl: detail.url || null }
        : null;
    }, keepOnRateLimit);
  }

  /** Полное обновление: список, трансляция и комментарии. */
  function refreshAll(force) {
    // Сначала пробуем один общий запрос — он дешевле трёх отдельных.
    return loadFeed(force).then(function (usedFeed) {
      if (usedFeed) {
        renderMatchOptions();
        renderBroadcast();
        renderComments();
        el.globalMeta.textContent = metaText();
        return;
      }
      return loadMatches(force)
        .then(function () {
          renderMatchOptions();
          el.globalMeta.textContent = metaText();
          return Promise.all([loadDetail(state.matchId, force), loadComments(state.matchId, force)]).then(
            function () {
              // Счёт и статус подтягиваются из страницы матча — рисуем подписи после неё.
              renderMatchOptions();
              renderBroadcast();
              renderComments();
            },
          );
        });
    });
  }

  function refreshBroadcast(force) {
    return loadFeed(force).then(function (usedFeed) {
      if (usedFeed) {
        renderMatchOptions();
        renderBroadcast();
        renderComments();
        return;
      }
      return loadMatches(force)
        .then(function () {
          renderMatchOptions();
          return loadDetail(state.matchId, force);
        })
        .then(function () {
          // Подписи перерисовываем после детализации: счёт и статус подтягиваются из неё.
          renderMatchOptions();
          renderBroadcast();
        });
    });
  }

  function refreshComments(force) {
    return loadFeed(force).then(function (usedFeed) {
      if (usedFeed) {
        renderMatchOptions();
        renderComments();
        return;
      }
      return loadMatches(force)
        .then(function () {
          return loadComments(state.matchId, force);
        })
        .then(function () {
          renderComments();
        });
    });
  }

  /* -------------------------------------------------------- auto refresh --- */

  function scheduleAuto(key, loader) {
    if (state.timers[key]) {
      clearInterval(state.timers[key]);
      state.timers[key] = null;
    }
    if (!state.intervals[key]) return; // автообновление выключено
    state.timers[key] = setInterval(function () {
      if (document.hidden) return;
      // Пока сервер просит подождать, не дёргаем API.
      if (state.cooldownUntil > Date.now()) return;
      loader();
    }, state.intervals[key]);
  }

  function applyInterval(key, value, loader) {
    state.intervals[key] = Number(value) || 0;
    scheduleAuto(key, loader);
  }

  /* -------------------------------------------------------------- events --- */

  // Перестройка списка матчей заставляет браузер подставить соседний пункт и
  // прислать change. Переключать матч можно только по явному действию пользователя.
  el.matchSelect.addEventListener('pointerdown', function () {
    state.userPickedMatch = true;
  });
  el.matchSelect.addEventListener('keydown', function () {
    state.userPickedMatch = true;
  });
  el.matchSelect.addEventListener('change', function () {
    if (!state.userPickedMatch) {
      el.matchSelect.value = state.matchId;
      return;
    }
    state.userPickedMatch = false;
    state.matchId = el.matchSelect.value;
    try {
      window.location.hash = 'match-' + state.matchId;
    } catch (error) {
      /* хеш не критичен */
    }
    renderBroadcast();
    renderComments();
    // Данные нового матча подгружаем сразу, не дожидаясь автообновления.
    refreshBroadcast(false).catch(function () {});
  });

  el.broadcastRefresh.addEventListener('click', function () {
    setBusy(el.broadcastRefresh, true);
    refreshBroadcast(true)
      .catch(function (error) {
        showState(el.broadcastBody, 'Не удалось обновить трансляцию: ' + errorText(error), true);
      })
      .then(function () {
        setBusy(el.broadcastRefresh, false);
      });
  });

  el.commentsRefresh.addEventListener('click', function () {
    setBusy(el.commentsRefresh, true);
    refreshComments(true)
      .catch(function (error) {
        showState(el.commentsBody, 'Не удалось обновить комментарии: ' + errorText(error), true);
      })
      .then(function () {
        setBusy(el.commentsRefresh, false);
      });
  });

  el.broadcastInterval.addEventListener('change', function () {
    applyInterval('broadcast', el.broadcastInterval.value, function () {
      refreshBroadcast(false);
    });
  });

  el.commentsInterval.addEventListener('change', function () {
    applyInterval('comments', el.commentsInterval.value, function () {
      refreshComments(false);
    });
  });

  el.refreshAll.addEventListener('click', function () {
    setBusy(el.refreshAll, true);
    refreshAll(true)
      .catch(function (error) {
        showState(el.broadcastBody, 'Не удалось обновить данные: ' + errorText(error), true);
      })
      .then(function () {
        setBusy(el.refreshAll, false);
      });
  });

  /* --------------------------------------------------------------- start --- */

  function matchIdFromHash() {
    var match = /match-(\d+)/.exec(window.location.hash || '');
    return match ? match[1] : null;
  }

  skeleton(el.broadcastBody, 3);
  skeleton(el.commentsBody, 3);

  loadMatches(false)
    .then(function () {
      var hashed = matchIdFromHash();
      if (hashed && state.matches.some(function (m) { return m.id === hashed; })) {
        state.matchId = hashed;
      }
      // renderMatchOptions определяет выбранный матч — без него детализация брала бы null.
      renderMatchOptions();
      el.globalMeta.textContent = metaText();
      return loadFeed(false).then(function (usedFeed) {
        if (usedFeed) {
          renderMatchOptions();
          renderBroadcast();
          renderComments();
          return;
        }
        return Promise.all([loadDetail(state.matchId, false), loadComments(state.matchId, false)]).then(
          function () {
            // Счёт и статус подтягиваются со страницы матча — рисуем подписи после неё.
            renderMatchOptions();
            renderBroadcast();
            renderComments();
          },
        );
      });
    })
    .then(function () {
      scheduleAuto('broadcast', function () {
        refreshBroadcast(false);
      });
      scheduleAuto('comments', function () {
        refreshComments(false);
      });
      // Страницу открыли в паузе сервера (например, F5 несколько раз подряд):
      // ждём конца паузы и догружаем данные, чтобы не показывать пустоту.
      if (!state.matches.length && state.cooldownUntil > Date.now()) {
        setTimeout(function () {
          refreshAll(true).catch(function () {});
        }, state.cooldownUntil - Date.now() + 500);
      }
    })
    .catch(function (error) {
      clear(el.broadcastBody);
      clear(el.commentsBody);
      showState(el.broadcastBody, 'Не удалось загрузить матчи КХЛ: ' + errorText(error), true);
    });
})();
