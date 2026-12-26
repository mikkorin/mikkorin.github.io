// @ts-check
/**
 * Данные «Текстовые трансляции КХЛ»: список матчей, счёт, статусы и текстовые
 * трансляции с liveresult.ru.
 *
 * Championat.com с декабря 2026 отдаёт серверным запросам заглушку «Вход через
 * SberID» (в браузере сайт при этом открывается), поэтому больше не
 * используется. Комментарии championat.com тоже недоступны: их API требует id
 * матча с championat.com, а сопоставить его с liveresult.ru нельзя.
 *
 *  - Список матчей: страница матчей за дату `/hockey/matches?date=ГГГГ-ММ-ДД`.
 *    В её выдаче есть всё нужное — время, команды, счёт, статус и ссылка.
 *  - Текстовая трансляция: вкладка «Трансляция» страницы матча — подробный
 *    репортаж комментатора; если его нет, берётся короткий список событий.
 */

import { request as nodeHttpRequest } from 'node:http';
import { request as nodeHttpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const REQUEST_TIMEOUT_MS = 20000;

/* ------------------------------------------------------------------ HTTP --- */

function rawRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error(`Некорректный URL: ${url}`));
      return;
    }
    const library = target.protocol === 'http:' ? nodeHttpRequest : nodeHttpsRequest;
    const request = library(
      target,
      {
        method,
        // Сжатые ответы в десять раз меньше: страница матчей за день — 2 МБ против 200 КБ.
        headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'gzip, deflate, br', ...headers },
        timeout: timeoutMs,
      },
      (response) => {
        const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
        const decoder = encoding === 'gzip'
          ? createGunzip()
          : encoding === 'deflate'
            ? createInflate()
            : encoding === 'br'
              ? createBrotliDecompress()
              : null;
        const source = decoder ? response.pipe(decoder) : response;
        const chunks = [];
        source.on('data', (chunk) => chunks.push(chunk));
        source.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
        source.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('Истекло время ожидания ответа')));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

async function httpRequest(url, options = {}, redirectsLeft = 4) {
  const response = await rawRequest(url, options);
  const status = response.status;
  if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirectsLeft > 0) {
    const next = new URL(response.headers.location, url).toString();
    const keepBody = status === 307 || status === 308;
    return httpRequest(
      next,
      keepBody ? options : { ...options, method: 'GET', body: null },
      redirectsLeft - 1,
    );
  }
  return response;
}

async function fetchText(url, options = {}) {
  const response = await httpRequest(url, options);
  const text = response.body.toString('utf8');
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Источник ответил кодом ${response.status}`);
  }
  return text;
}

/* --------------------------------------------------------------- parsing --- */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  laquo: '«',
  raquo: '»',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  deg: '°',
};

/** Decodes XML/HTML entities, including numeric ones. */
export function decodeEntities(value) {
  return value.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (match, code) => {
    if (code[0] === '#') {
      const isHex = code[1] === 'x' || code[1] === 'X';
      const numeric = Number.parseInt(isHex ? code.slice(2) : code.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(numeric) || numeric <= 0) return match;
      try {
        return String.fromCodePoint(numeric);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named ?? match;
  });
}

/** Removes markup and collapses whitespace, then decodes entities. */
export function plainText(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[\s ]+/g, ' '),
  ).trim();
}

/** Today's date on the Moscow clock, as `dd.mm.yyyy`. */
export function moscowToday() {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'Europe/Moscow',
    }).format(new Date());
  } catch {
    return '';
  }
}

/* ---------------------------------------------------------- liveresult --- */

const LIVERESULT_BASE = 'https://www.liveresult.ru';

/** Идентификатор КХЛ в выдаче liveresult. */
const KHL_TOURNAMENT_ID = '34014';

/** За сколько дней до и после сегодняшнего дня показывать матчи. */
const WINDOW_BEFORE = 1;
const WINDOW_AFTER = 1;

/** Страница матчей за прошедший день меняется редко, за сегодня — часто. */
const DAY_TTL_TODAY_MS = 30000;
const DAY_TTL_PAST_MS = 15 * 60 * 1000;
const DAY_TTL_FUTURE_MS = 10 * 60 * 1000;

/** Расширенная трансляция: живой матч — 20 с, завершённый — 10 мин. */
const TEXT_TTL_MS = 20000;
const TEXT_TTL_FINISHED_MS = 10 * 60 * 1000;

/** Заголовки событий короткого списка: часть приходит из выдачи, часть задаём сами. */
const LIVERESULT_TYPE_TITLES = {
  goal: 'Гол',
  '2mrem': 'Удаление на 2 минуты',
  '5mrem': 'Удаление на 5 минут',
  '10mrem': 'Удаление на 10 минут',
  pen: 'Буллит',
  mpen: 'Не забитый буллит',
};

/** Кэш страниц матчей за день и страниц матчей с расширенной трансляцией. */
const liveresultDays = new Map();
const liveresultTexts = new Map();

const pad2 = (value) => String(value).padStart(2, '0');

/** Москва круглый год на UTC+3, поэтому достаточно сдвинуть время. */
const MOSCOW_SHIFT_MS = 3 * 60 * 60 * 1000;

/** Дата по московскому времени в формате `ГГГГ-ММ-ДД`. */
function moscowDateIso(shiftMs = 0) {
  return new Date(Date.now() + MOSCOW_SHIFT_MS + shiftMs).toISOString().slice(0, 10);
}

/** Даты, за которые показываем матчи: вчера, сегодня, завтра. */
function windowDates() {
  const dates = [];
  for (let day = -WINDOW_BEFORE; day <= WINDOW_AFTER; day += 1) {
    dates.push(moscowDateIso(day * 24 * 60 * 60 * 1000));
  }
  return dates;
}

/** Время начала матча по московскому времени. */
function moscowParts(dateline) {
  const ms = Number(dateline) * 1000;
  if (!Number.isFinite(ms)) return { date: '', time: '', iso: '' };
  const shifted = new Date(ms + MOSCOW_SHIFT_MS);
  const year = shifted.getUTCFullYear();
  const month = pad2(shifted.getUTCMonth() + 1);
  const day = pad2(shifted.getUTCDate());
  const hour = pad2(shifted.getUTCHours());
  const minute = pad2(shifted.getUTCMinutes());
  return {
    date: `${day}.${month}.${year}`,
    time: `${hour}:${minute}`,
    iso: `${year}-${month}-${day}T${hour}:${minute}:00+03:00`,
  };
}

/** Статус матча на понятном пользователю языке. */
function liveresultStatus(entry) {
  const code = String(entry.status || '');
  if (code === 'ns') return 'Не начался';
  if (code === 'pst') return 'Отложен';
  if (code === 'aot') return 'Окончен в овертайме';
  if (code === 'apen') return 'Окончен по буллитам';
  if (entry.is_finished || code === 'ft') return 'Окончен';
  // Идущий матч: «Первый период», «Перерыв», «Овертайм»…
  return plainText(entry.status_title || '') || 'Идёт';
}

/** Запись списка матчей в формате, который ждут клиенты. */
function liveresultListItem(entry) {
  const parts = moscowParts(entry.dateline);
  const code = String(entry.status || '');
  const finished = Boolean(entry.is_finished);
  const started = finished || (code !== 'ns' && code !== 'pst');
  const first = entry.score_team1;
  const second = entry.score_team2;
  const hasScore = started
    && [first, second].every((value) => value !== undefined && value !== null && value !== '');
  return {
    id: String(entry.matchid),
    url: `${LIVERESULT_BASE}${entry.link || entry.txt_link || ''}`,
    home: plainText(entry.team1_name),
    away: plainText(entry.team2_name),
    time: parts.time,
    date: parts.date,
    startsAt: parts.iso,
    // До начала матча счёт не показываем, даже если в выдаче стоят нули.
    score: hasScore ? `${first} : ${second}` : started ? '0 : 0' : '',
    status: liveresultStatus(entry),
    live: started && !finished,
    played: started,
  };
}

/** Выдача со страницы матчей: JSON в атрибуте `data-live`. */
function parseLiveresultLive(html) {
  const found = /data-live="([^"]*)"/.exec(html);
  if (!found) throw new Error('Страница матчей liveresult не содержит данных');
  try {
    return JSON.parse(decodeEntities(found[1]));
  } catch {
    throw new Error('Выдачу liveresult не удалось разобрать');
  }
}

/** Матчи КХЛ из выдачи за день. */
function khlEntries(data) {
  const entries = [];
  for (const [key, group] of Object.entries((data && data.groups) || {})) {
    if (!group || typeof group !== 'object') continue;
    const byKey = String(key).split('_')[1] === KHL_TOURNAMENT_ID;
    if (String(group.tournamentId ?? '') !== KHL_TOURNAMENT_ID && !byKey) continue;
    for (const entry of Object.values(group.matches || {})) {
      if (entry && entry.matchid && entry.team1_name && entry.team2_name) entries.push(entry);
    }
  }
  return entries;
}

/** Сколько страница матчей за день остаётся актуальной. */
function dayTtl(dateIso) {
  const today = moscowDateIso();
  if (dateIso < today) return DAY_TTL_PAST_MS;
  if (dateIso > today) return DAY_TTL_FUTURE_MS;
  return DAY_TTL_TODAY_MS;
}

/** Выдача матчей за день (с кэшем на время актуальности). */
async function fetchLiveresultDay(dateIso) {
  const hit = liveresultDays.get(dateIso);
  if (hit && Date.now() - hit.at < dayTtl(dateIso)) return hit.data;
  const data = parseLiveresultLive(
    await fetchText(`${LIVERESULT_BASE}/hockey/matches?date=${dateIso}`),
  );
  liveresultDays.set(dateIso, { at: Date.now(), data });
  if (liveresultDays.size > 8) {
    const oldest = liveresultDays.keys().next().value;
    if (oldest !== undefined) liveresultDays.delete(oldest);
  }
  return data;
}

/** Выдача за все дни окна; день, который не удалось загрузить, пропускается. */
async function fetchWindowDays() {
  return Promise.all(windowDates().map((date) => fetchLiveresultDay(date).catch(() => null)));
}

/** Список матчей КХЛ: вчера, сегодня и завтра. */
export async function fetchMatches() {
  const entries = new Map();
  for (const data of await fetchWindowDays()) {
    if (!data) continue;
    for (const entry of khlEntries(data)) entries.set(String(entry.matchid), entry);
  }
  const matches = [...entries.values()].map(liveresultListItem);
  matches.sort((a, b) => (a.startsAt || '').localeCompare(b.startsAt || ''));
  if (matches.length === 0) throw new Error('Список матчей КХЛ не удалось разобрать');
  return matches;
}

/** Запись матча из выдачи за день. */
async function findLiveresultEntry(matchId) {
  for (const data of await fetchWindowDays()) {
    if (!data) continue;
    for (const entry of khlEntries(data)) {
      if (String(entry.matchid) === matchId) return entry;
    }
  }
  return null;
}

/** Время матча в сообщении: «54:29» либо прочерк, если комментатор его не указал. */
function liveresultTime(raw) {
  const time = plainText(raw).replace(/^[—–-]+$/, '').trim();
  return /^\d{1,3}:\d{2}$/.test(time) ? time : '';
}

/**
 * Расширенная текстовая трансляция liveresult — вкладка «Трансляция» на
 * странице матча. Это подробный репортаж комментатора по минутам, а не
 * короткий список событий (голы, удаления, замены вратаря).
 *
 * @param {string} html страница матча
 * @returns {object[]} строки, новые сверху
 */
function liveresultTextLines(html) {
  const pane = /<div class="tab-pane[^"]*" id="txt"/.exec(html);
  if (!pane) return [];
  // Вкладка заканчивается там, где начинается следующая.
  const rest = html.slice(pane.index + pane[0].length);
  const nextPane = /<div class="tab-pane[^"]*" id="/.exec(rest);
  const region = nextPane ? rest.slice(0, nextPane.index) : rest.slice(0, 400000);

  const lines = [];
  // Сообщения разбиты на несколько списков: по периодам и «страницам».
  for (const list of region.matchAll(/<ul class="txt-messages">([\s\S]*?)<\/ul>/g)) {
    for (const item of list[1].matchAll(/<li class="(txt-message-period|txt-message)"[^>]*>([\s\S]*?)<\/li>/g)) {
      if (item[1] === 'txt-message-period') {
        const title = plainText(item[2]);
        if (title) lines.push({ minute: '', score: '', name: '', text: title, goal: false, header: true });
        continue;
      }
      const inner = item[2];
      const bodyStart = inner.indexOf('txt-message-body">');
      const bodyEnd = inner.lastIndexOf('</div>');
      const text = bodyStart > -1 && bodyEnd > bodyStart
        ? plainText(inner.slice(bodyStart + 'txt-message-body">'.length, bodyEnd))
        : '';
      if (!text) continue;
      const time = liveresultTime((/<span class="txt-message-time-text"[^>]*>([\s\S]*?)<\/span>/.exec(inner) || [])[1] || '');
      const icon = decodeEntities((/<div class="txt-message-icon">\s*<img[^>]*alt="([^"]*)"/.exec(inner) || [])[1] || '').trim();
      const goal = /описание гола/i.test(icon) || /^го[-о]*л(?![а-яёa-z])/i.test(text);
      // Счёт комментатор пишет в начале сообщения: «ГО-О-О-ОЛ!!! 3:5!!!».
      const found = goal ? /(\d{1,2})\s*:\s*(\d{1,2})/.exec(text.slice(0, 80)) : null;
      lines.push({
        minute: time,
        score: found ? `${found[1]}:${found[2]}` : '',
        name: /описание гола/i.test(icon) ? 'Гол' : icon,
        text,
        goal,
      });
    }
  }
  return lines;
}

/** Загружает расширенную трансляцию матча (с кэшем на время обновления). */
async function fetchLiveresultText(link, finished) {
  const hit = liveresultTexts.get(link);
  const ttl = finished ? TEXT_TTL_FINISHED_MS : TEXT_TTL_MS;
  if (hit && Date.now() - hit.at < ttl) return hit.lines;
  const lines = liveresultTextLines(await fetchText(`${LIVERESULT_BASE}${link}`));
  liveresultTexts.set(link, { at: Date.now(), lines });
  if (liveresultTexts.size > 16) {
    const oldest = liveresultTexts.keys().next().value;
    if (oldest !== undefined) liveresultTexts.delete(oldest);
  }
  return lines;
}

/**
 * Короткий список событий из выдачи: голы с передачами, удаления, буллиты,
 * замены вратарей.
 *
 * @param {object} entry матч из выдачи liveresult
 * @param {Record<string, string>} names названия команд по номеру стороны
 */
function liveresultLines(entry, names = {}) {
  const lines = [];
  for (const period of entry.events || []) {
    for (const event of (period && period.events) || []) {
      const minute = String(event.minute || '').trim();
      const player = String(event.player_name || '').trim();
      const score = String(event.score || '').trim();
      const type = String(event.type || '');
      let text = '';
      let goal = false;
      if (type === 'goal' || type === 'pen') {
        const assists = (event.assistants || [])
          .map((assist) => String((assist && (assist.displayname || assist.name)) || '').trim())
          .filter(Boolean);
        const tail = assists.length ? ` (${assists.join(', ')})` : '';
        text = (type === 'pen' ? 'БУЛЛИТ! ' : 'ГОЛ! ') + player + tail;
        goal = true;
      } else if (type === 'inout') {
        const into = String(event.player_in_name || '').trim();
        const out = String(event.player_out_name || '').trim();
        text = `Замена вратаря: ${into}${out ? ` вместо ${out}` : ''}`;
      } else {
        const title = LIVERESULT_TYPE_TITLES[type] || String(event.type_title || '').trim();
        if (!title || /^Undefined/.test(title)) continue;
        text = player ? `${title}: ${player}` : title;
      }
      // Имя игрока уже есть в тексте, поэтому в подписи строки — команда.
      const team = String(names[String(event.team)] || '').trim();
      lines.push({ minute, score: goal ? score : '', name: team, text, goal });
    }
  }
  // Новые события сверху.
  return lines.reverse();
}

/* --------------------------------------------------------------- новости --- */

// limit=200 — максимум, который отдаёт лента: около трёх суток новостей за один запрос.
// Если большой вариант не ответил, берём короткую ленту без параметров.
const NEWS_URLS = [
  'https://www.championat.com/rss/news/hockey/?limit=200',
  'https://www.championat.com/rss/news/hockey/',
];
const NEWS_TTL_MS = 10 * 60 * 1000;
const NEWS_RETRY_MS = 60 * 1000;
const NEWS_LIMIT = 3;
const NEWS_MAX_CONTENT = 400;
// Материалы о самой трансляции и о матче, а не о командах.
const NEWS_SKIP_TITLE = /(онлайн-трансляц|трансляци|где смотреть|во сколько|начало матча|прямой эфир|расписание|прогноз|составы? на матч|обзор матча|итоги матча)/;

// Команды liveresult → тег «Чемпионата» и слова для поиска в заголовке новости.
const NEWS_TEAMS = {
  'Авангард': { tag: 'ХК Авангард', tokens: ['Авангард'] },
  'Автомобилист': { tag: 'ХК Автомобилист', tokens: ['Автомобилист'] },
  'Адмирал': { tag: 'ХК Адмирал', tokens: ['Адмирал'] },
  'Ак Барс': { tag: 'ХК Ак Барс', tokens: ['Ак Барс'] },
  'Амур Хабаровск': { tag: 'ХК Амур', tokens: ['Амур'] },
  'Барыс': { tag: 'ХК Барыс', tokens: ['Барыс'] },
  'Витязь': { tag: 'ХК Витязь', tokens: ['Витязь'] },
  'Динамо Минск': { tag: 'ХК Динамо Минск', tokens: ['Динамо Минск', 'Динамо Мн'], loose: ['Динамо'] },
  'Динамо Москва': { tag: 'ХК Динамо Москва', tokens: ['Динамо Москва', 'Динамо М'], loose: ['Динамо'] },
  'Куньлунь Ред Стар': { tag: 'ХК Куньлунь Ред Стар', tokens: ['Куньлунь'] },
  'Лада': { tag: 'ХК Лада', tokens: ['Лада'] },
  'Локомотив Я': { tag: 'ХК Локомотив', tokens: ['Локомотив'] },
  'Металлург Мг': { tag: 'ХК Металлург', tokens: ['Металлург'] },
  'Нефтехимик': { tag: 'ХК Нефтехимик', tokens: ['Нефтехимик'] },
  'Салават Юлаев': { tag: 'ХК Салават Юлаев', tokens: ['Салават Юлаев'] },
  'Северсталь': { tag: 'ХК Северсталь', tokens: ['Северсталь'] },
  'Сибирь': { tag: 'ХК Сибирь', tokens: ['Сибирь'] },
  'СКА': { tag: 'ХК СКА', tokens: ['СКА'] },
  'Спартак Москва': { tag: 'ХК Спартак', tokens: ['Спартак'] },
  'Торпедо НН': { tag: 'ХК Торпедо', tokens: ['Торпедо'] },
  'Трактор': { tag: 'ХК Трактор', tokens: ['Трактор'] },
  'ХК Сочи': { tag: 'ХК Сочи', tokens: ['Сочи'] },
  'ЦСКА Москва': { tag: 'ХК ЦСКА', tokens: ['ЦСКА'] },
  'Шанхайские Драконы': { tag: 'ХК Шанхайские Драконы', tokens: ['Шанхайские Драконы'] },
};

let newsCache = { at: 0, items: [] };
let newsFailedAt = 0;

function newsNorm(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ');
}

/** Ищет слово целиком, чтобы «СКА» не находилось внутри «ЦСКА». */
function newsHasToken(haystack, token) {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^а-яa-z])(${escaped})([^а-яa-z]|$)`, 'i').test(haystack);
}

function newsField(block, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  if (!match) return '';
  return plainText(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
}

function parseNewsItems(xml) {
  const items = [];
  const itemRe = /<item\s*>([\s\S]*?)<\/item>/gi;
  let itemMatch;
  while ((itemMatch = itemRe.exec(String(xml ?? '')))) {
    const block = itemMatch[1];
    const title = newsField(block, 'title');
    const url = newsField(block, 'link');
    if (!title || !url) continue;
    const tags = [];
    const tagRe = /<category[^>]*domain="tags"[^>]*>([\s\S]*?)<\/category>/gi;
    let tagMatch;
    while ((tagMatch = tagRe.exec(block))) tags.push(plainText(tagMatch[1]));
    const stamp = Date.parse(newsField(block, 'pubDate'));
    items.push({
      title,
      url,
      tags,
      content: newsField(block, 'description'),
      publishedAt: Number.isFinite(stamp) ? new Date(stamp).toISOString() : '',
      stamp: Number.isFinite(stamp) ? stamp : 0,
    });
  }
  items.sort((first, second) => second.stamp - first.stamp);
  return items;
}

function newsTeamKeys(name) {
  const clean = String(name ?? '').trim();
  return NEWS_TEAMS[clean] || { tag: '', tokens: clean ? [clean] : [] };
}

/** Команда названа в заголовке новости. */
function newsTitleMentions(title, keys) {
  return keys.tokens.some((token) => newsHasToken(title, newsNorm(token)));
}

/**
 * 1 — команда названа в заголовке новости, 0 — не показываем.
 * Одних тегов мало: материал может быть помечен командой вскользь.
 * «Динамо» без города уточняем по тегу — иначе московское и минское не различить.
 */
function newsItemRank(item, keys) {
  const title = newsNorm(item.title);
  if (newsTitleMentions(title, keys)) return 1;
  if (keys.tag && keys.loose && item.tags.includes(keys.tag) && newsTitleMentions(title, { tokens: keys.loose })) return 1;
  return 0;
}

/**
 * Новость о команде: не о трансляции и не о самом матче, с содержанием и не слишком длинная.
 */
function newsIsUsable(item, homeKeys, awayKeys) {
  const title = newsNorm(item.title);
  if (NEWS_SKIP_TITLE.test(title)) return false;
  if (newsTitleMentions(title, homeKeys) && newsTitleMentions(title, awayKeys)) return false;
  if (!item.content) return false;
  return item.content.length <= NEWS_MAX_CONTENT;
}

async function loadNewsItems() {
  const now = Date.now();
  if (newsCache.items.length && now - newsCache.at < NEWS_TTL_MS) return newsCache.items;
  if (now - newsFailedAt < NEWS_RETRY_MS) return newsCache.items;
  for (const url of NEWS_URLS) {
    try {
      const items = parseNewsItems(await fetchText(url));
      if (items.length) {
        newsCache = { at: now, items };
        newsFailedAt = 0;
        return newsCache.items;
      }
    } catch {
      // Пробуем следующий адрес.
    }
  }
  newsFailedAt = now;
  return newsCache.items;
}

/** Две-три последние новости о командах матча: по одной на команду, затем остальные. */
async function fetchTeamNews(home, away) {
  const items = await loadNewsItems();
  if (!items.length) return [];
  const homeKeys = newsTeamKeys(home);
  const awayKeys = newsTeamKeys(away);
  const collect = (keys) => items
    .map((item) => ({ item, rank: newsItemRank(item, keys) }))
    .filter((entry) => entry.rank > 0 && newsIsUsable(entry.item, homeKeys, awayKeys))
    .sort((first, second) => second.rank - first.rank || second.item.stamp - first.item.stamp)
    .map((entry) => entry.item);
  const homeItems = collect(homeKeys);
  const awayItems = collect(awayKeys);
  const picked = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || seen.has(item.url) || picked.length >= NEWS_LIMIT) return;
    seen.add(item.url);
    picked.push(item);
  };
  push(homeItems[0]);
  push(awayItems[0]);
  homeItems.concat(awayItems).forEach(push);
  return picked.map((item) => ({
    title: item.title,
    content: item.content,
    url: item.url,
    publishedAt: item.publishedAt,
    source: 'championat.com',
  }));
}

/** Матч: команды, счёт, статус и текстовая трансляция. */
export async function fetchMatch(matchId) {
  const id = String(matchId);
  const entry = await findLiveresultEntry(id);
  if (!entry) throw new Error('Матч не найден в списке КХЛ на liveresult.ru');

  const item = liveresultListItem(entry);
  const link = entry.txt_link || entry.link || '';
  const url = link ? `${LIVERESULT_BASE}${link}` : LIVERESULT_BASE;

  // Расширенная трансляция есть только у матчей с txt_link. До начала матча
  // страницу не запрашиваем: сообщений там всё равно нет.
  const hasEvents = (entry.events || []).some((period) => ((period && period.events) || []).length > 0);
  const begun = Number(entry.dateline) * 1000 <= Date.now();
  let lines = [];
  let extended = false;
  if (entry.txt_link && (hasEvents || begun)) {
    lines = await fetchLiveresultText(link, Boolean(entry.is_finished)).catch(() => []);
    extended = lines.length > 0;
  }
  if (!lines.length) lines = liveresultLines(entry, { 1: item.home, 2: item.away });

  // Новости нужны только до начала матча: дальше их вытесняет трансляция.
  const news = String(entry.status || '') === 'ns' ? await fetchTeamNews(item.home, item.away) : [];

  return {
    id,
    url,
    home: item.home,
    away: item.away,
    status: item.status,
    score: item.score,
    live: item.live,
    broadcast: lines,
    preview: '',
    news,
    startDate: item.startsAt || '',
    broadcastSource: 'liveresult.ru',
    broadcastUrl: url,
    broadcastExtended: extended,
  };
}
